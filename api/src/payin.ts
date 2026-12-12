/**
 * Pay-in client — the NGN in-leg (fiat → USDG collection, USDG-hub
 * pay-in spoke). The sender pays NGN into a virtual account; the rail
 * webhooks the real outcome; only then does the transfer leave
 * AWAITING_FUNDS. Additive rail — never used by the USDG x402 path.
 *
 * Zero dependencies: fetch only. Every network/API failure THROWS — the
 * API maps throws → 503 fail-closed. A transfer is never marked funded
 * unless the rail acknowledged the credit. Same accepted ≠ paid contract
 * as Daraja / NairaLine / AirtimeLine:
 *
 *   1. createVirtualAccount()  — open the collection account (NOT yet
 *                                funded — the rail collects async)
 *   2. webhook                 — the rail POSTs the real credit later
 *                                → verify → parsePayinCallback() → funded
 *                                / stay AWAITING_FUNDS
 *
 * Two provider shapes, picked by the secret key:
 *   sk_test_… / sk_live_…  → Paystack (the real NGN partner): Bearer
 *                            auth, find-or-create the customer, then
 *                            open a dedicated virtual account. Credits
 *                            arrive as charge.success events correlated
 *                            by the collection account number, signed
 *                            with x-paystack-signature (HMAC-SHA512 over
 *                            the raw body) — verifyPaystackSignature()
 *                            fails closed on anything unverifiable.
 *   anything else          → the legacy static-key shape (X-Api-Key /
 *                            X-Api-Secret → POST /v1/virtual-accounts),
 *                            which the mock rail speaks in tests.
 *
 * The secret is never logged and never appears in error messages.
 * Credentials via .env (PAYIN_NGN_*); Paystack's webhook URL itself is
 * configured once in their dashboard, not per request.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
export interface PayinConfig {
  /** Partner API key (header X-Api-Key; Paystack's public key, unused server-side). */
  apiKey: string;
  /** Partner API secret (Paystack: Bearer token; legacy: X-Api-Secret) — never logged. */
  apiSecret: string;
  /** Where the rail posts credit webhooks (must be publicly reachable). */
  callbackUrl: string;
  /** Sandbox default; Paystack defaults to api.paystack.co. */
  baseUrl: string;
  /** Paystack only: bank slug for the account (defaults to test-bank on sk_test_ keys). */
  preferredBank?: string;
}

const SANDBOX_BASE = "https://sandbox.payin.test";

/** Paystack runs test and live off one base URL — the secret key picks the mode. */
const PAYSTACK_BASE = "https://api.paystack.co";

/** Paystack secret keys look like sk_test_… / sk_live_… — that prefix selects the Paystack adapter. */
export function isPaystackSecret(secret: string): boolean {
  return /^sk_(test|live)_/.test(secret);
}

/** All vars required before we will attempt a collection. */
export function isPayinConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(env.PAYIN_NGN_API_KEY && env.PAYIN_NGN_API_SECRET);
}

/** Build config from env, or null when not fully configured. */
export function payinConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): PayinConfig | null {
  if (!isPayinConfigured(env)) return null;
  const apiSecret = env.PAYIN_NGN_API_SECRET!;
  return {
    apiKey: env.PAYIN_NGN_API_KEY!,
    apiSecret,
    callbackUrl: env.PAYIN_NGN_CALLBACK_URL ?? "",
    baseUrl:
      env.PAYIN_NGN_BASE_URL?.replace(/\/$/, "") ||
      (isPaystackSecret(apiSecret) ? PAYSTACK_BASE : SANDBOX_BASE),
    ...(env.PAYIN_NGN_PREFERRED_BANK?.trim()
      ? { preferredBank: env.PAYIN_NGN_PREFERRED_BANK.trim() }
      : {}),
  };
}

export class PayinError extends Error {
  readonly stage: "config" | "account" | "callback";
  readonly detail?: Record<string, unknown>;

