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
    assert.match(RECIPIENT_HINT, /ng:/); // naira exit format
  });

  // ── Naira exit (USDG-hub off-ramp spoke) ─────────────────────

  it("detects a naira account (ng:NUBAN:bankcode)", () => {
    const r = detectRecipient("ng:0123456789:033");
    assert.equal(r?.type, "naira");
    if (r?.type === "naira") {
      assert.equal(r.account, "0123456789");
      assert.equal(r.bankCode, "033");
      assert.equal(r.raw, "ng:0123456789:033");
    }
  });

  it("rejects malformed naira recipients (strict, fail closed)", () => {
    assert.equal(detectRecipient("ng:123:033"), null); // account too short
    assert.equal(detectRecipient("ng:01234567890:033"), null); // 11-digit account
    assert.equal(detectRecipient("ng:0123456789:03"), null); // bank code too short
    assert.equal(detectRecipient("ng:0123456789:0330"), null); // 4-digit bank code
    assert.equal(detectRecipient("ng:0123456789:03A"), null); // non-digit bank code
    assert.equal(detectRecipient("NG:0123456789:033"), null); // prefix is case-sensitive
    assert.equal(detectRecipient("0123456789:033"), null); // bare NUBAN, no ng: prefix
  });

  it("naira detection never shadows wallet or phone formats", () => {
    assert.equal(detectRecipient("0x2222222222222222222222222222222222222222")?.type, "wallet");
    assert.equal(detectRecipient("+254712345678")?.type, "phone");
    assert.equal(detectRecipient("ng:0123456789:033")?.type, "naira");
  });
});

// ── Airtime exit (USDG-hub spoke #2) ────────────────────────────
describe("detectRecipient — airtime top-up exit", () => {
  it("detects air:+2547… as an airtime target with the inner SIM normalised", () => {
    const r = detectRecipient("air:+254712345678");
    assert.equal(r?.type, "airtime");
    if (r?.type === "airtime") {
      assert.equal(r.msisdn, "+254712345678");
      assert.equal(r.raw, "air:+254712345678"); // stored raw — exit re-detection depends on it
    }
  });

  it("normalises local formats behind the prefix too", () => {
    const r = detectRecipient("air:0712345678");
    assert.equal(r?.type, "airtime");
    if (r?.type === "airtime") assert.equal(r.msisdn, "+254712345678");
  });

  it("air: is a prefix, never a bypass — inner number must pass corridor validation", () => {
    assert.equal(detectRecipient("air:+2348031234567"), null); // Nigerian SIM
    assert.equal(detectRecipient("air:+233241234567"), null); // Ghanaian SIM
    assert.equal(detectRecipient("air:garbage"), null);
    assert.equal(detectRecipient("air:12345"), null);
    assert.equal(detectRecipient("air:"), null);
  });

  it("a bare phone stays a phone — airtime only via the prefix", () => {
    assert.equal(detectRecipient("+254712345678")?.type, "phone");
    assert.equal(detectRecipient("0712345678")?.type, "phone");
  });

  it("hint advertises the airtime format", () => {
    assert.match(RECIPIENT_HINT, /air:/);
  });
});
