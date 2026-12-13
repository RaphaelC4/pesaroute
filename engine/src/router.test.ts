import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getQuotes, getQuotesAsync, bestRoute, gasCostUsdg, GAS_PER_HOP, FX } from "./router.ts";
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

  it("rejects amounts below break-even with the minimum that would work", () => {
    // 0.05 USDG (the x402 fee size) can't cover a ~1.00 USDG route cost —
    // quoting it used to yield a NEGATIVE payout (-122.94 KES).
    assert.throws(
      () => getQuotes("NGN_KES", 0.05),
      (err: unknown) =>
        err instanceof RangeError &&
        /below break-even/.test(err.message) &&
        /send more than \d/.test(err.message),
      "RangeError must name the minimum amount",
    );
    for (const payout of ["phone", "wallet", "naira", "airtime"] as const) {
      assert.throws(() => getQuotes("NGN_KES", 0.05, { payout }), RangeError, `payout ${payout}`);
    }
  });

  it("coverFees puts the rail fee on top, so a $1 send still pays the recipient", () => {
    // Deduct mode refuses $1 — the ~$0.95 fixed rail cost would make the
    // payout negative. Sender-pays mode grosses the debit up instead.
    const q = getQuotes("NGN_KES", 1, { payout: "phone", coverFees: true });
    assert.equal(q.coverFees, true);
    assert.equal(q.requestedUsdg, 1);
    assert.ok(q.amountInUsdg > 1, "sender pays the fee on top");
    const best = q.routes[0];
    assert.ok(best.amountOutMinor > 0, "recipient is paid, never a negative amount");
    assert.ok(
      Math.abs(q.amountInUsdg - best.totalCostUsdg - 1) < 0.0002,
      "debit minus all-in cost returns to the requested $1",
    );
    // The transfer path re-quotes the grossed debit in deduct mode — it must
    // land on exactly the same payout, or the sender would pay for a different transfer.
    const round = getQuotes("NGN_KES", q.amountInUsdg, { payout: "phone" });
    assert.equal(round.routes[0].amountOutMinor, best.amountOutMinor);
  });

  it("coverFees works below the deduct-mode floor (5 cents)", () => {
    const q = getQuotes("NGN_KES", 0.05, { payout: "phone", coverFees: true });
    assert.ok(q.routes[0].amountOutMinor > 0);
    assert.ok(q.amountInUsdg > 1, "the sender still covers the fixed rail cost");
  });

  it("never quotes a negative or zero payout at any viable amount", () => {
    for (const amount of [1.1, 2, 25, 200, 1_000]) {
      const q = getQuotes("NGN_KES", amount);
      assert.ok(q.routes.length > 0, `amount ${amount} must have a route`);
      for (const r of q.routes) {
        assert.ok(r.amountOutMinor > 0, `amount ${amount}: ${r.id} paid out ${r.amountOutMinor}`);
      }
    }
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

  // ── Payout modes: phone (M-PESA) vs wallet (on-chain) ──────

  it("defaults to the M-PESA (phone) exit — the product story", () => {
    const q = getQuotes("NGN_KES", 200);
    assert.equal(q.payout, "phone");
    assert.ok(q.routes.every((r) => r.path.includes("mpesa")));
    assert.ok(q.routes.every((r) => r.label.includes("M-PESA")));
  });

  it("wallet mode exits on-chain: label + path swapped, no M-PESA", () => {
    const q = getQuotes("NGN_KES", 200, { payout: "wallet" });
    assert.equal(q.payout, "wallet");
    for (const r of q.routes) {
      assert.ok(r.path.includes("onchain"), `${r.id} must exit on-chain`);
      assert.ok(!r.path.includes("mpesa"));
      assert.ok(!r.label.includes("M-PESA"), "wallet routes must not advertise M-PESA");
      assert.ok(r.label.includes("on-chain USDG"));
    }
  });

  it("wallet mode pays USDG, not KES: no FX on the on-chain exit", () => {
    const q = getQuotes("NGN_KES", 200, { payout: "wallet" });
    for (const r of q.routes) {
      // recipient gets (200 − cost) USDG, ~199 — KES would be ~25,700
      assert.ok(r.amountOutMinor < 1000, `${r.id} must be priced in USDG, not KES`);
      const want = 200 - r.totalCostUsdg;
      assert.ok(
        Math.abs(r.amountOutMinor - want) < 0.02,
        `${r.id}: ${r.amountOutMinor} USDG vs expected ${want}`,
      );
    }
  });

  it("wallet mode is cheaper: no M-PESA float fee", () => {
    const phone = getQuotes("NGN_KES", 200, { payout: "phone" });
    const wallet = getQuotes("NGN_KES", 200, { payout: "wallet" });
    for (let i = 0; i < phone.routes.length; i++) {
      const p = phone.routes.find((r) => r.id === phone.routes[i].id)!;
      const w = wallet.routes.find((r) => r.id === phone.routes[i].id)!;
      // phone pays exactly the float more (gas for the on-chain exit is tiny)
      assert.ok(p.totalCostUsdg > w.totalCostUsdg, `${p.id}: phone must cost more than wallet`);
      assert.ok(p.totalCostUsdg - w.totalCostUsdg >= 0.04, "≈ 0.05 float");
    }
  });

  it("both modes rank cheapest-first and keep the ~40s story", () => {
    for (const payout of ["phone", "wallet"] as const) {
      const { routes } = getQuotes("NGN_KES", 200, { payout });
      for (let i = 1; i < routes.length; i++) {
        assert.ok(routes[i - 1].totalCostUsdg <= routes[i].totalCostUsdg, `${payout} ranking`);
      }
      assert.ok(routes[0].etaSeconds <= 60, `${payout} eta`);
    }
  });

  // ── Naira exit (USDG-hub off-ramp spoke #1) ──────────────────

  it("naira mode prices the leg in NGN with a labelled modelled rate", () => {
    const q = getQuotes("NGN_KES", 200, { payout: "naira" });
    assert.equal(q.payout, "naira");
    // provenance: present, honest, same label style as the corridor rate
    assert.equal(q.evidence.fx.usdgToNgn, 1650);
    assert.match(q.evidence.fx.source, /modelled/);
    for (const r of q.routes) {
      assert.ok(r.path.includes("ngn"), `${r.id} must exit via ngn`);
      assert.ok(!r.path.includes("mpesa"));
      assert.ok(r.label.includes("Naira bank payout"), `${r.id} label`);
      // NGN, not KES: (200 − cost) × 1650 ≈ 327k — KES would be ≈ 25.6k
      assert.ok(r.amountOutMinor > 100_000, `${r.id} must use the NGN rate`);
    }
  });

  it("naira exit pays a liquidity float (pre-funded NGN inventory)", () => {
    const wallet = getQuotes("NGN_KES", 200, { payout: "wallet" });
    const naira = getQuotes("NGN_KES", 200, { payout: "naira" });
    for (const r of naira.routes) {
      const w = wallet.routes.find((x) => x.id === r.id)!;
      assert.ok(r.totalCostUsdg > w.totalCostUsdg, `${r.id}: naira float > 0`);
      assert.ok(r.totalCostUsdg - w.totalCostUsdg >= 0.09, "≈ 0.10 float");
    }
  });

  it("ngn is a fiat exit — never priced as an on-chain hop", () => {
    // offline naira quote: zero gas everywhere (gwei = 0)
    const q = getQuotes("NGN_KES", 200, { payout: "naira" });
    assert.ok(q.routes.every((r) => r.gasCostUsdg === 0));
    // at a real gas price, adding ngn must not add a hop (same as mpesa)
    assert.equal(
      gasCostUsdg(["robinhood", "ngn"], 1),
      gasCostUsdg(["robinhood", "mpesa"], 1),
      "fiat exits cost no gas",
    );
  });

  it("every quote carries the NGN home rate alongside KES (naira leads)", () => {
    // NGN is the dominant currency of the hub — the home rate rides on
    // phone / wallet / naira / airtime quotes alike, modelled + labelled.
    for (const payout of ["phone", "wallet", "naira", "airtime"] as const) {
      const fx = getQuotes("NGN_KES", 200, { payout }).evidence.fx;
      assert.equal(fx.usdgToNgn, 1650, `${payout} quote must show the NGN rate`);
      assert.equal(fx.usdgToKes, 129.4, `${payout} quote must show the corridor rate`);
      assert.match(fx.source, /modelled/);
    }
  });
});

