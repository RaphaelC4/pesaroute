/**
 * Wallet-exit settlement proof — unit tests for the verifier plus an
 * end-to-end HTTP test against a mock JSON-RPC node.
 *
 * The rule under test: a wallet transfer becomes PAID only when a real
 * settle() transaction proves the escrow released THIS transfer's amount
 * to THIS recipient. A yes-man callback would pass none of the negatives.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { stopAndRemove } from "./testutil.ts";
import { verifySettlement, SETTLED_TOPIC, type SettlementConfig } from "./settle.ts";
import type { RpcClient } from "../../engine/src/chain.ts";

const RECIPIENT = "0x2222222222222222222222222222222222222222";
const SENDER = "0x1111111111111111111111111111111111111111";
const ESCROW = "0x924bF9b5292DaA5DD415119cF909a40aEB8B812C";
const TX = "0x" + "ab".repeat(32);
const QUOTE = "0x" + "cd".repeat(32);
const AMOUNT = 200_000_000n; // 200 USDG in 6-decimal units

function hexWord(v: bigint): string {
  return v.toString(16).padStart(64, "0");
}
function hexAddress(a: string): string {
  return a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

function quoteResult(
  recipient = RECIPIENT,
  amountIn = AMOUNT,
  settled = true,
): string {
  return (
    "0x" +
    hexAddress(SENDER) +
    hexAddress(recipient) +
    hexWord(amountIn) +
    hexWord(32_777_250n) +
    hexWord(0n) +
    hexWord(1_800_000_000n) +
    hexWord(settled ? 1n : 0n)
  );
}

function receipt(
  over: Partial<{ status: string; logAddress: string; topic: string; amountIn: bigint }> = {},
) {
  return {
    status: over.status ?? "0x1",
    blockNumber: "0x1234",
    logs: [
      {
        address: over.logAddress ?? ESCROW,
        topics: [over.topic ?? SETTLED_TOPIC, QUOTE, "0x" + hexWord(0n)],
        data: "0x" + hexWord(over.amountIn ?? AMOUNT) + hexWord(32_777_250n),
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
        return (over.receipt === undefined ? receipt() : over.receipt) as T;
      }
      if (method === "eth_call") return (over.quote ?? quoteResult()) as T;
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
}

function cfg(rpc: RpcClient, over: Partial<SettlementConfig> = {}): SettlementConfig {
  return { rpc, escrow: ESCROW, recipient: RECIPIENT, amountUsdgUnits: AMOUNT, ...over };
}

describe("wallet settlement verifier", () => {
  it("accepts a settle() tx whose quote matches recipient + amount", async () => {
    const v = await verifySettlement(cfg(mockRpc()), TX);
    assert.equal(v.ok, true);
    if (!v.ok) return;
    assert.equal(v.details.quoteId, QUOTE);
    assert.equal(v.details.recipient.toLowerCase(), RECIPIENT.toLowerCase());
    assert.equal(v.details.amountIn, AMOUNT.toString());
    assert.equal(v.details.blockNumber, "0x1234");
  });

  it("rejects a reverted transaction", async () => {
    const v = await verifySettlement(cfg(mockRpc({ receipt: receipt({ status: "0x0" }) })), TX);
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /failed on-chain/);
  });

  it("rejects a tx with no Settled event from the escrow", async () => {
    const v = await verifySettlement(
      cfg(mockRpc({ receipt: receipt({ logAddress: "0x3333333333333333333333333333333333333333" }) })),
      TX,
    );
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /no Settled event/);
  });

  it("rejects a tx carrying an unrelated event topic", async () => {
    const v = await verifySettlement(
      cfg(mockRpc({ receipt: receipt({ topic: "0x" + "ee".repeat(32) }) })),
      TX,
    );
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /no Settled event/);
  });

  it("rejects a settled quote for a different recipient", async () => {
    const v = await verifySettlement(
      cfg(mockRpc({ quote: quoteResult("0x4444444444444444444444444444444444444444") })),
      TX,
    );
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /not the transfer recipient/);
  });

  it("rejects a settle with the wrong amount", async () => {
    const v = await verifySettlement(
      cfg(mockRpc({ receipt: receipt({ amountIn: 300_000_000n }) })),
      TX,
    );
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /but the transfer is 200000000/);
  });

  it("rejects a quote that is not settled yet", async () => {
    const v = await verifySettlement(cfg(mockRpc({ quote: quoteResult(RECIPIENT, AMOUNT, false) })), TX);
    assert.equal(v.ok, false);
    if (v.ok) return;
    assert.match(v.reason, /not settled/);
  });

  it("throws on an unreadable chain (route wraps it fail-closed)", async () => {
    await assert.rejects(() => verifySettlement(cfg(mockRpc({ throws: true })), TX), /RPC unreachable/);
  });
});

describe("wallet settlement callback (API + mock RPC)", () => {
  const RPC_PORT = "3161";
  const API_PORT = "3160";
  const db = join(tmpdir(), `pesaroute-${"3160"}-${randomUUID().slice(0, 8)}.db`);
  const ledger = mkdtempSync(join(tmpdir(), "pesaroute-ledger-settle-"));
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

  async function createWallet(amountUsdg: number): Promise<string> {
    const r = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": `nonce-${amountUsdg}-${Math.random()}` },
      body: JSON.stringify({ amountUsdg, recipient: RECIPIENT }),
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
            ? receipt()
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

  it("verifies the settle tx, flips QUEUED → PAID, and is idempotent", async () => {
    const id = await createWallet(200);
    const before = await (await fetch(`${base}/v1/transfers/${id}`)).json();
    assert.equal(before.status, "QUEUED");

    const r = await fetch(`${base}/v1/transfers/${id}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txHash: TX }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.status, "PAID");
    assert.equal(body.settlement.quoteId, QUOTE);
    assert.equal(body.settlement.amountIn, AMOUNT.toString());
    assert.ok(rpcCalls >= 2, "receipt AND quote must both be read from the chain");

    const after = await (await fetch(`${base}/v1/transfers/${id}`)).json();
    assert.equal(after.status, "PAID");
    assert.equal(after.walletSettlement.txHash, TX, "the proof is stored on the transfer");

    const replay = await fetch(`${base}/v1/transfers/${id}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txHash: TX }),
    });
    assert.equal(replay.status, 200, "same proof is idempotent");
    assert.match((await replay.json()).note, /already processed/);
  });

  it("refuses a tx that settles a different amount (no PAID on a guess)", async () => {
    const id = await createWallet(300); // mock quote escrows 200, not 300
    const r = await fetch(`${base}/v1/transfers/${id}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txHash: TX }),
    });
    assert.equal(r.status, 409);
    const body = await r.json();
    assert.equal(body.error, "settlement_not_verified");
    assert.match(body.reason, /but the transfer is 300000000/);

    const after = await (await fetch(`${base}/v1/transfers/${id}`)).json();
    assert.equal(after.status, "QUEUED", "the transfer must stay unpaid");
  });

  it("rejects a malformed tx hash before touching the chain", async () => {
    const id = await createWallet(200);
    const calls = rpcCalls;
    const r = await fetch(`${base}/v1/transfers/${id}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txHash: "0x123" }),
    });
    assert.equal(r.status, 400);
    assert.equal(rpcCalls, calls, "no chain read for garbage input");
  });

  it("refuses a non-wallet transfer (rail exits use /payout)", async () => {
    const create = await fetch(`${base}/v1/transfers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Payment-Signature": "nonce-phone-settle" },
      body: JSON.stringify({ amountUsdg: 200, recipient: "+254712345678", phoneAgeDays: 800 }),
    });
    const id = (await create.json()).transfer_id;
    const r = await fetch(`${base}/v1/transfers/${id}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txHash: TX }),
    });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, "not_a_wallet_transfer");
  });
});
