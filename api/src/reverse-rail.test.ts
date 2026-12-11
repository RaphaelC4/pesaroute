/**
 * Reverse corridor (KES → NGN) integration tests — real HTTP against
 * spawned processes. The forward pipeline flipped: the sender pays
 * Shilling (M-PESA STK pay-in), the recipient gets Naira (NairaLine
 * off-ramp), USDG pivots in the middle either way.
 *
 *   3150  mock Daraja (STK push — the inbound KES collection leg)
 *   3151  mock NairaLine (the outbound NGN payout leg)
 *   3152  API wired to both mocks
 *
 * Ports 3150-3152 are exclusive to this file (3140-3149 belong to the
 * naira / airtime / pay-in suites, 3123-3131 to the core suites, which
 * run in parallel processes under `node --test`). Additive only: the
 * live NG→KE demo path is untouched — own temp SQLite + temp ledger.
 *
 * What this file proves beyond the legs' own suites: the CORRIDOR itself
 * — validation before payment, the recipient matrix (no plain phones on
 * either side), KES collection + NGN payout composed on one transfer,
 * and the reverse labels/rates end to end.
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
const LEDGER = mkdtempSync(join(tmpdir(), "pesaroute-ledger-reverse-"));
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

async function getTransfer(base: string, id: string): Promise<any> {
  return (await fetch(`${base}/v1/transfers/${id}`)).json();
}

/** SENDER-side KES rate: (200 USDG + 0.05 fee) × 129.4, 2-dp at creation. */
const KES_PAYWITH = 25_886.47;
const KES_EXPECTED = 25_886; // Math.round(payWith) — what the STK push collects

