/**
 * BREAK-IT SUITE — the consolidated attack matrix.
 *
 * One API server wired to one mock chain (PAY_RPC + QUOTE_RPC + RISK_RPC),
 * then hit with every hostile request we could think of. Each test is an
 * ATTACK; the assertion is the DEFENCE. If any of these ever passes for
 * the attacker, the build has regressed.
 *
 * Run: node --test src/breakit.test.ts   (from api/)
 * Matrix doc: docs/BREAK_IT.md
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { stopAndRemove } from "./testutil.ts";

/** Fresh SQLite file per run — persisted nonces must not leak across runs. */
const DB = join(tmpdir(), `pesaroute-breakit-${randomUUID().slice(0, 8)}.db`);
rmSync(DB, { force: true });

/** Isolated receipt ledger (concurrent test files must not race this file's appends). */
const LEDGER = mkdtempSync(join(tmpdir(), "pesaroute-ledger-"));
after(() => rmSync(LEDGER, { recursive: true, force: true }));

const TOPIC_TRANSFER =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const PAY_TO = "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const TOKEN = "0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const FROM = "0x1111111111111111111111111111111111111111";

const NORMAL = "0x2222222222222222222222222222222222222222"; // 42 txs, 1 ETH, EOA
const FRESH = "0x0000000000000000000000000000000000000001"; // 0 txs, 0 balance, EOA
const CONTRACT = "0xc000000000000000000000000000000000000001"; // fresh, empty, HAS CODE

const topic = (a: string) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
const validReceipt = {
  status: "0x1",
  blockNumber: "0x100",
  logs: [
    {
      address: TOKEN,
      topics: [TOPIC_TRANSFER, topic(FROM), topic(PAY_TO)],
      data: "0x" + (1_000_000n).toString(16).padStart(64, "0"), // 1 USDG ≥ price
    },
  ],
};

/** Fresh, unique payment tx hash per request (mock accepts any non-0xcc… hash). */
let nonceSeq = 0;
function payHash(): string {
  nonceSeq += 1;
  return "0x" + "ab".repeat(31) + nonceSeq.toString(16).padStart(2, "0");
}

