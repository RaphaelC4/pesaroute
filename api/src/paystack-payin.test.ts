/**
 * Paystack NGN collection — the real partner adapter, unit + integration.
 *
 * Unit (no processes): config selection by key prefix, the request /
 * response mapping of createVirtualAccount, charge-event parsing, and
 * x-paystack-signature HMAC verification.
 * Integration (this file's own ports):
 *   3162  mock Paystack rail (src/mocks/paystack.ts)
 *   3163  API with Paystack-shaped PAYIN_NGN_* (sk_test_ secret)
 *   3164  API with NO PAYIN_NGN_* keys at all
 *
 * Ports 3162-3164 are exclusive to this file (3150-3152 are reverse
 * rail's, 3140-3149 naira/airtime/payin's, 3123-3131 the core suites,
 * which run in parallel processes under `node --test`). The live NG→KE
 * demo path is untouched: fresh temp SQLite + temp ledger, exactly like
 * payin-rail.test.ts.
 *
 * The contract under test mirrors payin-rail — no x402 on creation,
 * accepted ≠ funded (only a VERIFIED charge callback or a successful
 * Paystack poll funds), amount mismatches never fund — plus the
 * Paystack-specific rules: a missing or forged x-paystack-signature
 * never funds, of ANY payload shape, events that cannot move money are
 * acknowledged 200-but-ignored, and /fund opens a hosted checkout
 * session (paymentUrl, not a virtual account — DVA is entitlement-
 * gated behind go-live).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID, createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { stopAndRemove } from "./testutil.ts";
import {
  createVirtualAccount,
  initializePaystackCheckout,
  fetchPaystackTransaction,
  payinConfigFromEnv,
  parsePayinCallback,
  verifyPaystackSignature,
  isPaystackSecret,
  PayinError,
} from "./payin.ts";

const SECRET = "sk_test_mock_secret";
const PUBLIC = "pk_test_mock_public";

/** Hermetic config — never reads the developer shell's environment. */
function cfg(over: Record<string, string | undefined> = {}) {
  const c = payinConfigFromEnv({ PAYIN_NGN_API_KEY: PUBLIC, PAYIN_NGN_API_SECRET: SECRET, ...over });
  assert.ok(c, "config must exist for these keys");
  return c;
}

