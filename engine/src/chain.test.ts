import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRpc, gatherEvidence, getGasPriceWei } from "./chain.ts";

/** Build a fake fetch that answers JSON-RPC with canned results. */
function fakeFetch(handler: (method: string) => unknown): typeof fetch {
  return (async (_url: any, init: any) => {
    const req = JSON.parse(init.body);
    const result = handler(req.method);
    return {
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: "2.0", id: req.id, result }),
    } as any;
  }) as typeof fetch;
}

const ADDR = "0x1111111111111111111111111111111111111111";

describe("createRpc", () => {
  it("returns the result of a successful call", async () => {
    const rpc = createRpc("http://fake", { fetchImpl: fakeFetch(() => "0x1") });
    assert.equal(await rpc.call("eth_blockNumber"), "0x1");
  });

  it("throws on RPC-level errors", async () => {
    const rpc = createRpc("http://fake", {
      fetchImpl: (async (_u: any, init: any) => {
        const req = JSON.parse(init.body);
        return {
          ok: true,
          json: async () => ({ id: req.id, error: { code: -32000, message: "execution reverted" } }),
        } as any;
      }) as typeof fetch,
    });
    await assert.rejects(() => rpc.call("eth_call"), /execution reverted/);
  });

  it("throws on HTTP failures", async () => {
    const rpc = createRpc("http://fake", {
      fetchImpl: (async () => ({ ok: false, status: 503, json: async () => ({}) }) as any) as typeof fetch,
    });
    await assert.rejects(() => rpc.call("eth_blockNumber"), /HTTP 503/);
  });

  it("throws on network failure (so the guard can refuse)", async () => {
    const rpc = createRpc("http://fake", {
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
    });
    await assert.rejects(() => rpc.call("eth_blockNumber"), /ECONNREFUSED/);
  });
});

describe("gatherEvidence — real reads, never guesses", () => {
  it("reads nonce, balance, code and block", async () => {
    const rpc = createRpc("http://fake", {
      fetchImpl: fakeFetch((method) => {
        switch (method) {
          case "eth_getTransactionCount":
            return "0x2a"; // 42 txs
          case "eth_getBalance":
            return "0xde0b6b3a7640000"; // 1 ETH
          case "eth_getCode":
            return "0x"; // EOA
          case "eth_blockNumber":
            return "0x100000";
          default:
            throw new Error(`unexpected ${method}`);
        }
      }),
    });

    const ev = await gatherEvidence(rpc, ADDR);
    assert.equal(ev.txCount, 42);
    assert.equal(ev.balanceWei, "1000000000000000000");
    assert.equal(ev.isContract, false);
    assert.equal(ev.blockNumber, 0x100000);
    assert.equal(ev.source, "http://fake");
    assert.ok(ev.asOf > 0);
  });

  it("detects contract addresses", async () => {
    const rpc = createRpc("http://fake", {
      fetchImpl: fakeFetch((method) =>
        method === "eth_getCode" ? "0x60806040" : method === "eth_blockNumber" ? "0x1" : "0x0",
      ),
    });
    const ev = await gatherEvidence(rpc, ADDR);
    assert.equal(ev.isContract, true);
  });

  it("rejects malformed addresses before hitting the RPC", async () => {
    const rpc = createRpc("http://fake", { fetchImpl: fakeFetch(() => "0x0") });
    await assert.rejects(() => gatherEvidence(rpc, "not-an-address"), /invalid address/);
    await assert.rejects(() => gatherEvidence(rpc, "0x1234"), /invalid address/);
  });

  it("propagates RPC failure (guard refuses instead of defaulting)", async () => {
    const rpc = createRpc("http://dead", {
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
    });
    await assert.rejects(() => gatherEvidence(rpc, ADDR), /ECONNREFUSED/);
  });
});

describe("getGasPriceWei", () => {
  it("decodes the hex gas price", async () => {
    const rpc = createRpc("http://fake", { fetchImpl: fakeFetch(() => "0x3b9aca00") }); // 1 gwei
    assert.equal(await getGasPriceWei(rpc), 1_000_000_000n);
  });
});
