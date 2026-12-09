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
