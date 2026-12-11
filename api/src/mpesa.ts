/**
 * M-PESA Daraja client — the phone-exit payout leg (Opay-style recipients).
 *
 * Zero dependencies: fetch only. Every network/API failure THROWS — the API
 * maps throws → 503 fail-closed. A payout is never reported as done unless
 * Daraja acknowledged it.
 *
 * Flow (how Daraja actually works — accepted ≠ paid):
 *   1. getAccessToken()  — OAuth client_credentials, cached until expiry
 *   2. b2cPayment()      — POST /mpesa/b2c/v3/paymentrequest
 *                          → ResponseCode "0" means ACCEPTED FOR PROCESSING
 *   3. ResultURL callback — Daraja POSTs the real outcome later
 *                          → parseDarajaCallback() → PAID / PAYOUT_FAILED
 *
 * Secrets (consumer secret, security credential) are never logged, never
 * included in error messages.
 */
import { normalizeKePhone } from "../../engine/src/recipients.ts";

export interface DarajaConfig {
  consumerKey: string;
  consumerSecret: string;
  /** Pay-as-you-go shortcode, e.g. sandbox 174379. */
  shortcode: string;
  /**
   * B2C PartyA — the ORG the initiator is attached to, which is NOT always
   * the shortcode. Live sandbox (Dec 10, 2026): testapi belongs to org
   * 600984 (the portal's "Party A"); PartyA=174379 → async 2001
   * "The initiator information is invalid", PartyA=600984 → initiator found.
   * Defaults to shortcode when the env var is absent.
   */
  partyA: string;
  /** B2C initiator username (portal). */
  initiatorName: string;
  /** Encrypted initiator password from the Daraja portal (never logged). */
  securityCredential: string;
  /** Where Daraja posts the real outcome (must be publicly reachable). */
  resultUrl: string;
  queueTimeoutUrl: string;
  /**
   * STK Push (pay-in in-leg) only: the portal's STK Passkey used to build
   * Password = base64(shortcode + passkey + timestamp). Absent on purpose
   * when only the B2C payout leg is configured — stkPush() refuses.
   */
  stkPasskey?: string;
  /** Where Daraja posts the STK result (pay-in leg). Falls back to resultUrl. */
  stkCallBackUrl?: string;
  /** Sandbox default; override for prod. */
  baseUrl: string;
}

const SANDBOX_BASE = "https://sandbox.safaricom.co.ke";

/** All vars required before we will attempt a payout. */
export function isDarajaConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(
    env.DARAJA_CONSUMER_KEY &&
      env.DARAJA_CONSUMER_SECRET &&
      env.DARAJA_SHORTCODE &&
      env.DARAJA_INITIATOR_NAME &&
      env.DARAJA_SECURITY_CREDENTIAL,
  );
}

/**
 * The STK result arrives on a DIFFERENT path than the B2C ResultURL:
 * different payload shape, different parser. Falling back to the B2C URL
 * silently mis-routes it — parseDarajaCallback throws on an STK payload
 * (there is no top-level ConversationID), the endpoint answers 400, and the
 * transfer would sit in AWAITING_FUNDS forever with no error anyone sees.
 * Derive the STK path from the result URL instead; "" means we couldn't
 * recognise the layout and DARAJA_STK_CALLBACK_URL must be set explicitly.
 */
export function deriveStkCallbackUrl(resultUrl: string): string {
  const marker = "/api/daraja/callback";
  const i = resultUrl.lastIndexOf(marker);
  if (i === -1) return "";
  return `${resultUrl.slice(0, i)}/api/stk/callback`;
}