  constructor(
    message: string,
    stage: "config" | "account" | "callback",
    detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PayinError";
    this.stage = stage;
    this.detail = detail;
  }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

// ── Virtual-account creation ─────────────────────────────────────
export interface VirtualAccountRequest {
  /** Our correlation id — the transfer id the credit must match back to. */
  reference: string;
  /** Whole NGN to collect (rails reject fractions; 50 NGN minimum below). */
  amountNgn: number;
  /** Display name on the account (sender). */
  name?: string;
}

export interface VirtualAccountResult {
  accountNumber: string;
  bankName: string;
  status: "active";
}

/** Normalise + validate a collection request. Throws PayinError on bad input. */
export function validateVirtualAccount(p: VirtualAccountRequest): {
  reference: string;
  amountNgn: number;
  name: string;
} {
  const reference = String(p.reference ?? "").trim().slice(0, 64);
  if (!reference) {
    throw new PayinError("Missing reference — the credit can't be correlated", "config");
  }
  const amountNgn = Math.round(Number(p.amountNgn));
  if (!Number.isFinite(amountNgn) || amountNgn < 50) {
    throw new PayinError("Amount must be at least 50 NGN", "config");
  }
  const name = String(p.name ?? "PesaRoute sender").trim().slice(0, 64);
  return { reference, amountNgn, name };
}

/**
 * Create the virtual account the sender pays into. Account details are
 * returned — the transfer is NOT funded yet: the rail webhooks the real
 * credit to callbackUrl later. Any failure throws — callers fail closed.
 */
export async function createVirtualAccount(
  cfg: PayinConfig,
  request: VirtualAccountRequest,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<VirtualAccountResult> {
  const v = validateVirtualAccount(request);
  return isPaystackSecret(cfg.apiSecret)
    ? createPaystackAccount(cfg, v, fetchImpl)
    : createLegacyAccount(cfg, v, fetchImpl);
}

/**
 * Paystack: find-or-create the customer under a per-transfer email
 * (1 transfer : 1 customer : 1 account number, so a credit correlates
 * back to exactly one transfer), then open the dedicated virtual
 * account. sk_test_ keys get preferred_bank "test-bank" — that is what
 * makes test mode work before go-live. Any refusal throws.
 */
async function createPaystackAccount(
  cfg: PayinConfig,
  v: { reference: string; amountNgn: number; name: string },
  fetchImpl: FetchLike,
): Promise<VirtualAccountResult> {
  const [first, ...rest] = v.name.split(/\s+/);
  const email = `pr-${v.reference}@pesaroute.app`;

  // Already a customer? Keeps /fund retryable after a partial failure.
  // (GET /customer answers with an array of matches — or 404 / a refused
  // status:false when there is none; paystackCall maps all of those to
  // null or the first row.)
  const found = await paystackCall(
    cfg,
    `/customer?email=${encodeURIComponent(email)}`,
    "GET",
    undefined,
    fetchImpl,
  );
  const row = Array.isArray(found) ? found[0] : found;
  let customerCode = String(row?.customer_code ?? "");
  if (!customerCode) {
    const created = await paystackCall(
      cfg,
      "/customer",
      "POST",
      { email, first_name: first || "PesaRoute", last_name: rest.join(" ") || "sender" },
      fetchImpl,
    );
    customerCode = String(created?.customer_code ?? "");
    if (!customerCode) {
      throw new PayinError("Pay-in rail ack missing customer_code", "account");
    }
  }

  const bank =
    cfg.preferredBank || (cfg.apiSecret.startsWith("sk_test_") ? "test-bank" : undefined);
  const acc = await paystackCall(
    cfg,
    "/dedicated_account",
    "POST",
    { customer: customerCode, ...(bank ? { preferred_bank: bank } : {}) },
    fetchImpl,
  );
  const accountNumber = String(acc?.account_number ?? "");
  if (!accountNumber) {
    throw new PayinError("Pay-in rail ack missing account_number", "account");
  }
  return {
    accountNumber,
    bankName: acc?.bank?.name ?? "Partner bank",
    status: "active",
  };
}

/**
 * One Paystack call: Bearer auth, {status:true,data} envelope. HTTP
 * errors and refusals throw PayinError (stage "account") carrying the
 * provider's own message — never the key. GET refusals resolve to null
 * (that is how "no customer yet" arrives: 404, or 200 with status:false).
 */
async function paystackCall(
  cfg: PayinConfig,
  path: string,
  method: "GET" | "POST",
  body: unknown,
  fetchImpl: FetchLike,
): Promise<any> {
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.apiSecret}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    throw new PayinError(`Pay-in rail network failure: ${(err as Error).message}`, "account");
  }