function resp(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ── Unit: config ─────────────────────────────────────────────────────
describe("payin config — Paystack is selected by the secret key", () => {
  it("sk_test_ keys default the base URL to api.paystack.co", () => {
    assert.equal(cfg().baseUrl, "https://api.paystack.co");
  });

  it("legacy keys keep the sandbox placeholder", () => {
    const c = payinConfigFromEnv({
      PAYIN_NGN_API_KEY: "mock-key",
      PAYIN_NGN_API_SECRET: "mock-secret",
    });
    assert.equal(c?.baseUrl, "https://sandbox.payin.test");
  });

  it("an explicit PAYIN_NGN_BASE_URL wins (trailing slash stripped)", () => {
    assert.equal(
      cfg({ PAYIN_NGN_BASE_URL: "http://127.0.0.1:3162/" }).baseUrl,
      "http://127.0.0.1:3162",
    );
  });

  it("PAYIN_NGN_PREFERRED_BANK flows through, absent by default", () => {
    assert.equal(cfg().preferredBank, undefined);
    assert.equal(cfg({ PAYIN_NGN_PREFERRED_BANK: "wema-bank" }).preferredBank, "wema-bank");
  });

  it("both keys are still required before any collection is attempted", () => {
    assert.equal(payinConfigFromEnv({ PAYIN_NGN_API_SECRET: SECRET }), null);
    assert.equal(payinConfigFromEnv({ PAYIN_NGN_API_KEY: PUBLIC }), null);
  });

  it("only sk_test_/sk_live_ secrets select the Paystack adapter", () => {
    assert.equal(isPaystackSecret("sk_test_x"), true);
    assert.equal(isPaystackSecret("sk_live_x"), true);
    assert.equal(isPaystackSecret("mock-secret"), false);
    assert.equal(isPaystackSecret(""), false);
  });
});

// ── Unit: account creation ───────────────────────────────────────────
describe("createVirtualAccount — Paystack request/response mapping", () => {
  const request = { reference: "tr-1", amountNgn: 330083, name: "PesaRoute sender" };

  it("find-or-create customer, then open the account — Bearer auth throughout", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes("/customer?email=")) {
        return resp(404, { status: false, message: "No customer exists" });
      }
      if (url.endsWith("/customer")) {
        return resp(200, { status: true, data: { customer_code: "CUS_0001" } });
      }
      if (url.endsWith("/dedicated_account")) {
        return resp(200, {
          status: true,
          data: {
            account_number: "9700000001",
            account_name: "PesaRoute sender",
            bank: { name: "Mock Test Bank" },
          },
        });
      }
      throw new Error(`unexpected url ${url}`);
    };

    const acc = await createVirtualAccount(cfg(), request, fetchImpl);
    assert.deepEqual(acc, {
      accountNumber: "9700000001",
      bankName: "Mock Test Bank",
      status: "active",
    });
    assert.equal(calls.length, 3, "GET customer → POST customer → POST dedicated_account");
    for (const c of calls) {
      const h = c.init?.headers as Record<string, string>;
      assert.equal(h.Authorization, `Bearer ${SECRET}`, `missing Bearer auth on ${c.url}`);
    }
    const customerPost = calls.find((c) => c.init?.method === "POST" && c.url.endsWith("/customer"));
    const cb = JSON.parse(String(customerPost!.init!.body));
    assert.equal(cb.email, "pr-tr-1@pesaroute.app", "one customer per transfer id");
    assert.equal(cb.first_name, "PesaRoute");
    assert.equal(cb.last_name, "sender");
    const ded = calls.find((c) => c.url.endsWith("/dedicated_account"));
    const db = JSON.parse(String(ded!.init!.body));
    assert.equal(db.customer, "CUS_0001");
    assert.equal(db.preferred_bank, "test-bank", "sk_test_ keys must ask for test-bank");
  });

  it("an existing customer skips the create call (retry-safe /fund)", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes("/customer?email=")) {
        return resp(200, { status: true, data: [{ customer_code: "CUS_EXISTING" }] });
      }
      if (url.endsWith("/dedicated_account")) {
        return resp(200, { status: true, data: { account_number: "9700000002", bank: {} } });
      }
      throw new Error(`unexpected url ${url}`);
    };
    const acc = await createVirtualAccount(cfg(), request, fetchImpl);
    assert.equal(acc.accountNumber, "9700000002");
    assert.equal(acc.bankName, "Partner bank", "missing bank name falls back");
    assert.equal(
      calls.filter((c) => c.init?.method === "POST" && c.url.endsWith("/customer")).length,
      0,
      "must not re-create a customer that exists",
    );
    assert.equal(calls.length, 2);
  });

  it("sk_live_ keys do NOT force test-bank; preferredBank env still wins", async () => {
    const seen: any[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.includes("/customer?email=")) return resp(404, {});
      if (url.endsWith("/customer")) return resp(200, { status: true, data: { customer_code: "CUS_1" } });
      if (url.endsWith("/dedicated_account")) {
        seen.push(JSON.parse(String(init!.body)));
        return resp(200, { status: true, data: { account_number: "9700000003" } });
      }
      throw new Error(`unexpected url ${url}`);
    };
    await createVirtualAccount(cfg({ PAYIN_NGN_API_SECRET: "sk_live_x" }), request, fetchImpl as any);
    assert.equal(seen[0].preferred_bank, undefined, "live accounts use Paystack's default bank");
    await createVirtualAccount(cfg({ PAYIN_NGN_PREFERRED_BANK: "wema-bank" }), request, fetchImpl as any);
    assert.equal(seen[1].preferred_bank, "wema-bank", "explicit config beats the default");
  });

  it("HTTP refusals throw with the provider's message — never the secret", async () => {
    const fetchImpl = async () => resp(401, { status: false, message: "Invalid key provided" });
    await assert.rejects(
      () => createVirtualAccount(cfg(), request, fetchImpl as any),
      (e: any) =>
        e instanceof PayinError &&
        e.stage === "account" &&
        /Invalid key provided/.test(e.message) &&
        !e.message.includes(SECRET),
    );
  });

  it("a network failure throws (fail closed — the API maps it to 503)", async () => {
    const fetchImpl = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:3162");
    };
    await assert.rejects(
      () => createVirtualAccount(cfg(), request, fetchImpl as any),
      (e: any) => e instanceof PayinError && e.stage === "account" && /network failure/.test(e.message),
    );
  });

  it("a 200-status refusal (limits, sanctions) throws instead of reporting collectible", async () => {
    const fetchImpl = async (url: string) => {
      if (url.includes("/customer?email=")) return resp(404, {});
      if (url.endsWith("/customer")) return resp(200, { status: true, data: { customer_code: "CUS_1" } });
      return resp(200, { status: false, message: "You cannot create more than 10 accounts" });
    };
    await assert.rejects(
      () => createVirtualAccount(cfg(), request, fetchImpl as any),
      (e: any) => /refused: You cannot create more than 10 accounts/.test(e.message),
    );
  });

  it("an ack without account_number throws — never a half-account", async () => {
    const fetchImpl = async (url: string) => {
      if (url.includes("/customer?email=")) return resp(404, {});
      if (url.endsWith("/customer")) return resp(200, { status: true, data: { customer_code: "CUS_1" } });
      return resp(200, { status: true, data: { account_name: "no number here" } });
    };
    await assert.rejects(
      () => createVirtualAccount(cfg(), request, fetchImpl as any),
      (e: any) => /missing account_number/.test(e.message),
    );
  });

  it("legacy shape untouched: static keys still speak X-Api-Key / X-Api-Secret", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return resp(200, { status: "active", accountNumber: "9800000001", bankName: "Legacy Bank" });
    };
    const legacy = payinConfigFromEnv({
      PAYIN_NGN_API_KEY: "mock-key",
      PAYIN_NGN_API_SECRET: "mock-secret",
    })!;
    const acc = await createVirtualAccount(legacy, request, fetchImpl as any);
    assert.equal(acc.accountNumber, "9800000001");
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/v1\/virtual-accounts$/);
    const h = calls[0].init?.headers as Record<string, string>;
    assert.equal(h["X-Api-Key"], "mock-key");
    assert.equal(h["X-Api-Secret"], "mock-secret");
    assert.equal(h.Authorization, undefined, "legacy shape must not send a Bearer header");
  });
});

