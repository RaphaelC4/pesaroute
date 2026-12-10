/**
 * Airtime spoke integration tests — real HTTP against spawned processes.
 *
 * Two APIs + one mock rail, mirroring the naira off-ramp suite:
 *   3143  mock AirtimeLine (the rail itself)
 *   3144  API with NO AIRTIMELINE_* creds → the rail must refuse (503 fail-closed)
 *   3145  API + mock AirtimeLine on 3143 → full accepted → callback → PAID/FAILED
 *
 * Ports 3143-3145 are exclusive to this file (3140-3142 are naira's,
 * 3123-3131 are taken by the other suites, which run in parallel processes
 * under `node --test`). The live NG→KE demo path is untouched: everything
 * here runs on its own temp SQLite + temp ledger directory.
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
const LEDGER = mkdtempSync(join(tmpdir(), "pesaroute-ledger-airtimerail-"));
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

/** Create a transfer through the paid endpoint (demo mode: header = paid). */
async function createTransfer(
  base: string,
  recipient: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const r = await fetch(`${base}/v1/transfers`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Payment-Signature": `nonce-${randomUUID()}`,
    },
    body: JSON.stringify({ amountUsdg: 200, recipient, ...extra }),
  });
  const b = await r.json().catch(() => null);
  assert.equal(r.status, 202, `setup: transfer must be created — ${JSON.stringify(b)}`);
  return b.transfer_id as string;
}

async function getTransfer(base: string, id: string): Promise<any> {
  return (await fetch(`${base}/v1/transfers/${id}`)).json();
}

