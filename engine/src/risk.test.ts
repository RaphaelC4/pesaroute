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
});