// ── Unit: checkout session + polling ─────────────────────────────────
describe("initializePaystackCheckout — hosted session request/response mapping", () => {
  const v = { reference: "tr-77", amountNgn: 330083 };

  it("posts kobo amount, per-transfer email and our reference — Bearer auth", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return resp(200, {
        status: true,
        data: {
          reference: "tr-77",
          access_code: "ACC_1",
          authorization_url: "https://checkout.paystack.com/abc",
        },
      });
    };
    const s = await initializePaystackCheckout(cfg(), v, fetchImpl as any);
    assert.equal(s.paymentUrl, "https://checkout.paystack.com/abc");
    assert.equal(s.reference, "tr-77");
    assert.equal(s.accessCode, "ACC_1");
    assert.equal(calls.length, 1, "one call opens the session — no customer/DVA dance");
    assert.match(calls[0].url, /\/transaction\/initialize$/);
    const h = calls[0].init?.headers as Record<string, string>;
    assert.equal(h.Authorization, `Bearer ${SECRET}`);
    const b = JSON.parse(String(calls[0].init!.body));
    assert.equal(b.amount, 33008300, "kobo — Paystack's unit");
    assert.equal(b.email, "pr-tr-77@pesaroute.app", "one payer per transfer id");
    assert.equal(b.reference, "tr-77", "our reference rides along for correlation");
    assert.equal(b.channel, "bank_transfer");
    assert.equal(b.currency, "NGN");
  });

  it("an ack without authorization_url throws — never a half-session", async () => {
    const fetchImpl = async () => resp(200, { status: true, data: { reference: "tr-77" } });
    await assert.rejects(
      () => initializePaystackCheckout(cfg(), v, fetchImpl as any),
      (e: any) => e instanceof PayinError && /missing authorization_url/.test(e.message),
    );
  });

  it("a refusal carries the provider's message — never the secret", async () => {
    const fetchImpl = async () =>
      resp(403, { status: false, message: "Dedicated NUBAN is not available for your business" });
    await assert.rejects(
      () => initializePaystackCheckout(cfg(), v, fetchImpl as any),
      (e: any) =>
        e instanceof PayinError &&
        /HTTP 403.*Dedicated NUBAN/.test(e.message) &&
        !e.message.includes(SECRET),
    );
  });

  it("a network failure throws (fail closed — the API maps it to 503)", async () => {
    const fetchImpl = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:3162");
    };
    await assert.rejects(
      () => initializePaystackCheckout(cfg(), v, fetchImpl as any),
      (e: any) => e instanceof PayinError && /network failure/.test(e.message),
    );
  });
});