/** Build config from env, or null when not fully configured. */
export function darajaConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): DarajaConfig | null {
  if (!isDarajaConfigured(env)) return null;
  return {
    consumerKey: env.DARAJA_CONSUMER_KEY!,
    consumerSecret: env.DARAJA_CONSUMER_SECRET!,
    shortcode: env.DARAJA_SHORTCODE!,
    partyA: env.DARAJA_PARTY_A || env.DARAJA_SHORTCODE!,
    initiatorName: env.DARAJA_INITIATOR_NAME!,
    securityCredential: env.DARAJA_SECURITY_CREDENTIAL!,
    // blank env values count as unset: `??` would keep "" and Safaricom
    // rejects the B2C request with "Invalid QueueTimeOutURL"
    resultUrl: env.DARAJA_RESULT_URL || "",
    queueTimeoutUrl: env.DARAJA_QUEUE_TIMEOUT_URL || env.DARAJA_RESULT_URL || "",
    ...(env.DARAJA_STK_PASSKEY ? { stkPasskey: env.DARAJA_STK_PASSKEY } : {}),
    stkCallBackUrl:
      env.DARAJA_STK_CALLBACK_URL || deriveStkCallbackUrl(env.DARAJA_RESULT_URL || ""),
    baseUrl: env.DARAJA_BASE_URL?.replace(/\/$/, "") || SANDBOX_BASE,
  };
}

export class DarajaError extends Error {
  readonly stage: "config" | "oauth" | "b2c" | "callback";
  readonly detail?: Record<string, unknown>;

  constructor(
    message: string,
    stage: "config" | "oauth" | "b2c" | "callback",
    detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DarajaError";
    this.stage = stage;
    this.detail = detail;
  }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

// ── OAuth token cache (per consumerKey+base) ─────────────────────
interface CachedToken {
  token: string;
  expiresAt: number; // epoch ms
}
const tokenCache = new Map<string, CachedToken>();

/** Test hook — clears cached tokens. */
export function resetDarajaTokenCache(): void {
  tokenCache.clear();
}

function cacheKey(cfg: DarajaConfig): string {
  return `${cfg.baseUrl}::${cfg.consumerKey}`;
}

async function fetchToken(cfg: DarajaConfig, fetchImpl: FetchLike): Promise<string> {
  const url = `${cfg.baseUrl}/oauth/v1/generate?grant_type=client_credentials`;
  const auth = Buffer.from(`${cfg.consumerKey}:${cfg.consumerSecret}`).toString("base64");
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
    });
  } catch (err) {
    // never echo url with credentials — there are none in the URL, but keep
    // the message short and secret-free anyway
    throw new DarajaError(`Daraja OAuth network failure: ${(err as Error).message}`, "oauth");
  }
  if (!res.ok) {
    throw new DarajaError(`Daraja OAuth rejected (HTTP ${res.status})`, "oauth", {
      status: res.status,
    });
  }
  const body = (await res.json()) as { access_token?: string; expires_in?: string | number };
  if (!body.access_token) {
    throw new DarajaError("Daraja OAuth response missing access_token", "oauth");
  }
  const ttlSec = Number(body.expires_in ?? 3599);
  tokenCache.set(cacheKey(cfg), {
    token: body.access_token,
    expiresAt: Date.now() + Math.max(30, ttlSec - 60) * 1000, // refresh 60s early
  });
  return body.access_token;
}

