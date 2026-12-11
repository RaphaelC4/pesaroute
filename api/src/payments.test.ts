import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRpc } from "../../engine/src/chain.ts";
import { verifyPayment, TRANSFER_TOPIC, type PaymentConfig } from "./payments.ts";

const PAY_TO = "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const TOKEN = "0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const FROM = "0x1111111111111111111111111111111111111111";
const TX = "0x" + "ab".repeat(32);
const MIN = 50_000n; // 0.05 USDG at 6 decimals

function topic(address: string): string {
  return "0x" + address.replace(/^0x/, "").toLowerCase().padStart(64, "0");
}

function receipt(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    status: "0x1",
    blockNumber: "0x100",
    logs: [
      {
        address: TOKEN,
        topics: [TRANSFER_TOPIC, topic(FROM), topic(PAY_TO)],
        data: "0x" + (1_000_000n).toString(16).padStart(64, "0"), // 1 USDG
      },
    ],
    ...overrides,
  };
}

/** Fake fetch answering eth_getTransactionReceipt with a canned receipt. */
function rpcWith(result: unknown): PaymentConfig["rpc"] {
  return createRpc("http://fake", {
    fetchImpl: (async (_u: any, init: any) => {
      const req = JSON.parse(init.body);
      if (req.method !== "eth_getTransactionReceipt") throw new Error(`unexpected ${req.method}`);
      return {
        ok: true,
        status: 200,
        json: async () => ({ jsonrpc: "2.0", id: req.id, result }),
      };
    }) as typeof fetch,
  });
}

function cfg(rpc: PaymentConfig["rpc"]): PaymentConfig {
  return { rpc, payTo: PAY_TO, token: TOKEN, minAmount: MIN };
}

describe("verifyPayment — real x402 on-chain verification", () => {
  it("accepts a valid USDG transfer to the treasury", async () => {
    const v = await verifyPayment(cfg(rpcWith(receipt())), TX);
    assert.equal(v.ok, true);
    if (v.ok) {
      assert.equal(v.details.txHash, TX);
      assert.equal(v.details.amount, "1000000");
      assert.equal(v.details.blockNumber, "0x100");
      assert.equal(v.details.from, FROM);
    }
  });

  it("rejects a tx with no receipt (not mined / unknown)", async () => {
    const v = await verifyPayment(cfg(rpcWith(null)), TX);
    assert.equal(v.ok, false);
    if (!v.ok) assert.match(v.reason, /not found/);
  });

  it("rejects a failed tx (status 0x0)", async () => {
    const v = await verifyPayment(cfg(rpcWith(receipt({ status: "0x0" }))), TX);
    assert.equal(v.ok, false);
    if (!v.ok) assert.match(v.reason, /failed on-chain/);
  });

  it("rejects when no Transfer log reaches the treasury", async () => {
    const wrongTo = receipt({
      logs: [
        {
          address: TOKEN,
          topics: [TRANSFER_TOPIC, topic(FROM), topic("0xCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC")],
          data: "0x" + (1_000_000n).toString(16).padStart(64, "0"),
        },
      ],
    });
    const v = await verifyPayment(cfg(rpcWith(wrongTo)), TX);
    assert.equal(v.ok, false);
    if (!v.ok) assert.match(v.reason, /transfer of >= 50000/);
  });

  it("rejects an underpayment (amount < price)", async () => {
    const poor = receipt({
      logs: [
        {
          address: TOKEN,
          topics: [TRANSFER_TOPIC, topic(FROM), topic(PAY_TO)],
          data: "0x" + (49_999n).toString(16).padStart(64, "0"), // 0.049999 < 0.05
        },
      ],
    });
    const v = await verifyPayment(cfg(rpcWith(poor)), TX);
    assert.equal(v.ok, false);
  });

  it("rejects a transfer from the wrong token contract", async () => {
    const fakeToken = receipt({
      logs: [
        {
          address: "0xDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD",
          topics: [TRANSFER_TOPIC, topic(FROM), topic(PAY_TO)],
          data: "0x" + (1_000_000n).toString(16).padStart(64, "0"),
        },
      ],
    });
    const v = await verifyPayment(cfg(rpcWith(fakeToken)), TX);
    assert.equal(v.ok, false);
  });

  it("rejects a non-ERC20 log mix (topic0 mismatch)", async () => {
    const junk = receipt({
      logs: [
        {
          address: TOKEN,
          topics: ["0x" + "ff".repeat(32), topic(FROM), topic(PAY_TO)],
          data: "0x" + (1_000_000n).toString(16).padStart(64, "0"),
        },
      ],
    });
    const v = await verifyPayment(cfg(rpcWith(junk)), TX);
    assert.equal(v.ok, false);
  });

  it("rejects a malformed tx hash before touching the RPC", async () => {
    let called = false;
    const rpc = createRpc("http://fake", {
      fetchImpl: (async () => {
        called = true;
        return { ok: true, json: async () => ({ result: null }) } as any;
      }) as typeof fetch,
    });
    const v = await verifyPayment(cfg(rpc), "nonce-abc");
    assert.equal(v.ok, false);
    assert.equal(called, false, "must not hit the RPC for a malformed hash");
  });

  it("accepts the exact minimum amount (>= is inclusive)", async () => {
    const exact = receipt({
      logs: [
        {
          address: TOKEN,
          topics: [TRANSFER_TOPIC, topic(FROM), topic(PAY_TO)],
          data: "0x" + MIN.toString(16).padStart(64, "0"),
        },
      ],
    });
    const v = await verifyPayment(cfg(rpcWith(exact)), TX);
    assert.equal(v.ok, true);
  });

  it("THROWS on RPC failure (so failClosed can refuse)", async () => {
    const dead = createRpc("http://dead", {
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
    });
    await assert.rejects(() => verifyPayment(cfg(dead), TX), /ECONNREFUSED/);
  });

  it("works without a configured token (any ERC-20 to payTo counts)", async () => {
    const c: PaymentConfig = { rpc: rpcWith(receipt()), payTo: PAY_TO, minAmount: MIN };
    const v = await verifyPayment(c, TX);
    assert.equal(v.ok, true);
  });
});