describe("fetchPaystackTransaction — polling the outcome by our reference", () => {
  const row = (over: Record<string, any> = {}) => ({
    id: 6855050808,
    reference: "tr-77",
    amount: 33008300, // kobo
    currency: "NGN",
    status: "success",
    gateway_response: "Approved",
    ...over,
  });

  it("maps a success row: kobo → NGN, transaction id, gateway response", async () => {
    const fetchImpl = async (url: string) => {
      assert.match(url, /\/transaction\?reference=tr-77$/);
      return resp(200, { status: true, data: [row()] });
    };
    const tx = await fetchPaystackTransaction(cfg(), "tr-77", fetchImpl as any);
    assert.equal(tx?.status, "success");
    assert.equal(tx?.providerStatus, "success");
    assert.equal(tx?.amountNgn, 330083);
    assert.equal(tx?.transactionId, "6855050808");
    assert.equal(tx?.gatewayResponse, "Approved");
  });

  it("no session yet → null (not funded, but not an error either)", async () => {
    const fetchImpl = async () => resp(200, { status: true, data: [] });
    assert.equal(await fetchPaystackTransaction(cfg(), "tr-77", fetchImpl as any), null);
  });

  it("a success row wins over an abandoned one on the same reference", async () => {
    const fetchImpl = async () =>
      resp(200, {
        status: true,
        data: [row({ status: "abandoned", id: 1 }), row({ status: "success", id: 2 })],
      });
    const tx = await fetchPaystackTransaction(cfg(), "tr-77", fetchImpl as any);
    assert.equal(tx?.status, "success");
    assert.equal(tx?.transactionId, "2");
  });

  it("abandoned normalises to pending — only success may fund", async () => {
    const fetchImpl = async () =>
      resp(200, {
        status: true,
        data: [row({ status: "abandoned", gateway_response: "The transaction was not completed" })],
      });
    const tx = await fetchPaystackTransaction(cfg(), "tr-77", fetchImpl as any);
    assert.equal(tx?.status, "pending");
    assert.equal(tx?.providerStatus, "abandoned");
    assert.equal(tx?.gatewayResponse, "The transaction was not completed");
  });

  it("a refusal throws — the caller fails closed instead of guessing", async () => {
    const fetchImpl = async () => resp(401, { status: false, message: "Invalid key provided" });
    await assert.rejects(
      () => fetchPaystackTransaction(cfg(), "tr-77", fetchImpl as any),
      (e: any) => e instanceof PayinError && /Invalid key provided/.test(e.message),
    );
  });
});

// ── Unit: charge event parsing ───────────────────────────────────────
describe("parsePayinCallback — Paystack charge events", () => {
  const charge = (over: Record<string, any> = {}) => ({
    event: "charge.success",
    data: {
      reference: "PSK_abc123",
      status: "success",
      amount: 33008300, // kobo
      currency: "NGN",
      authorization: { receiver_bank_account_number: "9700000001" },
      gateway_response: "Successful",
      ...over,
    },
  });

  it("charge.success → SUCCESS with kobo converted to whole NGN", () => {
    const cb = parsePayinCallback(charge());
    assert.equal(cb.status, "SUCCESS");
    assert.equal(cb.amountNgn, 330083);
    assert.equal(cb.accountNumber, "9700000001");
    assert.equal(cb.reference, "PSK_abc123");
    assert.equal(cb.transactionRef, "PSK_abc123");
    assert.equal(cb.event, "charge.success");
  });

  it("charge.failed → FAILED carrying the gateway's reason", () => {
    const cb = parsePayinCallback({
      ...charge({ gateway_response: "Insufficient funds" }),
      event: "charge.failed",
    });
    assert.equal(cb.status, "FAILED");
    assert.equal(cb.failureReason, "Insufficient funds");
    assert.equal(cb.accountNumber, "9700000001", "a failed charge still correlates");
  });

  it("a non-NGN charge is refused (kobo maths only holds for NGN)", () => {
    assert.throws(() => parsePayinCallback(charge({ currency: "USD" })), /Unsupported currency/);
  });

  it("a charge with no amount is refused — never fund on unknown money", () => {
    assert.throws(
      () => parsePayinCallback(charge({ amount: undefined })),
      /charge amount missing/,
    );
  });

  it("a charge we cannot correlate is refused", () => {
    // Neither carrier: no collection account AND no reference of ours.
    assert.throws(
      () => parsePayinCallback(charge({ authorization: {}, reference: undefined })),
      /no receiver account or reference/,
    );
  });

  it("a checkout charge with no receiver account still parses (reference correlates)", () => {
    // The one-time session account is never stored — the reference is
    // the only carrier, and it IS ours (= the transfer id).
    const cb = parsePayinCallback(charge({ authorization: {} }));
    assert.equal(cb.status, "SUCCESS");
    assert.equal(cb.reference, "PSK_abc123");
    assert.equal(cb.accountNumber, undefined);
  });

  it("non-charge events are refused by the parser (server acks them 200 earlier)", () => {
    assert.throws(
      () => parsePayinCallback({ event: "dedicatedaccount.assign.success", data: {} }),
      /Unsupported pay-in event/,
    );
  });

  it("the legacy {reference,status} shape still parses (mock rail unchanged)", () => {
    const cb = parsePayinCallback({ reference: "tr-9", status: "SUCCESS", amountNgn: 500 });
    assert.equal(cb.reference, "tr-9");
    assert.equal(cb.status, "SUCCESS");
    assert.equal(cb.amountNgn, 500);
    assert.equal(cb.accountNumber, undefined);
    assert.throws(() => parsePayinCallback({ status: "SUCCESS" }), /Malformed pay-in callback/);
    assert.throws(() => parsePayinCallback({ reference: "tr-9" }), /Malformed pay-in callback/);
  });
});

