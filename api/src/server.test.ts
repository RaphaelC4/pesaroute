import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";

// Boot the server on a test port before importing assertions against it
process.env.PORT = "3123";
process.env.PAY_TO_ADDRESS = "0xTestTreasury";

let base = "";
let serverProc: any;

describe("api", () => {
  before(async () => {
    const { spawn } = await import("node:child_process");
    serverProc = spawn("node", ["src/server.ts"], {
      cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
      env: { ...process.env, PORT: "3123" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    base = "http://localhost:3123";
    // wait for listen
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.ok) return;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("server did not start");
  });

  after(() => {
    serverProc?.kill();
  });

  it("GET /health", async () => {
    const r = await fetch(`${base}/health`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.x402, true);
  });

  it("GET /v1/quote returns ranked routes", async () => {
    const r = await fetch(`${base}/v1/quote?corridor=NGN_KES&amount=200`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(body.routes.length >= 1);
    assert.ok(body.routes[0].totalCostUsdg <= body.routes[body.routes.length - 1].totalCostUsdg);
  });

  it("POST /v1/transfers without payment → 402 x402", async () => {
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "0xSister" }),
    });
    assert.equal(r.status, 402);
    const body = await r.json();
    assert.ok(body.x402.accepts[0].payTo);
    assert.equal(body.x402.accepts[0].asset, "USDG");
  });

  it("POST /v1/transfers with payment → 202", async () => {
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-abc" },
      body: JSON.stringify({
        amountUsdg: 200,
        recipient: "0xSister",
        addressAgeDays: 800,
        priorTxCount: 42,
      }),
    });
    assert.equal(r.status, 202);
    const body = await r.json();
    assert.ok(body.transfer_id);
    assert.ok(body.route);
    assert.equal(body.risk.verdict, "PASS");
  });

  it("POST /v1/transfers to known-bad recipient → 403", async () => {
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-bad" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "0xBad", knownBad: true }),
    });
    assert.equal(r.status, 403);
    const body = await r.json();
    assert.equal(body.error, "blocked_by_risk_scorer");
  });

  // ── Receipts, ledger, memo verify ────────────────────────────

  let createdId = "";
  let createdHash = "";
  let createdReceipt: any = null;

  it("POST /v1/transfers returns a signed-decision receipt", async () => {
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-receipt" },
      body: JSON.stringify({
        amountUsdg: 200,
        recipient: "0x2222222222222222222222222222222222222222",
        addressAgeDays: 800,
        priorTxCount: 42,
      }),
    });
    assert.equal(r.status, 202);
    const body = await r.json();
    assert.match(body.receipt.hash, /^0x[0-9a-f]{64}$/);
    createdId = body.transfer_id;
    createdHash = body.receipt.hash;
  });

  it("GET /api/ledger lists the receipt", async () => {
    const r = await fetch(`${base}/api/ledger`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(body.count >= 1);
    const entry = body.receipts.find((x: any) => x.id === createdId);
    assert.ok(entry, "created transfer must be in the ledger");
    createdReceipt = entry;
  });

  it("GET /api/memo/:id returns the receipt + its hash", async () => {
    const r = await fetch(`${base}/api/memo/${createdId}`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.hash, createdHash);
    assert.equal(body.receipt.id, createdId);
  });

  it("POST /api/memo/verify → INTEGRITY OK for the untouched receipt", async () => {
    const r = await fetch(`${base}/api/memo/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ receipt: createdReceipt, hash: createdHash }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.matches, true);
    assert.match(body.verdict, /INTEGRITY OK/);
  });

  it("POST /api/memo/verify → TAMPERED when one field is altered (break-it)", async () => {
    const tampered = { ...createdReceipt, amountUsdg: 1 };
    const r = await fetch(`${base}/api/memo/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ receipt: tampered, hash: createdHash }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.matches, false);
    assert.match(body.verdict, /TAMPERED/);
  });

  it("GET /api/memo/unknown → 404", async () => {
    const r = await fetch(`${base}/api/memo/nope-123`);
    assert.equal(r.status, 404);
  });
});

// ── Fail-closed: RISK_RPC configured but dead → transfer refused ──
describe("api fail-closed (RISK_RPC down)", () => {
  let proc: any;
  const base = "http://localhost:3124";

  before(async () => {
    const { spawn } = await import("node:child_process");
    proc = spawn("node", ["src/server.ts"], {
      cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
      env: {
        ...process.env,
        PORT: "3124",
        RISK_RPC: "http://127.0.0.1:9", // dead endpoint on purpose
        PAY_TO_ADDRESS: "0xTestTreasury",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.ok) return;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("fail-closed server did not start");
  });

  after(() => {
    proc?.kill();
  });

  it("refuses a paid transfer when evidence cannot be gathered (503, fail closed)", async () => {
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-x" },
      body: JSON.stringify({
        amountUsdg: 200,
        recipient: "0x1111111111111111111111111111111111111111",
      }),
    });
    assert.equal(r.status, 503, "must refuse, not queue blind");
    const body = await r.json();
    assert.equal(body.failClosed, true);
    assert.match(body.reason, /failing closed/);
  });

  it("still refuses malformed recipients (validation before RPC)", async () => {
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-y" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "not-an-address" }),
    });
    assert.equal(r.status, 503);
    const body = await r.json();
    assert.equal(body.failClosed, true);
  });
});