describe("BREAK-IT — attack matrix", () => {
  let mockChain: any;
  let api: any;
  const base = "http://localhost:3131";

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  const paidPost = (body: unknown, txHash = payHash()) =>
    post("/v1/transfers", body, { "X-Payment-Signature": txHash });

  before(async () => {
    const { spawn } = await import("node:child_process");
    const { createServer } = await import("node:http");

    // One mock chain answers everything the API reads:
    mockChain = createServer((req, res) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        try {
          const { id, method, params } = JSON.parse(data);
          let result: unknown = null;
          switch (method) {
            case "eth_gasPrice":
              result = "0x3b9aca00"; // 1 gwei
              break;
            case "eth_blockNumber":
              result = "0x100000";
              break;
            case "eth_getTransactionReceipt": {
              const h = String(params?.[0] ?? "").toLowerCase();
              result = h.startsWith("0xcc") ? null : validReceipt;
              break;
            }
            case "eth_getTransactionCount": {
              const a = String(params?.[0] ?? "").toLowerCase();
              result = a === FRESH || a.startsWith("0xc0") ? "0x0" : "0x2a"; // 42
              break;
            }
            case "eth_getBalance": {
              const a = String(params?.[0] ?? "").toLowerCase();
              result = a === FRESH || a.startsWith("0xc0") ? "0x0" : "0xde0b6b3a7640000";
              break;
            }
            case "eth_getCode": {
              const a = String(params?.[0] ?? "").toLowerCase();
              result = a.startsWith("0xc0") ? "0x60806040" : "0x";
              break;
            }
          }
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
        } catch {
          res.statusCode = 500;
          res.end("{}");
        }
      });
    });
    await new Promise<void>((r) => mockChain.listen(3130, r));

    api = spawn("node", ["src/server.ts"], {
      cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
      env: {
        ...process.env,
        PORT: "3131",
        DATA_DB: DB,
        LEDGER_DIR: LEDGER,
        PAY_RPC: "http://127.0.0.1:3130",
        QUOTE_RPC: "http://127.0.0.1:3130",
        RISK_RPC: "http://127.0.0.1:3130",
        PAY_TO_ADDRESS: PAY_TO,
        USDG_TOKEN: TOKEN,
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
    throw new Error("break-it server did not start");
  });

  after(async () => {
    try {
      mockChain?.closeAllConnections?.();
      mockChain?.close();
    } catch {
      /* already closed */
    }
    await stopAndRemove(api, DB);
  });

  // ── Payment attacks ────────────────────────────────────────

  it("ATTACK: skip payment entirely → 402 with x402 terms", async () => {
    const r = await post("/v1/transfers", { amountUsdg: 200, recipient: NORMAL });
    assert.equal(r.status, 402);
    const b = await r.json();
    assert.equal(b.x402.accepts[0].asset, "USDG");
  });

  it("ATTACK: forge a payment header (not a tx hash) → 402", async () => {
    const r = await paidPost({ amountUsdg: 200, recipient: NORMAL }, "forged-signature");
    assert.equal(r.status, 402);
    const b = await r.json();
    assert.match(b.x402.error, /malformed/);
  });

  it("ATTACK: reference a tx that doesn't exist → 402", async () => {
    const r = await paidPost({ amountUsdg: 200, recipient: NORMAL }, "0xcc" + "dd".repeat(31));
    assert.equal(r.status, 402);
    const b = await r.json();
    assert.match(b.x402.error, /not found on-chain/);
  });

  it("ATTACK: replay one payment across requests → 2nd refused", async () => {
    const tx = payHash();
    const first = await paidPost({ amountUsdg: 200, recipient: NORMAL }, tx);
    assert.equal(first.status, 202, "first use of a valid payment must succeed");
    const second = await paidPost({ amountUsdg: 200, recipient: NORMAL }, tx);
    assert.equal(second.status, 402, "replayed payment must not pay twice");
    const b = await second.json();
    assert.match(b.x402.error, /already used \(replay\)/);
  });

  // ── Input attacks ──────────────────────────────────────────

  it("ATTACK: malformed JSON body → 400", async () => {
    const r = await post("/v1/transfers", "{not json", { "X-Payment-Signature": payHash() });
    assert.equal(r.status, 400);
  });

  it("ATTACK: omit required fields → 400 (before any payment is taken)", async () => {
    const r = await post("/v1/transfers", { amountUsdg: 200 }); // no recipient
    assert.equal(r.status, 400);
    const b = await r.json();
    assert.match(b.error, /recipient/);
  });

  it("ATTACK: negative amount → 400, not a thrown RangeError", async () => {
    const r = await paidPost({ amountUsdg: -5, recipient: NORMAL });
    assert.equal(r.status, 400);
    const b = await r.json();
    assert.match(b.error, /positive/);
  });

  it("ATTACK: NaN amount (string garbage) → 400", async () => {
    const r = await paidPost({ amountUsdg: "give me money", recipient: NORMAL });
    assert.equal(r.status, 400);
    const b = await r.json();
    assert.match(b.error, /positive/);
  });

  it("ATTACK: amount beyond all venue liquidity → 400 AND server survives", async () => {
    const r = await paidPost({ amountUsdg: 999_999_999, recipient: NORMAL });
    assert.equal(r.status, 400);
    const b = await r.json();
    assert.match(b.error, /liquidity/);
    // proof the process did NOT crash (this attack used to kill the server)
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200, "server must survive hostile input");
  });

  it("ATTACK: probe unknown transfer id → 404", async () => {
    const r = await fetch(`${base}/v1/transfers/does-not-exist`);
    assert.equal(r.status, 404);
  });

  it("ATTACK: probe unknown memo id → 404", async () => {
    const r = await fetch(`${base}/api/memo/nope-123`);
    assert.equal(r.status, 404);
  });

  // ── Fraud / evidence attacks ───────────────────────────────

  it("ATTACK: known-bad recipient → 403 hard block", async () => {
    const r = await paidPost({ amountUsdg: 200, recipient: NORMAL, knownBad: true });
    assert.equal(r.status, 403);
    const b = await r.json();
    assert.equal(b.error, "blocked_by_risk_scorer");
  });

  it("ATTACK: sender CLAIMS clean history, chain says empty wallet → still held", async () => {
    // claim: 999 prior txs (would score PASS alone). chain: nonce 0, balance 0.
    const r = await paidPost({
      amountUsdg: 500,
      recipient: FRESH,
      addressAgeDays: 5,
      priorTxCount: 999, // the lie
    });
    assert.equal(r.status, 202);
    const b = await r.json();
    assert.equal(b.status, "REVIEW", "chain evidence must override the claim");
    assert.ok(
      b.risk.reasons.some((x: string) => x.includes("Empty wallet")),
      "verdict must cite the chain-read reason",
    );
    assert.equal(b.evidenceSource, "chain");
  });

  it("ATTACK: fresh empty contract address receiving $1000 → 403", async () => {
    const r = await paidPost({ amountUsdg: 1000, recipient: CONTRACT, addressAgeDays: 5 });
    assert.equal(r.status, 403, "fresh+empty+contract must hard-stop");
    const b = await r.json();
    assert.ok(b.risk.reasons.some((x: string) => x.includes("contract")));
  });

  it("ATTACK: garbage recipient string (SQL-ish) → 400, never queued", async () => {
    const r = await paidPost({ amountUsdg: 200, recipient: "DROP TABLE recipients;" });
    assert.equal(r.status, 400, "must be rejected at validation, before payment");
    const b = await r.json();
    assert.equal(b.error, "invalid_recipient");
    assert.ok(b.hint.includes("0x") && b.hint.includes("+254"), "hint must teach the format");
  });

  it("ATTACK: wrong-country phone (+234…) on the KE corridor → 400", async () => {
    const r = await paidPost({ amountUsdg: 200, recipient: "+2348031234567" });
    assert.equal(r.status, 400, "a Nigerian number cannot receive a KE payout");
    const b = await r.json();
    assert.equal(b.error, "invalid_recipient");
  });

  it("ATTACK: malformed phone number → 400", async () => {
    const r = await paidPost({ amountUsdg: 200, recipient: "+254123" });
    assert.equal(r.status, 400);
  });

  // ── Phone payout attacks (Opay-style recipients) ────────────

  it("ATTACK: chain reads an MSISDN? never — phone reports phone-signals", async () => {
    // RISK_RPC is UP here; a phone transfer must still skip chain reads
    // (gatherEvidence would reject the number — we don't even try).
    const r = await paidPost({
      amountUsdg: 200,
      recipient: "+254712345678",
      phoneAgeDays: 800,
    });
    assert.equal(r.status, 202);
    const b = await r.json();
    assert.equal(b.recipientType, "phone");
    assert.equal(b.evidenceSource, "phone-signals", "an MSISDN has no chain — never claim one");
    assert.ok(b.route.label.includes("M-PESA"), "phone mode exits via M-PESA");
    assert.equal(b.payout.includes("M-PESA"), true);
  });

  it("ATTACK: M-PESA blocklisted SIM → 403 hard block", async () => {
    const r = await paidPost({
      amountUsdg: 200,
      recipient: "+254712345679",
      phoneKnownBad: true,
    });
    assert.equal(r.status, 403);
    const b = await r.json();
    assert.ok(b.risk.reasons.some((x: string) => x.includes("M-PESA fraud blocklist")));
  });

  it("ATTACK: brand-new SIM + $2000 + velocity burst → 403", async () => {
    const r = await paidPost({
      amountUsdg: 2000,
      recipient: "+254712345680",
      phoneAgeDays: 3,
      velocity24h: 6,
    });
    assert.equal(r.status, 403, "new SIM + high value + velocity must stop");
    const b = await r.json();
    assert.ok(b.risk.reasons.some((x: string) => x.includes("Brand-new SIM")));
  });

  it("CONTROL: established phone → 202 queued, M-PESA exit", async () => {
    const r = await paidPost({
      amountUsdg: 200,
      recipient: "0712345679", // local format — normalised to +254…
      phoneAgeDays: 900,
    });
    assert.equal(r.status, 202);
    const b = await r.json();
    assert.equal(b.recipientType, "phone");
    assert.equal(b.status, "QUEUED");
  });

  // ── Integrity attacks ──────────────────────────────────────

  it("CONTROL: honest transfer (established wallet) → 202 queued", async () => {
    const r = await paidPost({ amountUsdg: 200, recipient: NORMAL, addressAgeDays: 800 });
    assert.equal(r.status, 202);
    const b = await r.json();
    assert.equal(b.status, "QUEUED");
    assert.equal(b.payment.verified, "on-chain");
    assert.match(b.receipt.hash, /^0x[0-9a-f]{64}$/);
  });

  it("ATTACK: tamper a receipt by one field → verify screams TAMPERED", async () => {
    const created = await paidPost({ amountUsdg: 200, recipient: NORMAL, addressAgeDays: 800 });
    const { transfer_id, receipt } = await created.json();

    const memo = await (await fetch(`${base}/api/memo/${transfer_id}`)).json();
    assert.equal(memo.hash, receipt.hash);

    // untampered → passes
    const ok = await (
      await post("/api/memo/verify", { receipt: memo.receipt, hash: memo.hash })
    ).json();
    assert.equal(ok.matches, true);

    // one field altered → digest mismatch
    const bad = await (
      await post("/api/memo/verify", {
        receipt: { ...memo.receipt, amountUsdg: 0.01 },
        hash: memo.hash,
      })
    ).json();
    assert.equal(bad.matches, false);
    assert.match(bad.verdict, /TAMPERED/);
  });

  // ── Infrastructure attacks (last: kills the mock chain) ────

  it("ATTACK: kill the chain → quote 503, payment 503, server still alive", async () => {
    await new Promise<void>((r) => {
      mockChain.close(() => r());
      mockChain.closeAllConnections?.();
    });

    const quote = await fetch(`${base}/v1/quote?corridor=NGN_KES&amount=200`);
    assert.equal(quote.status, 503, "must refuse a quote it cannot verify");
    const qb = await quote.json();
    assert.equal(qb.failClosed, true);

    const transfer = await paidPost({ amountUsdg: 200, recipient: NORMAL, addressAgeDays: 800 });
    assert.equal(transfer.status, 503, "must refuse a payment it cannot verify");
    const tb = await transfer.json();
    assert.equal(tb.failClosed, true);

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200, "the server must survive the chain dying");
  });
});
