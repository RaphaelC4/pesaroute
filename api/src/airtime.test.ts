/**
 * AirtimeLine client unit tests — mocked fetch, zero network.
 *
 * Proves: validation before any network call, fail-closed throws on every
 * refusal shape, secrets never leak into error messages, callback parsing
 * that can't be fooled into "paid". Mirrors naira.test.ts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isAirtimeConfigured,
  airtimeConfigFromEnv,
  airtimePayout,
  AirtimeError,
  parseAirtimeCallback,
  validateAirtime,
  type AirtimeConfig,
} from "./airtime.ts";

const CFG: AirtimeConfig = {
  apiKey: "k-test",
  apiSecret: "s-test-SECRET",
  callbackUrl: "https://example.test/cb",
  baseUrl: "https://rail.test",
};

const FULL_ENV = {
  AIRTIMELINE_API_KEY: "k",
  AIRTIMELINE_API_SECRET: "s",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Tiny fetch recorder: replays scripted responses in order. */
function recorder(responses: Response[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    if (responses.length === 0) throw new Error("no scripted response left");
    return responses.shift()!;
  };
  return { fetchImpl, calls };
}

describe("airtime config", () => {
  it("not configured when any required var is missing", () => {
    assert.equal(isAirtimeConfigured({}), false);
    assert.equal(isAirtimeConfigured(FULL_ENV), true);
    for (const key of Object.keys(FULL_ENV)) {
      const partial = { ...FULL_ENV };
      delete (partial as Record<string, string>)[key];
      assert.equal(isAirtimeConfigured(partial), false, `${key} must be required`);
    }
  });

  it("configFromEnv returns null when unconfigured", () => {
    assert.equal(airtimeConfigFromEnv({}), null);
  });

  it("configFromEnv builds from env with sandbox default base", () => {
    const cfg = airtimeConfigFromEnv(FULL_ENV)!;
    assert.equal(cfg.baseUrl, "https://sandbox.airtimeline.test");
    assert.equal(cfg.callbackUrl, "");
  });

  it("AIRTIMELINE_BASE_URL overrides and strips trailing slash", () => {
    const cfg = airtimeConfigFromEnv({ ...FULL_ENV, AIRTIMELINE_BASE_URL: "http://127.0.0.1:3143/" })!;
    assert.equal(cfg.baseUrl, "http://127.0.0.1:3143");
  });
});

describe("validateAirtime — before any network call", () => {
  it("accepts a well-formed top-up and rounds the amount", () => {
    const v = validateAirtime({
      msisdn: "+254712345678",
      amountKes: 6330.89,
      reference: "PesaRoute abc",
    });
    assert.equal(v.amountKes, 6331);
    assert.equal(v.msisdn, "+254712345678");
    assert.equal(v.reference, "PesaRoute abc");
  });

  it("rejects malformed msisdns", () => {
    assert.throws(() => validateAirtime({ msisdn: "0712345678", amountKes: 100 }), AirtimeError);
    assert.throws(() => validateAirtime({ msisdn: "+254712345", amountKes: 100 }), AirtimeError);
    assert.throws(() => validateAirtime({ msisdn: "+234712345678", amountKes: 100 }), AirtimeError);
    assert.throws(() => validateAirtime({ msisdn: "+254912345678", amountKes: 100 }), AirtimeError);
    assert.throws(() => validateAirtime({ msisdn: "", amountKes: 100 }), AirtimeError);
  });

  it("rejects zero / negative / NaN / below-minimum amounts", () => {
    assert.throws(() => validateAirtime({ msisdn: "+254712345678", amountKes: 0 }), AirtimeError);
    assert.throws(() => validateAirtime({ msisdn: "+254712345678", amountKes: -5 }), AirtimeError);
    assert.throws(() => validateAirtime({ msisdn: "+254712345678", amountKes: NaN }), AirtimeError);
    assert.throws(() => validateAirtime({ msisdn: "+254712345678", amountKes: 9 }), AirtimeError);
  });

  it("defaults the reference when absent", () => {
    const v = validateAirtime({ msisdn: "+254712345678", amountKes: 100 });
    assert.equal(v.reference, "PesaRoute top-up");
  });

  it("bad input throws BEFORE fetch is ever called", async () => {
    const { fetchImpl, calls } = recorder([]);
    await assert.rejects(
      airtimePayout(CFG, { msisdn: "nope", amountKes: 100 }, fetchImpl),
      AirtimeError,
    );
    assert.equal(calls.length, 0, "no network call may happen for invalid input");
  });
});

