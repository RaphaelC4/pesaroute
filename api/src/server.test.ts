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
      body: JSON.stringify({ amountUsdg: 200, recipient: "0x2222222222222222222222222222222222222222" }),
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
        recipient: "0x2222222222222222222222222222222222222222",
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
      body: JSON.stringify({ amountUsdg: 200, recipient: "0x3333333333333333333333333333333333333333", knownBad: true }),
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
        QUOTE_RPC: "http://127.0.0.1:9", // dead endpoint on purpose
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

  it("rejects malformed recipients at validation (400, before payment or RPC)", async () => {
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-y" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "not-an-address" }),
    });
    assert.equal(r.status, 400, "must fail validation before touching anything");
    const body = await r.json();
    assert.equal(body.error, "invalid_recipient");
    assert.match(body.hint, /\+254/);
  });

  it("GET /v1/quote refuses when gas evidence can't be read (503)", async () => {
    const r = await fetch(`${base}/v1/quote?corridor=NGN_KES&amount=200`);
    assert.equal(r.status, 503, "must not serve a quote dressed up as a chain read");
    const body = await r.json();
    assert.equal(body.failClosed, true);
    assert.match(body.reason, /failing closed/);
  });

  it("phone transfers are unaffected by a dead risk chain (no chain read needed)", async () => {
    // RISK_RPC is dead in this suite — a wallet would be refused, but a
    // phone recipient never touches the chain: phone signals instead.
    const wallet = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-w" },
      body: JSON.stringify({
        amountUsdg: 200,
        recipient: "0x1111111111111111111111111111111111111111",
        addressAgeDays: 800,
      }),
    });
    assert.equal(wallet.status, 503, "wallet with dead chain must fail closed");

    const phone = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-p" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "+254712345678", phoneAgeDays: 800 }),
    });
    assert.equal(phone.status, 202, "phone payout must proceed on phone signals");
    const body = await phone.json();
    assert.equal(body.evidenceSource, "phone-signals");
    assert.equal(body.recipientType, "phone");
  });
});

// ── Real x402: payment verified against the chain ────────────
describe("api x402 on-chain payment verification", () => {
  const TOPIC_TRANSFER =
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const PAY_TO = "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const TOKEN = "0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
  const FROM = "0x1111111111111111111111111111111111111111";
  const VALID_TX = "0x" + "aa".repeat(32);
  const UNKNOWN_TX = "0x" + "cc".repeat(32);

  const topic = (a: string) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
  const validReceipt = {
    status: "0x1",
    blockNumber: "0x100",
    logs: [
      {
        address: TOKEN,
        topics: [TOPIC_TRANSFER, topic(FROM), topic(PAY_TO)],
        data: "0x" + (1_000_000n).toString(16).padStart(64, "0"), // 1 USDG
      },
    ],
  };

  let mockRpc: any;
  let apiProc: any;
  const base = "http://localhost:3129";

  const post = (txHash: string) =>
    fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": txHash },
      body: JSON.stringify({
        amountUsdg: 200,
        recipient: "0x2222222222222222222222222222222222222222",
        addressAgeDays: 800,
        priorTxCount: 42,
      }),
    });

  before(async () => {
    const { spawn } = await import("node:child_process");
    const { createServer } = await import("node:http");

    // Mock chain: answers eth_getTransactionReceipt per tx hash + eth_gasPrice
    mockRpc = createServer((req, res) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        try {
          const { id, method, params } = JSON.parse(data);
          const result =
            method === "eth_gasPrice"
              ? "0x3b9aca00" // 1 gwei
              : method === "eth_getTransactionReceipt" &&
                  String(params?.[0]).toLowerCase() === VALID_TX
                ? validReceipt
                : null;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
        } catch {
          res.statusCode = 500;
          res.end("{}");
        }
      });
    });
    await new Promise<void>((r) => mockRpc.listen(3128, r));

    apiProc = spawn("node", ["src/server.ts"], {
      cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
      env: {
        ...process.env,
        PORT: "3129",
        PAY_RPC: "http://127.0.0.1:3128",
        QUOTE_RPC: "http://127.0.0.1:3128",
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
    throw new Error("x402 server did not start");
  });

  after(() => {
    apiProc?.kill();
    try {
      mockRpc?.closeAllConnections?.();
      mockRpc?.close();
    } catch {
      /* already closed */
    }
  });

  it("accepts a proven on-chain payment → 202 with on-chain proof", async () => {
    const r = await post(VALID_TX);
    assert.equal(r.status, 202);
    const body = await r.json();
    assert.equal(body.payment.verified, "on-chain");
    assert.equal(body.payment.txHash, VALID_TX);
    assert.equal(body.payment.amount, "1000000");
    assert.equal(body.payment.blockNumber, "0x100");
  });

  it("rejects replaying the same payment tx (single-use)", async () => {
    const r = await post(VALID_TX);
    assert.equal(r.status, 402, "a consumed payment must not pay twice");
    const body = await r.json();
    assert.match(body.x402.error, /already used \(replay\)/);
  });

  it("rejects an unknown/unmined payment tx → 402", async () => {
    const r = await post(UNKNOWN_TX);
    assert.equal(r.status, 402);
    const body = await r.json();
    assert.match(body.x402.error, /not found on-chain/);
  });

  it("rejects a malformed tx hash → 402", async () => {
    const r = await post("nonce-not-a-tx");
    assert.equal(r.status, 402);
    const body = await r.json();
    assert.match(body.x402.error, /malformed/);
  });

  it("402 quote advertises exact x402 terms", async () => {
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "0x2222222222222222222222222222222222222222" }),
    });
    assert.equal(r.status, 402);
    const body = await r.json();
    assert.equal(body.x402.accepts[0].payTo, PAY_TO);
    assert.equal(body.x402.accepts[0].maxAmountRequired, "500000"); // 0.5 USDG, 6 decimals
  });

  it("GET /v1/quote carries real gas evidence from the chain", async () => {
    const r = await fetch(`${base}/v1/quote?corridor=NGN_KES&amount=200`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.evidence.gas.gwei, 1); // mock chain says 1 gwei
    assert.match(body.evidence.gas.source, /chain:http:\/\/127\.0\.0\.1:3128/);
    assert.ok(
      body.routes.every((x: any) => x.gasCostUsdg > 0),
      "live gas must fold into every route's cost",
    );
    assert.match(body.evidence.fx.source, /modelled/); // FX is honestly labelled
  });

  it("payment RPC dead → 503 fail-closed, never a blind accept", async () => {
    // kill the mock chain (keep-alive sockets would otherwise hold the door)
    await new Promise<void>((r) => {
      mockRpc.close(() => r());
      mockRpc.closeAllConnections?.();
    });
    const r = await post(VALID_TX);
    assert.equal(r.status, 503, "unverifiable payment must be refused");
    const body = await r.json();
    assert.equal(body.failClosed, true);
    assert.match(body.reason, /failing closed/);
  });
});
