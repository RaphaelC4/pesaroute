/**
 * Naira off-ramp integration tests — real HTTP against spawned processes.
 *
 * Two servers, mirroring the M-PESA payout suite:
 *   3141  API with NO NAIRALINE_* creds  → the rail must refuse (503 fail-closed)
 *   3142  API + mock NairaLine on 3140  → full accepted → callback → PAID/FAILED
 *
 * Ports 3140-3146 are exclusive to this file (3123-3131 are taken by the
 * other suites, which run in parallel processes under `node --test`).
 * The live NG→KE demo path is untouched: everything here runs on its own
 * temp SQLite + temp ledger directory.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID, createHmac } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { stopAndRemove } from "./testutil.ts";

/** Fresh SQLite file per spawned server — persisted state must not leak across runs. */
function freshDb(tag: string): string {
  const p = join(tmpdir(), `pesaroute-${tag}-${randomUUID().slice(0, 8)}.db`);
  rmSync(p, { force: true });
  return p;
}

/** One ledger dir per test FILE (single-writer per process — see ledger.ts). */
const LEDGER = mkdtempSync(join(tmpdir(), "pesaroute-ledger-nairarail-"));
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
describe("api naira off-ramp — unconfigured rail refuses (fail closed)", () => {
  const apiBase = "http://localhost:3141";
  const db = freshDb("3141");
  let apiProc: any;

  before(async () => {
    const env: Record<string, string | undefined> = { ...process.env };
    // guarantee no NAIRALINE_* can leak in from the developer shell
    delete env.NAIRALINE_API_KEY;
    delete env.NAIRALINE_API_SECRET;
    delete env.NAIRALINE_PAYOUT_ACCOUNT;
    const { spawn } = await import("node:child_process");
    apiProc = spawn(
      "node",
      ["src/server.ts"],
      {
        cwd: API_CWD(),
        env: {
          ...env,
          PORT: "3141",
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

  it("quote prices payout=naira without rail creds (quotes are free)", async () => {
    const r = await fetch(`${apiBase}/v1/quote?corridor=NGN_KES&amount=200&payout=naira`);
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.payout, "naira");
    assert.equal(b.evidence.fx.usdgToNgn, 1650);
    assert.match(b.evidence.fx.source, /modelled/);
  });

  it("unknown payout mode is still rejected with 400", async () => {
    const r = await fetch(`${apiBase}/v1/quote?corridor=NGN_KES&amount=200&payout=paypal`);
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /naira/); // message advertises all three exits
  });

  it("naira payout without NAIRALINE_* → 503 fail-closed, transfer stays QUEUED", async () => {
    const id = await createTransfer(apiBase, "ng:0123456789:033");
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 503);
    const b = await r.json();
    assert.equal(b.failClosed, true);
    assert.match(b.reason, /NAIRALINE/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "QUEUED", "nothing may move without the rail");
    assert.equal(t.naira, undefined, "no payout trail may be invented");
  });

  it("phone and wallet exits are unaffected by the missing naira rail", async () => {
    // wallet: settles on-chain — still the same 409 guard
    const w = await createTransfer(apiBase, "0x2222222222222222222222222222222222222222");
    const r = await fetch(`${apiBase}/v1/transfers/${w}/payout`, { method: "POST" });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "wallet_transfer_settles_on_chain");
  });
});

// ── Mock rail: accepted → callback → PAID / FAILED ─────────────────
describe("api naira off-ramp (NairaLine mock rail)", () => {
  const apiBase = "http://localhost:3142";
  const MOCK_BASE = "http://127.0.0.1:3140";
  const db = freshDb("3142");
  let apiProc: any;
  let mockProc: any;

  before(async () => {
    const { spawn } = await import("node:child_process");
    mockProc = spawn("node", ["src/mocks/nairaline.ts", "3140"], {
      cwd: API_CWD(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitUp(`${MOCK_BASE}/v1/payouts`);

    apiProc = await spawnApi(3142, db, {
      NAIRALINE_API_KEY: "mock-key",
      NAIRALINE_API_SECRET: "mock-secret",
      NAIRALINE_PAYOUT_ACCOUNT: "0123456789",
      NAIRALINE_BASE_URL: MOCK_BASE,
      NAIRALINE_CALLBACK_URL: "https://example.test/cb",
    });
  });

  after(async () => {
    mockProc?.kill();
    await stopAndRemove(apiProc, db);
  });

  it("create with ng: recipient → 202, naira type, NGN amount stored", async () => {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": `nonce-${randomUUID()}` },
      body: JSON.stringify({ amountUsdg: 200, recipient: "ng:0123456789:033" }),
    });
    assert.equal(r.status, 202);
    const b = await r.json();
    assert.equal(b.recipientType, "naira");
    assert.equal(b.recipient, "ng:0123456789:033");
    assert.match(b.payout, /NGN bank/);
    assert.ok(b.route.amountOutMinor > 100_000, "route pays out NGN, not KES");

    const t = await getTransfer(apiBase, b.transfer_id);
    assert.equal(t.status, "QUEUED");
    assert.equal(t.amountOutNgn, b.route.amountOutMinor, "NGN leg recorded on the transfer");
    assert.equal(t.amountOutKes, undefined, "no KES field on a naira exit");
  });

  it("assess handles a naira recipient with bank-rail signals only", async () => {
    const r = await fetch(`${apiBase}/v1/assess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: "ng:0123456789:033", amountUsdg: 200, velocity24h: 0 }),
    });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.recipientType, "naira");
    assert.equal(b.verdict, "PASS");
    assert.notEqual(b.evidenceSource, "chain", "a NUBAN has no chain — never claim one");
  });

  it("payout → 200 PAYOUT_SUBMITTED with traceId (accepted ≠ paid)", async () => {
    const id = await createTransfer(apiBase, "ng:0123456789:033");
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.status, "PAYOUT_SUBMITTED");
    assert.match(b.naira.traceId, /^NLR-MOCK-\d+$/);
    assert.match(b.note, /callback/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAYOUT_SUBMITTED");
    assert.equal(t.naira.traceId, b.naira.traceId);
    assert.ok(t.naira.submittedAt > 0);
    assert.ok(t.amountOutNgn > 0, "the NGN amount survives for the payout");
    assert.equal(t.mpesa, undefined, "the M-PESA trail stays untouched");
  });

  it("callback PAID → PAID, and a replayed callback is idempotent", async () => {
    const id = await createTransfer(apiBase, "ng:0123456789:044");
    const payout = await (await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" })).json();
    const traceId = payout.naira.traceId;
    const body = JSON.stringify({
      traceId,
      status: "PAID",
      reference: `NLRREF-${traceId}`,
      amountNgn: 327_525,
    });
    const post = () =>
      fetch(`${apiBase}/api/nairaline/callback`, {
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
    assert.equal(t.naira.providerReference, `NLRREF-${traceId}`);
    assert.match(t.naira.resultDesc, /settled/);
  });

  it("failure callback → PAYOUT_FAILED, never PAID", async () => {
    const id = await createTransfer(apiBase, "ng:0123456789:055");
    const payout = await (await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" })).json();
    const cb = await fetch(`${apiBase}/api/nairaline/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        traceId: payout.naira.traceId,
        status: "FAILED",
        failureReason: "Beneficiary account closed",
      }),
    });
    assert.equal(cb.status, 200);
    assert.equal((await cb.json()).status, "PAYOUT_FAILED");

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAYOUT_FAILED");
    assert.match(t.naira.resultDesc, /Beneficiary account closed/);
  });

  it("malformed callbacks → 400, transfer untouched (can't be fooled into paid)", async () => {
    const id = await createTransfer(apiBase, "ng:0123456789:066");
    const payout = await (await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" })).json();
    const post = (payload: unknown) =>
      fetch(`${apiBase}/api/nairaline/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

    assert.equal((await post({ hello: "world" })).status, 400);
    assert.equal((await post({ traceId: payout.naira.traceId, status: "OK" })).status, 400);
    assert.equal((await post({ traceId: 42, status: "PAID" })).status, 400);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAYOUT_SUBMITTED", "bad callbacks must not change state");
  });

  it("callback for unknown trace → 404", async () => {
    const r = await fetch(`${apiBase}/api/nairaline/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ traceId: "NLR-DOES-NOT-EXIST", status: "PAID" }),
    });
    assert.equal(r.status, 404);
  });

  it("level-B gate applies to the naira leg: REVIEW refuses payout until a human approves", async () => {
    const id = await createTransfer(apiBase, "ng:0123456789:077", { velocity24h: 6 });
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
    assert.match((await paid.json()).naira.traceId, /^NLR-MOCK-\d+$/);
  });
});