describe("api reverse corridor KES_NGN — validation, KES pay-in, NGN payout", () => {
  const apiBase = "http://localhost:3152";
  const DARAJA_MOCK = "http://127.0.0.1:3150";
  const NAIRA_MOCK = "http://127.0.0.1:3151";
  const db = freshDb("3152");
  let apiProc: any;
  let darajaProc: any;
  let nairaProc: any;

  before(async () => {
    const { spawn } = await import("node:child_process");
    darajaProc = spawn("node", ["src/mocks/daraja.ts", "3150"], {
      cwd: API_CWD(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitUp(`${DARAJA_MOCK}/oauth/v1/generate`);

    nairaProc = spawn("node", ["src/mocks/nairaline.ts", "3151"], {
      cwd: API_CWD(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitUp(`${NAIRA_MOCK}/v1/payouts`);

    apiProc = await spawnApi(3152, db, {
      DARAJA_CONSUMER_KEY: "mock-ck",
      DARAJA_CONSUMER_SECRET: "mock-cs",
      DARAJA_SHORTCODE: "174379",
      DARAJA_PARTY_A: "174379",
      DARAJA_INITIATOR_NAME: "testapi",
      DARAJA_SECURITY_CREDENTIAL: "mock-cred",
      DARAJA_BASE_URL: DARAJA_MOCK,
      DARAJA_STK_PASSKEY: "mock-passkey",
      DARAJA_STK_CALLBACK_URL: "https://example.test/stk-cb",
      NAIRALINE_API_KEY: "mock-key",
      NAIRALINE_API_SECRET: "mock-secret",
      NAIRALINE_PAYOUT_ACCOUNT: "0123456789",
      NAIRALINE_BASE_URL: NAIRA_MOCK,
      NAIRALINE_CALLBACK_URL: "https://example.test/naira-cb",
    });
  });

  after(async () => {
    darajaProc?.kill();
    nairaProc?.kill();
    await stopAndRemove(apiProc, db);
  });

  // ── Corridor validation — before any payment ──────────────────────
  it("quote corridor=KES_NGN → 200 with the naira exit priced in NGN", async () => {
    const r = await fetch(`${apiBase}/v1/quote?corridor=KES_NGN&amount=200&payout=naira`);
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.corridor, "KES_NGN");
    assert.equal(b.payout, "naira");
    for (const route of b.routes) {
      assert.ok(route.label.includes("Naira bank payout"), `${route.id} label`);
      assert.ok(route.amountOutMinor > 100_000, `${route.id} must pay NGN, not KES`);
    }
    assert.equal(b.evidence.fx.usdgToKes, 129.4, "sender's KES leg stated");
    assert.equal(b.evidence.fx.usdgToNgn, 1650, "recipient's NGN leg stated");
  });

  it("unknown corridor refused at quote AND create — never NaN maths", async () => {
    const q = await fetch(`${apiBase}/v1/quote?corridor=USD_KES&amount=200`);
    assert.equal(q.status, 400);
    assert.match((await q.json()).error, /unknown corridor/);

    // a valid payment header rides along — validation must still win
    const c = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": `nonce-${randomUUID()}` },
      body: JSON.stringify({ amountUsdg: 200, recipient: "ng:0123456789:033", corridor: "USD_KES" }),
    });
    assert.equal(c.status, 400);
    assert.match((await c.json()).error, /unknown corridor/);
  });

  it("KE phone refused in the reverse corridor — wrong country, mirror of BREAK_IT", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": `nonce-${randomUUID()}` },
      body: JSON.stringify({ amountUsdg: 200, recipient: "+254712345678", corridor: "KES_NGN" }),
    });
    assert.equal(r.status, 400);
    const b = await r.json();
    assert.equal(b.error, "invalid_recipient");
    assert.match(b.hint, /KES→NGN corridor pays out in Nigeria/);
  });

  it("NG phone refused too — no phone payout rail on the NG side", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": `nonce-${randomUUID()}` },
      body: JSON.stringify({ amountUsdg: 200, recipient: "+2348031234567", corridor: "KES_NGN" }),
    });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, "invalid_recipient");
  });

  it("no payment + no payIn → 402 even in the reverse corridor", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "ng:0123456789:033", corridor: "KES_NGN" }),
    });
    assert.equal(r.status, 402, "the x402 gate is corridor-agnostic");
  });

  // ── USDG-funded reverse — the plain corridor works too ────────────
  it("USDG-funded reverse → 202 QUEUED with the NGN leg recorded", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": `nonce-${randomUUID()}` },
      body: JSON.stringify({ amountUsdg: 200, recipient: "ng:0123456789:033", corridor: "KES_NGN" }),
    });
    assert.equal(r.status, 202);
    const b = await r.json();
    assert.equal(b.corridor, "KES_NGN");
    assert.equal(b.status, "QUEUED");
    assert.equal(b.recipientType, "naira");
    assert.ok(b.amountOutNgn > 100_000, "recipient gets NGN");
    assert.equal(b.amountOutKes, undefined, "no KES field on a reverse naira exit");
    assert.equal(b.payIn, undefined, "USDG funding needs no collection leg");

    const t = await getTransfer(apiBase, b.transfer_id);
    assert.equal(t.corridor, "KES_NGN");
    assert.equal(t.amountOutNgn, b.route.amountOutMinor);
  });

  // ── The headline: sender pays Shilling, recipient gets Naira ──────
  it("payIn KES → 202 AWAITING_FUNDS, fee embedded at the KES rate", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "ng:0123456789:033", corridor: "KES_NGN", payIn: "KES" }),
    });
    assert.equal(r.status, 202, "pay-in skips x402 — the fiat IS the payment");
    const b = await r.json();
    assert.equal(b.status, "AWAITING_FUNDS");
    assert.equal(b.corridor, "KES_NGN");
    assert.equal(b.payIn.nextStatus, "QUEUED");
    assert.equal(b.payIn.feeUsdg, 0.05);
    assert.equal(b.payWith.currency, "KES");
    assert.equal(b.payWith.amountLocal, KES_PAYWITH); // 200.05 × 129.4
    assert.equal(b.payWith.modelled, false, "real collection, not modelled");
    assert.ok(b.amountOutNgn > 100_000, "the NGN exit is priced underneath");
  });

  it("fund → STK push accepted; the rail collects the full KES incl. fee", async () => {
    const created = await (
      await fetch(`${apiBase}/v1/transfers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountUsdg: 200, recipient: "ng:0123456789:033", corridor: "KES_NGN", payIn: "KES" }),
      })
    ).json();
    const r = await fetch(`${apiBase}/v1/transfers/${created.transfer_id}/fund`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msisdn: "+254708374149" }),
    });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.collection.instrument, "stk_push");
    assert.equal(b.collection.currency, "KES");
    assert.equal(b.collection.amountLocal, KES_EXPECTED);
    assert.match(b.collection.mpesaRequestId, /^ws_CO_STK_/);

    const t = await getTransfer(apiBase, created.transfer_id);
    assert.equal(t.status, "AWAITING_FUNDS", "push accepted ≠ funded");
    assert.equal(t.payIn.instrument, "stk_push");

    const seen = await (await fetch(`${DARAJA_MOCK}/__requests`)).json();
    const last = seen.stkRequests[seen.stkRequests.length - 1];
    assert.equal(last.Amount, KES_EXPECTED, "fee included in the collection");
  });

  it("STK callback ResultCode 0 → QUEUED — the verdict memory survives", async () => {
    const created = await (
      await fetch(`${apiBase}/v1/transfers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountUsdg: 200, recipient: "ng:0123456789:033", corridor: "KES_NGN", payIn: "KES" }),
      })
    ).json();
    const fund = await (
      await fetch(`${apiBase}/v1/transfers/${created.transfer_id}/fund`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msisdn: "0708374149" }),
      })
    ).json();

    const cb = await fetch(`${apiBase}/api/stk/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        Body: {
          stkCallback: {
            MerchantRequestID: "MCK-REV-1",
            CheckoutRequestID: fund.collection.mpesaRequestId,
            ResultCode: 0,
            ResultDesc: "The service request is processed successfully.",
            CallbackMetadata: {
              Item: [
                { Name: "Amount", Value: KES_EXPECTED },
                { Name: "MpesaReceiptNumber", Value: "REV7RT61SV" },
                { Name: "PhoneNumber", Value: 254708374149 },
              ],
            },
          },
        },
      }),
    });
    assert.equal(cb.status, 200);
    const b = await cb.json();
    assert.equal(b.funded, true);
    assert.equal(b.status, "QUEUED");

    const t = await getTransfer(apiBase, created.transfer_id);
    assert.equal(t.status, "QUEUED");
    assert.equal(t.payIn.settlementRef, "REV7RT61SV");
    assert.ok(t.amountOutNgn > 100_000, "the NGN payout amount survives funding");
  });

  it("payout → NairaLine PAYOUT_SUBMITTED (accepted ≠ paid)", async () => {
    const id = await fundAndQueue();
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.status, "PAYOUT_SUBMITTED");
    assert.match(b.naira.traceId, /^NLR-MOCK-\d+$/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAYOUT_SUBMITTED");
    assert.equal(t.naira.traceId, b.naira.traceId);
    assert.equal(t.mpesa, undefined, "the reverse corridor never touches M-PESA payout");
  });

  it("NairaLine callback → PAID with the NGN amount — corridor complete", async () => {
    const id = await fundAndQueue();
    const before = await getTransfer(apiBase, id);
    const sub = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    const traceId = (await sub.json()).naira.traceId;

    const cb = await fetch(`${apiBase}/api/nairaline/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        traceId,
        status: "PAID",
        reference: `PesaRoute ${id.slice(0, 8)}`,
        amountNgn: before.amountOutNgn,
      }),
    });
    assert.equal(cb.status, 200);
    assert.equal((await cb.json()).status, "PAID");

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAID");
    assert.ok(t.payIn.settlementRef, "the KES collection trail survives to the end");
    assert.ok(t.naira.transactionId || t.naira.resultDesc, "the NGN delivery trail is recorded");
  });

  /** Full inbound leg: payIn KES → STK → callback → QUEUED. */
  async function fundAndQueue(): Promise<string> {
    const created = await (
      await fetch(`${apiBase}/v1/transfers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountUsdg: 200, recipient: "ng:0123456789:033", corridor: "KES_NGN", payIn: "KES" }),
      })
    ).json();
    const fund = await (
      await fetch(`${apiBase}/v1/transfers/${created.transfer_id}/fund`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msisdn: "+254708374149" }),
      })
    ).json();
    const cb = await fetch(`${apiBase}/api/stk/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        Body: {
          stkCallback: {
            MerchantRequestID: "MCK-REV-Q",
            CheckoutRequestID: fund.collection.mpesaRequestId,
            ResultCode: 0,
            ResultDesc: "The service request is processed successfully.",
            CallbackMetadata: {
              Item: [
                { Name: "Amount", Value: KES_EXPECTED },
                { Name: "MpesaReceiptNumber", Value: "REVQ" + Date.now().toString(36).toUpperCase() },
                { Name: "PhoneNumber", Value: 254708374149 },
              ],
            },
          },
        },
      }),
    });
    assert.equal(cb.status, 200);
    assert.equal((await cb.json()).funded, true);
    return created.transfer_id as string;
  }
});