// ── Unconfigured rail: refuse, never improvise ─────────────────────
describe("api airtime spoke — unconfigured rail refuses (fail closed)", () => {
  const apiBase = "http://localhost:3144";
  const db = freshDb("3144");
  let apiProc: any;

  before(async () => {
    const env: Record<string, string | undefined> = { ...process.env };
    // guarantee no AIRTIMELINE_* can leak in from the developer shell
    delete env.AIRTIMELINE_API_KEY;
    delete env.AIRTIMELINE_API_SECRET;
    delete env.AIRTIMELINE_BASE_URL;
    const { spawn } = await import("node:child_process");
    apiProc = spawn(
      "node",
      ["src/server.ts"],
      {
        cwd: API_CWD(),
        env: {
          ...env,
          PORT: "3144",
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

  it("quote prices payout=airtime without rail creds (quotes are free)", async () => {
    const r = await fetch(`${apiBase}/v1/quote?corridor=NGN_KES&amount=200&payout=airtime`);
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.payout, "airtime");
    // airtime is KES-denominated prepaid credit — corridor rate, not NGN
    assert.ok(b.routes[0].amountOutMinor > 10_000, "route pays out KES of airtime");
    assert.match(b.routes[0].label, /Airtime top-up/);
  });

  it("unknown payout mode is still rejected with 400", async () => {
    const r = await fetch(`${apiBase}/v1/quote?corridor=NGN_KES&amount=200&payout=paypal`);
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /airtime/); // message advertises all four exits
  });

  it("airtime payout without AIRTIMELINE_* → 503 fail-closed, transfer stays QUEUED", async () => {
    const id = await createTransfer(apiBase, "air:+254712345678");
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 503);
    const b = await r.json();
    assert.equal(b.failClosed, true);
    assert.match(b.reason, /AIRTIMELINE/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "QUEUED", "nothing may move without the rail");
    assert.equal(t.airtime, undefined, "no payout trail may be invented");
  });

  it("phone and wallet exits are unaffected by the missing airtime rail", async () => {
    // wallet: settles on-chain — still the same 409 guard
    const w = await createTransfer(apiBase, "0x2222222222222222222222222222222222222222");
    const r = await fetch(`${apiBase}/v1/transfers/${w}/payout`, { method: "POST" });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "wallet_transfer_settles_on_chain");
  });
});

// ── Mock rail: accepted → callback → PAID / FAILED ─────────────────
describe("api airtime spoke (AirtimeLine mock rail)", () => {
  const apiBase = "http://localhost:3145";
  const MOCK_BASE = "http://127.0.0.1:3143";
  const db = freshDb("3145");
  let apiProc: any;
  let mockProc: any;

  before(async () => {
    const { spawn } = await import("node:child_process");
    mockProc = spawn("node", ["src/mocks/airtime.ts", "3143"], {
      cwd: API_CWD(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitUp(`${MOCK_BASE}/v1/airtime`);

    apiProc = await spawnApi(3145, db, {
      AIRTIMELINE_API_KEY: "mock-key",
      AIRTIMELINE_API_SECRET: "mock-secret",
      AIRTIMELINE_BASE_URL: MOCK_BASE,
      AIRTIMELINE_CALLBACK_URL: "https://example.test/cb",
    });
  });

  after(async () => {
    mockProc?.kill();
    await stopAndRemove(apiProc, db);
  });

  // Must run FIRST: it depends on the fresh mock counter (ATL-MOCK-1) and
  // restarts the rail once, which resets the counter for every test below.
  it("a restarted rail reusing a trace ID can't let a settled transfer swallow the fresh result", async () => {
    // 1. first top-up after boot → ATL-MOCK-1, delivered and settled
    const a = await createTransfer(apiBase, "air:+254712345678");
    const pa = await (await fetch(`${apiBase}/v1/transfers/${a}/payout`, { method: "POST" })).json();
    assert.equal(pa.airtime.traceId, "ATL-MOCK-1", "fresh mock counter starts at 1");
    await fetch(`${apiBase}/api/airtime/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ traceId: "ATL-MOCK-1", status: "PAID" }),
    });
    assert.equal((await getTransfer(apiBase, a)).status, "PAID");

    // 2. the rail restarts — counter resets, the SAME trace ID is issued again
    mockProc.kill();
    await new Promise((r) => setTimeout(r, 300)); // let port 3143 free up
    const { spawn } = await import("node:child_process");
    mockProc = spawn("node", ["src/mocks/airtime.ts", "3143"], {
      cwd: API_CWD(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitUp(`${MOCK_BASE}/v1/airtime`);

    const b = await createTransfer(apiBase, "air:+254712345678");
    const pb = await (await fetch(`${apiBase}/v1/transfers/${b}/payout`, { method: "POST" })).json();
    assert.equal(pb.airtime.traceId, "ATL-MOCK-1", "the restarted rail reuses the ID");

    // 3. the callback must correlate to the transfer AWAITING the outcome —
    //    not to the stale settled one holding the same trace ID
    const cb = await (
      await fetch(`${apiBase}/api/airtime/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ traceId: "ATL-MOCK-1", status: "PAID" }),
      })
    ).json();
    assert.equal(cb.transfer_id, b, "the fresh result belongs to the transfer awaiting it");
    assert.equal((await getTransfer(apiBase, b)).status, "PAID");
    assert.equal((await getTransfer(apiBase, a)).status, "PAID", "the settled transfer stays settled");
  });

  it("create with air: recipient → 202, airtime type, KES amount stored", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": `nonce-${randomUUID()}` },
      body: JSON.stringify({ amountUsdg: 200, recipient: "air:+254712345678" }),
    });
    assert.equal(r.status, 202);
    const b = await r.json();
    assert.equal(b.recipientType, "airtime");
    assert.equal(b.recipient, "air:+254712345678", "raw prefix is the exit selector — stored verbatim");
    assert.match(b.payout, /Airtime top-up/);
    assert.ok(b.route.amountOutMinor > 10_000, "route pays out KES of airtime, not NGN");

    const t = await getTransfer(apiBase, b.transfer_id);
    assert.equal(t.status, "QUEUED");
    assert.equal(t.amountOutKes, b.route.amountOutMinor, "KES leg recorded on the transfer");
    assert.equal(t.amountOutNgn, undefined, "no NGN field on an airtime exit");
  });

  it("assess handles an airtime recipient with SIM signals, never chain", async () => {
    const r = await fetch(`${apiBase}/v1/assess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: "air:+254712345678", amountUsdg: 200, velocity24h: 0 }),
    });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.recipientType, "airtime");
    assert.equal(b.verdict, "PASS");
    assert.notEqual(b.evidenceSource, "chain", "an MSISDN has no chain — never claim one");
  });

  it("payout → 200 PAYOUT_SUBMITTED with traceId (accepted ≠ paid)", async () => {
    const id = await createTransfer(apiBase, "air:+254712345678");
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.status, "PAYOUT_SUBMITTED");
    assert.match(b.airtime.traceId, /^ATL-MOCK-\d+$/);
    assert.match(b.note, /callback/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAYOUT_SUBMITTED");
    assert.equal(t.airtime.traceId, b.airtime.traceId);
    assert.ok(t.airtime.submittedAt > 0);
    assert.ok(t.amountOutKes > 0, "the KES amount survives for the payout");
    assert.equal(t.mpesa, undefined, "the M-PESA trail stays untouched");
  });

  it("callback PAID → PAID, and a replayed callback is idempotent", async () => {
    const id = await createTransfer(apiBase, "air:+254712345678");
    const payout = await (await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" })).json();
    const traceId = payout.airtime.traceId;
    const body = JSON.stringify({
      traceId,
      status: "PAID",
      reference: `ATLREF-${traceId}`,
      amountKes: 32_700,
    });
    const post = () =>
      fetch(`${apiBase}/api/airtime/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });

    const cb1 = await post();
    assert.equal(cb1.status, 200);
    assert.equal((await cb1.json()).status, "PAID");
    const cb2 = await post();
    assert.equal((await cb2.json()).status, "PAID", "replay must stay PAID");

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAID");
    assert.equal(t.airtime.providerReference, `ATLREF-${traceId}`);
    assert.match(t.airtime.resultDesc, /delivered/);
  });

  it("failure callback → PAYOUT_FAILED, never PAID", async () => {
    const id = await createTransfer(apiBase, "air:+254712345678");
    const payout = await (await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" })).json();
    const cb = await fetch(`${apiBase}/api/airtime/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        traceId: payout.airtime.traceId,
        status: "FAILED",
        failureReason: "MSISDN unreachable",
      }),
    });
    assert.equal(cb.status, 200);
    assert.equal((await cb.json()).status, "PAYOUT_FAILED");

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAYOUT_FAILED");
    assert.match(t.airtime.resultDesc, /MSISDN unreachable/);
  });

  it("malformed callbacks → 400, transfer untouched (can't be fooled into paid)", async () => {
    const id = await createTransfer(apiBase, "air:+254712345678");
    const payout = await (await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" })).json();
    const post = (payload: unknown) =>
      fetch(`${apiBase}/api/airtime/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

    assert.equal((await post({ hello: "world" })).status, 400);
    assert.equal((await post({ traceId: payout.airtime.traceId, status: "OK" })).status, 400);
    assert.equal((await post({ traceId: 42, status: "PAID" })).status, 400);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAYOUT_SUBMITTED", "bad callbacks must not change state");
  });

  it("callback for unknown trace → 404", async () => {
    const r = await fetch(`${apiBase}/api/airtime/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ traceId: "ATL-DOES-NOT-EXIST", status: "PAID" }),
    });
    assert.equal(r.status, 404);
  });

  it("rail-level refusal (HTTP 200 rejected) → 503 fail-closed, stays QUEUED", async () => {
    // the mock refuses 254700000000 with { status: "rejected" } — a shape
    // real top-up APIs use; the API must never report it as submitted
    const id = await createTransfer(apiBase, "air:+254700000000");
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 503);
    const b = await r.json();
    assert.equal(b.failClosed, true);
    assert.match(b.reason, /not reachable|INVALID_MSISDN|refused/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "QUEUED", "a refused top-up must not be marked submitted");
    assert.equal(t.airtime, undefined);
  });

  it("level-B gate applies to the airtime leg: REVIEW refuses payout until a human approves", async () => {
    const id = await createTransfer(apiBase, "air:+254712345678", { velocity24h: 6 });
    const queued = await getTransfer(apiBase, id);
    assert.equal(queued.status, "REVIEW", "velocity 6 must hold the transfer");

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
    assert.match((await paid.json()).airtime.traceId, /^ATL-MOCK-\d+$/);
  });

  // ── NGN airtime (air:+234 — send airtime home) ─────────────────

  it("quote prices air:+234 airtime in NGN (currency follows the SIM)", async () => {
    const r = await fetch(
      `${apiBase}/v1/quote?corridor=NGN_KES&amount=25&payout=airtime&recipient=${encodeURIComponent("air:+2348031234567")}`,
    );
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.payout, "airtime");
    // 25 USDG ≈ 41k NGN at the home rate — the KES rate would be ≈ 3.2k
    assert.ok(b.routes[0].amountOutMinor > 30_000, "route must pay out NGN, not KES");
    assert.match(b.routes[0].label, /Airtime top-up \(NGN\)/);
    assert.equal(b.evidence.fx.usdgToNgn, 1650, "the NGN rate is stated as evidence");
  });

  it("create with air:+234 → 202, NGN amount stored (not KES)", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": `nonce-${randomUUID()}` },
      body: JSON.stringify({ amountUsdg: 25, recipient: "air:+2348031234567", phoneAgeDays: 800 }),
    });
    assert.equal(r.status, 202);
    const b = await r.json();
    assert.equal(b.recipientType, "airtime");
    assert.equal(b.recipient, "air:+2348031234567", "raw prefix is the exit selector — stored verbatim");
    assert.match(b.payout, /Airtime top-up \(NGN\)/);
    assert.ok(b.route.amountOutMinor > 30_000, "route pays out NGN of airtime, not KES");

    const t = await getTransfer(apiBase, b.transfer_id);
    assert.equal(t.status, "QUEUED");
    assert.equal(t.amountOutNgn, b.route.amountOutMinor, "NGN leg recorded on the transfer");
    assert.equal(t.amountOutKes, undefined, "no KES field on an NGN airtime exit");
  });

  it("assess handles an NGN airtime recipient with SIM signals, never chain", async () => {
    const r = await fetch(`${apiBase}/v1/assess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: "air:+2348031234567", amountUsdg: 25, velocity24h: 0 }),
    });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.recipientType, "airtime");
    assert.equal(b.verdict, "PASS");
    assert.notEqual(b.evidenceSource, "chain", "an MSISDN has no chain — never claim one");
  });

  it("NGN payout → PAYOUT_SUBMITTED (the rail only accepts an NGN body for +234)", async () => {
    const id = await createTransfer(apiBase, "air:+2348031234567", { amountUsdg: 25 });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    // If the API had sent amountKes for this +234 SIM the mock's NGN branch
    // would never run → 422 → 503. A 200 here proves amountNgn + currency went out.
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
    const b = await r.json();
    assert.equal(b.status, "PAYOUT_SUBMITTED");
    assert.match(b.airtime.traceId, /^ATL-MOCK-\d+$/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAYOUT_SUBMITTED");
    assert.ok(t.amountOutNgn >= 50, "the NGN amount survives for the payout");
    assert.equal(t.mpesa, undefined, "the M-PESA trail stays untouched");
  });

  it("NGN callback PAID → PAID (amountNgn echoed, replay idempotent)", async () => {
    const id = await createTransfer(apiBase, "air:+2348031234567", { amountUsdg: 25 });
    const payout = await (await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" })).json();
    const post = () =>
      fetch(`${apiBase}/api/airtime/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          traceId: payout.airtime.traceId,
          status: "PAID",
          reference: `ATLREF-${payout.airtime.traceId}`,
          amountNgn: 41_250,
        }),
      });
    assert.equal((await post()).status, 200);
    assert.equal((await (await post()).json()).status, "PAID", "replay must stay PAID");

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAID");
    assert.match(t.airtime.resultDesc, /delivered/);
  });

  it("rail-level refusal on a NGN msisdn → 503 fail-closed, stays QUEUED", async () => {
    // the mock refuses +2347000000000 with { status: "rejected" } — same
    // fail-closed contract as the KES side
    const id = await createTransfer(apiBase, "air:+2347000000000", { amountUsdg: 25 });
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 503);
    const b = await r.json();
    assert.equal(b.failClosed, true);
    assert.match(b.reason, /not reachable|INVALID_MSISDN|refused/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "QUEUED", "a refused top-up must not be marked submitted");
    assert.equal(t.airtime, undefined);
  });

  it("malformed NGN airtime target is rejected before payment (400)", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": `nonce-${randomUUID()}` },
      body: JSON.stringify({ amountUsdg: 25, recipient: "air:+234123" }),
    });
    assert.equal(r.status, 400);
    const b = await r.json();
    assert.equal(b.error, "invalid_recipient");
    assert.match(b.hint, /air:\+234/);
  });
});
