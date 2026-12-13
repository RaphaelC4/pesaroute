/**
 * Escrow funding + recipient payout proofs.
 *
 * The rule under test: a wallet transfer may only record an escrow quote
 * whose on-chain event and quotes(quoteId) readback name THIS recipient and
 * THIS principal, still unsettled — and a payout only proves itself with a
 * Transfer event from the configured token to that recipient for that exact
 * amount. No shell-outs: without a key the auto-settle route must refuse
 * before cast is ever considered.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { stopAndRemove } from "./testutil.ts";
import {
  verifyQuoteCreation,
  verifyErc20Transfer,
  QUOTE_CREATED_TOPIC,
  ERC20_TRANSFER_TOPIC,
  type QuoteConfig,
} from "./escrow.ts";
import type { RpcClient } from "../../engine/src/chain.ts";

const RECIPIENT = "0x2222222222222222222222222222222222222222";
const OTHER = "0x4444444444444444444444444444444444444444";
const SENDER = "0x1111111111111111111111111111111111111111";
const ESCROW = "0x924bF9b5292DaA5DD415119cF909a40aEB8B812C";
const TOKEN = "0x7E955252E15c84f5768B83c41a71F9eba181802F";
const TX = "0x" + "ab".repeat(32);
const QUOTE = "0x" + "cd".repeat(32);
const ROUTE = "0x" + "11".repeat(32);
const AMOUNT = 1_000_000n; // 1 USDG in 6-decimal units
const KES_MINOR = 627n;
const EXPIRES = 1_900_000_000;

function hexWord(v: bigint | number): string {
  return BigInt(v).toString(16).padStart(64, "0");
}
function hexAddress(a: string): string {
  return a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

function quoteResult(
  over: { recipient?: string; amountIn?: bigint; settled?: boolean } = {},
): string {
  return (
    "0x" +
    hexAddress(SENDER) +
    hexAddress(over.recipient ?? RECIPIENT) +
    hexWord(over.amountIn ?? AMOUNT) +
    hexWord(KES_MINOR) +
    ROUTE.slice(2) +
    hexWord(EXPIRES) +
    hexWord(over.settled ? 1n : 0n)
  );
}

function quoteReceipt(
  over: Partial<{
    status: string;
    logAddress: string;
    topic: string;
    recipient: string;
    amountIn: bigint;
  }> = {},
) {
  return {
    status: over.status ?? "0x1",
    blockNumber: "0x1234",
    logs: [
      {
        address: over.logAddress ?? ESCROW,
        topics: [
          over.topic ?? QUOTE_CREATED_TOPIC,
          QUOTE,
          "0x" + hexAddress(SENDER),
          "0x" + hexAddress(over.recipient ?? RECIPIENT),
        ],
        data:
          "0x" +
          hexWord(over.amountIn ?? AMOUNT) +
          hexWord(KES_MINOR) +
          ROUTE.slice(2) +
          hexWord(EXPIRES),
      },
    ],
  };
}

function payoutReceipt(
  over: Partial<{
    status: string;
    logAddress: string;
    topic: string;
    from: string;
    to: string;
    amount: bigint;
  }> = {},
) {
  return {
    status: over.status ?? "0x1",
    blockNumber: "0x1235",
    logs: [
      {
        address: over.logAddress ?? TOKEN,
        topics: [
          over.topic ?? ERC20_TRANSFER_TOPIC,
          "0x" + hexAddress(over.from ?? SENDER),
          "0x" + hexAddress(over.to ?? RECIPIENT),
        ],
        data: "0x" + hexWord(over.amount ?? AMOUNT),
      },
    ],
  };
}

function mockRpc(over: { receipt?: any; quote?: string; throws?: boolean } = {}): RpcClient {
  return {
    url: "mock://chain",
    async call<T>(method: string): Promise<T> {
      if (over.throws) throw new Error("RPC unreachable");
      if (method === "eth_getTransactionReceipt") {
        return (over.receipt === undefined ? quoteReceipt() : over.receipt) as T;
      }
      if (method === "eth_call") return (over.quote ?? quoteResult()) as T;
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
}

function cfg(rpc: RpcClient, over: Partial<QuoteConfig> = {}): QuoteConfig {
  return { rpc, escrow: ESCROW, recipient: RECIPIENT, amountUsdgUnits: AMOUNT, ...over };
}

describe("escrow quote verifier", () => {
  it("accepts a createQuote tx for this recipient, amount, and an unsettled quote", async () => {
    const v = await verifyQuoteCreation(cfg(mockRpc()), TX);
    assert.equal(v.ok, true);
    if (!v.ok) return;
    assert.equal(v.details.quoteId, QUOTE);
    assert.equal(v.details.sender.toLowerCase(), SENDER.toLowerCase());
    assert.equal(v.details.recipient.toLowerCase(), RECIPIENT.toLowerCase());
    assert.equal(v.details.amountIn, AMOUNT.toString());
    assert.equal(v.details.amountOut, KES_MINOR.toString());
    assert.equal(v.details.routeId, ROUTE);
    assert.equal(v.details.expiresAt, EXPIRES);
    assert.equal(v.details.blockNumber, "0x1234");
  });

  it("rejects a quote whose recipient is a different wallet", async () => {
    const v = await verifyQuoteCreation(cfg(mockRpc()), TX);
    assert.equal(v.ok, true);
    const other = await verifyQuoteCreation(cfg(mockRpc(), { recipient: OTHER }), TX);
    assert.equal(other.ok, false);
    if (other.ok) return;
    assert.match(other.reason, /not the transfer recipient/);
  });

  it("rejects a quote that escrowed a different principal", async () => {
    const v = await verifyQuoteCreation(cfg(mockRpc(), { amountUsdgUnits: 2_000_000n }), TX);
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /but the transfer is 2000000/);
  });

  it("rejects an already-settled quote (cannot fund a new transfer)", async () => {
    const v = await verifyQuoteCreation(
      cfg(mockRpc({ quote: quoteResult({ settled: true }) })),
      TX,
    );
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /already settled/);
  });

  it("rejects a tx whose QuoteCreated event is not from the escrow", async () => {
    const v = await verifyQuoteCreation(
      cfg(mockRpc({ receipt: quoteReceipt({ logAddress: OTHER }) })),
      TX,
    );
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /no QuoteCreated event/);
  });

  it("rejects a reverted createQuote tx", async () => {
    const v = await verifyQuoteCreation(cfg(mockRpc({ receipt: quoteReceipt({ status: "0x0" }) })), TX);
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /failed on-chain/);
  });

  it("rejects a malformed tx hash without touching the chain", async () => {
    let calls = 0;
    const rpc: RpcClient = {
      url: "mock://chain",
      async call<T>(): Promise<T> {
        calls++;
        return null as T;
      },
    };
    const v = await verifyQuoteCreation(cfg(rpc), "0x123");
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /malformed quote tx hash/);
    assert.equal(calls, 0);
  });

  it("throws on an unreadable chain (route wraps it fail-closed)", async () => {
    await assert.rejects(
      () => verifyQuoteCreation(cfg(mockRpc({ throws: true })), TX),
      /RPC unreachable/,
    );
  });
});

describe("recipient payout verifier", () => {
  const erc20 = (rpc: RpcClient) => ({ rpc, token: TOKEN });
  const expect = { from: SENDER, to: RECIPIENT, amountUnits: AMOUNT };

  it("accepts the exact token transfer from the operator to the recipient", async () => {
    const v = await verifyErc20Transfer(erc20(mockRpc({ receipt: payoutReceipt() })), TX, expect);
    assert.equal(v.ok, true);
    if (!v.ok) return;
    assert.equal(v.details.from.toLowerCase(), SENDER.toLowerCase());
    assert.equal(v.details.to.toLowerCase(), RECIPIENT.toLowerCase());
    assert.equal(v.details.amount, AMOUNT.toString());
    assert.equal(v.details.blockNumber, "0x1235");
  });

  it("rejects a Transfer event from the wrong token", async () => {
    const v = await verifyErc20Transfer(
      erc20(mockRpc({ receipt: payoutReceipt({ logAddress: OTHER }) })),
      TX,
      expect,
    );
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /no Transfer event/);
  });

  it("rejects a payout to a different wallet", async () => {
    const v = await verifyErc20Transfer(
      erc20(mockRpc({ receipt: payoutReceipt({ to: OTHER }) })),
      TX,
      expect,
    );
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /not the transfer recipient/);
  });

  it("rejects a payout with the wrong amount", async () => {
    const v = await verifyErc20Transfer(
      erc20(mockRpc({ receipt: payoutReceipt({ amount: 999_999n }) })),
      TX,
      expect,
    );
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /but the transfer is 1000000/);
  });

  it("rejects a reverted payout tx", async () => {
    const v = await verifyErc20Transfer(
      erc20(mockRpc({ receipt: payoutReceipt({ status: "0x0" }) })),
      TX,
      expect,
    );
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /failed on-chain/);
  });

  it("throws on an unreadable chain (route wraps it fail-closed)", async () => {
    await assert.rejects(
      () => verifyErc20Transfer(erc20(mockRpc({ throws: true })), TX, expect),
      /RPC unreachable/,
    );
  });
});

describe("escrow funding + agent settle (API + mock RPC)", () => {
  const RPC_PORT = "3163";
  const API_PORT = "3162";
  const db = join(tmpdir(), `pesaroute-${API_PORT}-${randomUUID().slice(0, 8)}.db`);
  const ledger = mkdtempSync(join(tmpdir(), "pesaroute-ledger-escrow-"));
  let apiProc: any;
  let rpcServer: Server;
  let base = "";
  let rpcCalls = 0;

  async function waitUp(url: string): Promise<void> {
    for (let i = 0; i < 50; i++) {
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

  async function createWallet(amountUsdg: number, recipient = RECIPIENT): Promise<string> {
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Payment-Signature": `nonce-${amountUsdg}-${Math.random()}`,
      },
      body: JSON.stringify({ amountUsdg, recipient }),
    });
    assert.equal(r.status, 202, "setup: wallet transfer must be created");
    return (await r.json()).transfer_id as string;
  }

  before(async () => {
    rpcServer = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        rpcCalls++;
        let id: unknown = null;
        let method = "";
        try {
          ({ id, method } = JSON.parse(raw || "{}"));
        } catch {
          /* reply with a null result */
        }
        const result =
          method === "eth_getTransactionReceipt"
            ? quoteReceipt()
            : method === "eth_call"
              ? quoteResult()
              : null;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    });
    await new Promise<void>((resolve) => rpcServer.listen(Number(RPC_PORT), "127.0.0.1", resolve));

    const { spawn } = await import("node:child_process");
    apiProc = spawn("node", ["src/server.ts"], {
      cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
      env: {
        ...process.env,
        PORT: API_PORT,
        DATA_DB: db,
        LEDGER_DIR: ledger,
        PAY_TO_ADDRESS: "0xTestTreasury",
        RISK_RPC: "",
        PAY_RPC: "",
        API_TOKEN: "",
        ESCROW_ADDRESS: ESCROW,
        SETTLE_RPC: `http://127.0.0.1:${RPC_PORT}`,
        USDG_TOKEN: TOKEN,
        // no key: auto-settle must refuse before cast is ever spawned
        SETTLE_PRIVATE_KEY: "",
        PRIVATE_KEY: "",
        CAST_BIN: "cast-must-not-run-in-tests",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    base = `http://localhost:${API_PORT}`;
    await waitUp(`${base}/health`);
  });

  after(async () => {
    await stopAndRemove(apiProc, db);
    await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
    rmSync(ledger, { recursive: true, force: true });
  });

  it("records a verified createQuote tx and is idempotent for the same hash", async () => {
    const id = await createWallet(1);
    const r = await fetch(`${base}/v1/transfers/${id}/escrow`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ createQuoteTx: TX }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.transfer_id, id);
    assert.equal(body.status, "QUEUED");
    assert.equal(body.escrow.quoteId, QUOTE);
    assert.equal(body.escrow.amountIn, AMOUNT.toString());
    assert.equal(body.escrow.amountOut, KES_MINOR.toString());
    assert.equal(body.escrow.expiresAt, EXPIRES);

    const after = await (await fetch(`${base}/v1/transfers/${id}`)).json();
    assert.equal(after.escrow.createQuoteTx, TX, "the funding proof is stored on the transfer");
    assert.match(after.routeId, /^0x[0-9a-f]{64}$/, "the transfer carries a bytes32 routeId");

    const replay = await fetch(`${base}/v1/transfers/${id}/escrow`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ createQuoteTx: TX }),
    });
    assert.equal(replay.status, 200, "same funding tx is idempotent");
    assert.match((await replay.json()).note, /already recorded/);
  });

  it("refuses a quote that pays a different wallet (409, nothing recorded)", async () => {
    const id = await createWallet(1, OTHER);
    const r = await fetch(`${base}/v1/transfers/${id}/escrow`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ createQuoteTx: TX }),
    });
    assert.equal(r.status, 409);
    const body = await r.json();
    assert.equal(body.error, "escrow_not_verified");
    assert.match(body.reason, /not the transfer recipient/);
    const after = await (await fetch(`${base}/v1/transfers/${id}`)).json();
    assert.equal(after.escrow, undefined, "an unproven quote is never stored");
  });

  it("rejects a malformed createQuote hash before touching the chain", async () => {
    const id = await createWallet(1);
    const calls = rpcCalls;
    const r = await fetch(`${base}/v1/transfers/${id}/escrow`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ createQuoteTx: "0x123" }),
    });
    assert.equal(r.status, 400);
    assert.equal(rpcCalls, calls, "no chain read for garbage input");
  });

  it("refuses an escrow on a non-wallet transfer", async () => {
    const create = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-phone-escrow" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "+254712345678", phoneAgeDays: 800 }),
    });
    const id = (await create.json()).transfer_id;
    const r = await fetch(`${base}/v1/transfers/${id}/escrow`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ createQuoteTx: TX }),
    });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "not_a_wallet_transfer");
  });

  it("auto-settle without an escrow → 409 escrow_not_funded pointing at /escrow", async () => {
    const id = await createWallet(1);
    const r = await fetch(`${base}/v1/transfers/${id}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(r.status, 409);
    const body = await r.json();
    assert.equal(body.error, "escrow_not_funded");
    assert.match(body.message, /never escrowed/);
    assert.match(body.fund, /\/escrow$/);
  });

  it("auto-settle with a quote but no signing key → 503 fail-closed, still QUEUED", async () => {
    const id = await createWallet(1);
    const funded = await fetch(`${base}/v1/transfers/${id}/escrow`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ createQuoteTx: TX }),
    });
    assert.equal(funded.status, 200);

    const r = await fetch(`${base}/v1/transfers/${id}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(r.status, 503);
    const body = await r.json();
    assert.equal(body.error, "settlement_signing_unavailable");
    assert.equal(body.failClosed, true);

    const after = await (await fetch(`${base}/v1/transfers/${id}`)).json();
    assert.equal(after.status, "QUEUED", "no key means no state change");
    assert.equal(after.walletSettlement, undefined);
    assert.equal(after.walletPayout, undefined);
  });

  it("/health reports verifiable but not signable on this node", async () => {
    const body = await (await fetch(`${base}/health`)).json();
    assert.equal(body.settlement, true);
    assert.equal(body.signing, false);
  });
});