  if (!res.ok && res.status !== 404) {
    let detail = "";
    try {
      const j = (await res.json()) as { message?: string; error?: string };
      detail = [j?.message, j?.error].filter(Boolean).join(" ");
    } catch {
      /* body unreadable — status alone still fails closed */
    }
    throw new PayinError(
      `Pay-in rail rejected (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
      "account",
      { status: res.status },
    );
  }
  if (res.status === 404) return null;

  const j = (await res.json().catch(() => null)) as {
    status?: unknown;
    data?: unknown;
    message?: string;
  } | null;
  if (!j || j.status !== true) {
    // A refused GET is the finder's miss ("no customer exists"), not an error.
    if (method === "GET") return null;
    throw new PayinError(`Pay-in rail refused: ${j?.message ?? "unreadable response"}`, "account");
  }
  return j.data;
}

async function createLegacyAccount(
  cfg: PayinConfig,
  v: { reference: string; amountNgn: number; name: string },
  fetchImpl: FetchLike,
): Promise<VirtualAccountResult> {
  const { reference, amountNgn, name } = v;

  const body = {
    reference,
    amountNgn,
    name,
    callbackUrl: cfg.callbackUrl,
  };

  let res: Response;
  try {
    res = await fetchImpl(`${cfg.baseUrl}/v1/virtual-accounts`, {
      method: "POST",
      headers: {
        "X-Api-Key": cfg.apiKey,
        "X-Api-Secret": cfg.apiSecret,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    // never echo the secret — it lives only in headers, keep the message short
    throw new PayinError(`Pay-in rail network failure: ${(err as Error).message}`, "account");
  }

  if (!res.ok) {
    // Surface the rail's own error (it carries no secrets) — a bare status
    // turned a field-level rejection into an unactionable 503.
    let detail = "";
    try {
      const text = await res.text();
      if (text) {
        try {
          const j = JSON.parse(text) as { error?: string; message?: string };
          detail = [j.error, j.message].filter(Boolean).join(" ");
        } catch {
          detail = text.slice(0, 200);
        }
      }
    } catch {
      /* body unreadable — status alone still fails closed */
    }
    throw new PayinError(
      `Pay-in rail rejected (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
      "account",
      { status: res.status },
    );
  }

  const ack = (await res.json()) as {
    status?: string;
    accountNumber?: string;
    bankName?: string;
    code?: string;
    reason?: string;
  };

  // Rail-level refusal with HTTP 200 (limits, sanctions screen…) —
  // anything but "active" fails closed, never reported as collectible.
  if (ack.status !== "active") {
    throw new PayinError(
      `Pay-in rail refused account: ${ack.reason ?? ack.code ?? "unknown error"}`,
      "account",
      { code: ack.code },
    );
  }
  if (!ack.accountNumber) {
    throw new PayinError("Pay-in rail ack missing accountNumber", "account");
  }

  return {
    accountNumber: ack.accountNumber,
    bankName: ack.bankName ?? "Partner bank",
    status: "active",
  };
}

// ── Credit webhook (the real outcome) ────────────────────────────
export interface PayinCallback {
  /** The transfer reference the credit belongs to ("" when the provider only carries the account number). */
  reference: string;
  /** "SUCCESS" = money landed, else failed. */
  status: "SUCCESS" | "FAILED";
  amountNgn?: number;
  /** Rail-side transaction id for the credit. */
  transactionRef?: string;
  failureReason?: string;
  /** Paystack: the collection account the credit landed on — correlates the charge to the transfer. */
  accountNumber?: string;
  /** Paystack event name (charge.success / charge.failed). */
  event?: string;
}

/**
 * x-paystack-signature = HMAC-SHA512(raw body, secret key), hex.
 * Missing, malformed or mismatched → false (fail closed — the caller
 * refuses the delivery). Compared timing-safe; the secret never leaks
 * into the result.
 */
export function verifyPaystackSignature(
  rawBody: string,
  signature: string | string[] | undefined,
  secret: string,
): boolean {
  if (!secret || typeof signature !== "string" || !signature) return false;
  const expected = createHmac("sha512", secret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Parse the payload the rail POSTs to our callback URL.
 * Throws on anything that isn't a recognisable result — a malformed
 * callback must never be able to mark a transfer funded.
 */
export function parsePayinCallback(raw: unknown): PayinCallback {
  const r = raw as {
    event?: unknown;
    reference?: unknown;
    status?: unknown;
    amountNgn?: unknown;
    transactionRef?: unknown;
    failureReason?: unknown;
  };
  if (typeof r?.event === "string") return parsePaystackCharge(raw);
  const reference = typeof r?.reference === "string" ? r.reference.trim() : "";
  const status = r?.status;
  if (!reference || (status !== "SUCCESS" && status !== "FAILED")) {
    throw new PayinError(
      "Malformed pay-in callback (need reference + status SUCCESS|FAILED)",
      "callback",
    );
  }
  return {
    reference,
    status,
    ...(typeof r.amountNgn === "number" ? { amountNgn: r.amountNgn } : {}),
    ...(typeof r.transactionRef === "string" && r.transactionRef
      ? { transactionRef: r.transactionRef }
      : {}),
    ...(typeof r.failureReason === "string" && r.failureReason
      ? { failureReason: r.failureReason }
      : {}),
  };
}

/**
 * Paystack charge event → the same PayinCallback shape. Amounts arrive
 * in kobo and are converted to whole NGN here, so the server's
 * amount-match check is unit-identical for both provider shapes. Only
 * charge.success / charge.failed reach this function — the server
 * acknowledges every other event with 200 before parsing (so Paystack
 * stops retrying events that can never move money).
 */
function parsePaystackCharge(raw: unknown): PayinCallback {
  const r = raw as { event?: unknown; data?: Record<string, any> };
  const event = typeof r?.event === "string" ? r.event : "";
  if (event !== "charge.success" && event !== "charge.failed") {
    throw new PayinError(`Unsupported pay-in event: ${event || "(none)"}`, "callback");
  }
  const d = r?.data;
  if (!d || typeof d !== "object") {
    throw new PayinError("Malformed pay-in callback (charge event has no data)", "callback");
  }
  const accountNumber =
    typeof d.authorization?.receiver_bank_account_number === "string"
      ? d.authorization.receiver_bank_account_number.trim()
      : "";
  if (!accountNumber) {
    // The server pre-filters these, but never fund on a charge we cannot correlate.
    throw new PayinError("Malformed pay-in callback (charge has no receiver account)", "callback");
  }
  if (d.currency !== undefined && d.currency !== "NGN") {
    throw new PayinError(`Unsupported currency: ${String(d.currency)}`, "callback");
  }
  const amount = Number(d.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new PayinError("Malformed pay-in callback (charge amount missing)", "callback");
  }
  const paystackRef = typeof d.reference === "string" ? d.reference : "";
  const failureReason = [d.gateway_response, d.reason, d.message].find(
    (x: unknown) => typeof x === "string" && x.trim(),
  );
  return {
    reference: paystackRef,
    status: event === "charge.success" ? "SUCCESS" : "FAILED",
    amountNgn: Math.round(amount / 100), // kobo → NGN
    accountNumber,
    event,
    ...(paystackRef ? { transactionRef: paystackRef } : {}),
    ...(event === "charge.failed" && failureReason ? { failureReason } : {}),
  };
}
