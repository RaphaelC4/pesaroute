import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getQuotes, bestRoute } from "./router.ts";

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
});
