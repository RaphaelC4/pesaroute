/**
 * Restart-survival e2e — kill the API, boot it again on the SAME DATA_DB:
 * transfers, level-B approvals and their audit trail must come back exactly
 * where they were.
 *
 * Why this exists: a payments service that forgets in-flight transfers on a
 * restart is a demo, not a product — and an x402 nonce set that forgets is a
 * replay hole. store.test.ts proves the primitives; this proves the server
 * actually uses them end-to-end.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { stopAndRemove } from "./testutil.ts";

const PORT = 3140;
const base = `http://localhost:${PORT}`;
const DB = join(tmpdir(), `pesaroute-persist-${randomUUID().slice(0, 8)}.db`);
/** Isolated receipt ledger (concurrent test files must not race this file's appends). */
const LEDGER = mkdtempSync(join(tmpdir(), "pesaroute-ledger-"));
const cwd = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

let proc: any;

async function startServer(): Promise<any> {
  const p = spawn("node", ["src/server.ts"], {
    cwd,
    env: { ...process.env, PORT: String(PORT), DATA_DB: DB, LEDGER_DIR: LEDGER },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return p;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
}

async function stopServerAndWait(p: any): Promise<void> {
  p.kill();
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`${base}/health`); // still answering → keep waiting
      await new Promise((r) => setTimeout(r, 100));
    } catch {
      return; // connection refused → port is free
    }
  }
  throw new Error("server did not stop");
}

describe("persistence — restart survival", () => {
  const queuedId: string[] = [];
  const approvedId: string[] = [];
  const approver = "ada@pesaroute";

  before(async () => {
    rmSync(DB, { force: true });
    proc = await startServer();

    // 1. plain transfer → QUEUED
    const a = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "persist-1" },
      body: JSON.stringify({ amountUsdg: 5, recipient: "+254712345678", phoneAgeDays: 800 }),
    });
    assert.equal(a.status, 202, "setup: plain transfer must be created");
    queuedId.push((await a.json()).transfer_id);

    // 2. high-value new SIM → REVIEW → human signs once (level-B)
    const b = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "persist-2" },
      body: JSON.stringify({ amountUsdg: 2000, recipient: "+254777788899", phoneAgeDays: 3 }),
    });
    assert.equal(b.status, 202, "setup: REVIEW transfer must be created");
    const bBody = await b.json();
    assert.equal(bBody.status, "REVIEW", "setup: high-value new SIM must land in REVIEW");
    approvedId.push(bBody.transfer_id);

    const c = await fetch(`${base}/v1/transfers/${approvedId[0]}/approve`, {
      method: "POST",
      headers: { "X-Approver": approver },
    });
    assert.equal(c.status, 200, "setup: approval must succeed");

    // hard restart on the same DATA_DB
    await stopServerAndWait(proc);
    proc = await startServer();
  });

  after(async () => {
    await stopAndRemove(proc, DB);
    rmSync(LEDGER, { recursive: true, force: true });
  });

  it("plain transfer survives the restart unchanged", async () => {
    const r = await fetch(`${base}/v1/transfers/${queuedId[0]}`);
    assert.equal(r.status, 200, "transfer must be rehydrated from the store");
    const t = await r.json();
    assert.equal(t.status, "QUEUED");
    assert.equal(t.amountUsdg, 5);
    assert.equal(t.recipientType, "phone");
    assert.ok(t.amountOutKes > 0, "locked route amount must persist too");
  });

  it("level-B approval + approver audit trail survives the restart", async () => {
    const r = await fetch(`${base}/v1/transfers/${approvedId[0]}`);
    assert.equal(r.status, 200);
    const t = await r.json();
    assert.equal(t.status, "QUEUED", "approved transfer must not revert to REVIEW");
    assert.equal(t.approvedBy, approver, "approver identity must persist (audit trail)");
    assert.ok(t.approvedAt, "approval timestamp must persist");
  });

  it("after restart the API keeps serving — no amnesiac 404s", async () => {
    const h = await fetch(`${base}/health`);
    assert.equal(h.status, 200);
    // a brand-new transfer still works on the restarted process
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "persist-3" },
      body: JSON.stringify({ amountUsdg: 5, recipient: "+254708374149", phoneAgeDays: 800 }),
    });
    assert.equal(r.status, 202);
  });
});
