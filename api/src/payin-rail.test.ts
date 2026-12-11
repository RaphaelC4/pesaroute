/**
 * Pay-in integration tests — real HTTP against spawned processes.
 *
 * Two APIs + two mock rails, mirroring the naira/airtime suites:
 *   3146  mock pay-in rail (NGN virtual accounts)
 *   3147  API with NO PAYIN_NGN_* / DARAJA_* creds → /fund must refuse (503 fail-closed)
 *   3148  API + mock pay-in (3146) + mock Daraja (3149)
 *          → full create → fund → callback → QUEUED/REVIEW → payout → PAID
 *   3149  mock Daraja (STK push pay-in + B2C payout)
 *
 * Ports 3146-3149 are exclusive to this file (3140-3145 are naira's and
 * airtime's, 3123-3131 are taken by the other suites, which run in
 * parallel processes under `node --test`). The live NG→KE demo path is
 * untouched: everything here runs on its own temp SQLite + temp ledger.
 *
 * The pay-in contract under test: no x402 on creation (the fiat IS the
 * payment, fee embedded in the conversion), accepted ≠ funded (only a
 * rail callback leaves AWAITING_FUNDS), amount mismatches never fund,
 * and the level-B REVIEW gate survives funding.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { stopAndRemove } from "./testutil.ts";

/** Fresh SQLite file per spawned server — persisted state must not leak across runs. */
function freshDb(tag: string): string {
  const p = join(tmpdir(), `pesaroute-${tag}-${randomUUID().slice(0, 8)}.db`);
  rmSync(p, { force: true });
  return p;
}

/** One ledger dir per test FILE (single-writer per process — see ledger.ts). */
const LEDGER = mkdtempSync(join(tmpdir(), "pesaroute-ledger-payin-"));
after(() => rmSync(LEDGER, { recursive: true, force: true }));

async function waitUp(url: string, tries = 50): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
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
  await waitUp(`http://localhost:${port}/health`);
  return proc;
}

/**
 * Create a pay-in transfer with NO X-Payment-Signature header — the
 * whole point: the fiat collection replaces the x402 payment.
 */
