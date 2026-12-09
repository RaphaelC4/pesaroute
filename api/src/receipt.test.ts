import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, receiptHash, verifyReceipt, type TransferReceipt } from "./receipt.ts";

const baseReceipt: TransferReceipt = {
  version: 1,
  id: "test-001",
  corridor: "NGN_KES",
  amountUsdg: 200,
  recipient: "0x1111111111111111111111111111111111111111",
  recipientType: "wallet",
  route: { id: "arb_curve", label: "Robinhood → Arbitrum → M-PESA", totalCostUsdg: 1.25, etaSeconds: 44 },
  risk: { verdict: "PASS", riskScore: 0, reasons: ["No risk signals triggered"] },
  evidenceSource: "chain",
  status: "QUEUED",
  createdAt: 1770000000000,
};

describe("canonical JSON", () => {
  it("is stable regardless of key order", () => {
    const a = { b: 1, a: 2, c: { z: 1, y: 2 } };
    const b = { c: { y: 2, z: 1 }, a: 2, b: 1 };
    assert.equal(canonicalJson(a), canonicalJson(b));
  });

  it("keeps array order (order is meaningful)", () => {
    assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
  });

  it("ignores undefined fields", () => {
    assert.equal(canonicalJson({ a: 1, b: undefined }), canonicalJson({ a: 1 }));
  });

  it("produces byte-identical output for the same receipt", () => {
    assert.equal(canonicalJson(baseReceipt), canonicalJson({ ...baseReceipt }));
  });
});

describe("receipt hashing", () => {
  it("same receipt → same hash", () => {
    assert.equal(receiptHash(baseReceipt), receiptHash({ ...baseReceipt }));
  });

  it("hash is a 64-char hex sha256", () => {
    assert.match(receiptHash(baseReceipt), /^[0-9a-f]{64}$/);
  });

  it("ANY field change → different hash (tamper-evident)", () => {
    const original = receiptHash(baseReceipt);
    const mutations: Array<[string, TransferReceipt]> = [
      ["amount", { ...baseReceipt, amountUsdg: 999_999 }],
      ["route", { ...baseReceipt, route: { ...baseReceipt.route, totalCostUsdg: 0.01 } }],
      ["verdict", { ...baseReceipt, risk: { ...baseReceipt.risk, verdict: "PASS" , riskScore: 99} }],
      ["recipient", { ...baseReceipt, recipient: "0xdead" }],
      ["status", { ...baseReceipt, status: "SETTLED" }],
    ];
    for (const [name, mutated] of mutations) {
      assert.notEqual(receiptHash(mutated), original, `${name} change must alter the hash`);
    }
  });

  it("verifyReceipt passes for untouched, fails for tampered", () => {
    const hash = receiptHash(baseReceipt);

    const ok = verifyReceipt(baseReceipt, hash);
    assert.equal(ok.matches, true);

    const tampered = verifyReceipt({ ...baseReceipt, amountUsdg: 1 }, hash);
    assert.equal(tampered.matches, false);
    assert.notEqual(tampered.computed, tampered.claimed);
  });

  it("verify is case-insensitive on the claimed hash", () => {
    const hash = receiptHash(baseReceipt);
    assert.equal(verifyReceipt(baseReceipt, hash.toUpperCase()).matches, true);
  });
});
