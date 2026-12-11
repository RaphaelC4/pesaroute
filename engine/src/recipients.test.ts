import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectRecipient, normalizeKePhone, normalizeNgPhone, RECIPIENT_HINT, recipientHint } from "./recipients.ts";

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
      assert.equal(r.currency, "KES", "a KE SIM tops up in shillings");
      assert.equal(r.raw, "air:+254712345678"); // stored raw — exit re-detection depends on it
    }
  });

  it("normalises local formats behind the prefix too", () => {
    const r = detectRecipient("air:0712345678");
    assert.equal(r?.type, "airtime");
    if (r?.type === "airtime") assert.equal(r.msisdn, "+254712345678");
  });

  it("detects air:+234… as NGN airtime — the currency follows the SIM", () => {
    const r = detectRecipient("air:+2348031234567");
    assert.equal(r?.type, "airtime");
    if (r?.type === "airtime") {
      assert.equal(r.msisdn, "+2348031234567");
      assert.equal(r.currency, "NGN", "a NG SIM tops up in naira — send airtime home");
      assert.equal(r.raw, "air:+2348031234567");
    }
    // local formats behind the prefix work too
    const local = detectRecipient("air:08031234567");
    assert.equal(local?.type, "airtime");
    if (local?.type === "airtime") {
      assert.equal(local.msisdn, "+2348031234567");
      assert.equal(local.currency, "NGN");
    }
  });

  it("normalises Nigerian numbers to E.164 (or null)", () => {
    assert.equal(normalizeNgPhone("08031234567"), "+2348031234567"); // local
    assert.equal(normalizeNgPhone("2348031234567"), "+2348031234567"); // bare country
    assert.equal(normalizeNgPhone("+234 803 123 4567"), "+2348031234567"); // spaced
    assert.equal(normalizeNgPhone("07012345678"), "+2347012345678"); // 70X prefix
    assert.equal(normalizeNgPhone("+2349061234567"), "+2349061234567"); // 90X prefix
    assert.equal(normalizeNgPhone("+254712345678"), null); // Kenyan
    assert.equal(normalizeNgPhone("080312345"), null); // too short
    assert.equal(normalizeNgPhone("02341234567"), null); // not a mobile prefix
  });

  it("air: is a prefix, never a bypass — inner number must be a real SIM", () => {
    assert.equal(detectRecipient("air:+233241234567"), null); // Ghanaian SIM
    assert.equal(detectRecipient("air:garbage"), null);
    assert.equal(detectRecipient("air:12345"), null);
    assert.equal(detectRecipient("air:"), null);
    assert.equal(detectRecipient("air:+234123"), null); // malformed NG
    assert.equal(detectRecipient("air:+2342341234567"), null); // NG but not a mobile prefix
  });

  it("a bare phone stays a phone — airtime only via the prefix", () => {
    assert.equal(detectRecipient("+254712345678")?.type, "phone");
    assert.equal(detectRecipient("0712345678")?.type, "phone");
  });

  it("hint advertises the airtime format", () => {
    assert.match(RECIPIENT_HINT, /air:/);
  });
});

describe("detectRecipient — reverse corridor (KES_NGN)", () => {
  it("accepts the reverse exits: naira bank, NGN airtime, wallet", () => {
    assert.equal(detectRecipient("ng:0123456789:033", "KES_NGN")?.type, "naira");
    assert.equal(detectRecipient("0x2222222222222222222222222222222222222222", "KES_NGN")?.type, "wallet");
    const air = detectRecipient("air:+2348031234567", "KES_NGN");
    assert.equal(air?.type, "airtime");
    if (air?.type === "airtime") assert.equal(air.currency, "NGN", "currency follows the SIM, not the corridor");
  });

  it("rejects plain phones — Nigeria has no phone payout rail here", () => {
    // +254 normalises fine but fails the destination prefix (+234)
    assert.equal(detectRecipient("+254712345678", "KES_NGN"), null);
    assert.equal(detectRecipient("0712345678", "KES_NGN"), null);
    // +234 never normalises as a KE number — bank/airtime/wallet only
    assert.equal(detectRecipient("+2348031234567", "KES_NGN"), null);
  });

  it("rejects KE airtime — value flows to the NG side in this corridor", () => {
    assert.equal(detectRecipient("air:+254712345678", "KES_NGN"), null);
  });

  it("the forward corridor is untouched", () => {
    assert.equal(detectRecipient("+254712345678", "NGN_KES")?.type, "phone");
    assert.equal(detectRecipient("0712345678", "NGN_KES")?.type, "phone");
    assert.equal(detectRecipient("air:+254712345678", "NGN_KES")?.type, "airtime");
    assert.equal(detectRecipient("+2348031234567", "NGN_KES"), null, "wrong-country phone still refused");
  });

  it("hint steers reverse senders to bank / airtime / wallet", () => {
    const h = recipientHint("KES_NGN");
    assert.match(h, /ng:/);
    assert.match(h, /air:\+234/);
    assert.ok(!/\+2547/.test(h), "no Kenyan phone in the reverse hint");
    assert.equal(recipientHint("NGN_KES"), RECIPIENT_HINT, "forward hint byte-identical");
  });
});
