import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { stopAndRemove } from "./testutil.ts";

// Boot the server on a test port before importing assertions against it
process.env.PORT = "3123";
process.env.PAY_TO_ADDRESS = "0xTestTreasury";

/** Fresh SQLite file per spawned server — persisted state must not leak across runs. */
function freshDb(tag: string): string {
  const p = join(tmpdir(), `pesaroute-${tag}-${randomUUID().slice(0, 8)}.db`);
  rmSync(p, { force: true });
  return p;
}

/**
 * Per-file receipt ledger: spawned servers rewrite the whole JSON on append,
 * so concurrent test FILES would race each other's receipts out of the file.
 * One writer per process — this dir keeps every file's writers to itself.
 */
const LEDGER = mkdtempSync(join(tmpdir(), "pesaroute-ledger-"));
after(() => rmSync(LEDGER, { recursive: true, force: true }));

let base = "";
let serverProc: any;

describe("api", () => {
  const db = freshDb("3123");
  before(async () => {
    const { spawn } = await import("node:child_process");
    serverProc = spawn("node", ["src/server.ts"], {
      cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
      env: { ...process.env, PORT: "3123", DATA_DB: db, LEDGER_DIR: LEDGER },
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

  after(async () => {
    await stopAndRemove(serverProc, db);
  });

  it("GET /health", async () => {
    const r = await fetch(`${base}/health`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.x402, true);
    // no PAY_RPC in this suite -> the node cannot verify an escrow release
    assert.equal(body.settlement, false);
  });

  it("GET /v1/quote returns ranked routes", async () => {
    const r = await fetch(`${base}/v1/quote?corridor=NGN_KES&amount=200`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(body.routes.length >= 1);
    assert.ok(body.routes[0].totalCostUsdg <= body.routes[body.routes.length - 1].totalCostUsdg);
  });

  it("GET /v1/quote below break-even → 400 naming the minimum (never a negative payout)", async () => {
    const r = await fetch(`${base}/v1/quote?corridor=NGN_KES&amount=0.05`);
    assert.equal(r.status, 400, "an amount that can't cover its own fee is a client error");
    const body = await r.json();
    assert.match(body.error, /below break-even/);
    assert.match(body.error, /send more than \d/);
  });

  it("GET /v1/quote?coverFees=1 lets a $1 send pay the recipient in full", async () => {
    const r = await fetch(`${base}/v1/quote?corridor=NGN_KES&amount=1&coverFees=1&payout=phone`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.coverFees, true);
    assert.equal(body.requestedUsdg, 1);
    assert.ok(body.amountInUsdg > 1, "sender's debit includes the rail fee");
    assert.ok(body.routes[0].amountOutMinor > 0, "recipient is paid, not a negative amount");
  });

  it("GET /v1/agent/plan returns the agent's 3-tool trace", async () => {
    const r = await fetch(
      `${base}/v1/agent/plan?corridor=NGN_KES&amount=200&payout=phone&recipient=%2B254720999999`,
    );
    assert.equal(r.status, 200);
    const plan = await r.json();
    assert.equal(plan.ok, true);
    assert.equal(plan.mode, "deterministic");
    assert.deepEqual(
      plan.steps.map((s: any) => s.tool),
      ["get_quote", "assess_risk", "execute"],
    );
    assert.ok(plan.steps.every((s: any) => s.status === "done" && s.observation));
    assert.ok(plan.quote.routes.length >= 1);
    assert.equal(plan.risk.verdict, "PASS");
    assert.equal(plan.transfer.status, "AWAITING_SIGNATURE");
    assert.match(plan.steps[0].observation, /Priced \d+ route/);
  });

  it("GET /v1/agent/plan reports a refusal as a step, not a crash", async () => {
    // $1 in deduct mode is below the rail's break-even: the agent must show
    // WHY it stopped, and the remaining steps must be skipped.
    const r = await fetch(
      `${base}/v1/agent/plan?corridor=NGN_KES&amount=1&payout=phone&recipient=%2B254720999999`,
    );
    assert.equal(r.status, 200);
    const plan = await r.json();
    assert.equal(plan.ok, false);
    assert.equal(plan.refused.tool, "get_quote");
    assert.match(plan.refused.message, /below break-even/);
    assert.deepEqual(
      plan.steps.map((s: any) => s.status),
      ["refused", "skipped", "skipped"],
    );
  });

  it("GET /v1/agent/plan?coverFees=1 plans a $1 send the sender pays fees on", async () => {
    const r = await fetch(
      `${base}/v1/agent/plan?corridor=NGN_KES&amount=1&payout=phone&recipient=%2B254720999999&coverFees=1`,
    );
    assert.equal(r.status, 200);
    const plan = await r.json();
    assert.equal(plan.ok, true);
    assert.ok(plan.quote.amountInUsdg > 1);
    assert.ok(plan.transfer.payoutMinor > 0);
  });

  it("GET /v1/agent/plan rejects an invalid recipient before running tools", async () => {
    const r = await fetch(
      `${base}/v1/agent/plan?corridor=NGN_KES&amount=200&payout=phone&recipient=not-a-recipient`,
    );
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, "invalid_recipient");
  });

  it("POST /v1/transfers below break-even → 400 before the payment gate", async () => {
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountUsdg: 0.05, recipient: "0x2222222222222222222222222222222222222222" }),
    });
    assert.equal(r.status, 400, "must refuse before asking anyone to pay a fee");
    const body = await r.json();
    assert.match(body.error, /below break-even/);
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
    // The on-chain exit pays USDG, not KES: the quote's net is 199.02, and
    // the 202 must carry it so the sender's wallet can lock it in createQuote.
    assert.ok(body.amountOutUsdg > 190 && body.amountOutUsdg < 200, `net USDG: ${body.amountOutUsdg}`);
    assert.equal(body.amountOutKes, undefined, "a wallet payout has no KES leg");
  });

  it("POST /v1/transfers accepts a coverFees grossed debit and pays the requested $1", async () => {
    const quote = await (
      await fetch(`${base}/v1/quote?corridor=NGN_KES&amount=1&payout=phone&coverFees=1&recipient=%2B254720999999`)
    ).json();
    assert.ok(quote.amountInUsdg > 1, "the sender's debit carries the rail fee");
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-cover" },
      body: JSON.stringify({
        amountUsdg: quote.amountInUsdg,
        recipient: "+254720999999",
        phoneAgeDays: 30,
      }),
    });
    assert.equal(r.status, 202);
    const body = await r.json();
    // Re-quoting the grossed debit in deduct mode must land on exactly the
    // payout the user asked for ($1 worth), never double-charge the fee.
    assert.equal(body.route.amountOutMinor, quote.routes[0].amountOutMinor);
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

  // ── Pay-with (modelled in-leg: NGN/KES → USDG settles under the hood) ──

  it("payWith NGN → modelled conversion recorded on response, transfer and receipt", async () => {
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-pw-ngn" },
      body: JSON.stringify({
        amountUsdg: 25,
        recipient: "0x2222222222222222222222222222222222222222",
        addressAgeDays: 800,
        priorTxCount: 42,
        payWith: "NGN",
      }),
    });
    assert.equal(r.status, 202);
    const body = await r.json();
    assert.equal(body.payWith.currency, "NGN");
    assert.equal(body.payWith.amountLocal, 41_250); // 25 USDG × 1650
    assert.equal(body.payWith.rate, 1650);
    assert.equal(body.payWith.modelled, true, "honest label — this is a modelled on-ramp");
    assert.match(body.payWith.note, /modelled NGN on-ramp/);
    assert.equal(body.amountUsdg, 25, "USDG still settles under the hood");

    // stored on the transfer for the tape
    const t = await (await fetch(`${base}/v1/transfers/${body.transfer_id}`)).json();
    assert.equal(t.payWith.currency, "NGN");
    assert.equal(t.payWith.amountLocal, 41_250);

    // part of the signed receipt bytes — verify must still pass
    const memo = await (await fetch(`${base}/api/memo/${body.transfer_id}`)).json();
    assert.equal(memo.receipt.payWith.currency, "NGN");
    const v = await (
      await fetch(`${base}/api/memo/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ receipt: memo.receipt, hash: memo.hash }),
      })
    ).json();
    assert.equal(v.matches, true, "payWith rides inside the signed receipt");
  });

  it("payWith KES → corridor rate; default USDG transfers carry no payWith field", async () => {
    const kes = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-pw-kes" },
      body: JSON.stringify({
        amountUsdg: 25,
        recipient: "0x2222222222222222222222222222222222222222",
        addressAgeDays: 800,
        priorTxCount: 42,
        payWith: "KES",
      }),
    });
    assert.equal(kes.status, 202);
    const kb = await kes.json();
    assert.equal(kb.payWith.currency, "KES");
    assert.equal(kb.payWith.amountLocal, 3235); // 25 × 129.4
    assert.equal(kb.payWith.rate, 129.4);

    const plain = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-pw-usdg" },
      body: JSON.stringify({
        amountUsdg: 25,
        recipient: "0x2222222222222222222222222222222222222222",
        addressAgeDays: 800,
        priorTxCount: 42,
      }),
    });
    assert.equal(plain.status, 202);
    assert.equal((await plain.json()).payWith, undefined, "USDG is the default — no field invented");
  });

  it("unknown payWith → 400 BEFORE the payment gate (no burnable request)", async () => {
    // deliberately NO payment header: validation must fire before the 402
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        amountUsdg: 25,
        recipient: "0x2222222222222222222222222222222222222222",
        payWith: "EUR",
      }),
    });
    assert.equal(r.status, 400);
    const body = await r.json();
    assert.match(body.error, /payWith/);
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

  it("GET /v1/transfers lists live transfers (wallet activity)", async () => {
    const r = await fetch(`${base}/v1/transfers`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(body.count >= 1);
    const entry = body.transfers.find((x: any) => x.id === createdId);
    assert.ok(entry, "created transfer must be in the list");
    // this fixture scores PASS → created straight into QUEUED
    assert.equal(entry.status, "QUEUED");
    // newest first — the wallet rail shows recent activity
    const times = body.transfers.map((x: any) => x.createdAt);
    assert.deepEqual(times, [...times].sort((a: number, b: number) => b - a));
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

  it("GET / serves the product UI (one page: form + receipt tape)", async () => {
    const r = await fetch(`${base}/`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type") ?? "", /text\/html/);
    const html = await r.text();
    assert.match(html, /PesaRoute/);
    assert.match(html, /page-send/, "UI must have the send form");
    assert.match(html, /receiptPane/, "UI must have the receipt tape");
    assert.match(html, /Nothing is sent until you check the details and approve\./,
      "UI must carry the approval footer");
  });

  it("GET /deck serves the 8-slide pitch deck", async () => {
    const r = await fetch(`${base}/deck`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type") ?? "", /text\/html/);
    const html = await r.text();
    assert.match(html, /Send money like/);
    assert.match(html, /USDG pivot/, "architecture slide must be in the deck");
    const slides = html.match(/class="slide/g)?.length ?? 0;
    assert.equal(slides, 8, "deck must have exactly 8 slides");
  });

  // ── GET /fonts/*.woff2 (self-hosted type: the demo has no network) ──
  it("GET /fonts/Geist-Variable.woff2 → 200, a real woff2, cacheable", async () => {
    const r = await fetch(`${base}/fonts/Geist-Variable.woff2`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "font/woff2");
    assert.match(r.headers.get("cache-control") ?? "", /immutable/);
    const head = new Uint8Array(await r.arrayBuffer());
    // wOF2 magic — a JSON error body would fail this instantly.
    assert.deepEqual([...head.slice(0, 4)], [0x77, 0x4f, 0x46, 0x32]);
  });

  it("GET /fonts/GeistMono-Variable.woff2 → 200 (both families shipped)", async () => {
    const r = await fetch(`${base}/fonts/GeistMono-Variable.woff2`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "font/woff2");
    const head = new Uint8Array(await r.arrayBuffer());
    assert.deepEqual([...head.slice(0, 4)], [0x77, 0x4f, 0x46, 0x32]);
  });

  it("fonts are an allowlist: unknown names and path traversal → 404", async () => {
    assert.equal((await fetch(`${base}/fonts/Evil.woff2`)).status, 404);
    // Encoded ../ must never resolve to a real file outside web/fonts.
    const escape = await fetch(`${base}/fonts/..%2f..%2fpackage.json`);
    assert.equal(escape.status, 404);
    const body = await escape.text();
    assert.ok(!body.includes("devDependencies"), "no repo file may leak");
    // A malformed escape is a 404, not an uncaught URIError → 500.
    assert.equal((await fetch(`${base}/fonts/%zz`)).status, 404);
  });

  // ── POST /v1/assess (risk pre-check, free) ────────────────
  it("POST /v1/assess phone → PASS with phone-signals evidence", async () => {
    const r = await fetch(`${base}/v1/assess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: "+254712345678", amountUsdg: 200, phoneAgeDays: 800 }),
    });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.verdict, "PASS");
    assert.equal(b.recipientType, "phone");
    assert.equal(b.evidenceSource, "phone-signals");
    assert.equal(b.recipient, "+254712345678", "normalised E.164 comes back");
    assert.match(b.action, /Proceed/);
  });

  it("POST /v1/assess blocklisted SIM → BLOCK with the payout veto", async () => {
    const r = await fetch(`${base}/v1/assess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: "0712345678", amountUsdg: 200, phoneKnownBad: true }),
    });
    assert.equal(r.status, 200, "assessment itself succeeds — the verdict is the answer");
    const b = await r.json();
    assert.equal(b.verdict, "BLOCK");
    assert.equal(b.recipient, "+254712345678", "local format normalised");
    assert.match(b.action, /DO NOT payout/);
  });

  it("POST /v1/assess invalid recipient → 400 with hint", async () => {
    const r = await fetch(`${base}/v1/assess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: "DROP TABLE", amountUsdg: 200 }),
    });
    assert.equal(r.status, 400);
    const b = await r.json();
    assert.equal(b.error, "invalid_recipient");
    assert.match(b.hint, /\+254/);
  });

  it("POST /v1/assess missing fields → 400", async () => {
    const r = await fetch(`${base}/v1/assess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: "+254712345678" }),
    });
    assert.equal(r.status, 400);
  });
});

// ── Fail-closed: RISK_RPC configured but dead → transfer refused ──
describe("api fail-closed (RISK_RPC down)", () => {
  let proc: any;
  const base = "http://localhost:3124";
  const db = freshDb("3124");

  before(async () => {
    const { spawn } = await import("node:child_process");
    proc = spawn("node", ["src/server.ts"], {
      cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
      env: {
        ...process.env,
        PORT: "3124",
        DATA_DB: db,
        LEDGER_DIR: LEDGER,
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

  after(async () => {
    await stopAndRemove(proc, db);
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

  it("GET /v1/quote below break-even → 400 even with a dead QUOTE_RPC (not 503)", async () => {
    // The pure-math pre-check runs before failClosed, so a client error
    // is never misreported as an infrastructure failure.
    const r = await fetch(`${base}/v1/quote?corridor=NGN_KES&amount=0.05`);
    assert.equal(r.status, 400);
    const body = await r.json();
    assert.match(body.error, /below break-even/);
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

  it("registered fresh SIM needs no client hint → server-side age lands on REVIEW", async () => {
    // The Send form has no example chips any more: typing the registered
    // fresh-balance MSISDN plus 1,900 USDG must still hit REVIEW, because
    // the API knows that sandbox SIM is two days old.
    const a = await fetch(`${base}/v1/assess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: "+254720999999", amountUsdg: 1900 }),
    });
    assert.equal(a.status, 200);
    const assessed = await a.json();
    assert.equal(assessed.verdict, "REVIEW", "no phoneAgeDays in the body — the lookup supplied it");
    assert.equal(assessed.riskScore, 45);

    const create = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-sim-age" },
      body: JSON.stringify({ amountUsdg: 1900, recipient: "+254720999999" }),
    });
    assert.equal(create.status, 202);
    const { transfer_id: id } = await create.json();
    const status = await (await fetch(`${base}/v1/transfers/${id}`)).json();
    assert.equal(status.status, "REVIEW", "the created transfer waits for a human, not a guess");
  });

  it("payout without DARAJA creds → 503 fail-closed, transfer stays QUEUED", async () => {
    // this server has no DARAJA_* vars — the payout leg must refuse
    const create = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-pay" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "+254712345678", phoneAgeDays: 800 }),
    });
    assert.equal(create.status, 202);
    const id = (await create.json()).transfer_id;

    const r = await fetch(`${base}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 503, "unconfigured payout must fail closed");
    const body = await r.json();
    assert.equal(body.failClosed, true);
    assert.match(body.reason, /DARAJA/);

    const status = await (await fetch(`${base}/v1/transfers/${id}`)).json();
    assert.equal(status.status, "QUEUED", "nothing may be marked paid without creds");
  });

  it("POST /v1/assess with a wallet + dead chain → 503 fail-closed", async () => {
    const r = await fetch(`${base}/v1/assess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        recipient: "0x1111111111111111111111111111111111111111",
        amountUsdg: 200,
      }),
    });
    assert.equal(r.status, 503, "must refuse, never score blind");
    const body = await r.json();
    assert.equal(body.failClosed, true);

    // phones are unaffected — no chain needed
    const phone = await fetch(`${base}/v1/assess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: "+254712345678", amountUsdg: 200, phoneAgeDays: 800 }),
    });
    assert.equal(phone.status, 200);
    assert.equal((await phone.json()).evidenceSource, "phone-signals");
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
  const db = freshDb("3129");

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
        DATA_DB: db,
        LEDGER_DIR: LEDGER,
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

  after(async () => {
    try {
      mockRpc?.closeAllConnections?.();
      mockRpc?.close();
    } catch {
      /* already closed */
    }
    await stopAndRemove(apiProc, db);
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
    assert.equal(body.x402.accepts[0].maxAmountRequired, "50000"); // 0.05 USDG, 6 decimals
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

// ── M-PESA payout leg (Daraja sandbox mock, real HTTP) ──────────
describe("api M-PESA payout (Daraja mock)", () => {
  const apiBase = "http://localhost:3126";
  const DARAJA_BASE = "http://127.0.0.1:3125";
  const db = freshDb("3126");
  let apiProc: any;
  let mockProc: any;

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

  async function createPhone(recipient: string, extra: Record<string, unknown> = {}) {
    const r = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": `nonce-${recipient}` },
      body: JSON.stringify({ amountUsdg: 200, recipient, phoneAgeDays: 800, ...extra }),
    });
    assert.equal(r.status, 202, `setup: transfer for ${recipient} must be created`);
    return (await r.json()).transfer_id as string;
  }

  before(async () => {
    const { spawn } = await import("node:child_process");
    const cwd = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

    mockProc = spawn("node", ["src/mocks/daraja.ts", "3125"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    await waitUp(`${DARAJA_BASE}/oauth/v1/generate?grant_type=client_credentials`);

    apiProc = spawn("node", ["src/server.ts"], {
      cwd,
      env: {
        ...process.env,
        PORT: "3126",
        DATA_DB: db,
        LEDGER_DIR: LEDGER,
        PAY_TO_ADDRESS: "0xTestTreasury",
        DARAJA_CONSUMER_KEY: "mock-key",
        DARAJA_CONSUMER_SECRET: "mock-secret",
        DARAJA_SHORTCODE: "174379",
        DARAJA_INITIATOR_NAME: "pesaroute",
        DARAJA_SECURITY_CREDENTIAL: "mock-encrypted",
        DARAJA_BASE_URL: DARAJA_BASE,
        DARAJA_RESULT_URL: "https://example.test/result",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitUp(`${apiBase}/health`);
  });

  after(async () => {
    mockProc?.kill();
    await stopAndRemove(apiProc, db);
  });

  it("phone transfer → payout → 200 PAYOUT_SUBMITTED (Daraja ack), not PAID yet", async () => {
    const id = await createPhone("+254712345678");
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 200);
    const body = await r.json();
    // accepted ≠ paid: Daraja processes async and reports via ResultURL
    assert.equal(body.status, "PAYOUT_SUBMITTED");
    assert.match(body.mpesa.conversationId, /^AG-MOCK-\d+$/);
    assert.match(body.note, /ResultURL callback/);

    const status = await (await fetch(`${apiBase}/v1/transfers/${id}`)).json();
    assert.equal(status.status, "PAYOUT_SUBMITTED");
    assert.equal(status.mpesa.conversationId, body.mpesa.conversationId);
    assert.ok(status.amountOutKes > 0, "KES amount must be stored for the payout");
  });

  it("local-format recipient is normalised before the B2C call", async () => {
    const id = await createPhone("0799887766"); // local format
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 200);
    // mock rejects any PartyB that isn't 254[17]xxxxxxxx — reaching
    // PAYOUT_SUBMITTED proves the MSISDN was normalised correctly
    const body = await r.json();
    assert.equal(body.status, "PAYOUT_SUBMITTED");
  });

  it("ResultURL callback (ResultCode 0) → PAID with transaction id", async () => {
    const id = await createPhone("+254711122233");
    const payout = await (await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" })).json();
    const cid = payout.mpesa.conversationId;

    const cb = await fetch(`${apiBase}/api/daraja/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        Result: {
          ResultType: 0,
          ResultCode: 0,
          ResultDesc: "The service request is processed successfully.",
          ConversationID: cid,
          TransactionID: "LK1234567",
        },
      }),
    });
    assert.equal(cb.status, 200);
    assert.equal((await cb.json()).status, "PAID");

    const status = await (await fetch(`${apiBase}/v1/transfers/${id}`)).json();
    assert.equal(status.status, "PAID");
    assert.equal(status.mpesa.transactionId, "LK1234567");
  });

  it("replaying the same callback is idempotent (stays PAID)", async () => {
    const id = await createPhone("+254733344455");
    const payout = await (await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" })).json();
    const body = JSON.stringify({
      Result: { ResultCode: 0, ResultDesc: "ok", ConversationID: payout.mpesa.conversationId },
    });
    const post = () =>
      fetch(`${apiBase}/api/daraja/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
    assert.equal((await (await post()).json()).status, "PAID");
    assert.equal((await (await post()).json()).status, "PAID"); // again
    const status = await (await fetch(`${apiBase}/v1/transfers/${id}`)).json();
    assert.equal(status.status, "PAID");
  });

  it("failure callback (ResultCode != 0) → PAYOUT_FAILED, never PAID", async () => {
    const id = await createPhone("+254755566677");
    const payout = await (await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" })).json();
    const cb = await fetch(`${apiBase}/api/daraja/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        Result: { ResultCode: 1032, ResultDesc: "Recipient not found", ConversationID: payout.mpesa.conversationId },
      }),
    });
    assert.equal((await cb.json()).status, "PAYOUT_FAILED");
    const status = await (await fetch(`${apiBase}/v1/transfers/${id}`)).json();
    assert.equal(status.status, "PAYOUT_FAILED");
    assert.match(status.mpesa.resultDesc, /Recipient not found/);
  });

  it("malformed callback → 400, transfer untouched (can't be fooled into paid)", async () => {
    const id = await createPhone("+254766677788");
    const payout = await (await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" })).json();

    const bad1 = await fetch(`${apiBase}/api/daraja/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    });
    assert.equal(bad1.status, 400);

    const bad2 = await fetch(`${apiBase}/api/daraja/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ Result: { ResultCode: "0", ConversationID: payout.mpesa.conversationId } }),
    });
    assert.equal(bad2.status, 400, "string ResultCode must not parse");

    const status = await (await fetch(`${apiBase}/v1/transfers/${id}`)).json();
    assert.equal(status.status, "PAYOUT_SUBMITTED", "bad callbacks must not change state");
  });

  it("callback for unknown conversation → 404", async () => {
    const r = await fetch(`${apiBase}/api/daraja/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ Result: { ResultCode: 0, ConversationID: "AG-DOES-NOT-EXIST" } }),
    });
    assert.equal(r.status, 404);
  });

  it("Daraja refusal (1032 recipient not found) → 503 fail-closed, stays QUEUED", async () => {
    // mock refuses this exact MSISDN, like the real API would
    const id = await createPhone("+254700000066");
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 503, "refused payout must fail closed");
    const body = await r.json();
    assert.equal(body.failClosed, true);
    assert.match(body.reason, /Recipient not found/);
    const status = await (await fetch(`${apiBase}/v1/transfers/${id}`)).json();
    assert.equal(status.status, "QUEUED", "transfer must stay payable for a retry");
  });

  it("wallet transfer → 409 (settles on-chain, no M-PESA leg)", async () => {
    const create = await fetch(`${apiBase}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-wallet" },
      body: JSON.stringify({
        amountUsdg: 200,
        recipient: "0x2222222222222222222222222222222222222222",
        addressAgeDays: 800,
        priorTxCount: 42,
      }),
    });
    assert.equal(create.status, 202);
    const id = (await create.json()).transfer_id;
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 409);
    const body = await r.json();
    assert.equal(body.error, "wallet_transfer_settles_on_chain");
  });

  it("REVIEW transfer → 409 manual_review_required (level-B: human first)", async () => {
    const id = await createPhone("+254777788899", { phoneAgeDays: 3, amountUsdg: 2000 });
    const status0 = await (await fetch(`${apiBase}/v1/transfers/${id}`)).json();
    assert.equal(status0.status, "REVIEW", "setup: high-value new SIM must land in REVIEW");
    const r = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(r.status, 409);
    const body = await r.json();
    assert.equal(body.error, "manual_review_required");
    assert.match(body.message, /human must approve/);

    // level-B: the human signs ONCE, then the payout leg opens
    const approve = await fetch(`${apiBase}/v1/transfers/${id}/approve`, {
      method: "POST",
      headers: { "X-Approver": "ada@pesaroute" },
    });
    assert.equal(approve.status, 200);
    const ab = await approve.json();
    assert.equal(ab.status, "QUEUED");
    assert.equal(ab.approvedBy, "ada@pesaroute", "approver must be recorded");

    const after = await (await fetch(`${apiBase}/v1/transfers/${id}`)).json();
    assert.equal(after.status, "QUEUED");
    assert.equal(after.approvedBy, "ada@pesaroute");

    // now the payout goes through — the gate unblocked it
    const payout = await fetch(`${apiBase}/v1/transfers/${id}/payout`, { method: "POST" });
    assert.equal(payout.status, 200);
    assert.equal((await payout.json()).status, "PAYOUT_SUBMITTED");
  });

  it("approve a non-REVIEW transfer → 409, state untouched", async () => {
    const id = await createPhone("+254712300011"); // PASS → QUEUED
    const r = await fetch(`${apiBase}/v1/transfers/${id}/approve`, { method: "POST" });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "not_in_review");
    const status = await (await fetch(`${apiBase}/v1/transfers/${id}`)).json();
    assert.equal(status.status, "QUEUED");
    assert.equal(status.approvedBy, undefined, "approval must not appear on non-REVIEW transfers");
  });

  it("approve unknown transfer → 404", async () => {
    const r = await fetch(`${apiBase}/v1/transfers/no-such-id/approve`, { method: "POST" });
    assert.equal(r.status, 404);
  });

  it("payout of unknown transfer → 404", async () => {
    const r = await fetch(`${apiBase}/v1/transfers/no-such-id/payout`, { method: "POST" });
    assert.equal(r.status, 404);
  });
});
