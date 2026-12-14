/**
 * VTpass client unit tests — mocked fetch, zero network.
 *
 * Proves the contract the server depends on: carrier from prefix (never a
 * guess), request_id shape, synchronous delivered/pending, and fail-closed
 * throws for every refusal shape — with the secret never leaking.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buyAirtime,
  isVtpassConfigured,
  localMsisdn,
  networkFor,
  requeryAirtime,
  vtpassConfigFromEnv,
  vtpassRequestId,
  VtpassError,
  type VtpassConfig,
} from "./vtpass.ts";

const CFG: VtpassConfig = {
  apiKey: "api-key-test",
  secretKey: "secret-key-TEST",
  baseUrl: "https://vtpass.test/api",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function recorder(responses: Response[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    if (responses.length === 0) throw new Error("no scripted response left");
    return responses.shift()!;
  };
  return { fetchImpl, calls };
}

function delivered(over: Record<string, unknown> = {}) {
  return {
    code: "000",
    response_description: "TRANSACTION SUCCESSFUL",
    content: {
      transactions: {
        status: "delivered",
        amount: "500",
        transactionId: "158000000000000000001",
        ...over,
      },
    },
  };
}

const TOPUP = {
  msisdn: "+2348031234567",
  amountNgn: 500,
  serviceID: "mtn" as const,
  requestId: "202612131100abcdef1234",
};

describe("vtpass config", () => {
  it("not configured when either key is missing", () => {
    assert.equal(isVtpassConfigured({}), false);
    assert.equal(
      isVtpassConfigured({ VTPASS_API_KEY: "k", VTPASS_SECRET_KEY: "s" }),
      true,
    );
    assert.equal(isVtpassConfigured({ VTPASS_API_KEY: "k" }), false);
    assert.equal(isVtpassConfigured({ VTPASS_SECRET_KEY: "s" }), false);
  });

  it("defaults to the sandbox base URL", () => {
    const cfg = vtpassConfigFromEnv({ VTPASS_API_KEY: "k", VTPASS_SECRET_KEY: "s" });
    assert.equal(cfg?.baseUrl, "https://sandbox.vtpass.com/api");
  });

  it("honours a base URL override and trims a trailing slash", () => {
    const cfg = vtpassConfigFromEnv({
      VTPASS_API_KEY: "k",
      VTPASS_SECRET_KEY: "s",
      VTPASS_BASE_URL: "https://vtpass.com/api/",
      VTPASS_DEFAULT_SERVICE_ID: "mtn",
    });
    assert.equal(cfg?.baseUrl, "https://vtpass.com/api");
    assert.equal(cfg?.defaultServiceId, "mtn");
  });
});

describe("vtpass network mapping", () => {
  it("maps the four Nigerian networks from the prefix", () => {
    assert.equal(networkFor("+2348031234567"), "mtn");
    assert.equal(networkFor("+2348051234567"), "glo");
    assert.equal(networkFor("+2348021234567"), "airtel");
    assert.equal(networkFor("+2348091234567"), "etisalat");
  });

  it("converts E.164 to the local 0-prefixed form", () => {
    assert.equal(localMsisdn("+2348031234567"), "08031234567");
    assert.equal(localMsisdn("2348031234567"), "08031234567");
    assert.equal(localMsisdn("08031234567"), "08031234567");
  });

  it("returns undefined for an unknown prefix instead of guessing", () => {
    assert.equal(networkFor("+2348011111111"), undefined);
    assert.equal(networkFor("+254712345678"), undefined);
  });
});

describe("vtpass request id", () => {
  it("starts with 12 numeric characters for Africa/Lagos (UTC+1)", () => {
    // 2026-12-13T10:00:00Z → 11:00 in Lagos
    const id = vtpassRequestId(new Date("2026-12-13T10:00:00Z"));
    assert.match(id.slice(0, 12), /^202612131100$/);
    assert.ok(id.length >= 12);
  });

  it("is unique across calls", () => {
    const now = new Date("2026-12-13T10:00:00Z");
    assert.notEqual(vtpassRequestId(now), vtpassRequestId(now));
  });
});

describe("vtpass buyAirtime", () => {
  it("posts the documented payload with local phone and key headers", async () => {
    const { fetchImpl, calls } = recorder([jsonResponse(delivered())]);
    const out = await buyAirtime(CFG, TOPUP, fetchImpl);

    assert.equal(out.status, "delivered");
    assert.equal(out.transactionId, "158000000000000000001");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://vtpass.test/api/pay");
    const init = calls[0].init!;
    assert.equal((init.headers as Record<string, string>)["api-key"], CFG.apiKey);
    assert.equal((init.headers as Record<string, string>)["secret-key"], CFG.secretKey);
    assert.deepEqual(JSON.parse(String(init.body)), {
      request_id: TOPUP.requestId,
      serviceID: "mtn",
      amount: 500,
      phone: "08031234567",
    });
  });

  it("maps a pending response to pending, not paid", async () => {
    const { fetchImpl } = recorder([
      jsonResponse(delivered({ status: "pending" })),
    ]);
    const out = await buyAirtime(CFG, TOPUP, fetchImpl);
    assert.equal(out.status, "pending");
  });

  it("throws a definitive error on a non-000 code", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ code: "016", response_description: "INSUFFICIENT WALLET BALANCE" }),
    ]);
    await assert.rejects(
      () => buyAirtime(CFG, TOPUP, fetchImpl),
      (err: VtpassError) => {
        assert.equal(err.name, "VtpassError");
        assert.equal(err.definitive, true);
        assert.match(err.message, /INSUFFICIENT WALLET BALANCE/);
        assert.ok(!err.message.includes(CFG.secretKey), "secret must never leak");
        return true;
      },
    );
  });

  it("throws definitive on a terminal failed status", async () => {
    const { fetchImpl } = recorder([
      jsonResponse(delivered({ status: "failed" })),
    ]);
    await assert.rejects(
      () => buyAirtime(CFG, TOPUP, fetchImpl),
      (err: VtpassError) => {
        assert.equal(err.definitive, true);
        assert.match(err.message, /did not deliver/);
        return true;
      },
    );
  });

  it("throws non-definitive on a 5xx or unreadable body", async () => {
    const a = recorder([jsonResponse({ code: "999" }, 503)]).fetchImpl;
    await assert.rejects(
      () => buyAirtime(CFG, TOPUP, a),
      (err: VtpassError) => {
        assert.equal(err.definitive, false);
        return true;
      },
    );

    const b = recorder([new Response("<html>oops</html>", { status: 200 })]).fetchImpl;
    await assert.rejects(
      () => buyAirtime(CFG, TOPUP, b),
      (err: VtpassError) => {
        assert.equal(err.definitive, false);
        return true;
      },
    );
  });

  it("throws non-definitive on a network failure", async () => {
    const fetchImpl = async () => {
      throw new Error("ECONNRESET");
    };
    await assert.rejects(
      () => buyAirtime(CFG, TOPUP, fetchImpl),
      (err: VtpassError) => {
        assert.equal(err.definitive, false);
        return true;
      },
    );
  });

  it("validates before any network call", async () => {
    const { fetchImpl, calls } = recorder([]);
    await assert.rejects(() => buyAirtime(CFG, { ...TOPUP, amountNgn: 10 }, fetchImpl));
    await assert.rejects(() => buyAirtime(CFG, { ...TOPUP, msisdn: "+254712345678" }, fetchImpl));
    await assert.rejects(() => buyAirtime(CFG, { ...TOPUP, requestId: "short" }, fetchImpl));
    assert.equal(calls.length, 0);
  });
});

// A status report is not a verdict. Code 099 used to be thrown as a
// definitive failure before the transaction status was ever read, so the
// prepaid principal was refunded while VTpass was still processing — and a
// later delivery would have given the recipient the airtime AND the payer
// their refund.
describe("vtpass in-flight — 'still processing' must never be read as 'no'", () => {
  it("code 099 with a pending status returns pending, never a throw", async () => {
    // The exact envelope shape observed on the live sandbox run.
    const { fetchImpl } = recorder([
      jsonResponse({
        code: "099",
        response_description: "TRANSACTION PROCESSING - PENDING",
        content: { transactions: { status: "pending", amount: "500" } },
      }),
    ]);
    const out = await buyAirtime(CFG, TOPUP, fetchImpl);
    assert.equal(out.status, "pending");
    assert.equal(out.code, "099");
    assert.match(out.description, /PENDING/i);
  });

  it("code 099 with NO transaction block still reads as pending", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ code: "099", response_description: "TRANSACTION PROCESSING - PENDING" }),
    ]);
    const out = await buyAirtime(CFG, TOPUP, fetchImpl);
    assert.equal(out.status, "pending");
  });

  it("a terminal status beats an in-flight code — 099 + failed still throws", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({
        code: "099",
        response_description: "TRANSACTION PROCESSING - PENDING",
        content: { transactions: { status: "failed", amount: "500" } },
      }),
    ]);
    await assert.rejects(
      () => buyAirtime(CFG, TOPUP, fetchImpl),
      (err: VtpassError) => {
        assert.equal(err.definitive, true);
        assert.match(err.message, /099/);
        return true;
      },
    );
  });

  it("requery reading 099 stays pending — requery is the resolver", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ code: "099", response_description: "TRANSACTION PROCESSING - PENDING" }),
    ]);
    const out = await requeryAirtime(CFG, "202612131100abcdef1234", fetchImpl);
    assert.equal(out.status, "pending");
  });

  it("016 remains a definitive refusal — the sandbox's simulated failure", async () => {
    const { fetchImpl } = recorder([
      jsonResponse({ code: "016", response_description: "TRANSACTION FAILED" }),
    ]);
    await assert.rejects(
      () => buyAirtime(CFG, TOPUP, fetchImpl),
      (err: VtpassError) => {
        assert.equal(err.definitive, true);
        assert.match(err.message, /016/);
        assert.match(err.message, /TRANSACTION FAILED/);
        return true;
      },
    );
  });

  it("a 000 with a terminal failed status still throws definitively", async () => {
    const { fetchImpl } = recorder([jsonResponse(delivered({ status: "failed" }))]);
    await assert.rejects(
      () => buyAirtime(CFG, TOPUP, fetchImpl),
      (err: VtpassError) => {
        assert.equal(err.definitive, true);
        return true;
      },
    );
  });
});

describe("vtpass requeryAirtime", () => {
  it("posts request_id and resolves delivered", async () => {
    const { fetchImpl, calls } = recorder([jsonResponse(delivered())]);
    const out = await requeryAirtime(CFG, "202612131100abcdef1234", fetchImpl);
    assert.equal(out.status, "delivered");
    assert.equal(calls[0].url, "https://vtpass.test/api/requery");
    assert.deepEqual(JSON.parse(String(calls[0].init!.body)), {
      request_id: "202612131100abcdef1234",
    });
  });
});
