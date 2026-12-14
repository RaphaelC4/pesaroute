/**
 * Real NGN airtime (VTpass) integration tests — real HTTP, mock VTpass.
 *
 * Ports (exclusive to this file):
 *   3146  mock VTpass
 *   3147  API + VTPASS_* → the real rail, synchronous delivered/pending
 *   3148  API with NO VTPASS_* → NGN top-up must refuse (503 fail-closed)
 *
 * The mock speaks the documented VTpass contract, so these tests prove the
 * wire shape, the zero-guess network mapping, and the money rule: the x402
 * price is principal + toll, and a definitive rail failure never leaves a
 * transfer PAID.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { stopAndRemove } from "./testutil.ts";
import { startMockVtpass, type MockVtpass } from "./mocks/vtpass.ts";

function freshDb(tag: string): string {
  const p = join(tmpdir(), `pesaroute-${tag}-${randomUUID().slice(0, 8)}.db`);
  rmSync(p, { force: true });
  return p;
}

const LEDGER = mkdtempSync(join(tmpdir(), "pesaroute-ledger-vtpass-"));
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

/** Keep the suites hermetic: no chain verify, no signing, no leaked creds. */
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(PAY_RPC|SETTLE_RPC|USDG_TOKEN|SETTLE_PRIVATE_KEY|PRIVATE_KEY|VTPASS_|AIRTIMELINE_|NAIRALINE_|DARAJA_)/.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