// ── Requery: the pull path for a callback that never arrives ───────
// Without this a PAYOUT_SUBMITTED naira transfer is unrecoverable — the rail
// settles, our ledger says submitted, and nothing reconciles them. Each case
// runs against its own API + mock pair so the "rail goes down" case cannot
// poison the others.
describe("api naira requery — recover a payout whose callback was lost", () => {
  const apiBase = "http://localhost:3143";
  const MOCK_BASE = "http://127.0.0.1:3144";
  const db = freshDb("3143");
  let apiProc: any;
  let mockProc: any;

  before(async () => {
    const { spawn } = await import("node:child_process");
    mockProc = spawn("node", ["src/mocks/nairaline.ts", "3144"], {
      cwd: API_CWD(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitUp(`${MOCK_BASE}/v1/payouts`);
    apiProc = await spawnApi(3143, db, {
      NAIRALINE_API_KEY: "mock-key",
      NAIRALINE_API_SECRET: "mock-secret",
      NAIRALINE_PAYOUT_ACCOUNT: "0123456789",
      NAIRALINE_BASE_URL: MOCK_BASE,
      NAIRALINE_CALLBACK_URL: "https://example.test/cb",
    });
  });

  after(async () => {
    mockProc?.kill();
    await stopAndRemove(apiProc, db);
  });

  /** Submit a payout and hand back { id, traceId } — no callback is ever sent. */
  async function submitted(bank: string): Promise<{ id: string; traceId: string }> {
    const id = await createTransfer(apiBase, `ng:0123456789:${bank}`);
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 200, "setup: payout must be accepted");
    const b = await r.json();
    assert.equal(b.status, "PAYOUT_SUBMITTED");
    return { id, traceId: b.naira.traceId };
  }

  it("requery before a payout → 409 nothing_to_requery", async () => {
    const id = await createTransfer(apiBase, "ng:0123456789:033");
    const r = await fetch(`${apiBase}/v1/transfers/${id}/naira/requery`, { method: "POST" });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "nothing_to_requery");
  });

  it("requery on a non-naira transfer → 409 not_a_naira_transfer", async () => {
    const id = await createTransfer(apiBase, "0x2222222222222222222222222222222222222222");
    const r = await fetch(`${apiBase}/v1/transfers/${id}/naira/requery`, { method: "POST" });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "not_a_naira_transfer");
  });

  it("requery on an unknown transfer → 404", async () => {
    const r = await fetch(`${apiBase}/v1/transfers/${randomUUID()}/naira/requery`, {
      method: "POST",
    });
    assert.equal(r.status, 404);
  });

  it("requery settles a submitted payout with NO callback involved", async () => {
    const { id, traceId } = await submitted("044");
    const r = await fetch(`${apiBase}/v1/transfers/${id}/naira/requery`, { method: "POST" });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.status, "PAID");
    assert.equal(b.naira.traceId, traceId, "the durable key is the one we submitted with");
    assert.match(b.naira.resultDesc, /settled/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAID", "the rail's answer is what settles us, not a callback");
    assert.match(t.naira.resultDesc, /settled/);
  });

  it("requery on an already-settled transfer is idempotent", async () => {
    const { id } = await submitted("055");
    assert.equal((await fetch(`${apiBase}/v1/transfers/${id}/naira/requery`, { method: "POST" })).status, 200);
    const again = await fetch(`${apiBase}/v1/transfers/${id}/naira/requery`, { method: "POST" });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).note, "already processed");
    assert.equal((await getTransfer(apiBase, id)).status, "PAID");
  });

  // Last: this one takes the rail away, so it must not run before the rest.
  it("rail unreachable → 503 fail-closed, transfer state untouched", async () => {
    const { id } = await submitted("066");
    mockProc.kill();
    await new Promise((r) => setTimeout(r, 300));

    const r = await fetch(`${apiBase}/v1/transfers/${id}/naira/requery`, { method: "POST" });
    assert.equal(r.status, 503);
    const b = await r.json();
    assert.equal(b.failClosed, true);
    assert.match(b.reason, /requery network failure/);
    assert.match(b.message, /unchanged/);

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAYOUT_SUBMITTED", "a failed requery must never move the state");
    assert.ok(t.naira.traceId, "the durable key survives for the next attempt");
  });
});