// ── Unit: webhook signature ──────────────────────────────────────────
describe("verifyPaystackSignature — fail closed on anything unverifiable", () => {
  const raw = JSON.stringify({ event: "charge.success", data: { reference: "x" } });
  const good = createHmac("sha512", SECRET).update(raw, "utf8").digest("hex");

  it("accepts the correct HMAC-SHA512 over the exact raw body", () => {
    assert.equal(verifyPaystackSignature(raw, good, SECRET), true);
  });

  it("rejects a tampered body, a wrong secret, and a missing header", () => {
    assert.equal(verifyPaystackSignature(raw + " ", good, SECRET), false, "body tampered");
    assert.equal(verifyPaystackSignature(raw, good, "sk_test_other"), false, "wrong secret");
    assert.equal(verifyPaystackSignature(raw, undefined, SECRET), false, "no header");
    assert.equal(verifyPaystackSignature(raw, "", SECRET), false, "empty header");
    assert.equal(verifyPaystackSignature(raw, [good], SECRET), false, "repeated header");
    assert.equal(verifyPaystackSignature(raw, good, ""), false, "no secret to check against");
  });
});

// ── Integration: signed webhooks against a mock Paystack rail ────────
/** Fresh SQLite file per spawned server — persisted state must not leak across runs. */
function freshDb(tag: string): string {
  const p = join(tmpdir(), `pesaroute-paystack-${tag}-${randomUUID().slice(0, 8)}.db`);
  rmSync(p, { force: true });
  return p;
}

const LEDGER = mkdtempSync(join(tmpdir(), "pesaroute-ledger-paystack-"));
after(() => rmSync(LEDGER, { recursive: true, force: true }));

