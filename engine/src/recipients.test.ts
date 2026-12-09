import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectRecipient, normalizeKePhone, RECIPIENT_HINT } from "./recipients.ts";

describe("detectRecipient — Opay-style: phone OR wallet", () => {
  // ── wallets ────────────────────────────────────────────────
  it("detects a 0x wallet address", () => {
    const r = detectRecipient("0x90F79bf6EB2c4f870365E785982E161016EC19AE");
    assert.equal(r?.type, "wallet");
    if (r?.type === "wallet") assert.match(r.address, /^0x[0-9a-fA-F]{40}$/);
  });

  it("rejects a malformed 0x address", () => {
    assert.equal(detectRecipient("0xSister"), null);
    assert.equal(detectRecipient("0x1234"), null);
    assert.equal(detectRecipient("not-an-address"), null);
  });

  // ── phones ─────────────────────────────────────────────────
  it("detects E.164 Kenyan numbers", () => {
    const r = detectRecipient("+254712345678");
    assert.equal(r?.type, "phone");
    if (r?.type === "phone") assert.equal(r.msisdn, "+254712345678");
  });

  it("normalises local formats to E.164", () => {
    assert.equal(normalizeKePhone("0712345678"), "+254712345678"); // local
    assert.equal(normalizeKePhone("254712345678"), "+254712345678"); // bare country
    assert.equal(normalizeKePhone("+254 712 345 678"), "+254712345678"); // spaced
    assert.equal(normalizeKePhone("+254-712-345-678"), "+254712345678"); // dashed
    assert.equal(normalizeKePhone("+254112345678"), "+254112345678"); // 01X prefix
  });

  it("rejects non-Kenyan numbers on the KE corridor", () => {
    assert.equal(detectRecipient("+2348031234567"), null); // Nigerian
    assert.equal(detectRecipient("+233241234567"), null); // Ghanaian
    assert.equal(detectRecipient("+14155552671"), null); // US
    assert.equal(detectRecipient("12345"), null); // too short
    assert.equal(detectRecipient("07123456789012345"), null); // too long
  });

  it("rejects garbage that mixes letters and digits", () => {
    assert.equal(detectRecipient("DROP TABLE recipients;"), null);
    assert.equal(detectRecipient("+254CALL-NOW"), null);
  });

  it("trims whitespace before detection", () => {
    const r = detectRecipient("  +254712345678  ");
    assert.equal(r?.type, "phone");
  });

  it("exposes a helpful hint for 400 responses", () => {
    assert.match(RECIPIENT_HINT, /0x/);
    assert.match(RECIPIENT_HINT, /\+254/);
  });
});