// ── Airtime exit (USDG-hub spoke #2) ────────────────────────────
describe("router — airtime top-up exit", () => {
  it("airtime mode prices the leg in KES with an Airtime label", () => {
    const q = getQuotes("NGN_KES", 200, { payout: "airtime" });
    assert.equal(q.payout, "airtime");
    for (const r of q.routes) {
      assert.ok(r.path.includes("airtime"), `${r.id} must exit via airtime`);
      assert.ok(!r.path.includes("mpesa") && !r.path.includes("ngn"));
      assert.ok(r.label.includes("Airtime top-up"), `${r.id} label`);
      // KES prepaid credit at the corridor rate: (200 − cost) × ~163 ≈ 32k —
      // NGN would be ≈ 327k, so the band proves the KES rate was used
      assert.ok(r.amountOutMinor > 10_000 && r.amountOutMinor < 100_000, `${r.id} must use the KES rate`);
    }
  });

  it("airtime float is cheaper than M-PESA cash (the recipient keeps more)", () => {
    const wallet = getQuotes("NGN_KES", 200, { payout: "wallet" });
    const phone = getQuotes("NGN_KES", 200, { payout: "phone" });
    const airtime = getQuotes("NGN_KES", 200, { payout: "airtime" });
    for (const r of airtime.routes) {
      const w = wallet.routes.find((x) => x.id === r.id)!;
      const p = phone.routes.find((x) => x.id === r.id)!;
      assert.ok(r.totalCostUsdg > w.totalCostUsdg, `${r.id}: airtime float > 0`);
      assert.ok(r.totalCostUsdg - w.totalCostUsdg >= 0.02, "≈ 0.03 float");
      assert.ok(p.totalCostUsdg > r.totalCostUsdg, `${r.id}: airtime cheaper than M-PESA cash`);
    }
  });

  it("airtime is a product exit — never priced as an on-chain hop", () => {
    // offline airtime quote: zero gas everywhere (gwei = 0)
    const q = getQuotes("NGN_KES", 200, { payout: "airtime" });
    assert.ok(q.routes.every((r) => r.gasCostUsdg === 0));
    // at a real gas price, adding airtime must not add a hop (same as mpesa)
    assert.equal(
      gasCostUsdg(["robinhood", "airtime"], 1),
      gasCostUsdg(["robinhood", "mpesa"], 1),
      "airtime exits cost no gas",
    );
  });

  // ── NGN airtime (air:+234 — send airtime home) ───────────────

  it("NGN airtime (air:+234) prices the leg in NGN with a NGN label", () => {
    const q = getQuotes("NGN_KES", 200, { payout: "airtime", airtimeCurrency: "NGN" });
    assert.equal(q.payout, "airtime");
    for (const r of q.routes) {
      assert.ok(r.path.includes("airtime"), `${r.id} must exit via airtime`);
      assert.ok(r.label.includes("Airtime top-up (NGN)"), `${r.id} label`);
      // NGN prepaid credit at the home rate: (200 − cost) × 1650 ≈ 327k —
      // KES would be ≈ 25.6k, so the band proves the NGN rate was used
      assert.ok(r.amountOutMinor > 100_000, `${r.id} must use the NGN rate`);
      assert.ok(r.totalCostUsdg > 0, `${r.id}: airtime float applies`);
    }
    assert.equal(q.evidence.fx.usdgToNgn, 1650, "the NGN rate is stated as evidence");
  });

  it("NGN and KES airtime cost the same to send — only the credit currency differs", () => {
    const kes = getQuotes("NGN_KES", 200, { payout: "airtime" });
    const ngn = getQuotes("NGN_KES", 200, { payout: "airtime", airtimeCurrency: "NGN" });
    for (const r of ngn.routes) {
      const k = kes.routes.find((x) => x.id === r.id)!;
      assert.equal(r.totalCostUsdg, k.totalCostUsdg, `${r.id}: same rail, same float`);
      assert.ok(r.amountOutMinor > k.amountOutMinor * 10, `${r.id}: 1650 vs 129.4 rate`);
      assert.equal(k.label.includes("(NGN)"), false, "KES label stays plain");
    }
  });
});

