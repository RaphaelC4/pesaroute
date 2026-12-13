/**
 * API_TOKEN auth gate — mainnet posture.
 *
 * The server holds PII (recipient MSISDNs, NUBANs, wallet addresses) and
 * money-moving operator routes (approve / payout / fund / payin-check).
 * With API_TOKEN set, every one of those requires
 * `Authorization: Bearer <API_TOKEN>`; the public surface (health, UI,
 * deck, quote pricing) and the x402-gated creation route stay open.
 *
 * Without API_TOKEN the gate does not exist — safe only because the
 * server binds 127.0.0.1 by default (see HOST in server.ts).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { stopAndRemove } from "./testutil.ts";

const TOKEN = "test-secret-token";
const PORT = "3158";
let base = "";
let serverProc: any;

function freshDb(tag: string): string {
  const p = join(tmpdir(), `pesaroute-${tag}-${randomUUID().slice(0, 8)}.db`);
  rmSync(p, { force: true });
  return p;
}

describe("API_TOKEN auth gate", () => {
  const db = freshDb("3158");
  const ledger = mkdtempSync(join(tmpdir(), "pesaroute-ledger-authz-"));

  before(async () => {
    const { spawn } = await import("node:child_process");
    serverProc = spawn("node", ["src/server.ts"], {
      cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
      env: { ...process.env, PORT, API_TOKEN: TOKEN, DATA_DB: db, LEDGER_DIR: ledger },
      stdio: ["ignore", "pipe", "pipe"],
    });
    base = `http://localhost:${PORT}`;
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

  after(async () => {
    await stopAndRemove(serverProc, db);
    rmSync(ledger, { recursive: true, force: true });
  });

  // ── PII reads ────────────────────────────────────────────────

  it("GET /api/ledger without token → 401", async () => {
    const r = await fetch(`${base}/api/ledger`);
    assert.equal(r.status, 401, "the full receipt ledger must not be world-readable");
  });

  it("GET /api/ledger with a wrong token → 401", async () => {
    const r = await fetch(`${base}/api/ledger`, { headers: { Authorization: "Bearer wrong" } });
    assert.equal(r.status, 401);
  });

  it("GET /api/ledger with the Bearer token → 200", async () => {
    const r = await fetch(`${base}/api/ledger`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok("receipts" in body, "token holder gets the ledger");
  });

  it("GET /v1/transfers (PII list) without token → 401, with token → 200", async () => {
    const bare = await fetch(`${base}/v1/transfers`);
    assert.equal(bare.status, 401);
    const auth = await fetch(`${base}/v1/transfers`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(auth.status, 200);
  });

  it("GET /api/memo/:id without token → 401 before the 404 lookup", async () => {
    const r = await fetch(`${base}/api/memo/${randomUUID()}`);
    assert.equal(r.status, 401, "auth must be checked before the store is touched");
  });

  // ── money-moving operator routes ─────────────────────────────

  for (const route of ["/approve", "/payout", "/settle", "/fund", "/payin-check"]) {
    it(`POST /v1/transfers/:id${route} without token → 401, not 404`, async () => {
      const r = await fetch(`${base}/v1/transfers/${randomUUID()}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(r.status, 401, `${route} must refuse before any state check`);
    });
  }

  // ── public surface unchanged ─────────────────────────────────

  it("health and quote pricing stay open without a token", async () => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/v1/quote?corridor=NGN_KES&amount=200`)).status, 200);
    assert.equal((await fetch(`${base}/`)).status, 200, "the UI must load so ?token= can be entered");
  });

  it("transfer creation keeps its x402 gate (402, not 401)", async () => {
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "0x2222222222222222222222222222222222222222" }),
    });
    assert.equal(r.status, 402, "payment, not a token, gates creation");
  });
});