/** OAuth access token, cached until 60s before expiry. */
export async function getAccessToken(
  cfg: DarajaConfig,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<string> {
  const cached = tokenCache.get(cacheKey(cfg));
  if (cached && cached.expiresAt > Date.now()) return cached.token;
  return fetchToken(cfg, fetchImpl);
}

/**
 * Daraja reports a dead access token two ways: a plain 401, or a 404
 * carrying errorCode 404.001.03 ("Invalid Access Token"). The 404 form
 * bites when someone else mints a token for the same app mid-flight —
 * new tokens invalidate earlier ones, so a sibling instance's oauth can
 * silently kill ours. Same answer either way: one cache-drop, one fresh
 * token, one retry — then fail closed.
 */
function isDeadTokenResponse(status: number, bodyText: string): boolean {
  if (status === 401) return true;
  if (status !== 404) return false;
  try {
    return (JSON.parse(bodyText) as { errorCode?: string }).errorCode === "404.001.03";
  } catch {
    return false;
  }
}

// ── B2C payment request ──────────────────────────────────────────
export interface B2CPayment {
  /** Kenyan MSISDN — "+2547…" or "07…" (normalised to 2547…). */
  msisdn: string;
  /** Whole KES (Daraja rejects fractions). */
  amountKes: number;
  remarks?: string;
  occasion?: string;
}

export interface B2CSubmitResult {
  /** Use this to match the later ResultURL callback. */
  conversationId: string;
  originatorConversationId?: string;
  responseCode: string;
  responseDescription: string;
}

/** Normalise + validate a payout request. Throws DarajaError on bad input. */
export function validateB2C(p: B2CPayment): { msisdn: string; amountKes: number } {
  const msisdn = normalizeKePhone(String(p.msisdn ?? ""));
  if (!msisdn) {
    throw new DarajaError("Invalid MSISDN — expected a Kenyan number (+2547… / 07…)", "config");
  }
  const amountKes = Math.round(Number(p.amountKes));
  if (!Number.isFinite(amountKes) || amountKes < 1) {
    throw new DarajaError("Amount must be a positive whole KES value", "config");
  }
  return { msisdn: msisdn.slice(1), amountKes }; // Daraja wants 2547… (no +)
}

/**
 * Submit a B2C payment. ResponseCode "0" = accepted for processing
 * (NOT yet paid — the ResultURL callback carries the real outcome).
 *
 * Retries ONCE when the gateway says the token is dead (401, or 404
 * carrying 404.001.03) with a fresh token. Any other failure throws —
 * callers must fail closed.
 */
export async function b2cPayment(
  cfg: DarajaConfig,
  payment: B2CPayment,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<B2CSubmitResult> {
  const { msisdn, amountKes } = validateB2C(payment);

  // Real Daraja rejects a B2C whose OriginatorConversationID is absent or
  // empty (HTTP 400, errorCode 400.002.02 "Invalid OriginatorConversationID"
  // — verified against the live sandbox Dec 10, 2026). We mint one: it makes
  // the request valid and gives the ResultURL callback a correlation id.
  const originatorConversationId = crypto.randomUUID();

  const body = {
    OriginatorShortcode: cfg.shortcode,
    InitiatorName: cfg.initiatorName,
    SecurityCredential: cfg.securityCredential,
    CommandID: "BusinessPayment",
    Amount: amountKes,
    PartyA: cfg.partyA,
    PartyB: msisdn,
    Remarks: payment.remarks ?? "PesaRoute payout",
    QueueTimeOutURL: cfg.queueTimeoutUrl,
    ResultURL: cfg.resultUrl,
    Occasion: payment.occasion ?? "PesaRoute",
    OriginatorConversationID: originatorConversationId,
  };

  const post = async (token: string): Promise<Response> =>
    fetchImpl(`${cfg.baseUrl}/mpesa/b2c/v3/paymentrequest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  let token = await getAccessToken(cfg, fetchImpl);
  let res: Response;
  let resText = "";
  try {
    res = await post(token);
    resText = await res.text();
  } catch (err) {
    throw new DarajaError(`Daraja B2C network failure: ${(err as Error).message}`, "b2c");
  }

  if (isDeadTokenResponse(res.status, resText)) {
    // token dead (expired, or a sibling process minted a new one) —
    // refresh once and retry exactly once
    tokenCache.delete(cacheKey(cfg));
    token = await fetchToken(cfg, fetchImpl);
    try {
      res = await post(token);
      resText = await res.text();
    } catch (err) {
      throw new DarajaError(`Daraja B2C network failure: ${(err as Error).message}`, "b2c");
    }
  }

  if (!res.ok) {
    // Surface Daraja's own errorCode/errorMessage (they carry no secrets) —
    // a bare status turned a field-level 400 into an unactionable 503.
    let detail = "";
    if (resText) {
      try {
        const j = JSON.parse(resText) as { errorCode?: string; errorMessage?: string };
        detail = [j.errorCode, j.errorMessage].filter(Boolean).join(" ");
      } catch {
        detail = resText.slice(0, 200);
      }
    }
    throw new DarajaError(
      `Daraja B2C rejected (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
      "b2c",
      { status: res.status },
    );
  }

  let ack: {
    ResponseCode?: string;
    ResponseDescription?: string;
    ConversationID?: string;
    OriginatorConversationID?: string;
    Result?: { ResultCode?: number; ResultDesc?: string };
  };
  try {
    ack = JSON.parse(resText) as typeof ack;
  } catch {
    throw new DarajaError("Daraja B2C ack unparseable", "b2c");
  }

  const code = ack.ResponseCode ?? (ack.Result ? String(ack.Result.ResultCode) : undefined);
  if (code !== "0") {
    throw new DarajaError(
      `Daraja B2C refused: ${ack.ResponseDescription ?? ack.Result?.ResultDesc ?? "unknown error"}`,
      "b2c",
      { responseCode: code },
    );
  }
  if (!ack.ConversationID) {
    throw new DarajaError("Daraja B2C ack missing ConversationID", "b2c");
  }

  return {
    conversationId: ack.ConversationID,
    originatorConversationId: ack.OriginatorConversationID ?? originatorConversationId,
    responseCode: code,
    responseDescription: ack.ResponseDescription ?? ack.Result?.ResultDesc ?? "Success",
  };
}

// ── ResultURL callback (the real outcome) ─────────────────────────
export interface DarajaCallback {
  conversationId: string;
  /** 0 = paid, anything else = failed. */
  resultCode: number;
  resultDesc: string;
  transactionId?: string;
}

/**
 * Parse the payload Daraja POSTs to ResultURL.
 * Throws on anything that isn't a recognisable result — a malformed
 * callback must never be able to mark a transfer paid.
 */
export function parseDarajaCallback(raw: unknown): DarajaCallback {
  const r = raw as {
    Result?: { ResultCode?: number; ResultDesc?: string; ConversationID?: string; TransactionID?: string };
    ConversationID?: string;
    ResultCode?: number;
    ResultDesc?: string;
    TransactionID?: string;
  };
  const result = r?.Result;
  const conversationId = result?.ConversationID ?? r?.ConversationID;
  const resultCode = result?.ResultCode ?? r?.ResultCode;
  if (!conversationId || typeof resultCode !== "number") {
    throw new DarajaError("Malformed Daraja callback (no ConversationID/ResultCode)", "callback");
  }
  return {
    conversationId,
    resultCode,
    resultDesc: result?.ResultDesc ?? r?.ResultDesc ?? "",
    ...(result?.TransactionID ?? r?.TransactionID
      ? { transactionId: (result?.TransactionID ?? r?.TransactionID) as string }
      : {}),
  };
}

// ── STK Push (pay-in in-leg: the SENDER funds in KES) ────────────
export interface StkPushRequest {
  /** Sender's Kenyan MSISDN — "+2547…" or "07…" (normalised to 2547…). */
  msisdn: string;
  /** Whole KES to collect (Daraja rejects fractions). */
  amountKes: number;
  /** Correlation label shown on the handset (≤12 chars on real Daraja). */
  accountReference?: string;
}

export interface StkPushResult {
  /** Use this to match the later STK callback. */
  checkoutRequestId: string;
  merchantRequestId?: string;
  /** Normalised 2547… msisdn the push went to. */
  msisdn: string;
  responseDescription: string;
}

/** Daraja timestamps are YYYYMMDDHHmmss in East Africa Time. */
function darajaTimestamp(date: Date = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  // Daraja requires EAT (UTC+3) regardless of the server's local zone.
  const eat = new Date(date.getTime() + (3 * 60 + date.getTimezoneOffset()) * 60_000);
  return (
    p(eat.getFullYear(), 4) +
    p(eat.getMonth() + 1) +
    p(eat.getDate()) +
    p(eat.getHours()) +
    p(eat.getMinutes()) +
    p(eat.getSeconds())
  );
}

/** Password = base64(shortcode + passkey + timestamp) — the portal's rule. */
export function stkPassword(shortcode: string, passkey: string, timestamp: string): string {
  return Buffer.from(`${shortcode}${passkey}${timestamp}`).toString("base64");
}

/**
 * Submit an STK Push: the handset prompts the SENDER to enter their
 * M-PESA PIN. ResponseCode "0" = push ACCEPTED (NOT yet funded — the
 * STK callback carries the real outcome).
 *
 * Retries ONCE on 401 with a fresh token (expired cache). Any other
 * failure throws — callers must fail closed.
 */
export async function stkPush(
  cfg: DarajaConfig,
  request: StkPushRequest,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<StkPushResult> {
  if (!cfg.stkPasskey) {
    throw new DarajaError("DARAJA_STK_PASSKEY not configured (STK Push needs the portal passkey)", "config");
  }
  if (!cfg.stkCallBackUrl) {
    // Refuse rather than post the CallBackURL somewhere it can't be parsed —
    // a push accepted with a bad callback URL is a transfer that never funds.
    throw new DarajaError(
      "STK callback URL not configured — set DARAJA_STK_CALLBACK_URL (STK results do not arrive on the B2C ResultURL)",
      "config",
    );
  }
  const msisdn = normalizeKePhone(String(request.msisdn ?? ""));
  if (!msisdn) {
    throw new DarajaError("Invalid MSISDN — expected a Kenyan number (+2547… / 07…)", "config");
  }
  const amountKes = Math.round(Number(request.amountKes));
  if (!Number.isFinite(amountKes) || amountKes < 1) {
    throw new DarajaError("Amount must be a positive whole KES value", "config");
  }

  const timestamp = darajaTimestamp();
  const body = {
    BusinessShortCode: cfg.shortcode,
    Password: stkPassword(cfg.shortcode, cfg.stkPasskey, timestamp),
    Timestamp: timestamp,
    TransactionType: "CustomerPayBillOnline",
    Amount: amountKes,
    PartyA: msisdn.slice(1), // Daraja wants 2547… (no +)
    PartyB: cfg.shortcode,
    PhoneNumber: msisdn.slice(1),
    CallBackURL: cfg.stkCallBackUrl ?? "",
    AccountReference: (request.accountReference ?? "PesaRoute").slice(0, 12),
    TransactionDesc: "PesaRoute pay-in".slice(0, 13),
  };

  const post = async (token: string): Promise<Response> =>
    fetchImpl(`${cfg.baseUrl}/mpesa/stkpush/v1/processrequest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  let token = await getAccessToken(cfg, fetchImpl);
  let res: Response;
  let resText = "";
  try {
    res = await post(token);
    resText = await res.text();
  } catch (err) {
    throw new DarajaError(`Daraja STK network failure: ${(err as Error).message}`, "b2c");
  }

  if (isDeadTokenResponse(res.status, resText)) {
    // token dead (expired, or a sibling process minted a new one) —
    // refresh once and retry exactly once
    tokenCache.delete(cacheKey(cfg));
    token = await fetchToken(cfg, fetchImpl);
    try {
      res = await post(token);
      resText = await res.text();
    } catch (err) {
      throw new DarajaError(`Daraja STK network failure: ${(err as Error).message}`, "b2c");
    }
  }

  if (!res.ok) {
    // Surface Daraja's own errorCode/errorMessage (they carry no secrets).
    let detail = "";
    if (resText) {
      try {
        const j = JSON.parse(resText) as { errorCode?: string; errorMessage?: string };
        detail = [j.errorCode, j.errorMessage].filter(Boolean).join(" ");
      } catch {
        detail = resText.slice(0, 200);
      }
    }
    throw new DarajaError(
      `Daraja STK rejected (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
      "b2c",
      { status: res.status },
    );
  }

  let ack: {
    ResponseCode?: string;
    ResponseDescription?: string;
    MerchantRequestID?: string;
    CheckoutRequestID?: string;
    Result?: { ResultCode?: number; ResultDesc?: string };
  };
  try {
    ack = JSON.parse(resText) as typeof ack;
  } catch {
    throw new DarajaError("Daraja STK ack unparseable", "b2c");
  }

  const code = ack.ResponseCode ?? (ack.Result ? String(ack.Result.ResultCode) : undefined);
  if (code !== "0") {
    throw new DarajaError(
      `Daraja STK refused: ${ack.ResponseDescription ?? ack.Result?.ResultDesc ?? "unknown error"}`,
      "b2c",
      { responseCode: code },
    );
  }
  if (!ack.CheckoutRequestID) {
    throw new DarajaError("Daraja STK ack missing CheckoutRequestID", "b2c");
  }

  return {
    checkoutRequestId: ack.CheckoutRequestID,
    ...(ack.MerchantRequestID ? { merchantRequestId: ack.MerchantRequestID } : {}),
    msisdn: msisdn.slice(1),
    responseDescription: ack.ResponseDescription ?? "Success. Request accepted for processing",
  };
}

// ── STK callback (the real funding outcome) ──────────────────────
export interface StkCallback {
  /** Correlates to payIn.mpesaRequestId. */
  checkoutRequestId: string;
  merchantRequestId?: string;
  /** 0 = funded, anything else = not completed (handset declined / timeout). */
  resultCode: number;
  resultDesc: string;
  /** M-PESA receipt number of the credit (ResultCode 0 only). */
  mpesaReceiptNumber?: string;
  /** KES actually debited (ResultCode 0 only). */
  amount?: number;
  phoneNumber?: string;
}

/**
 * Parse the payload Daraja POSTs to the STK CallBackURL
 * (Body.stkCallback.{MerchantRequestID, CheckoutRequestID, ResultCode,
 * ResultDesc, CallbackMetadata?}).
 * Throws on anything that isn't a recognisable result — a malformed
 * callback must never be able to fund a transfer.
 */
export function parseStkCallback(raw: unknown): StkCallback {
  const r = raw as {
    Body?: {
      stkCallback?: {
        MerchantRequestID?: string;
        CheckoutRequestID?: string;
        ResultCode?: number;
        ResultDesc?: string;
        CallbackMetadata?: { Item?: Array<{ Name?: string; Value?: unknown }> };
      };
    };
    CheckoutRequestID?: string;
    ResultCode?: number;
    ResultDesc?: string;
  };
  const cb = r?.Body?.stkCallback;
  const checkoutRequestId = cb?.CheckoutRequestID ?? r?.CheckoutRequestID;
  const resultCode = cb?.ResultCode ?? r?.ResultCode;
  if (!checkoutRequestId || typeof resultCode !== "number") {
    throw new DarajaError("Malformed STK callback (no CheckoutRequestID/ResultCode)", "callback");
  }
  // Pull the well-known metadata items when the success block is present.
  const items = cb?.CallbackMetadata?.Item ?? [];
  const pick = (name: string): unknown => items.find((i) => i?.Name === name)?.Value;
  const receipt = pick("MpesaReceiptNumber");
  const amount = pick("Amount");
  const phone = pick("PhoneNumber");
  return {
    checkoutRequestId,
    ...(cb?.MerchantRequestID ? { merchantRequestId: cb.MerchantRequestID } : {}),
    resultCode,
    resultDesc: cb?.ResultDesc ?? r?.ResultDesc ?? "",
    ...(typeof receipt === "string" && receipt ? { mpesaReceiptNumber: receipt } : {}),
    ...(typeof amount === "number" ? { amount } : {}),
    ...(typeof phone === "number" ? { phoneNumber: String(phone) } : {}),
  };
}