describe("router — reverse corridor (KES_NGN)", () => {
  it("quotes the naira exit in NGN at the home rate", () => {
    const q = getQuotes("KES_NGN", 200, { payout: "naira" });
    assert.equal(q.corridor, "KES_NGN");
    for (const r of q.routes) {
      assert.ok(r.path.includes("ngn"), `${r.id} must exit via the naira rail`);
      assert.ok(r.label.includes("Naira bank payout"), `${r.id} label`);
      // (200 − cost) × 1650 ≈ 327k NGN — the KES rate would give ≈ 25.6k
      assert.ok(r.amountOutMinor > 100_000, `${r.id} must use the NGN rate`);
    }
  });

  it("evidence carries both legs: sender's KES + recipient's NGN", () => {
    const q = getQuotes("KES_NGN", 200, { payout: "naira" });
    assert.equal(q.evidence.fx.usdgToKes, 129.4, "the sender pays KES at the corridor reference");
    assert.equal(q.evidence.fx.usdgToNgn, 1650, "the recipient gets NGN at the home rate");
    assert.equal(FX.KES_NGN, 129.4, "FX is the KES-per-USDG reference, never the destination rate");
  });

  it("same rails, same cost as forward — only the direction is new", () => {
    const fwd = getQuotes("NGN_KES", 200, { payout: "naira" });
    const rev = getQuotes("KES_NGN", 200, { payout: "naira" });
    assert.equal(rev.routes.length, fwd.routes.length, "identical venue set");
    for (const r of rev.routes) {
      const f = fwd.routes.find((x) => x.id === r.id)!;
      assert.equal(r.totalCostUsdg, f.totalCostUsdg, `${r.id}: same rails, same float`);
      assert.equal(r.amountOutMinor, f.amountOutMinor, `${r.id}: naira exit prices identically`);
    }
  });
});