async function payinCreate(
  base: string,
  recipient: string,
  extra: Record<string, unknown> = {},
): Promise<{ id: string; body: any }> {
  const r = await fetch(`${base}/v1/transfers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ amountUsdg: 200, recipient, payIn: "NGN", ...extra }),
  });
  const b = await r.json().catch(() => null);
  assert.equal(r.status, 202, `pay-in transfer must be created without x402 — ${JSON.stringify(b)}`);
  return { id: b.transfer_id as string, body: b };
}

async function getTransfer(base: string, id: string): Promise<any> {
  return (await fetch(`${base}/v1/transfers/${id}`)).json();
}

const NGN_PAYWITH = 330_082.5; // (200 USDG + 0.05 fee) × 1650, 2-dp rounded at creation
const NGN_EXPECTED = 330_083; // Math.round(payWith) — what the rail collects & webhooks must match
const KES_PAYWITH = 25_886.47; // (200 + 0.05) × 129.4, 2-dp rounded
const KES_EXPECTED = 25_886; // Math.round(payWith) — STK push collects whole KES

// ── Unconfigured rails: refuse, never improvise ─────────────────────
describe("api pay-in — unconfigured rails refuse (fail closed)", () => {
  const apiBase = "http://localhost:3147";
  const db = freshDb("3147");
  let apiProc: any;

  before(async () => {
    const env: Record<string, string | undefined> = { ...process.env };
    // guarantee no collection creds can leak in from the developer shell
    for (const k of [
      "PAYIN_NGN_API_KEY",
      "PAYIN_NGN_API_SECRET",
      "PAYIN_NGN_BASE_URL",
      "PAYIN_NGN_CALLBACK_URL",
      "DARAJA_CONSUMER_KEY",
      "DARAJA_CONSUMER_SECRET",
      "DARAJA_SHORTCODE",
      "DARAJA_PARTY_A",
      "DARAJA_INITIATOR_NAME",
      "DARAJA_SECURITY_CREDENTIAL",
      "DARAJA_BASE_URL",
      "DARAJA_STK_PASSKEY",
      "DARAJA_STK_CALLBACK_URL",
      "SENDER_MSISDN",
    ]) {
      delete env[k];
    }
    const { spawn } = await import("node:child_process");
    apiProc = spawn(
      "node",
      ["src/server.ts"],
      {
        cwd: API_CWD(),
        env: {
          ...env,
          PORT: "3147",
          DATA_DB: db,
          LEDGER_DIR: LEDGER,
          PAY_TO_ADDRESS: "0xTestTreasury",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    await waitUp(`${apiBase}/health`);
  });

  after(async () => {
    await stopAndRemove(apiProc, db);
  });

  it("pay-in creation skips x402: no payment header → 202 AWAITING_FUNDS", async () => {
    const { id, body } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800 });
    assert.equal(body.status, "AWAITING_FUNDS");
    assert.equal(body.payIn.nextStatus, "QUEUED");
    assert.equal(body.payIn.feeUsdg, 0.05);
    assert.equal(body.payment.verified, "pay-in");
    assert.match(body.payment.charged, /embedded in the NGN conversion/);
    assert.equal(body.fund, `POST /v1/transfers/${id}/fund`);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "AWAITING_FUNDS");
    assert.equal(t.payIn.instrument, undefined, "no collection instrument may be invented");
  });

  it("the fee rides inside the conversion: (amount + 0.05) × rate, modelled false", async () => {
    const { body } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800 });
    assert.equal(body.payWith.currency, "NGN");
    assert.equal(body.payWith.amountLocal, NGN_PAYWITH); // 200.05 × 1650
    assert.equal(body.payWith.rate, 1650);
    assert.equal(body.payWith.modelled, false, "pay-in is REAL collection, not modelled");
    assert.match(body.payWith.note, /fee embedded/);
  });

  it("USDG transfers still pay x402 — the gate stays shut for everyone else", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "+254712345678", phoneAgeDays: 800 }),
    });
    assert.equal(r.status, 402, "no header and no payIn → x402 still demands payment");
    assert.match((await r.json()).x402.error, /Payment required/);
  });

  it("payWith and payIn are mutually exclusive", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "+254712345678", phoneAgeDays: 800, payWith: "KES", payIn: "NGN" }),
    });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /mutually exclusive/);
  });

  it("payIn must be NGN or KES", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "+254712345678", phoneAgeDays: 800, payIn: "USD" }),
    });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /payIn must be/);
  });

  it("NGN /fund without PAYIN_NGN_* → 503 fail-closed, no trail invented", async () => {
    const { id } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800 });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/fund`, { method: "POST" });
    assert.equal(r.status, 503);
    const b = await r.json();
    assert.equal(b.failClosed, true);
    assert.match(b.reason, /PAYIN_NGN/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "AWAITING_FUNDS", "nothing may move without the rail");
    assert.equal(t.payIn.instrument, undefined, "no collection trail may be invented");
    assert.equal(t.payIn.fundedAt, undefined);
  });

  it("KES /fund without DARAJA_* → 503 fail-closed", async () => {
    const { id } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800, payIn: "KES" });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/fund`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msisdn: "+254708374149" }),
    });
    assert.equal(r.status, 503);
    const b = await r.json();
    assert.equal(b.failClosed, true);
    assert.match(b.reason, /DARAJA/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "AWAITING_FUNDS");
    assert.equal(t.payIn.instrument, undefined);
  });

  it("/fund on a USDG transfer → 409 not_payin_transfer", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": `nonce-${randomUUID()}` },
      body: JSON.stringify({ amountUsdg: 200, recipient: "+254712345678", phoneAgeDays: 800 }),
    });
    assert.equal(r.status, 202);
    const id = (await r.json()).transfer_id;
    const fund = await fetch(`${apiBase}/v1/transfers/${id}/fund`, { method: "POST" });
    assert.equal(fund.status, 409);
    assert.equal((await fund.json()).error, "not_payin_transfer");
  });

  it("payout before funding → 409 awaiting_funds", async () => {
    const { id } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800 });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "awaiting_funds");
  });
});

// ── Mock rails: fund → callback → payout lifecycle ──────────────────
describe("api pay-in (mock rails) — virtual account + STK push lifecycle", () => {
  const apiBase = "http://localhost:3148";
  const PAYIN_BASE = "http://127.0.0.1:3146";
  const DARAJA_BASE = "http://127.0.0.1:3149";
  const db = freshDb("3148");
  let apiProc: any;
  let payinProc: any;
  let darajaProc: any;

  before(async () => {
    const { spawn } = await import("node:child_process");
    payinProc = spawn("node", ["src/mocks/payin.ts", "3146"], {
      cwd: API_CWD(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitUp(`${PAYIN_BASE}/v1/virtual-accounts`);

    darajaProc = spawn("node", ["src/mocks/daraja.ts", "3149"], {
      cwd: API_CWD(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitUp(`${DARAJA_BASE}/oauth/v1/generate`);

    apiProc = await spawnApi(3148, db, {
      PAYIN_NGN_API_KEY: "mock-key",
      PAYIN_NGN_API_SECRET: "mock-secret",
      PAYIN_NGN_BASE_URL: PAYIN_BASE,
      PAYIN_NGN_CALLBACK_URL: "https://example.test/payin-cb",
      DARAJA_CONSUMER_KEY: "mock-ck",
      DARAJA_CONSUMER_SECRET: "mock-cs",
      DARAJA_SHORTCODE: "174379",
      DARAJA_PARTY_A: "174379",
      DARAJA_INITIATOR_NAME: "testapi",
      DARAJA_SECURITY_CREDENTIAL: "mock-cred",
      DARAJA_BASE_URL: DARAJA_BASE,
      DARAJA_STK_PASSKEY: "mock-passkey",
      DARAJA_STK_CALLBACK_URL: "https://example.test/stk-cb",
    });
  });

  after(async () => {
    payinProc?.kill();
    darajaProc?.kill();
    await stopAndRemove(apiProc, db);
  });

  // ── NGN leg: virtual account → webhook ────────────────────────────
  it("create payIn NGN → AWAITING_FUNDS with a queued verdict underneath", async () => {
    const { id, body } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800 });
    assert.equal(body.status, "AWAITING_FUNDS");
    assert.equal(body.payIn.nextStatus, "QUEUED");
    assert.equal(body.payWith.amountLocal, NGN_PAYWITH);
    assert.equal(body.payWith.modelled, false);
    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "AWAITING_FUNDS");
  });

  it("NGN /fund → virtual account; the rail received the exact NGN amount", async () => {
    const { id } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800 });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/fund`, { method: "POST" });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.collection.instrument, "virtual_account");
    assert.equal(b.collection.currency, "NGN");
    assert.equal(b.collection.amountLocal, NGN_EXPECTED);
    assert.match(b.collection.accountNumber, /^\d{10}$/);
    assert.match(b.collection.bankName, /Bank/);
    assert.equal(b.collection.reference, id, "the reference is the transfer id");
    assert.match(b.note, /payin\/ngn\/callback/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "AWAITING_FUNDS", "account details ≠ funded");
    assert.equal(t.payIn.instrument, "virtual_account");
    assert.ok(t.payIn.initiatedAt > 0);

    // the mock rail saw the exact collectible amount + our correlation id
    const seen = await (await fetch(`${PAYIN_BASE}/__requests`)).json();
    const last = seen.accountRequests[seen.accountRequests.length - 1];
    assert.equal(last.reference, id, "the rail must be able to correlate the credit");
    assert.equal(last.amountNgn, NGN_EXPECTED, "fee included — rail collects the full NGN");
    assert.equal(last.callbackUrl, "https://example.test/payin-cb");

    const again = await fetch(`${apiBase}/v1/transfers/${id}/fund`, { method: "POST" });
    assert.equal(again.status, 200, "re-initiating while awaiting is allowed (STK/account refresh)");
  });

  it("wrong-amount webhook → 400 amount_mismatch, never funds", async () => {
    const { id } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800 });
    await fetch(`${apiBase}/v1/transfers/${id}/fund`, { method: "POST" });
    const r = await fetch(`${apiBase}/api/payin/ngn/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reference: id, status: "SUCCESS", amountNgn: 999 }),
    });
    assert.equal(r.status, 400);
    const b = await r.json();
    assert.equal(b.error, "amount_mismatch");
    assert.equal(b.expected, NGN_EXPECTED);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "AWAITING_FUNDS", "a mismatched credit must never fund");
    assert.equal(t.payIn.fundedAt, undefined);
  });

  it("SUCCESS webhook → QUEUED with fundedAt; a replay is idempotent", async () => {
    const { id } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800 });
    await fetch(`${apiBase}/v1/transfers/${id}/fund`, { method: "POST" });
    const body = JSON.stringify({
      reference: id,
      status: "SUCCESS",
      amountNgn: NGN_EXPECTED,
      transactionRef: "PSP-MOCK-1",
    });
    const post = () =>
      fetch(`${apiBase}/api/payin/ngn/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });

    const cb1 = await post();
    assert.equal(cb1.status, 200);
    const b1 = await cb1.json();
    assert.equal(b1.funded, true);
    assert.equal(b1.status, "QUEUED", "the stored verdict is applied on funding");

    const cb2 = await post();
    assert.equal((await cb2.json()).note, "already processed", "replay must not rewrite state");

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "QUEUED");
    assert.ok(t.payIn.fundedAt > 0);
    assert.equal(t.payIn.settlementRef, "PSP-MOCK-1");
  });

  it("funded transfers refuse /fund — only AWAITING_FUNDS collects", async () => {
    const { id } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800 });
    await fetch(`${apiBase}/v1/transfers/${id}/fund`, { method: "POST" });
    await fetch(`${apiBase}/api/payin/ngn/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reference: id, status: "SUCCESS", amountNgn: NGN_EXPECTED }),
    });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/fund`, { method: "POST" });
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /QUEUED/);
  });

  it("full e2e: funded → payout → ResultURL callback → PAID", async () => {
    const { id } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800 });
    await fetch(`${apiBase}/v1/transfers/${id}/fund`, { method: "POST" });
    await fetch(`${apiBase}/api/payin/ngn/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reference: id, status: "SUCCESS", amountNgn: NGN_EXPECTED }),
    });

    const payout = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(payout.status, 200, "once funded, the existing payout machinery opens");
    const pb = await payout.json();
    assert.equal(pb.status, "PAYOUT_SUBMITTED");
    assert.match(pb.mpesa.conversationId, /^AG-MOCK-/);

    const cb = await fetch(`${apiBase}/api/daraja/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        Result: {
          ResultType: 0,
          ResultCode: 0,
          ResultDesc: "The service request is processed successfully.",
          ConversationID: pb.mpesa.conversationId,
          TransactionID: "LK0000001",
        },
      }),
    });
    assert.equal(cb.status, 200);
    assert.equal((await cb.json()).status, "PAID");

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAID");
    assert.ok(t.payIn.fundedAt > 0, "the pay-in trail survives to the end");
  });

  it("FAILED webhook → stays AWAITING_FUNDS, nothing moves", async () => {
    const { id } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800 });
    await fetch(`${apiBase}/v1/transfers/${id}/fund`, { method: "POST" });
    const r = await fetch(`${apiBase}/api/payin/ngn/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reference: id, status: "FAILED", failureReason: "payer's account frozen" }),
    });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.funded, false);
    assert.match(b.note, /frozen/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "AWAITING_FUNDS");
    assert.equal(t.payIn.fundedAt, undefined);
  });

  it("webhook for unknown reference → 404; malformed → 400", async () => {
    const unknown = await fetch(`${apiBase}/api/payin/ngn/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reference: "00000000-0000-0000-0000-000000000000", status: "SUCCESS" }),
    });
    assert.equal(unknown.status, 404);

    const post = (payload: unknown) =>
      fetch(`${apiBase}/api/payin/ngn/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    assert.equal((await post({ hello: "world" })).status, 400);
    assert.equal((await post({ reference: "x", status: "OK" })).status, 400);
    assert.equal((await post({ reference: 42, status: "SUCCESS" })).status, 400);
  });

  // ── KES leg: STK push → handset callback ──────────────────────────
  it("KES /fund without a sender msisdn → 400 sender_msisdn_required", async () => {
    const { id } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800, payIn: "KES" });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/fund`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, "sender_msisdn_required");
  });

  it("KES /fund → STK push accepted; the mock enforces the portal password rule", async () => {
    const { id, body } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800, payIn: "KES" });
    assert.equal(body.payWith.amountLocal, KES_PAYWITH); // 200.05 × 129.4

    const r = await fetch(`${apiBase}/v1/transfers/${id}/fund`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msisdn: "+254708374149" }),
    });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.collection.instrument, "stk_push");
    assert.equal(b.collection.currency, "KES");
    assert.equal(b.collection.amountLocal, KES_EXPECTED); // round(25,886.47)
    assert.equal(b.collection.msisdn, "254708374149");
    assert.match(b.collection.mpesaRequestId, /^ws_CO_STK_/);
    assert.match(b.note, /stk\/callback/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "AWAITING_FUNDS", "push accepted ≠ funded");
    assert.equal(t.payIn.instrument, "stk_push");
    assert.equal(t.payIn.mpesaRequestId, b.collection.mpesaRequestId);

    // the mock only accepts password = base64(shortcode + passkey + timestamp)
    const seen = await (await fetch(`${DARAJA_BASE}/__requests`)).json();
    const last = seen.stkRequests[seen.stkRequests.length - 1];
    assert.equal(last.BusinessShortCode, "174379");
    assert.equal(last.Amount, KES_EXPECTED, "fee included — rail collects the full KES");
    assert.equal(last.PhoneNumber, "254708374149");
    assert.equal(last.PartyB, "174379");
    const decoded = Buffer.from(String(last.Password), "base64").toString("utf8");
    assert.ok(decoded.startsWith("174379"), "password starts with the shortcode");
    assert.ok(decoded.endsWith(String(last.Timestamp)), "password ends with the timestamp");
    assert.equal(last.CallBackURL, "https://example.test/stk-cb", "Daraja must know where to post");
  });

  it("STK callback ResultCode 0 → QUEUED, settlementRef = M-PESA receipt", async () => {
    const { id } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800, payIn: "KES" });
    const fund = await (
      await fetch(`${apiBase}/v1/transfers/${id}/fund`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msisdn: "0708374149" }),
      })
    ).json();

    const r = await fetch(`${apiBase}/api/stk/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        Body: {
          stkCallback: {
            MerchantRequestID: "MCK-STK-1",
            CheckoutRequestID: fund.collection.mpesaRequestId,
            ResultCode: 0,
            ResultDesc: "The service request is processed successfully.",
            CallbackMetadata: {
              Item: [
                { Name: "Amount", Value: KES_EXPECTED },
                { Name: "MpesaReceiptNumber", Value: "NLJ7RT61SV" },
                { Name: "PhoneNumber", Value: 254708374149 },
              ],
            },
          },
        },
      }),
    });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.funded, true);
    assert.equal(b.status, "QUEUED");

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "QUEUED");
    assert.equal(t.payIn.settlementRef, "NLJ7RT61SV");
    assert.ok(t.payIn.fundedAt > 0);
  });

  it("STK callback ResultCode ≠ 0 → stays AWAITING_FUNDS", async () => {
    const { id } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800, payIn: "KES" });
    const fund = await (
      await fetch(`${apiBase}/v1/transfers/${id}/fund`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msisdn: "254708374149" }),
      })
    ).json();
    const r = await fetch(`${apiBase}/api/stk/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        Body: {
          stkCallback: {
            MerchantRequestID: "MCK-STK-2",
            CheckoutRequestID: fund.collection.mpesaRequestId,
            ResultCode: 1032,
            ResultDesc: "Request cancelled by user",
          },
        },
      }),
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).funded, false);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "AWAITING_FUNDS", "a declined push must never fund");
    assert.equal(t.payIn.fundedAt, undefined);
  });

  it("STK callback with the wrong amount → 400 amount_mismatch", async () => {
    const { id } = await payinCreate(apiBase, "+254712345678", { phoneAgeDays: 800, payIn: "KES" });
    const fund = await (
      await fetch(`${apiBase}/v1/transfers/${id}/fund`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msisdn: "254708374149" }),
      })
    ).json();
    const r = await fetch(`${apiBase}/api/stk/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        Body: {
          stkCallback: {
            MerchantRequestID: "MCK-STK-3",
            CheckoutRequestID: fund.collection.mpesaRequestId,
            ResultCode: 0,
            ResultDesc: "ok",
            CallbackMetadata: {
              Item: [
                { Name: "Amount", Value: 1 },
                { Name: "MpesaReceiptNumber", Value: "NLJBADAMT" },
              ],
            },
          },
        },
      }),
    });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, "amount_mismatch");

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "AWAITING_FUNDS", "a mismatched debit must never fund");
  });

  it("STK callback for unknown checkout → 404; malformed → 400", async () => {
    const unknown = await fetch(`${apiBase}/api/stk/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        Body: { stkCallback: { CheckoutRequestID: "ws_CO_UNKNOWN", ResultCode: 0, ResultDesc: "x" } },
      }),
    });
    assert.equal(unknown.status, 404);

    const post = (payload: unknown) =>
      fetch(`${apiBase}/api/stk/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    assert.equal((await post({ hello: "world" })).status, 400);
    assert.equal(
      (await post({ Body: { stkCallback: { CheckoutRequestID: "x", ResultCode: "zero" } } })).status,
      400,
    );
  });

  // ── Level-B: REVIEW survives funding ──────────────────────────────
  it("velocity 6 → funded lands in REVIEW; payout locked until one human signature", async () => {
    const { id, body } = await payinCreate(apiBase, "+254712345678", {
      phoneAgeDays: 800,
      velocity24h: 6,
    });
    assert.equal(body.status, "AWAITING_FUNDS");
    assert.equal(body.payIn.nextStatus, "REVIEW", "the verdict is remembered, not dropped");

    await fetch(`${apiBase}/v1/transfers/${id}/fund`, { method: "POST" });
    const cb = await fetch(`${apiBase}/api/payin/ngn/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reference: id, status: "SUCCESS", amountNgn: NGN_EXPECTED }),
    });
    assert.equal((await cb.json()).status, "REVIEW", "funding applies the stored verdict");

    const refused = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).error, "manual_review_required");

    const approved = await fetch(`${apiBase}/v1/transfers/${id}/approve`, {
      method: "POST",
      headers: { "X-Approver": "human@pesaroute" },
    });
    assert.equal(approved.status, 200);

    const paid = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(paid.status, 200, "after one human signature the rail opens");
    assert.match((await paid.json()).mpesa.conversationId, /^AG-MOCK-/);
  });
});
