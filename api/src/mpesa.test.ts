/**
 * Daraja client unit tests — mocked fetch, zero network.
 *
 * Proves: validation before any network call, token caching, dead-token
 * retry exactly once (401 and Daraja's 404.001.03 form), fail-closed
 * throws on every failure shape, callback parsing that can't be fooled
 * into "paid".
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  b2cPayment,
  darajaConfigFromEnv,
  DarajaError,
  deriveStkCallbackUrl,
  getAccessToken,
  isDarajaConfigured,
  parseDarajaCallback,
  resetDarajaTokenCache,
  stkPush,
  validateB2C,
  type DarajaConfig,
} from "./mpesa.ts";

const CFG: DarajaConfig = {
  consumerKey: "ck-test",
  consumerSecret: "cs-test-SECRET",
  shortcode: "174379",
  partyA: "174379",
  initiatorName: "pesaroute",
  securityCredential: "enc-SECRET",
  resultUrl: "https://example.test/result",
  queueTimeoutUrl: "https://example.test/timeout",
  baseUrl: "https://sandbox.test",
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

const FULL_ENV = {
  DARAJA_CONSUMER_KEY: "k",
  DARAJA_CONSUMER_SECRET: "s",
  DARAJA_SHORTCODE: "174379",
  DARAJA_INITIATOR_NAME: "pesaroute",
  DARAJA_SECURITY_CREDENTIAL: "enc",
};

beforeEach(() => resetDarajaTokenCache());

describe("config", () => {
  it("not configured when any required var is missing", () => {
    assert.equal(isDarajaConfigured({}), false);
    assert.equal(isDarajaConfigured(FULL_ENV), true);
    for (const key of Object.keys(FULL_ENV)) {
      const partial = { ...FULL_ENV };
      delete (partial as Record<string, string>)[key];
      assert.equal(isDarajaConfigured(partial), false, `${key} must be required`);
    }
  });

  it("configFromEnv returns null when unconfigured", () => {
    assert.equal(darajaConfigFromEnv({}), null);
  });

  it("configFromEnv builds from env with sandbox default base", () => {
    const cfg = darajaConfigFromEnv(FULL_ENV)!;
    assert.equal(cfg.shortcode, "174379");
    assert.equal(cfg.baseUrl, "https://sandbox.safaricom.co.ke");
  });

  // A blank env value is a missing value: `??` kept "" and Safaricom
  // answered 400.002.02 "Invalid QueueTimeOutURL", fail-closing every payout.
  it("blank queue-timeout / STK callback vars fall back instead of sending empty URLs", () => {
    const env = {
      ...FULL_ENV,
      DARAJA_RESULT_URL: "https://x.test/api/daraja/callback",
      DARAJA_QUEUE_TIMEOUT_URL: "",
      DARAJA_STK_CALLBACK_URL: "",
    };
    const cfg = darajaConfigFromEnv(env)!;
    assert.equal(cfg.queueTimeoutUrl, "https://x.test/api/daraja/callback");
    assert.equal(cfg.stkCallBackUrl, "https://x.test/api/stk/callback");
  });

  // Live sandbox (Dec 10, 2026): initiator testapi is attached to org
  // 600984, not shortcode 174379 — PartyA must be overridable per env.
  it("partyA defaults to shortcode, DARAJA_PARTY_A overrides it", () => {
    assert.equal(darajaConfigFromEnv(FULL_ENV)!.partyA, "174379");
    const cfg = darajaConfigFromEnv({ ...FULL_ENV, DARAJA_PARTY_A: "600984" })!;
    assert.equal(cfg.partyA, "600984");
    assert.equal(cfg.shortcode, "174379", "shortcode must stay the paybill");
  });

  // The B2C ResultURL and the STK callback are different endpoints with
  // different payload shapes. Inheriting the B2C path made every STK result
  // land on a parser that throws on it (no top-level ConversationID), so the
  // endpoint 400'd and the transfer sat in AWAITING_FUNDS forever.
  it("STK callback is DERIVED from the result URL, never the B2C path", () => {
    const env = { ...FULL_ENV, DARAJA_RESULT_URL: "https://x.test/api/daraja/callback" };
    assert.equal(
      darajaConfigFromEnv(env)!.stkCallBackUrl,
      "https://x.test/api/stk/callback",
    );
    assert.equal(deriveStkCallbackUrl("https://h.test/a/b/api/daraja/callback"), "https://h.test/a/b/api/stk/callback");
  });

  it("explicit DARAJA_STK_CALLBACK_URL beats the derivation", () => {
    const env = {
      ...FULL_ENV,
      DARAJA_RESULT_URL: "https://x.test/api/daraja/callback",
      DARAJA_STK_CALLBACK_URL: "https://y.test/custom/stk",
    };
    assert.equal(darajaConfigFromEnv(env)!.stkCallBackUrl, "https://y.test/custom/stk");
  });

  it("unrecognisable result URL → empty STK callback (refused at push time)", () => {
    assert.equal(deriveStkCallbackUrl("https://x.test/somewhere/else"), "");
    assert.equal(deriveStkCallbackUrl(""), "");
  });
});

describe("validateB2C — before any network call", () => {
  it("normalises 07… and +254… to 254… (no plus)", () => {
    assert.equal(validateB2C({ msisdn: "0712345678", amountKes: 100 }).msisdn, "254712345678");
    assert.equal(validateB2C({ msisdn: "+254712345678", amountKes: 100 }).msisdn, "254712345678");
  });

  it("rejects non-KE numbers and garbage", () => {
    assert.throws(() => validateB2C({ msisdn: "+2348031234567", amountKes: 100 }), DarajaError);
    assert.throws(() => validateB2C({ msisdn: "not-a-phone", amountKes: 100 }), DarajaError);
  });

  it("rejects zero / negative / fractional-negative amounts", () => {
    assert.throws(() => validateB2C({ msisdn: "0712345678", amountKes: 0 }), DarajaError);
    assert.throws(() => validateB2C({ msisdn: "0712345678", amountKes: -5 }), DarajaError);
    assert.throws(() => validateB2C({ msisdn: "0712345678", amountKes: NaN }), DarajaError);
  });

  it("rounds fractional KES to whole shillings", () => {
    assert.equal(validateB2C({ msisdn: "0712345678", amountKes: 25711.78 }).amountKes, 25712);
  });

  it("bad input throws BEFORE fetch is ever called", async () => {
    const { fetchImpl, calls } = recorder([]);
    await assert.rejects(
      b2cPayment(CFG, { msisdn: "nope", amountKes: 100 }, fetchImpl),
      DarajaError,
    );
    assert.equal(calls.length, 0, "no network call may happen for invalid input");
  });
});

describe("getAccessToken", () => {
  it("fetches with Basic auth and caches until expiry", async () => {
    const { fetchImpl, calls } = recorder([
      jsonResponse({ access_token: "tok-1", expires_in: 3599 }),
    ]);
    assert.equal(await getAccessToken(CFG, fetchImpl), "tok-1");
    assert.equal(await getAccessToken(CFG, fetchImpl), "tok-1"); // cached
    assert.equal(calls.length, 1, "second call must hit the cache");
    assert.match(calls[0].url, /oauth\/v1\/generate\?grant_type=client_credentials$/);
    const auth = (calls[0].init?.headers as Record<string, string>).Authorization;
    assert.match(auth, /^Basic /);
    // basic auth is key:secret — the secret must be in there, base64'd
    const decoded = Buffer.from(auth.slice(6), "base64").toString();
    assert.equal(decoded, "ck-test:cs-test-SECRET");
  });

  it("throws (fail-closed) when OAuth returns non-2xx", async () => {
    const { fetchImpl } = recorder([jsonResponse({ error: "invalid_client" }, 401)]);
    await assert.rejects(getAccessToken(CFG, fetchImpl), DarajaError);
  });

  it("throws when the response has no token", async () => {
    const { fetchImpl } = recorder([jsonResponse({})]);
    await assert.rejects(getAccessToken(CFG, fetchImpl), /access_token/);
  });
});

describe("b2cPayment", () => {
  it("success: ResponseCode 0 → conversationId, correct body shape", async () => {
    const { fetchImpl, calls } = recorder([
      jsonResponse({ access_token: "tok", expires_in: 3599 }),
      jsonResponse({
        ResponseCode: "0",
        ResponseDescription: "Success",
        ConversationID: "AG-2026-1",
        OriginatorConversationID: "16443-1",
      }),
    ]);
    const r = await b2cPayment(CFG, { msisdn: "0712345678", amountKes: 25712 }, fetchImpl);
    assert.equal(r.conversationId, "AG-2026-1");
    assert.equal(r.responseCode, "0");

    const b2cCall = calls[1];
    assert.match(b2cCall.url, /\/mpesa\/b2c\/v3\/paymentrequest$/);
    const body = JSON.parse(b2cCall.init!.body as string);
    assert.equal(body.PartyB, "254712345678", "MSISDN without +");
    assert.equal(body.Amount, 25712);
    assert.equal(body.CommandID, "BusinessPayment");
    assert.equal(body.PartyA, "174379");
    assert.equal(body.OriginatorShortcode, "174379");
    assert.equal(body.SecurityCredential, "enc-SECRET");
    assert.equal(body.ResultURL, "https://example.test/result");
    // Live Daraja 400.002.02 without this field (verified Dec 10, 2026)
    assert.match(
      String(body.OriginatorConversationID),
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      "OriginatorConversationID must be a fresh uuid per payout",
    );
    const auth = (b2cCall.init!.headers as Record<string, string>).Authorization;
    assert.match(auth, /^Bearer tok$/);
  });

  it("sends cfg.partyA as PartyA (org ≠ shortcode on live sandbox)", async () => {
    const { fetchImpl, calls } = recorder([
      jsonResponse({ access_token: "tok", expires_in: 3599 }),
      jsonResponse({
        ResponseCode: "0",
        ResponseDescription: "Success",
        ConversationID: "AG-2026-2",
        OriginatorConversationID: "16443-2",
      }),
    ]);
    await b2cPayment(
      { ...CFG, partyA: "600984" },
      { msisdn: "0712345678", amountKes: 517 },
      fetchImpl,
    );
    const body = JSON.parse(calls[1].init!.body as string);
    assert.equal(body.PartyA, "600984");
    assert.equal(body.OriginatorShortcode, "174379", "paybill stays the shortcode");
  });

  it("fail-closed: ResponseCode != 0 → throws with Daraja's description", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ access_token: "tok", expires_in: 3599 }),
      jsonResponse({ ResponseCode: "1001", ResponseDescription: "Invalid initiator information" }),
    ]);
    await assert.rejects(
      b2cPayment(CFG, { msisdn: "0712345678", amountKes: 100 }, fetchImpl),
      /Invalid initiator information/,
    );
  });

  it("fail-closed: network error → throws", async () => {
    const fetchImpl = async (url: string): Promise<Response> => {
      if (url.includes("oauth")) return jsonResponse({ access_token: "tok", expires_in: 3599 });
      throw new Error("ECONNREFUSED");
    };
    await assert.rejects(
      b2cPayment(CFG, { msisdn: "0712345678", amountKes: 100 }, fetchImpl),
      /network failure: ECONNREFUSED/,
    );
  });

  it("401 → refreshes token and retries EXACTLY once", async () => {
    const { fetchImpl, calls } = recorder([
      jsonResponse({ access_token: "tok-old", expires_in: 3599 }),
      jsonResponse({ error: "invalid_token" }, 401), // first B2C attempt
      jsonResponse({ access_token: "tok-new", expires_in: 3599 }), // refresh
      jsonResponse({
        ResponseCode: "0",
        ResponseDescription: "Success",
        ConversationID: "AG-2026-2",
      }),
    ]);
    const r = await b2cPayment(CFG, { msisdn: "0712345678", amountKes: 100 }, fetchImpl);
    assert.equal(r.conversationId, "AG-2026-2");
    assert.equal(calls.length, 4, "oauth → 401 → oauth → retry");
    const lastAuth = (calls[3].init!.headers as Record<string, string>).Authorization;
    assert.equal(lastAuth, "Bearer tok-new", "retry must use the fresh token");
  });

  it("double-401 → throws (no infinite retry)", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ access_token: "tok-old", expires_in: 3599 }),
      jsonResponse({ error: "invalid_token" }, 401),
      jsonResponse({ access_token: "tok-new", expires_in: 3599 }),
      jsonResponse({ error: "invalid_token" }, 401),
    ]);
    await assert.rejects(
      b2cPayment(CFG, { msisdn: "0712345678", amountKes: 100 }, fetchImpl),
      DarajaError,
    );
  });

  // ── dead token via 404.001.03 (Daraja's OTHER invalid-token signal) ──
  // Minting a token invalidates earlier ones — a sibling process's oauth
  // can kill ours mid-flight, and the gateway reports that as 404, not 401.

  it("B2C: 404.001.03 → refreshes token and retries EXACTLY once", async () => {
    const { fetchImpl, calls } = recorder([
      jsonResponse({ access_token: "tok-old", expires_in: 3599 }),
      jsonResponse({ requestId: "1", errorCode: "404.001.03", errorMessage: "Invalid Access Token" }, 404),
      jsonResponse({ access_token: "tok-new", expires_in: 3599 }),
      jsonResponse({
        ResponseCode: "0",
        ResponseDescription: "Success",
        ConversationID: "AG-2026-3",
      }),
    ]);
    const r = await b2cPayment(CFG, { msisdn: "0712345678", amountKes: 100 }, fetchImpl);
    assert.equal(r.conversationId, "AG-2026-3");
    assert.equal(calls.length, 4, "oauth → dead token → oauth → retry");
    const lastAuth = (calls[3].init!.headers as Record<string, string>).Authorization;
    assert.equal(lastAuth, "Bearer tok-new", "retry must use the fresh token");
  });

  const STK_CFG: DarajaConfig = {
    ...CFG,
    stkPasskey: "pk-TESTPASSKEY",
    stkCallBackUrl: "https://example.test/stk-cb",
  };

  it("STK: no callback URL → refuses BEFORE any network call", async () => {
    // A push accepted with an unparseable callback URL is a transfer that
    // never funds — so refuse up front instead of firing it at Daraja.
    const { fetchImpl, calls } = recorder([]);
    const noCallback = { ...STK_CFG } as DarajaConfig;
    delete (noCallback as { stkCallBackUrl?: string }).stkCallBackUrl;
    await assert.rejects(
      stkPush(noCallback, { msisdn: "254708374149", amountKes: 100 }, fetchImpl),
      /callback URL/,
    );
    assert.equal(calls.length, 0, "must fail before oauth is even attempted");
  });

  it("STK: 404.001.03 → refreshes token and retries EXACTLY once", async () => {
    const { fetchImpl, calls } = recorder([
      jsonResponse({ access_token: "tok-old", expires_in: 3599 }),
      jsonResponse({ requestId: "1", errorCode: "404.001.03", errorMessage: "Invalid Access Token" }, 404),
      jsonResponse({ access_token: "tok-new", expires_in: 3599 }),
      jsonResponse({
        ResponseCode: "0",
        ResponseDescription: "Success. Request accepted for processing",
        MerchantRequestID: "29115-3462056-1",
        CheckoutRequestID: "ws_CO_1112202612130012345678901",
      }),
    ]);
    const r = await stkPush(STK_CFG, { msisdn: "254708374149", amountKes: 100 }, fetchImpl);
    assert.equal(r.checkoutRequestId, "ws_CO_1112202612130012345678901");
    assert.equal(calls.length, 4, "oauth → dead token → oauth → retry");
    const lastAuth = (calls[3].init!.headers as Record<string, string>).Authorization;
    assert.equal(lastAuth, "Bearer tok-new", "retry must use the fresh token");
  });

  it("STK: double 404.001.03 → throws (no infinite retry)", async () => {
    const { fetchImpl, calls } = recorder([
      jsonResponse({ access_token: "tok-old", expires_in: 3599 }),
      jsonResponse({ errorCode: "404.001.03", errorMessage: "Invalid Access Token" }, 404),
      jsonResponse({ access_token: "tok-new", expires_in: 3599 }),
      jsonResponse({ errorCode: "404.001.03", errorMessage: "Invalid Access Token" }, 404),
    ]);
    await assert.rejects(
      stkPush(STK_CFG, { msisdn: "254708374149", amountKes: 100 }, fetchImpl),
      /404\.001\.03/,
    );
    assert.equal(calls.length, 4, "oauth → 404 → oauth → 404 → stop");
  });

  it("STK: a 404 that is NOT a dead token → rejects WITHOUT burning a retry", async () => {
    const { fetchImpl, calls } = recorder([
      jsonResponse({ access_token: "tok", expires_in: 3599 }),
      jsonResponse({ requestId: "1", errorCode: "404.001.01", errorMessage: "Resource not found" }, 404),
    ]);
    await assert.rejects(
      stkPush(STK_CFG, { msisdn: "254708374149", amountKes: 100 }, fetchImpl),
      /HTTP 404.*404\.001\.01/,
    );
    assert.equal(calls.length, 2, "oauth → 404 → throw (no refresh, no retry)");
  });

  it("ack without ConversationID → throws (can't track what we can't match)", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ access_token: "tok", expires_in: 3599 }),
      jsonResponse({ ResponseCode: "0", ResponseDescription: "Success" }),
    ]);
    await assert.rejects(
      b2cPayment(CFG, { msisdn: "0712345678", amountKes: 100 }, fetchImpl),
      /ConversationID/,
    );
  });
});

describe("parseDarajaCallback — can't be fooled into paid", () => {
  it("parses the ResultURL payload shape", () => {
    const cb = parseDarajaCallback({
      Result: {
        ResultType: 0,
        ResultCode: 0,
        ResultDesc: "The service request is processed successfully.",
        ConversationID: "AG-2026-1",
        TransactionID: "LK1234567",
      },
    });
    assert.equal(cb.conversationId, "AG-2026-1");
    assert.equal(cb.resultCode, 0);
    assert.equal(cb.transactionId, "LK1234567");
  });

  it("parses a flat payload too", () => {
    const cb = parseDarajaCallback({ ConversationID: "AG-9", ResultCode: 1, ResultDesc: "Failed" });
    assert.equal(cb.resultCode, 1);
  });

  it("throws on malformed payloads (null, missing code, missing id)", () => {
    assert.throws(() => parseDarajaCallback(null), DarajaError);
    assert.throws(() => parseDarajaCallback({}), DarajaError);
    assert.throws(() => parseDarajaCallback({ ConversationID: "AG-1" }), DarajaError); // no code
    assert.throws(() => parseDarajaCallback({ ResultCode: 0 }), DarajaError); // no id
    assert.throws(() => parseDarajaCallback({ ConversationID: "AG-1", ResultCode: "0" }), DarajaError); // code must be number
  });
});
