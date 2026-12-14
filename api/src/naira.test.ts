/**
 * NairaLine client unit tests — mocked fetch, zero network.
 *
 * Proves: validation before any network call, fail-closed throws on every
 * refusal shape, secrets never leak into error messages, callback parsing
 * that can't be fooled into "paid". Mirrors mpesa.test.ts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  isEphemeralCallbackHost,
  isNairaConfigured,
  nairaConfigFromEnv,
  nairaPayout,
  nairaRequery,
  NairaError,
  parseNairaCallback,
  validateNaira,
  verifyNairalineSignature,
  type NairaConfig,
} from "./naira.ts";

const CFG: NairaConfig = {
  apiKey: "k-test",
  apiSecret: "s-test-SECRET",
  payoutAccount: "0123456789",
  callbackUrl: "https://example.test/cb",
  baseUrl: "https://rail.test",
};

const FULL_ENV = {
  NAIRALINE_API_KEY: "k",
  NAIRALINE_API_SECRET: "s",
  NAIRALINE_PAYOUT_ACCOUNT: "0123456789",
  NAIRALINE_CALLBACK_URL: "https://example.test/cb",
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

describe("naira config", () => {
  it("not configured when any required var is missing", () => {
    assert.equal(isNairaConfigured({}), false);
    assert.equal(isNairaConfigured(FULL_ENV), true);
    for (const key of Object.keys(FULL_ENV)) {
      const partial = { ...FULL_ENV };
      delete (partial as Record<string, string>)[key];
      assert.equal(isNairaConfigured(partial), false, `${key} must be required`);
    }
  });

  it("configFromEnv returns null when unconfigured", () => {
    assert.equal(nairaConfigFromEnv({}), null);
  });

  it("configFromEnv builds from env with sandbox default base", () => {
    const cfg = nairaConfigFromEnv(FULL_ENV)!;
    assert.equal(cfg.payoutAccount, "0123456789");
    assert.equal(cfg.baseUrl, "https://sandbox.nairaline.test");
  });

  it("NAIRALINE_BASE_URL overrides and strips trailing slash", () => {
    const cfg = nairaConfigFromEnv({ ...FULL_ENV, NAIRALINE_BASE_URL: "http://127.0.0.1:3140/" })!;
    assert.equal(cfg.baseUrl, "http://127.0.0.1:3140");
  });

  it("callback URL is required — no payout can be confirmed without one", () => {
    // The exact shape that used to pass: creds set, callback forgotten.
    // The rail would accept the payout, then have nowhere to post the outcome.
    const creds = {
      NAIRALINE_API_KEY: "k",
      NAIRALINE_API_SECRET: "s",
      NAIRALINE_PAYOUT_ACCOUNT: "0123456789",
    };
    assert.equal(isNairaConfigured(creds), false);
    assert.equal(nairaConfigFromEnv(creds), null);
  });
});

describe("isEphemeralCallbackHost — a callback the rail can never reach", () => {
  it("flags tunnel hosts that die with the process", () => {
    // The exact URL that was in .env: minted per cloudflared run, gone after.
    assert.equal(
      isEphemeralCallbackHost(
        "https://field-fig-massachusetts-composite.trycloudflare.com/api/nairaline/callback",
      ),
      true,
    );
    assert.equal(isEphemeralCallbackHost("https://abc.ngrok.io/cb"), true);
    assert.equal(isEphemeralCallbackHost("https://abc.ngrok-free.app/cb"), true);
    assert.equal(isEphemeralCallbackHost("https://abc.loca.lt/cb"), true);
  });

  it("flags loopback — a partner on the public internet cannot POST there", () => {
    assert.equal(isEphemeralCallbackHost("http://127.0.0.1:3155/api/nairaline/callback"), true);
    assert.equal(isEphemeralCallbackHost("http://localhost:3000/cb"), true);
  });

  it("accepts a stable public host", () => {
    assert.equal(isEphemeralCallbackHost("https://api.pesaroute.app/api/nairaline/callback"), false);
    assert.equal(isEphemeralCallbackHost("https://pay.example.test/cb"), false);
    assert.equal(isEphemeralCallbackHost("https://1.2.3.4/cb"), false);
  });

  it("never masks an invalid URL behind a false 'ephemeral' verdict", () => {
    assert.equal(isEphemeralCallbackHost(""), false);
    assert.equal(isEphemeralCallbackHost("not a url"), false);
    assert.equal(isEphemeralCallbackHost("/api/nairaline/callback"), false);
  });
});

describe("nairaRequery — the pull path for a callback that never arrived", () => {
  it("GETs the trace with the key+secret headers", async () => {
    const { fetchImpl, calls } = recorder([jsonResponse({ traceId: "NLR-1", status: "PAID" })]);
    const out = await nairaRequery(CFG, "NLR-1", fetchImpl);
    assert.equal(out.status, "PAID");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://rail.test/v1/payouts/NLR-1");
    assert.equal(calls[0].init?.method, "GET");
    const h = calls[0].init?.headers as Record<string, string>;
    assert.equal(h["X-Api-Key"], "k-test");
    assert.equal(h["X-Api-Secret"], "s-test-SECRET");
  });

  it("encodes the trace so a hostile id cannot escape the path", async () => {
    const { fetchImpl, calls } = recorder([
      jsonResponse({ traceId: "../../admin", status: "pending" }),
    ]);
    await nairaRequery(CFG, "../../admin", fetchImpl);
    assert.ok(calls[0].url.includes(encodeURIComponent("../../admin")), calls[0].url);
  });

  it("PAID carries the reference and amount back for the trail", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ traceId: "NLR-9", status: "PAID", reference: "REF-9", amountNgn: 327_526 }),
    ]);
    const out = await nairaRequery(CFG, "NLR-9", fetchImpl);
    assert.equal(out.status, "PAID");
    assert.equal(out.status === "PAID" && out.reference, "REF-9");
    assert.equal(out.status === "PAID" && out.amountNgn, 327_526);
  });

  it("FAILED carries the rail's reason — this is a refund, not a paid", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ traceId: "NLR-9", status: "FAILED", failureReason: "Beneficiary account closed" }),
    ]);
    const out = await nairaRequery(CFG, "NLR-9", fetchImpl);
    assert.equal(out.status, "FAILED");
    assert.equal(out.status === "FAILED" && out.failureReason, "Beneficiary account closed");
  });

  it("pending AND unrecognised statuses report PENDING — garbage never settles", async () => {
    for (const status of ["pending", "processing", "accepted", "SETTLED", null, undefined, 42]) {
      const { fetchImpl } = recorder([jsonResponse({ traceId: "NLR-1", status })]);
      const out = await nairaRequery(CFG, "NLR-1", fetchImpl);
      assert.equal(out.status, "PENDING", `status ${String(status)} must not settle`);
    }
  });

  it("a response naming a DIFFERENT trace is refused", async () => {
    const { fetchImpl } = recorder([jsonResponse({ traceId: "NLR-STALE", status: "PAID" })]);
    await assert.rejects(
      () => nairaRequery(CFG, "NLR-FRESH", fetchImpl),
      (err: Error) => {
        assert.ok(err instanceof NairaError);
        assert.equal((err as NairaError).stage, "requery");
        assert.match(err.message, /NLR-STALE/);
        assert.match(err.message, /NLR-FRESH/);
        return true;
      },
    );
  });

  it("HTTP 404 (rail has no record) throws rather than reading as pending", async () => {
    const { fetchImpl } = recorder([jsonResponse({ error: "not_found" }, 404)]);
    await assert.rejects(
      () => nairaRequery(CFG, "NLR-1", fetchImpl),
      (err: Error) => {
        assert.match(err.message, /no record/);
        assert.match(err.message, /404/);
        return true;
      },
    );
  });

  it("HTTP 500 fails closed with the rail's own detail", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ error: "UPSTREAM_TIMEOUT", message: "rail is down" }, 500),
    ]);
    await assert.rejects(
      () => nairaRequery(CFG, "NLR-1", fetchImpl),
      (err: Error) => {
        assert.equal((err as NairaError).stage, "requery");
        assert.match(err.message, /HTTP 500/);
        assert.match(err.message, /UPSTREAM_TIMEOUT rail is down/);
        return true;
      },
    );
  });

  it("unreadable JSON throws — a body we cannot read cannot settle anything", async () => {
    const { fetchImpl } = recorder([new Response("<html>gateway</html>", { status: 200 })]);
    await assert.rejects(
      () => nairaRequery(CFG, "NLR-1", fetchImpl),
      (err: Error) => {
        assert.equal((err as NairaError).stage, "requery");
        assert.match(err.message, /unreadable/);
        return true;
      },
    );
  });

  it("network failure throws and the secret never appears in the message", async () => {
    const fetchImpl = async (): Promise<Response> => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:3155");
    };
    await assert.rejects(
      () => nairaRequery(CFG, "NLR-1", fetchImpl),
      (err: Error) => {
        assert.equal((err as NairaError).stage, "requery");
        assert.match(err.message, /network failure/);
        assert.ok(!err.message.includes("s-test-SECRET"), "secret must never leak");
        return true;
      },
    );
  });

  it("an empty traceId throws BEFORE any network call", async () => {
    const { fetchImpl, calls } = recorder([]);
    await assert.rejects(
      () => nairaRequery(CFG, "   ", fetchImpl),
      (err: Error) => {
        assert.equal((err as NairaError).stage, "requery");
        assert.match(err.message, /traceId/);
        return true;
      },
    );
    assert.equal(calls.length, 0, "no request may be issued without a durable key");
  });
});

describe("verifyNairalineSignature — an unsigned body must never settle money", () => {
  const SECRET = "s3cr3t-nairaline-callback";
  const raw = JSON.stringify({ traceId: "NLR-1", status: "PAID", amountNgn: 327_526 });
  const sign = (body: string, secret: string): string =>
    createHmac("sha256", secret).update(body, "utf8").digest("hex");

  it("accepts a delivery signed with the shared secret", () => {
    assert.equal(verifyNairalineSignature(raw, sign(raw, SECRET), SECRET), true);
  });

  it("rejects a missing signature", () => {
    assert.equal(verifyNairalineSignature(raw, undefined, SECRET), false);
  });

  it("rejects an empty signature", () => {
    assert.equal(verifyNairalineSignature(raw, "", SECRET), false);
  });

  it("rejects a header delivered more than once (string[] never passes)", () => {
    assert.equal(verifyNairalineSignature(raw, [sign(raw, SECRET), "x"], SECRET), false);
  });

  it("rejects a signature made with the wrong secret", () => {
    assert.equal(verifyNairalineSignature(raw, sign(raw, "not-the-secret"), SECRET), false);
  });

  it("rejects a signature over different bytes — tampering breaks it", () => {
    const signed = sign(raw, SECRET);
    const tampered = raw.replace('"PAID"', '"FAILED"');
    assert.notEqual(tampered, raw);
    assert.equal(verifyNairalineSignature(tampered, signed, SECRET), false);
  });

  it("rejects a truncated or garbage signature without throwing", () => {
    const good = sign(raw, SECRET);
    assert.equal(verifyNairalineSignature(raw, good.slice(0, 32), SECRET), false);
    assert.equal(verifyNairalineSignature(raw, "zzzz", SECRET), false);
    assert.equal(verifyNairalineSignature(raw, "!", SECRET), false);
  });

  it("fails closed when no secret is configured", () => {
    assert.equal(verifyNairalineSignature(raw, sign(raw, ""), ""), false);
    assert.equal(verifyNairalineSignature(raw, sign(raw, SECRET), ""), false);
  });

  it("compares in constant time and never surfaces the secret", () => {
    // Right length, wrong content: must return false rather than throw.
    const wrongSameLength = "0".repeat(64);
    assert.equal(verifyNairalineSignature(raw, wrongSameLength, SECRET), false);
    // The function returns a bare boolean — there is no path for the secret
    // to escape into a message or a result field.
    assert.equal(typeof verifyNairalineSignature(raw, sign(raw, SECRET), SECRET), "boolean");
  });
});

describe("validateNaira — before any network call", () => {
  it("accepts a well-formed payout and rounds the amount", () => {
    const v = validateNaira({
      account: "0123456789",
      bankCode: "033",
      amountNgn: 327525.6,
      reference: "PesaRoute abc",
    });
    assert.equal(v.amountNgn, 327526);
    assert.equal(v.account, "0123456789");
    assert.equal(v.bankCode, "033");
    assert.equal(v.reference, "PesaRoute abc");
  });

  it("rejects malformed accounts and bank codes", () => {
    assert.throws(() => validateNaira({ account: "123", bankCode: "033", amountNgn: 100 }), NairaError);
    assert.throws(() => validateNaira({ account: "01234567890", bankCode: "033", amountNgn: 100 }), NairaError);
    assert.throws(() => validateNaira({ account: "0123456789", bankCode: "03", amountNgn: 100 }), NairaError);
    assert.throws(() => validateNaira({ account: "0123456789", bankCode: "03A", amountNgn: 100 }), NairaError);
  });

  it("rejects zero / negative / NaN / below-minimum amounts", () => {
    assert.throws(() => validateNaira({ account: "0123456789", bankCode: "033", amountNgn: 0 }), NairaError);
    assert.throws(() => validateNaira({ account: "0123456789", bankCode: "033", amountNgn: -5 }), NairaError);
    assert.throws(() => validateNaira({ account: "0123456789", bankCode: "033", amountNgn: NaN }), NairaError);
    assert.throws(() => validateNaira({ account: "0123456789", bankCode: "033", amountNgn: 49 }), NairaError);
  });

  it("defaults the reference when absent", () => {
    const v = validateNaira({ account: "0123456789", bankCode: "033", amountNgn: 100 });
    assert.equal(v.reference, "PesaRoute payout");
  });

  it("bad input throws BEFORE fetch is ever called", async () => {
    const { fetchImpl, calls } = recorder([]);
    await assert.rejects(
      nairaPayout(CFG, { account: "nope", bankCode: "033", amountNgn: 100 }, fetchImpl),
      NairaError,
    );
    assert.equal(calls.length, 0, "no network call may happen for invalid input");
  });
});

describe("nairaPayout — accepted ≠ paid, fail closed", () => {
  const OK_BODY = {
    status: "accepted",
    traceId: "NLR-123",
    reference: "PesaRoute abc",
  };

  it("success: posts key+secret headers and the full payout body", async () => {
    const { fetchImpl, calls } = recorder([jsonResponse(OK_BODY)]);
    const ack = await nairaPayout(
      CFG,
      { account: "0123456789", bankCode: "033", amountNgn: 327_525, reference: "PesaRoute abc" },
      fetchImpl,
    );

    assert.equal(ack.traceId, "NLR-123");
    assert.equal(ack.status, "accepted");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://rail.test/v1/payouts");

    const headers = calls[0].init!.headers as Record<string, string>;
    assert.equal(headers["X-Api-Key"], "k-test");
    assert.equal(headers["X-Api-Secret"], "s-test-SECRET");

    const body = JSON.parse(String(calls[0].init!.body));
    assert.equal(body.sourceAccount, "0123456789");
    assert.deepEqual(body.beneficiary, { account: "0123456789", bankCode: "033" });
    assert.equal(body.amountNgn, 327_525);
    assert.equal(body.reference, "PesaRoute abc");
    assert.equal(body.callbackUrl, "https://example.test/cb");
  });

  it("HTTP rejection (422 amount limit) throws with the rail's detail", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ error: "AMOUNT_LIMIT", message: "per-transaction limit" }, 422),
    ]);
    await assert.rejects(
      nairaPayout(CFG, { account: "0123456789", bankCode: "033", amountNgn: 9_999_999 }, fetchImpl),
      (err: Error) => err instanceof NairaError && /422/.test(err.message) && /AMOUNT_LIMIT/.test(err.message),
    );
  });

  it("HTTP 401 (bad credentials) throws — no silent retry", async () => {
    const { fetchImpl } = recorder([jsonResponse({ error: "invalid_api_key" }, 401)]);
    await assert.rejects(
      nairaPayout(CFG, { account: "0123456789", bankCode: "033", amountNgn: 100 }, fetchImpl),
      (err: Error) => err instanceof NairaError && /401/.test(err.message),
    );
  });

  it("HTTP 200 with status 'rejected' (bad beneficiary) still fails closed", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ status: "rejected", code: "INVALID_ACCOUNT", reason: "Beneficiary account does not exist" }),
    ]);
    await assert.rejects(
      nairaPayout(CFG, { account: "0000000000", bankCode: "033", amountNgn: 100 }, fetchImpl),
      (err: Error) =>
        err instanceof NairaError &&
        /refused payout/.test(err.message) &&
        /Beneficiary account does not exist/.test(err.message),
    );
  });

  it("accepted ack without traceId throws (callback correlation required)", async () => {
    const { fetchImpl } = recorder([jsonResponse({ status: "accepted" })]);
    await assert.rejects(
      nairaPayout(CFG, { account: "0123456789", bankCode: "033", amountNgn: 100 }, fetchImpl),
      /traceId/,
    );
  });

  it("network failure throws NairaError (API maps it to 503)", async () => {
    const fetchImpl = async () => {
      throw new Error("ECONNREFUSED");
    };
    await assert.rejects(
      nairaPayout(CFG, { account: "0123456789", bankCode: "033", amountNgn: 100 }, fetchImpl),
      (err: Error) => err instanceof NairaError && /ECONNREFUSED/.test(err.message),
    );
  });

  it("the API secret never appears in an error message", async () => {
    const { fetchImpl } = recorder([jsonResponse({ error: "boom" }, 500)]);
    try {
      await nairaPayout(CFG, { account: "0123456789", bankCode: "033", amountNgn: 100 }, fetchImpl);
      assert.fail("must throw");
    } catch (err) {
      assert.ok(!String((err as Error).message).includes("s-test-SECRET"), "secret leaked!");
      assert.ok(!String((err as Error).message).includes("k-test"), "key leaked!");
    }
  });
});

describe("parseNairaCallback — can't be fooled into paid", () => {
  it("parses a settled callback", () => {
    const cb = parseNairaCallback({
      traceId: " NLR-123 ",
      status: "PAID",
      reference: "NLRREF-1",
      amountNgn: 327_525,
    });
    assert.equal(cb.traceId, "NLR-123"); // trimmed
    assert.equal(cb.status, "PAID");
    assert.equal(cb.reference, "NLRREF-1");
    assert.equal(cb.amountNgn, 327_525);
  });

  it("parses a failed callback with its reason", () => {
    const cb = parseNairaCallback({
      traceId: "NLR-9",
      status: "FAILED",
      failureReason: "Beneficiary account closed",
    });
    assert.equal(cb.status, "FAILED");
    assert.equal(cb.failureReason, "Beneficiary account closed");
  });

  it("throws on anything that isn't a recognisable result", () => {
    assert.throws(() => parseNairaCallback({}), NairaError); // no traceId
    assert.throws(() => parseNairaCallback({ traceId: "NLR-1" }), NairaError); // no status
    assert.throws(() => parseNairaCallback({ traceId: "NLR-1", status: "OK" }), NairaError);
    assert.throws(() => parseNairaCallback({ traceId: "NLR-1", status: "PAID!" }), NairaError);
    assert.throws(() => parseNairaCallback({ traceId: 42, status: "PAID" }), NairaError);
    assert.throws(() => parseNairaCallback(null), NairaError);
    assert.throws(() => parseNairaCallback("PAID"), NairaError);
  });

  it("status must be exactly PAID or FAILED — a truthy string never passes", () => {
    assert.throws(() => parseNairaCallback({ traceId: "NLR-1", status: true }), NairaError);
    assert.throws(() => parseNairaCallback({ traceId: "NLR-1", status: 1 }), NairaError);
  });
});
