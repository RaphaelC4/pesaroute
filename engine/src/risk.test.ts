import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assessRisk, listRules } from "./risk.ts";

const clean = {
  address: "0xAbC",
  amountUsdg: 200,
  addressAgeDays: 800,
  priorTxCount: 42,
  velocity24h: 0,
};

describe("risk scorer", () => {
  it("passes a clean transfer", () => {
    const r = assessRisk(clean);
    assert.equal(r.verdict, "PASS");
    assert.ok(r.riskScore < 30);
    assert.ok(r.reasons.length > 0, "must always explain itself");
  });

  it("hard-blocks a known-bad address regardless of other signals", () => {
    const r = assessRisk({ ...clean, knownBad: true, amountUsdg: 5 });
    assert.equal(r.verdict, "BLOCK");
    assert.equal(r.riskScore, 100);
  });

  it("flags a fresh address receiving a large amount as REVIEW", () => {
    const r = assessRisk({
      address: "0xNew",
      amountUsdg: 5_000,
      addressAgeDays: 2,
      priorTxCount: 0,
      velocity24h: 1,
    });
    // 45 (new + big) + 20 (no history) = 65 → REVIEW, not auto-BLOCK:
    // large-but-plausible transfers get held for review, not rejected outright.
    assert.equal(r.verdict, "REVIEW");
    assert.ok(r.reasons.some((x) => x.includes("high-value")));
  });

  it("flags high velocity as REVIEW", () => {
    const r = assessRisk({ ...clean, velocity24h: 6 });
    assert.ok(r.verdict === "REVIEW" || r.verdict === "BLOCK");
    assert.ok(r.reasons.some((x) => x.toLowerCase().includes("velocity")));
  });

  it("flags structuring (amount just under 10k)", () => {
    const r = assessRisk({ ...clean, amountUsdg: 9_500 });
    assert.notEqual(r.verdict, "PASS");
    assert.ok(r.reasons.some((x) => x.includes("threshold")));
  });

  it("caps the score at 100", () => {
    const r = assessRisk({
      address: "0xBad",
      amountUsdg: 9_500,
      addressAgeDays: 0,
      priorTxCount: 0,
      velocity24h: 50,
      knownBad: true,
    });
    assert.equal(r.riskScore, 100);
  });

  it("exposes its rules for inspection", () => {
    const rules = listRules();
    assert.ok(rules.length >= 5);
    assert.ok(rules.every((r) => r.id && r.description && r.weight > 0));
  });

  // ── Real chain evidence ────────────────────────────────────────

  const evidenceBase = {
    address: "0xAbC",
    balanceWei: "1000000000000000000",
    isContract: false,
    blockNumber: 123,
    source: "http://rpc",
    asOf: 1,
  };

  it("real nonce overrides a claimed priorTxCount (chain is truth)", () => {
    // Caller claims 42 txs (which would suppress no_history), chain says nonce 0
    // on a young address → the rule must fire anyway: chain wins over the claim.
    const r = assessRisk({
      ...clean,
      priorTxCount: 42,
      addressAgeDays: 10,
      evidence: { ...evidenceBase, txCount: 0 },
    });
    assert.ok(
      r.reasons.some((x) => x.includes("No transaction history")),
      "chain-read nonce must override the caller's claim",
    );
    assert.equal(r.evidence?.txCount, 0, "evidence must be attached to the verdict");
  });

  it("empty wallet + high value → REVIEW with both reasons", () => {
    const r = assessRisk({
      address: "0xNew",
      amountUsdg: 500,
      addressAgeDays: 1,
      evidence: { ...evidenceBase, txCount: 0, balanceWei: "0" },
    });
    // 20 (no history) + 25 (empty wallet) = 45 → REVIEW, held for a human
    assert.equal(r.verdict, "REVIEW");
    assert.ok(r.reasons.some((x) => x.includes("Empty wallet")));
    assert.ok(r.reasons.some((x) => x.includes("No transaction history")));
  });

  it("contract recipient → flagged", () => {
    const r = assessRisk({
      ...clean,
      evidence: { ...evidenceBase, txCount: 10, isContract: true },
    });
    assert.ok(r.reasons.some((x) => x.includes("contract address")));
    assert.notEqual(r.verdict, "PASS");
  });

  it("established wallet with funds → stays PASS", () => {
    const r = assessRisk({
      ...clean,
      evidence: { ...evidenceBase, txCount: 42, balanceWei: "5000000000000000000" },
    });
    assert.equal(r.verdict, "PASS");
  });
});