async function spawnApi(port: number, db: string, env: Record<string, string>) {
  const { spawn } = await import("node:child_process");
  const proc = spawn("node", ["src/server.ts"], {
    cwd: API_CWD(),
    env: cleanEnv({ PORT: String(port), DATA_DB: db, LEDGER_DIR: LEDGER, PAY_TO_ADDRESS: "0xTestTreasury", ...env }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitUp(`http://localhost:${port}/health`);
  return proc;
}

async function createTransfer(
  base: string,
  recipient: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const r = await fetch(`${base}/v1/transfers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Payment-Signature": `nonce-${randomUUID()}` },
    body: JSON.stringify({ amountUsdg: 25, recipient, ...extra }),
  });
  const b = await r.json().catch(() => null);
  assert.equal(r.status, 202, `setup: transfer must be created — ${JSON.stringify(b)}`);
  return b.transfer_id as string;
}

async function getTransfer(base: string, id: string): Promise<any> {
  return (await fetch(`${base}/v1/transfers/${id}`)).json();
}

// ── Unconfigured: refuse, never top up from float ──────────────────
describe("NGN airtime without VTpass refuses (fail closed)", () => {
  const apiBase = "http://localhost:3148";
  const db = freshDb("3148");
  let apiProc: any;

  before(async () => {
    apiProc = await spawnApi(3148, db, {});
  });
  after(async () => {
    await stopAndRemove(apiProc, db);
  });

  it("NGN payout without VTPASS_* → 503, transfer stays QUEUED", async () => {
    const id = await createTransfer(apiBase, "air:+2348031234567", { phoneAgeDays: 800 });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 503);
    const b = await r.json();
    assert.equal(b.failClosed, true);
    assert.match(b.reason, /VTPASS/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "QUEUED", "nothing may move without the rail");
    assert.equal(t.airtime, undefined);
  });
});

// ── Configured: the real rail, synchronously ───────────────────────
describe("NGN airtime via VTpass (synchronous rail)", () => {
  const apiBase = "http://localhost:3147";
  const MOCK_BASE = "http://127.0.0.1:3146";
  const db = freshDb("3147");
  let apiProc: any;
  let mock: MockVtpass;

  before(async () => {
    mock = await startMockVtpass(3146);
    apiProc = await spawnApi(3147, db, {
      VTPASS_API_KEY: "mock-api-key",
      VTPASS_SECRET_KEY: "mock-secret-key",
      VTPASS_BASE_URL: `${MOCK_BASE}/api`,
      // VTpass's network-agnostic sandbox number has no real prefix.
      VTPASS_DEFAULT_SERVICE_ID: "mtn",
    });
  });

  after(async () => {
    await mock?.close();
    await stopAndRemove(apiProc, db);
  });

  it("the 402 asks for principal + toll on a real airtime send", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountUsdg: 25, recipient: "air:+2348031234567" }),
    });
    assert.equal(r.status, 402);
    const b = await r.json();
    const acc = b.x402.accepts[0];
    assert.equal(acc.maxAmountRequired, String(25_050_000), "25 USDG principal + 0.05 toll");
    assert.equal(acc.prepaidPrincipalUsdg, 25);
  });

  it("a phone send still asks only the 5¢ toll", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountUsdg: 25, recipient: "+254712345678", phoneAgeDays: 800 }),
    });
    assert.equal(r.status, 402);
    const b = await r.json();
    assert.equal(b.x402.accepts[0].maxAmountRequired, "50000");
    assert.equal(b.x402.accepts[0].prepaidPrincipalUsdg, undefined);
  });

  it("delivered → PAID in the same request, carrier derived from the prefix", async () => {
    const id = await createTransfer(apiBase, "air:+2348031111111", { phoneAgeDays: 800 });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
    const b = await r.json();
    assert.equal(b.status, "PAID");
    assert.equal(b.airtime.provider, "vtpass");
    assert.equal(b.airtime.serviceID, "mtn");
    assert.match(b.airtime.providerReference, /^VTP-/);
    assert.match(b.airtime.resultDesc, /SUCCESSFUL/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAID");
    assert.match(t.airtime.traceId, /^\d{12}/, "VTpass request_id is the trace");

    // the wire shape VTpass actually documents
    const sent = mock.payRequests.at(-1)!;
    assert.equal(sent.serviceID, "mtn");
    assert.equal(sent.phone, "08031111111", "E.164 converted to local");
    assert.ok(Number.isInteger(sent.amount) && sent.amount >= 50, "whole naira");
    assert.ok(String(sent.request_id).length >= 12);
  });

  it("uses VTPASS_DEFAULT_SERVICE_ID for the network-agnostic sandbox number", async () => {
    const id = await createTransfer(apiBase, "air:+2348011111111", { phoneAgeDays: 800 });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.status, "PAID");
    assert.equal(b.airtime.serviceID, "mtn", "0801 has no real prefix — the default applies");
  });

  it("pending → PAYOUT_SUBMITTED, then requery → PAID", async () => {
    const id = await createTransfer(apiBase, "air:+2348022222222", { phoneAgeDays: 800 });
    const first = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(first.status, 202);
    const fb = await first.json();
    assert.equal(fb.status, "PAYOUT_SUBMITTED");
    assert.equal((await getTransfer(apiBase, id)).status, "PAYOUT_SUBMITTED");

    const rq = await fetch(`${apiBase}/v1/transfers/${id}/airtime/requery`, { method: "POST" });
    assert.equal(rq.status, 200);
    const rb = await rq.json();
    assert.equal(rb.status, "PAID");
    assert.match(rb.airtime.resultDesc, /SUCCESSFUL/);
    assert.equal((await getTransfer(apiBase, id)).status, "PAID");
  });

  it("code 099 (still processing) → PAYOUT_SUBMITTED, NEVER refunded", async () => {
    // VTpass answers an in-flight purchase with a NON-000 code that is a
    // status report, not a verdict. Reading it as a refusal would refund the
    // prepaid principal while the top-up can still be delivered — the
    // recipient gets the airtime and the payer keeps their money.
    const id = await createTransfer(apiBase, "air:+2348044444444", { phoneAgeDays: 800 });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 202, "in flight is a 202, not a 502 refusal");
    const b = await r.json();
    assert.equal(b.status, "PAYOUT_SUBMITTED");

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAYOUT_SUBMITTED", "an unfinished top-up must stay submitted");
    assert.equal(t.refund, undefined, "NO refund — VTpass may still deliver this");
    assert.ok(t.airtime.requestId, "the durable key survives for requery");

    const rq = await fetch(`${apiBase}/v1/transfers/${id}/airtime/requery`, { method: "POST" });
    assert.equal(rq.status, 200);
    assert.equal((await rq.json()).status, "PAID", "requery is what resolves an in-flight top-up");
    assert.equal((await getTransfer(apiBase, id)).status, "PAID");
  });

  it("a terminal refusal → PAYOUT_FAILED, never PAID", async () => {
    const id = await createTransfer(apiBase, "air:+2348070000000", { phoneAgeDays: 800 });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 502);
    const b = await r.json();
    assert.equal(b.failClosed, true);
    assert.match(b.reason, /TRANSACTION FAILED/);
    assert.equal(b.refund.pending, true, "a demo charge has nothing to refund");

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAYOUT_FAILED");
    assert.match(t.airtime.resultDesc, /TRANSACTION FAILED/);
  });

  it("requery on a transfer that was never submitted → 409", async () => {
    const id = await createTransfer(apiBase, "air:+2348031234567", { phoneAgeDays: 800 });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/airtime/requery`, { method: "POST" });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "nothing_to_requery");
  });
});