// ── NGN top-ups (air:+234 — send airtime home) ─────────────────────
describe("validateAirtime — NGN leg (currency follows the SIM)", () => {
  it("accepts a well-formed NGN top-up and rounds the amount", () => {
    const v = validateAirtime({ msisdn: "+2348031234567", amountNgn: 41_250.4 });
    assert.equal(v.currency, "NGN");
    assert.equal(v.amountNgn, 41_250);
    assert.equal(v.msisdn, "+2348031234567");
    assert.equal(v.reference, "PesaRoute top-up");
  });

  it("rejects malformed NGN msisdns (strict, fail closed)", () => {
    assert.throws(() => validateAirtime({ msisdn: "+23480312345", amountNgn: 100 }), AirtimeError); // too short
    assert.throws(() => validateAirtime({ msisdn: "+2342123456789", amountNgn: 100 }), AirtimeError); // not a mobile prefix
    assert.throws(() => validateAirtime({ msisdn: "08031234567", amountNgn: 100 }), AirtimeError); // local form not E.164
    assert.throws(() => validateAirtime({ msisdn: "", amountNgn: 100 }), AirtimeError);
  });

  it("rejects below-minimum / NaN NGN amounts", () => {
    assert.throws(() => validateAirtime({ msisdn: "+2348031234567", amountNgn: 49 }), AirtimeError);
    assert.throws(() => validateAirtime({ msisdn: "+2348031234567", amountNgn: NaN }), AirtimeError);
  });

  it("never mixes the legs — currency is derived from the msisdn", () => {
    // a +234 SIM demands an NGN amount: a bare KES amount fails closed
    assert.throws(() => validateAirtime({ msisdn: "+2348031234567", amountKes: 100 }), AirtimeError);
    // an explicit override can't relabel a Kenyan SIM as NGN
    assert.throws(
      () => validateAirtime({ msisdn: "+254712345678", currency: "NGN", amountNgn: 100 }),
      AirtimeError,
    );
  });

  it("NGN payout posts amountNgn + currency, never a KES amount", async () => {
    const { fetchImpl, calls } = recorder([
      jsonResponse({ status: "accepted", traceId: "ATL-NGN-1", reference: "PesaRoute abc" }),
    ]);
    const ack = await airtimePayout(
      CFG,
      { msisdn: "+2348031234567", amountNgn: 41_250, reference: "PesaRoute abc" },
      fetchImpl,
    );
    assert.equal(ack.traceId, "ATL-NGN-1");
    const body = JSON.parse(String(calls[0].init!.body));
    assert.equal(body.msisdn, "+2348031234567");
    assert.equal(body.amountNgn, 41_250);
    assert.equal(body.currency, "NGN");
    assert.equal(body.amountKes, undefined, "naira credit must never look like shillings");
    assert.equal(body.callbackUrl, "https://example.test/cb");
  });

  it("callback parsing carries the NGN amount through", () => {
    const cb = parseAirtimeCallback({
      traceId: " ATL-NGN-2 ",
      status: "PAID",
      amountNgn: 41_250,
    });
    assert.equal(cb.traceId, "ATL-NGN-2");
    assert.equal(cb.amountNgn, 41_250);
    assert.equal(cb.amountKes, undefined);
  });
});

