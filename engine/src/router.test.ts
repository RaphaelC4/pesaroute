import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getQuotes, getQuotesAsync, bestRoute, gasCostUsdg, GAS_PER_HOP } from "./router.ts";
import { createRpc } from "./chain.ts";

describe("router", () => {
  it("returns routes ranked cheapest-first", () => {
    const { routes } = getQuotes("NGN_KES", 200);
    assert.ok(routes.length >= 2, "expected at least 2 viable routes");
    for (let i = 1; i < routes.length; i++) {
      assert.ok(
        routes[i - 1].totalCostUsdg <= routes[i].totalCostUsdg,
        "routes must be sorted by cost ascending",
      );
    }
  });

  it("excludes routes without liquidity for the amount", () => {
    // Max venue liquidity is 500k — request more than any single venue holds
    assert.throws(() => getQuotes("NGN_KES", 600_000), /liquidity/);
  });

  it("recipient amount = amount in minus fee, converted at FX", () => {
    const quote = getQuotes("NGN_KES", 1_000);
    const best = quote.routes[0];
    const expectedMinor = Math.floor((1_000 - best.totalCostUsdg) * 129.4 * 100) / 100;
    assert.equal(best.amountOutMinor, expectedMinor);
  });

  it("rejects non-positive amounts", () => {
    assert.throws(() => getQuotes("NGN_KES", 0), RangeError);
    assert.throws(() => getQuotes("NGN_KES", -5), RangeError);
  });

  it("bestRoute returns the cheapest option", () => {
    const { routes } = getQuotes("NGN_KES", 200);
    assert.equal(bestRoute("NGN_KES", 200).id, routes[0].id);
  });

  it("eta of cheapest route matches the ~40s story", () => {
    const best = bestRoute("NGN_KES", 200);
    assert.ok(best.etaSeconds <= 60, `expected ≤60s, got ${best.etaSeconds}s`);
  });

  // ── Quote evidence: provenance for every number ─────────────

  it("offline quote labels gas as offline (never implied real)", () => {
    const q = getQuotes("NGN_KES", 200);
    assert.equal(q.evidence.gas.gwei, 0);
    assert.match(q.evidence.gas.source, /offline/);
    assert.match(q.evidence.fx.source, /modelled/);
    assert.match(q.evidence.liquidity.source, /simulated/);
    assert.ok(q.routes.every((r) => r.gasCostUsdg === 0), "offline gas cost must be 0");
  });

  it("getQuotesAsync without rpc = offline labels", async () => {
    const q = await getQuotesAsync("NGN_KES", 200);
    assert.match(q.evidence.gas.source, /offline/);
    assert.ok(q.routes.every((r) => r.gasCostUsdg === 0));
  });

  it("getQuotesAsync with rpc reads REAL gas price into the quote", async () => {
    const rpc = createRpc("http://fake-rpc", {
      fetchImpl: (async (_u: any, init: any) => {
        const req = JSON.parse(init.body);
        return {
          ok: true,
          json: async () => ({ jsonrpc: "2.0", id: req.id, result: "0x3b9aca00" }), // 1 gwei
        };
      }) as typeof fetch,
    });

    const q = await getQuotesAsync("NGN_KES", 200, { rpc });
    assert.equal(q.evidence.gas.gwei, 1);
    assert.match(q.evidence.gas.source, /chain:http:\/\/fake-rpc/);
    assert.match(q.evidence.gas.source, /eth_gasPrice/);

    // every route now carries a real gas component folded into total cost
    const twoHop = q.routes.find((r) => r.id === "arb_curve")!;
    const expected = Math.round(2 * GAS_PER_HOP * 1 * 1e9 / 1e18 * 10_000) / 10_000;
    assert.equal(twoHop.gasCostUsdg, expected);
    assert.ok(twoHop.totalCostUsdg > 0.95, "all-in cost includes gas");
    assert.ok(q.routes.every((r, i, a) => i === 0 || a[i - 1].totalCostUsdg <= r.totalCostUsdg));
  });

  it("getQuotesAsync THROWS when the RPC dies (fail closed, no fallback)", async () => {
    const dead = createRpc("http://dead", {
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
    });
    await assert.rejects(() => getQuotesAsync("NGN_KES", 200, { rpc: dead }), /ECONNREFUSED/);
  });

  it("gasCostUsdg scales with hops (more chains = more gas)", () => {
    const oneHop = gasCostUsdg(["robinhood", "mpesa"], 1);
    const twoHop = gasCostUsdg(["robinhood", "arbitrum", "mpesa"], 1);
    assert.ok(twoHop > oneHop);
    assert.equal(oneHop * 2, twoHop); // linear in hops
    assert.equal(gasCostUsdg(["robinhood", "mpesa"], 0), 0); // fiat exit pays no gas
  });
});