// ── Callback authentication: a forged settlement must be refused ───
// The callback URL is public and the outcome it carries says "money
// delivered". With a secret configured, an unsigned or badly signed POST
// must never reach the state machine.
describe("api nairaline callback — shared-secret signature", () => {
  const apiBase = "http://localhost:3145";
  const MOCK_BASE = "http://127.0.0.1:3146";
  const SECRET = "test-nairaline-callback-secret";
  const db = freshDb("3145");
  let apiProc: any;
  let mockProc: any;

  before(async () => {
    const { spawn } = await import("node:child_process");
    mockProc = spawn("node", ["src/mocks/nairaline.ts", "3146"], {
      cwd: API_CWD(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitUp(`${MOCK_BASE}/v1/payouts`);
    apiProc = await spawnApi(3145, db, {
      NAIRALINE_API_KEY: "mock-key",
      NAIRALINE_API_SECRET: "mock-secret",
      NAIRALINE_PAYOUT_ACCOUNT: "0123456789",
      NAIRALINE_BASE_URL: MOCK_BASE,
      NAIRALINE_CALLBACK_URL: "https://example.test/cb",
      NAIRALINE_CALLBACK_SECRET: SECRET,
    });
  });

  after(async () => {
    mockProc?.kill();
    await stopAndRemove(apiProc, db);
  });

  const sign = (body: string, secret = SECRET): string =>
    createHmac("sha256", secret).update(body, "utf8").digest("hex");

  async function submitted(): Promise<{ id: string; traceId: string }> {
    const id = await createTransfer(apiBase, "ng:0123456789:033");
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 200, "setup: payout must be accepted");
    const b = await r.json();
    return { id, traceId: b.naira.traceId };
  }

  function deliver(body: string, signature?: string): Promise<Response> {
    return fetch(`${apiBase}/api/nairaline/callback`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(signature ? { "x-nairaline-signature": signature } : {}),
      },
      body,
    });
  }

  /** Every refused-delivery audit line this suite produced. */
  function refusals(): any[] {
    const p = join(LEDGER, "daraja-callbacks.jsonl");
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter(
        (e) =>
          e.rail === "nairaline" &&
          e.resultDesc === "rejected: missing or invalid x-nairaline-signature",
      );
  }

  it("unsigned callback → 401, transfer untouched, attempt audited", async () => {
    const { id, traceId } = await submitted();
    const raw = JSON.stringify({ traceId, status: "PAID" });
    const before = refusals().length;

    const r = await deliver(raw);
    assert.equal(r.status, 401);
    const b = await r.json();
    assert.equal(b.error, "invalid_signature");

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAYOUT_SUBMITTED", "an unsigned body must never settle anything");

    const after = refusals();
    assert.equal(after.length, before + 1, "the refusal must land in the audit trail");
    assert.equal(after[after.length - 1].conversationId, traceId, "audited against the claimed trace");
  });

  it("signature made with the wrong secret → 401, transfer untouched", async () => {
    const { id, traceId } = await submitted();
    const raw = JSON.stringify({ traceId, status: "PAID" });

    const r = await deliver(raw, sign(raw, "not-the-secret"));
    assert.equal(r.status, 401);
    assert.equal((await getTransfer(apiBase, id)).status, "PAYOUT_SUBMITTED");
  });

  it("signature over tampered bytes → 401 (sign A, deliver B)", async () => {
    const { id, traceId } = await submitted();
    const signed = JSON.stringify({ traceId, status: "PAID" });
    const tampered = JSON.stringify({ traceId, status: "PAID", amountNgn: 999_999_999 });

    const r = await deliver(tampered, sign(signed));
    assert.equal(r.status, 401);
    assert.equal((await getTransfer(apiBase, id)).status, "PAYOUT_SUBMITTED");
  });

  it("a correctly signed callback → 200 PAID", async () => {
    const { id, traceId } = await submitted();
    const raw = JSON.stringify({ traceId, status: "PAID", reference: `NLRREF-${traceId}` });

    const r = await deliver(raw, sign(raw));
    assert.equal(r.status, 200);
    assert.equal((await r.json()).status, "PAID");

    const t = await getTransfer(apiBase, id);
    assert.equal(t.status, "PAID");
    assert.match(t.naira.resultDesc, /settled/);
  });

  it("requery is unaffected by the callback secret — the fallback stays open", async () => {
    const { id, traceId } = await submitted();
    const r = await fetch(`${apiBase}/v1/transfers/${id}/naira/requery`, { method: "POST" });
    assert.equal(r.status, 200, "asking the rail needs no callback signature");
    const b = await r.json();
    assert.equal(b.status, "PAID");
    assert.equal(b.naira.traceId, traceId);
  });
});