describe("airtimePayout — accepted ≠ paid, fail closed", () => {
  const OK_BODY = {
    status: "accepted",
    traceId: "ATL-123",
    reference: "PesaRoute abc",
  };

  it("success: posts key+secret headers and the full top-up body", async () => {
    const { fetchImpl, calls } = recorder([jsonResponse(OK_BODY)]);
    const ack = await airtimePayout(
      CFG,
      { msisdn: "+254712345678", amountKes: 6331, reference: "PesaRoute abc" },
      fetchImpl,
    );

    assert.equal(ack.traceId, "ATL-123");
    assert.equal(ack.status, "accepted");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://rail.test/v1/airtime");

    const headers = calls[0].init!.headers as Record<string, string>;
    assert.equal(headers["X-Api-Key"], "k-test");
    assert.equal(headers["X-Api-Secret"], "s-test-SECRET");

    const body = JSON.parse(String(calls[0].init!.body));
    assert.equal(body.msisdn, "+254712345678");
    assert.equal(body.amountKes, 6331);
    assert.equal(body.reference, "PesaRoute abc");
    assert.equal(body.callbackUrl, "https://example.test/cb");
  });

  it("HTTP rejection (422 amount limit) throws with the rail's detail", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ error: "AMOUNT_LIMIT", message: "per-transaction limit" }, 422),
    ]);
    await assert.rejects(
      airtimePayout(CFG, { msisdn: "+254712345678", amountKes: 99_999 }, fetchImpl),
      (err: Error) => err instanceof AirtimeError && /422/.test(err.message) && /AMOUNT_LIMIT/.test(err.message),
    );
  });

  it("HTTP 401 (bad credentials) throws — no silent retry", async () => {
    const { fetchImpl } = recorder([jsonResponse({ error: "invalid_api_key" }, 401)]);
    await assert.rejects(
      airtimePayout(CFG, { msisdn: "+254712345678", amountKes: 100 }, fetchImpl),
      (err: Error) => err instanceof AirtimeError && /401/.test(err.message),
    );
  });

  it("HTTP 200 with status 'rejected' (bad MSISDN) still fails closed", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ status: "rejected", code: "INVALID_MSISDN", reason: "MSISDN is not reachable for top-up" }),
    ]);
    await assert.rejects(
      airtimePayout(CFG, { msisdn: "+254700000000", amountKes: 100 }, fetchImpl),
      (err: Error) =>
        err instanceof AirtimeError &&
        /refused top-up/.test(err.message) &&
        /not reachable/.test(err.message),
    );
  });

  it("accepted ack without traceId throws (callback correlation required)", async () => {
    const { fetchImpl } = recorder([jsonResponse({ status: "accepted" })]);
    await assert.rejects(
      airtimePayout(CFG, { msisdn: "+254712345678", amountKes: 100 }, fetchImpl),
      /traceId/,
    );
  });

  it("network failure throws AirtimeError (API maps it to 503)", async () => {
    const fetchImpl = async () => {
      throw new Error("ECONNREFUSED");
    };
    await assert.rejects(
      airtimePayout(CFG, { msisdn: "+254712345678", amountKes: 100 }, fetchImpl),
      (err: Error) => err instanceof AirtimeError && /ECONNREFUSED/.test(err.message),
    );
  });

  it("the API secret never appears in an error message", async () => {
    const { fetchImpl } = recorder([jsonResponse({ error: "boom" }, 500)]);
    try {
      await airtimePayout(CFG, { msisdn: "+254712345678", amountKes: 100 }, fetchImpl);
      assert.fail("must throw");
    } catch (err) {
      assert.ok(!String((err as Error).message).includes("s-test-SECRET"), "secret leaked!");
      assert.ok(!String((err as Error).message).includes("k-test"), "key leaked!");
    }
  });
});

describe("parseAirtimeCallback — can't be fooled into paid", () => {
  it("parses a delivered callback", () => {
    const cb = parseAirtimeCallback({
      traceId: " ATL-123 ",
      status: "PAID",
      reference: "ATLREF-1",
      amountKes: 6331,
    });
    assert.equal(cb.traceId, "ATL-123"); // trimmed
    assert.equal(cb.status, "PAID");
    assert.equal(cb.reference, "ATLREF-1");
    assert.equal(cb.amountKes, 6331);
  });

  it("parses a failed callback with its reason", () => {
    const cb = parseAirtimeCallback({
      traceId: "ATL-9",
      status: "FAILED",
      failureReason: "MSISDN unreachable",
    });
    assert.equal(cb.status, "FAILED");
    assert.equal(cb.failureReason, "MSISDN unreachable");
  });

  it("throws on anything that isn't a recognisable result", () => {
    assert.throws(() => parseAirtimeCallback({}), AirtimeError); // no traceId
    assert.throws(() => parseAirtimeCallback({ traceId: "ATL-1" }), AirtimeError); // no status
    assert.throws(() => parseAirtimeCallback({ traceId: "ATL-1", status: "OK" }), AirtimeError);
    assert.throws(() => parseAirtimeCallback({ traceId: "ATL-1", status: "PAID!" }), AirtimeError);
    assert.throws(() => parseAirtimeCallback({ traceId: 42, status: "PAID" }), AirtimeError);
    assert.throws(() => parseAirtimeCallback(null), AirtimeError);
    assert.throws(() => parseAirtimeCallback("PAID"), AirtimeError);
  });

  it("status must be exactly PAID or FAILED — a truthy string never passes", () => {
    assert.throws(() => parseAirtimeCallback({ traceId: "ATL-1", status: true }), AirtimeError);
    assert.throws(() => parseAirtimeCallback({ traceId: "ATL-1", status: 1 }), AirtimeError);
  });
});