// ── Phone recipients (M-PESA payout path) ─────────────────────
describe("risk — phone recipients", () => {
  const phone = {
    address: "+254712345678",
    recipientType: "phone" as const,
    amountUsdg: 200,
    velocity24h: 0,
    phoneAgeDays: 800,
  };

  it("M-PESA blocklist hit → BLOCK (hard)", () => {
    const r = assessRisk({ ...phone, phoneKnownBad: true });
    assert.equal(r.verdict, "BLOCK");
    assert.ok(r.reasons.some((x) => x.includes("M-PESA fraud blocklist")));
  });

  it("brand-new SIM + high value → REVIEW with the SIM-age reason", () => {
    const r = assessRisk({ ...phone, phoneAgeDays: 3, amountUsdg: 2000 });
    assert.equal(r.verdict, "REVIEW");
    assert.ok(r.reasons.some((x) => x.includes("Brand-new SIM")));
  });

  it("new SIM + high value + velocity → BLOCK on combined score", () => {
    const r = assessRisk({ ...phone, phoneAgeDays: 3, amountUsdg: 2000, velocity24h: 6 });
    assert.equal(r.verdict, "BLOCK"); // 45 + 35 = 80
  });

  it("wallet-only rules NEVER fire for phones", () => {
    // priorTxCount 0 + young address would fire no_history for a wallet
    const r = assessRisk({ ...phone, addressAgeDays: 5, priorTxCount: 0, phoneAgeDays: 800 });
    assert.equal(r.verdict, "PASS");
    assert.ok(
      !r.reasons.some((x) => x.includes("No transaction history")),
      "chain-history rules must not pretend to know a phone",
    );
  });

  it("phones report evidenceSource = phone-signals (never chain)", () => {
    const r = assessRisk(phone);
    assert.equal(r.evidenceSource, "phone-signals");
    assert.equal(r.evidence, undefined);
  });

  it("even a smuggled-in chain evidence object is stripped for phones", () => {
    const r = assessRisk({
      ...phone,
      evidence: {
        address: "+254712345678",
        txCount: 42,
        balanceWei: "1000000000000000000",
        isContract: false,
        blockNumber: 1,
        source: "http://fake",
        asOf: 1,
      },
    });
    assert.equal(r.evidence, undefined, "an MSISDN must never carry chain reads");
    assert.equal(r.evidenceSource, "phone-signals");
  });

  it("established phone stays PASS", () => {
    const r = assessRisk(phone);
    assert.equal(r.verdict, "PASS");
    assert.equal(r.riskScore, 0);
  });
});

// ── Airtime recipients (prepaid top-up path — USDG-hub spoke #2) ──
describe("risk — airtime recipients", () => {
  const air = {
    address: "air:+254712345678",
    recipientType: "airtime" as const,
    amountUsdg: 200,
    velocity24h: 0,
    phoneAgeDays: 800,
  };

  it("blocklisted SIM → BLOCK (hard) — same rules as the cash exit", () => {
    const r = assessRisk({ ...air, phoneKnownBad: true });
    assert.equal(r.verdict, "BLOCK");
    assert.ok(r.reasons.some((x) => x.includes("M-PESA fraud blocklist")));
  });

  it("brand-new SIM + high value → REVIEW with the SIM-age reason", () => {
    const r = assessRisk({ ...air, phoneAgeDays: 3, amountUsdg: 2000 });
    assert.equal(r.verdict, "REVIEW");
    assert.ok(r.reasons.some((x) => x.includes("Brand-new SIM")));
  });

  it("airtime reports phone-signals, never chain", () => {
    const r = assessRisk(air);
    assert.equal(r.evidenceSource, "phone-signals");
    assert.equal(r.evidence, undefined);
  });

  it("even a smuggled-in chain evidence object is stripped for airtime", () => {
    const r = assessRisk({
      ...air,
      evidence: {
        address: "air:+254712345678",
        txCount: 42,
        balanceWei: "1000000000000000000",
        isContract: false,
        blockNumber: 1,
        source: "http://fake",
        asOf: 1,
      },
    });
    assert.equal(r.evidence, undefined, "an airtime target must never carry chain reads");
    assert.equal(r.evidenceSource, "phone-signals");
  });

  it("wallet-only rules never fire for airtime", () => {
    // priorTxCount 0 + young address would fire no_history for a wallet
    const r = assessRisk({ ...air, addressAgeDays: 5, priorTxCount: 0 });
    assert.equal(r.verdict, "PASS");
    assert.ok(
      !r.reasons.some((x) => x.includes("No transaction history")),
      "chain-history rules must not pretend to know a SIM",
    );
  });
});

// ── evidenceSource honesty ────────────────────────────────────
describe("risk — evidence source labelling", () => {
  it("wallet with chain reads → chain", () => {
    const r = assessRisk({
      address: "0x1111111111111111111111111111111111111111",
      amountUsdg: 200,
      addressAgeDays: 800,
      priorTxCount: 42,
      evidence: {
        address: "0x1111111111111111111111111111111111111111",
        txCount: 42,
        balanceWei: "1000000000000000000",
        isContract: false,
        blockNumber: 1,
        source: "http://rpc",
        asOf: 1,
      },
    });
    assert.equal(r.evidenceSource, "chain");
  });

  it("wallet without RPC → client-supplied", () => {
    const r = assessRisk({
      address: "0x1111111111111111111111111111111111111111",
      amountUsdg: 200,
      addressAgeDays: 800,
      priorTxCount: 42,
    });
    assert.equal(r.evidenceSource, "client-supplied");
  });
});