async function waitUp(url: string, proc?: { exitCode: number | null }, tries = 50): Promise<void> {
  for (let i = 0; i < tries; i++) {
    // A stranger already on the port makes our spawn die with EADDRINUSE —
    // fail loudly instead of testing against whatever is answering.
    if (proc && proc.exitCode !== null) {
      throw new Error(`service exited early (code ${proc.exitCode}) before ${url} came up`);
    }
    try {
      const r = await fetch(url);
      if (r.status === 200) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`service did not start: ${url}`);
}

const API_CWD = () => new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

async function spawnApi(port: number, db: string, env: Record<string, string>) {
  const { spawn } = await import("node:child_process");
  const proc = spawn("node", ["src/server.ts"], {
    cwd: API_CWD(),
    env: { ...process.env, PORT: String(port), DATA_DB: db, LEDGER_DIR: LEDGER, PAY_TO_ADDRESS: "0xTestTreasury", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitUp(`http://localhost:${port}/health`, proc);
  return proc;
}

/** Create a pay-in transfer with NO X-Payment-Signature — the fiat IS the payment. */
async function payinCreate(base: string, extra: Record<string, unknown> = {}) {
  const r = await fetch(`${base}/v1/transfers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      amountUsdg: 200,
      recipient: "+254712345678",
      phoneAgeDays: 800,
      payIn: "NGN",
      ...extra,
    }),
  });
  const b = await r.json().catch(() => null);
  assert.equal(r.status, 202, `pay-in transfer must be created without x402 — ${JSON.stringify(b)}`);
  return { id: b.transfer_id as string, body: b };
}

async function getTransfer(base: string, id: string): Promise<any> {
  return (await fetch(`${base}/v1/transfers/${id}`)).json();
}

async function fund(base: string, id: string) {
  const r = await fetch(`${base}/v1/transfers/${id}/fund`, { method: "POST" });
  const b = await r.json().catch(() => null);
  assert.equal(r.status, 200, `fund failed: ${JSON.stringify(b)}`);
  return b.collection as {
    instrument: string;
    paymentUrl?: string;
    accountNumber?: string;
    bankName?: string;
    amountLocal: number;
    reference: string;
  };
}

/** Ask Paystack (via us) whether the checkout payment settled. */
async function payinCheck(base: string, id: string) {
  const r = await fetch(`${base}/v1/transfers/${id}/payin-check`, { method: "POST" });
  return { status: r.status, body: await r.json().catch(() => null) };
}

/** Flip a mock checkout session's status — the test-side "payer paid". */
async function simulatePayment(reference: string, over: Record<string, unknown> = {}) {
  const r = await fetch("http://127.0.0.1:3162/__simulate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reference, status: "success", ...over }),
  });
  assert.equal(r.status, 200, `simulate failed: ${await r.text()}`);
}

function chargePayload(
  event: "charge.success" | "charge.failed",
  accountNumber: string | null,
  amountKobo: number,
  ref: string,
) {
  return {
    event,
    data: {
      reference: ref,
      status: event === "charge.success" ? "success" : "failed",
      amount: amountKobo,
      currency: "NGN",
      ...(accountNumber ? { authorization: { receiver_bank_account_number: accountNumber } } : {}),
      gateway_response: event === "charge.success" ? "Successful" : "Insufficient funds",
    },
  };
}

async function postCallback(
  base: string,
  payload: unknown,
  opts: { sign?: boolean; secret?: string } = {},
) {
  const raw = JSON.stringify(payload);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.sign) {
    headers["x-paystack-signature"] = createHmac("sha512", opts.secret ?? SECRET)
      .update(raw, "utf8")
      .digest("hex");
  }
  return fetch(`${base}/api/payin/ngn/callback`, { method: "POST", headers, body: raw });
}

describe("api pay-in (Paystack) — only a verified charge funds", () => {
  const apiBase = "http://localhost:3163";
  const mockBase = "http://127.0.0.1:3162";
  const db = freshDb("3163");
  let apiProc: any;
  let mockProc: any;

  before(async () => {
    const { spawn } = await import("node:child_process");
    mockProc = spawn("node", ["src/mocks/paystack.ts", "3162"], {
      cwd: API_CWD(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitUp(`${mockBase}/__requests`, mockProc);
    apiProc = await spawnApi(3163, db, {
      PAYIN_NGN_API_KEY: PUBLIC,
      PAYIN_NGN_API_SECRET: SECRET,
      PAYIN_NGN_BASE_URL: mockBase,
      PAYIN_NGN_CALLBACK_URL: "https://example.test/paystack-cb",
    });
  });

  after(async () => {
    mockProc?.kill();
    await stopAndRemove(apiProc, db);
  });

  it("/fund opens a Paystack checkout session and stores the correlation", async () => {
    const { id } = await payinCreate(apiBase);
    const c = await fund(apiBase, id);
    assert.equal(c.instrument, "paystack_checkout");
    assert.match(c.paymentUrl ?? "", /^https:\/\/checkout\.paystack\.com\//);
    assert.equal(c.reference, id, "the reference is the transfer id");
    assert.ok(c.amountLocal >= 50, "collectible amount is whole NGN");
    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "AWAITING_FUNDS");
    assert.equal(t.payIn.paymentUrl, c.paymentUrl, "correlation stored on the transfer");
    assert.equal(t.payIn.accountNumber, undefined, "no virtual account is invented");

    const reqs = await (await fetch(`${mockBase}/__requests`)).json();
    const init = reqs.txRequests.at(-1);
    assert.equal(init.reference, id, "our reference rides along for correlation");
    assert.equal(init.email, `pr-${id}@pesaroute.app`, "one payer per transfer id");
    assert.equal(init.channel, "bank_transfer", "the collection channel we ask for");
    assert.equal(init.currency, "NGN");
    assert.equal(init.amount, c.amountLocal * 100, "amount in kobo");
  });

  it("unsigned charge.success → 401; the transfer stays AWAITING_FUNDS", async () => {
    const { id } = await payinCreate(apiBase);
    const c = await fund(apiBase, id);
    const r = await postCallback(
      apiBase,
      chargePayload("charge.success", null, c.amountLocal * 100, id),
    );
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error, "invalid_signature");
    assert.equal((await getTransfer(apiBase, id)).status, "AWAITING_FUNDS");
  });

  it("a forged signature (wrong secret) → 401; still AWAITING_FUNDS", async () => {
    const { id } = await payinCreate(apiBase);
    const c = await fund(apiBase, id);
    const r = await postCallback(
      apiBase,
      chargePayload("charge.success", null, c.amountLocal * 100, id),
      { sign: true, secret: "sk_test_not_the_secret" },
    );
    assert.equal(r.status, 401);
    assert.equal((await getTransfer(apiBase, id)).status, "AWAITING_FUNDS");
  });

  let fundedId = "";
  it("signed charge.success → funded, transfer flips to QUEUED", async () => {
    const { id } = await payinCreate(apiBase);
    const c = await fund(apiBase, id);
    // Checkout shape: no receiver account stored, OUR reference correlates.
    const r = await postCallback(
      apiBase,
      chargePayload("charge.success", null, c.amountLocal * 100, id),
      { sign: true },
    );
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.funded, true);
    assert.equal(b.status, "QUEUED");
    assert.equal((await getTransfer(apiBase, id)).status, "QUEUED");
    fundedId = id;
  });

  it("a charge naming the one-time session account still funds (reference fallback)", async () => {
    const { id } = await payinCreate(apiBase);
    const c = await fund(apiBase, id);
    // Real Paystack charges carry the session's account number — we never
    // stored it, so correlation must fall back to the reference.
    const r = await postCallback(
      apiBase,
      chargePayload("charge.success", "1260166058", c.amountLocal * 100, id),
      { sign: true },
    );
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.funded, true);
    assert.equal((await getTransfer(apiBase, id)).status, "QUEUED");
  });

  it("a replayed delivery is idempotent — still QUEUED, not double-processed", async () => {
    const t0 = await getTransfer(apiBase, fundedId);
    const r = await postCallback(
      apiBase,
      chargePayload("charge.success", null, t0.payWith.amountLocal * 100, fundedId),
      { sign: true },
    );
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.funded, true);
    assert.match(b.note, /already processed/);
    assert.equal((await getTransfer(apiBase, fundedId)).status, "QUEUED");
  });

  it("an amount mismatch (≥2 NGN off) never funds", async () => {
    const { id } = await payinCreate(apiBase);
    const c = await fund(apiBase, id);
    const r = await postCallback(
      apiBase,
      chargePayload("charge.success", null, (c.amountLocal + 2) * 100, id),
      { sign: true },
    );
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, "amount_mismatch");
    assert.equal((await getTransfer(apiBase, id)).status, "AWAITING_FUNDS");
  });

  it("signed charge.failed reports the reason and funds nothing", async () => {
    const { id } = await payinCreate(apiBase);
    const c = await fund(apiBase, id);
    const r = await postCallback(
      apiBase,
      chargePayload("charge.failed", null, c.amountLocal * 100, id),
      { sign: true },
    );
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.funded, false);
    assert.equal(b.note, "Insufficient funds");
    assert.equal((await getTransfer(apiBase, id)).status, "AWAITING_FUNDS");
  });

  it("dedicatedaccount.assign.success is acknowledged 200 but ignored", async () => {
    const { id } = await payinCreate(apiBase);
    await fund(apiBase, id);
    const r = await postCallback(
      apiBase,
      { event: "dedicatedaccount.assign.success", data: { account_number: "9700000001" } },
      { sign: true },
    );
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.ignored, true);
    assert.equal(b.event, "dedicatedaccount.assign.success");
    assert.equal((await getTransfer(apiBase, id)).status, "AWAITING_FUNDS");
  });

  it("a charge to a foreign account number → 404 (nothing to correlate)", async () => {
    const r = await postCallback(
      apiBase,
      chargePayload("charge.success", "9999999999", 100000, "PSK_foreign"),
      { sign: true },
    );
    assert.equal(r.status, 404);
    assert.equal((await r.json()).error, "unknown reference");
  });

  it("a charge with no receiver account is acknowledged 200 but ignored", async () => {
    const r = await postCallback(
      apiBase,
      chargePayload("charge.success", null, 100000, "PSK_not_ours"),
      { sign: true },
    );
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.ignored, true);
  });

  it("an unsigned LEGACY-shaped callback is refused too (no forgery via the old shape)", async () => {
    const { id } = await payinCreate(apiBase);
    const c = await fund(apiBase, id);
    const r = await postCallback(apiBase, {
      reference: id,
      status: "SUCCESS",
      amountNgn: c.amountLocal,
    });
    assert.equal(r.status, 401, "Paystack keys must refuse ANY unsigned payload");
    assert.equal((await getTransfer(apiBase, id)).status, "AWAITING_FUNDS");
  });

  it("the same legacy shape WITH a valid signature funds (the signature is the gate)", async () => {
    const { id } = await payinCreate(apiBase);
    const c = await fund(apiBase, id);
    const r = await postCallback(
      apiBase,
      { reference: id, status: "SUCCESS", amountNgn: c.amountLocal },
      { sign: true },
    );
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.funded, true);
    assert.equal((await getTransfer(apiBase, id)).status, "QUEUED");
  });

  // ── Polling — the webhook-free confirmation path ──────────────
  // POST /v1/transfers/:id/payin-check asks Paystack directly whether
  // OUR reference settled. Same contract as the webhook: accepted ≠
  // funded, amount must match, success only, idempotent once funded.
  it("payin-check with no session yet → not funded, nothing moves", async () => {
    const { id } = await payinCreate(apiBase);
    const r = await payinCheck(apiBase, id);
    assert.equal(r.status, 200);
    assert.equal(r.body.funded, false);
    assert.match(r.body.note, /no payment session/);
    assert.equal((await getTransfer(apiBase, id)).status, "AWAITING_FUNDS");
  });

  it("payin-check while the payer has not paid → pending, not funded", async () => {
    const { id } = await payinCreate(apiBase);
    await fund(apiBase, id);
    const r = await payinCheck(apiBase, id);
    assert.equal(r.status, 200);
    assert.equal(r.body.funded, false);
    assert.equal(r.body.providerStatus, "pending");
    assert.equal(r.body.note, "payment not confirmed yet");
    assert.equal((await getTransfer(apiBase, id)).status, "AWAITING_FUNDS");
  });

  let polledFundedId = "";
  it("payin-check after the payer settled → funded, transfer flips to QUEUED", async () => {
    const { id } = await payinCreate(apiBase);
    await fund(apiBase, id);
    await simulatePayment(id); // the test-side "payer sent the money"
    const r = await payinCheck(apiBase, id);
    assert.equal(r.status, 200);
    assert.equal(r.body.funded, true);
    assert.equal(r.body.status, "QUEUED");
    assert.equal(r.body.providerStatus, "success");
    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "QUEUED");
    assert.ok(t.payIn.fundedAt, "fundedAt stamped exactly once");
    assert.ok(t.payIn.settlementRef, "Paystack's transaction id recorded");
    polledFundedId = id;
  });

  it("a repeated payin-check never rewrites a funded transfer", async () => {
    const before = await getTransfer(apiBase, polledFundedId);
    const r = await payinCheck(apiBase, polledFundedId);
    assert.equal(r.status, 200);
    assert.equal(r.body.funded, true);
    assert.match(r.body.note, /already processed/);
    const after = await getTransfer(apiBase, polledFundedId);
    assert.equal(after.status, before.status);
    assert.equal(after.payIn.fundedAt, before.payIn.fundedAt, "fundedAt not restamped");
  });

  it("a settled payment with the wrong amount never funds (poll path)", async () => {
    const { id } = await payinCreate(apiBase);
    const c = await fund(apiBase, id);
    await simulatePayment(id, { amount: (c.amountLocal + 5) * 100 });
    const r = await payinCheck(apiBase, id);
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "amount_mismatch");
    assert.equal(r.body.expected, c.amountLocal);
    assert.equal((await getTransfer(apiBase, id)).status, "AWAITING_FUNDS");
  });

  it("a failed payment reports the reason and funds nothing (poll path)", async () => {
    const { id } = await payinCreate(apiBase);
    await fund(apiBase, id);
    await simulatePayment(id, { status: "failed" });
    const r = await payinCheck(apiBase, id);
    assert.equal(r.status, 200);
    assert.equal(r.body.funded, false);
    assert.equal(r.body.providerStatus, "failed");
    assert.match(r.body.note, /Declined/);
    assert.equal((await getTransfer(apiBase, id)).status, "AWAITING_FUNDS");
  });

  it("payin-check on a KES transfer → 409 (only NGN confirms this way)", async () => {
    const { id } = await payinCreate(apiBase, { payIn: "KES" });
    const r = await payinCheck(apiBase, id);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, "not_payin_transfer");
  });
});

// ── Integration: no keys at all — signed-looking traffic still refused ─
describe("api pay-in — unconfigured rail refuses Paystack-shaped callbacks", () => {
  const apiBase = "http://localhost:3164";
  const db = freshDb("3164");
  let apiProc: any;

  before(async () => {
    const env: Record<string, string | undefined> = { ...process.env };
    // guarantee no collection creds can leak in from the developer shell
    for (const k of ["PAYIN_NGN_API_KEY", "PAYIN_NGN_API_SECRET", "PAYIN_NGN_BASE_URL", "PAYIN_NGN_CALLBACK_URL"]) {
      delete env[k];
    }
    const { spawn } = await import("node:child_process");
    apiProc = spawn("node", ["src/server.ts"], {
      cwd: API_CWD(),
      env: {
        ...env,
        PORT: "3164",
        DATA_DB: db,
        LEDGER_DIR: LEDGER,
        PAY_TO_ADDRESS: "0xTestTreasury",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitUp(`${apiBase}/health`, apiProc);
  });

  after(async () => {
    await stopAndRemove(apiProc, db);
  });

  it("a Paystack event with no secret to verify it against → 503 fail-closed", async () => {
    const r = await postCallback(
      apiBase,
      chargePayload("charge.success", "9700000001", 33008300, "PSK_x"),
      { sign: true },
    );
    assert.equal(r.status, 503);
    const b = await r.json();
    assert.equal(b.failClosed, true);
    assert.match(b.reason, /not configured/);
  });

  it("the legacy shape with no keys behaves exactly as before (404, never funds)", async () => {
    const r = await postCallback(apiBase, { reference: "tr_nonexistent", status: "SUCCESS" });
    assert.equal(r.status, 404);
    assert.equal((await r.json()).error, "unknown reference");
  });

  it("payin-check with no keys → 503 fail-closed (never assumed paid)", async () => {
    const { id } = await payinCreate(apiBase);
    const r = await payinCheck(apiBase, id);
    assert.equal(r.status, 503);
    assert.equal(r.body.failClosed, true);
    assert.match(r.body.reason, /not configured/);
    assert.equal((await getTransfer(apiBase, id)).status, "AWAITING_FUNDS");
  });
});
