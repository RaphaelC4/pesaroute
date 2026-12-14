/**
 * VTpass client — the real Nigerian airtime exit (USDG → MTN/Glo/Airtel/9mobile).
 *
 * VTpass is the local VTU aggregator: one live wallet funded in NGN and one
 * synchronous POST /api/pay per top-up. Unlike the modelled AirtimeLine rail,
 * the result comes back in the same call:
 *
 *   "delivered" → the SIM has credit (mark PAID)
 *   "pending"   → still in flight (requery; never mark PAID)
 *   anything else → fail closed (the caller refunds the prepaid principal)
 *
 * Auth: `api-key` + `secret-key` headers on POST. The secret is never logged
 * and never appears in an error message.
 *
 * The carrier is derived from the MSISDN prefix. A top-up never guesses a
 * network: an unknown prefix is refused unless VTPASS_DEFAULT_SERVICE_ID is
 * set (needed only for VTpass's network-agnostic sandbox number 08011111111).
 *
 * Docs: https://vtpass.com/documentation/mtn-airtime-vtu-api/
 */
export interface VtpassConfig {
  /** Static API key (header `api-key`). */
  apiKey: string;
  /** Static secret key (header `secret-key`) — never logged. */
  secretKey: string;
  /** `https://sandbox.vtpass.com/api` or `https://vtpass.com/api`. */
  baseUrl: string;
  /** Fallback serviceID for prefixes we can't map (sandbox test numbers). */
  defaultServiceId?: string;
}

const SANDBOX_BASE = "https://sandbox.vtpass.com/api";

export type VtpassServiceId = "mtn" | "glo" | "airtel" | "etisalat";

/** Nigerian mobile prefixes → VTpass serviceID. */
const NETWORKS: Record<string, VtpassServiceId> = {
  // MTN
  "0803": "mtn", "0806": "mtn", "0703": "mtn", "0706": "mtn",
  "0813": "mtn", "0816": "mtn", "0810": "mtn", "0814": "mtn",
  "0903": "mtn", "0906": "mtn", "0913": "mtn", "0916": "mtn", "0704": "mtn",
  // Glo
  "0805": "glo", "0807": "glo", "0811": "glo", "0815": "glo",
  "0905": "glo", "0915": "glo", "0705": "glo",
  // Airtel
  "0802": "airtel", "0808": "airtel", "0812": "airtel", "0708": "airtel",
  "0701": "airtel", "0902": "airtel", "0901": "airtel", "0904": "airtel",
  "0907": "airtel", "0912": "airtel",
  // 9mobile (VTpass still calls it etisalat)
  "0809": "etisalat", "0817": "etisalat", "0818": "etisalat",
  "0908": "etisalat", "0909": "etisalat",
};

/** All vars required before we will attempt a live top-up. */
export function isVtpassConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(env.VTPASS_API_KEY && env.VTPASS_SECRET_KEY);
}

/** Build config from env, or null when not fully configured. */
export function vtpassConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): VtpassConfig | null {
  if (!isVtpassConfigured(env)) return null;
  return {
    apiKey: env.VTPASS_API_KEY!,
    secretKey: env.VTPASS_SECRET_KEY!,
    baseUrl: env.VTPASS_BASE_URL?.replace(/\/$/, "") || SANDBOX_BASE,
    ...(env.VTPASS_DEFAULT_SERVICE_ID
      ? { defaultServiceId: env.VTPASS_DEFAULT_SERVICE_ID }
      : {}),
  };
}

export class VtpassError extends Error {
  readonly stage: "config" | "purchase" | "requery";
  /**
   * true when VTpass itself said no (a 4xx or a non-000 code). false when the
   * outcome is unknown (network error, timeout, 5xx) — an ambiguous result
   * must never be refunded, it must be requeried.
   */
  readonly definitive: boolean;
  readonly detail?: Record<string, unknown>;

  constructor(
    message: string,
    stage: "config" | "purchase" | "requery",
    definitive: boolean,
    detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "VtpassError";
    this.stage = stage;
    this.definitive = definitive;
    this.detail = detail;
  }
}

/**
 * E.164 (+234803…) → local (0803…) — the shape VTpass expects in `phone`.
 */
export function localMsisdn(msisdn: string): string {
  const s = String(msisdn ?? "").replace(/[\s()-]/g, "");
  if (s.startsWith("+234")) return "0" + s.slice(4);
  if (s.startsWith("234")) return "0" + s.slice(3);
  return s;
}

/**
 * Carrier for an E.164 Nigerian number, or undefined when the prefix is not
 * a recognised mobile range. Never guesses.
 */
export function networkFor(msisdn: string): VtpassServiceId | undefined {
  return NETWORKS[localMsisdn(msisdn).slice(0, 4)];
}

/**
 * VTpass request_id: first 12 characters numeric and equal to now in
 * Africa/Lagos (UTC+1, no DST), then a random suffix. Nigeria has no DST, so
 * a fixed +1h offset is correct year-round.
 */
export function vtpassRequestId(now: Date = new Date()): string {
  const lagos = new Date(now.getTime() + 60 * 60 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${lagos.getUTCFullYear()}${p(lagos.getUTCMonth() + 1)}${p(lagos.getUTCDate())}` +
    `${p(lagos.getUTCHours())}${p(lagos.getUTCMinutes())}`;
  const suffix = Math.random().toString(16).slice(2, 14).padEnd(12, "0").slice(0, 12);
  return stamp + suffix;
}

export interface VtpassTopUp {
  /** E.164 Nigerian mobile. */
  msisdn: string;
  /** Whole naira of airtime (min 50). */
  amountNgn: number;
  /** mtn | glo | airtel | etisalat — normally derived from the MSISDN. */
  serviceID: VtpassServiceId;
  /** Unique request_id (use vtpassRequestId()). */
  requestId: string;
}

export interface VtpassResult {
  /** VTpass request_id — the key for /requery. */
  requestId: string;
  status: "delivered" | "pending";
  /** VTpass response code (000 on a handled response). */
  code: string;
  /** Human-readable outcome from VTpass. */
  description: string;
  amountNgn: number;
  transactionId?: string;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

interface VtpassEnvelope {
  code?: unknown;
  response_description?: unknown;
  requestId?: unknown;
  amount?: unknown;
  content?: {
    transactions?: {
      status?: unknown;
      transactionId?: unknown;
      amount?: unknown;
      product_name?: unknown;
    };
  };
}

function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** Pull the last 6 stderr-ish characters? No — VTpass bodies carry no secrets. */
function shortBody(raw: string): string {
  const s = raw.replace(/\s+/g, " ").trim();
  return s.length > 200 ? s.slice(0, 200) + "…" : s;
}

/**
 * VTpass answers a purchase it has not finished with code `099`
 * ("TRANSACTION PROCESSING - PENDING"). That is a status report, not a
 * verdict — it arrives before any terminal answer exists.
 */
const IN_FLIGHT_CODES = new Set(["099"]);
/** Transaction statuses VTpass uses while a purchase has no verdict yet. */
const PENDING_STATUSES = new Set(["pending", "processing", "initiated", "queued"]);
/** Statuses that ARE a verdict of non-delivery — they beat any in-flight reading. */
const TERMINAL_STATUSES = new Set(["failed", "reversed", "cancelled", "canceled", "expired"]);

function parseEnvelope(
  env: VtpassEnvelope,
  stage: "purchase" | "requery",
  expectAmountNgn: number,
  requestId: string,
): VtpassResult {
  const code = text(env?.code);
  const description = text(env?.response_description);
  const tx = env?.content?.transactions ?? {};
  const status = text(tx.status).toLowerCase();

  const amountNgn = Number(tx.amount ?? env?.amount ?? expectAmountNgn);
  const transactionId = text(tx.transactionId) || undefined;

  const base = {
    requestId,
    code,
    description: description || status,
    amountNgn: Number.isFinite(amountNgn) ? amountNgn : expectAmountNgn,
    ...(transactionId ? { transactionId } : {}),
  };

  // "Still working on it" must never be read as "no". Any non-000 code used
  // to throw definitively HERE, before the transaction status was ever
  // consulted — so a 099 refunded the prepaid principal while VTpass was
  // still processing, and a later delivery would have given the recipient
  // the airtime AND the payer their refund: we eat the difference. Park the
  // transfer at PAYOUT_SUBMITTED instead; requery is the honest way to
  // resolve it. A real refusal (016, or a terminal status) still throws.
  if ((IN_FLIGHT_CODES.has(code) || (code === "000" && PENDING_STATUSES.has(status))) &&
      !TERMINAL_STATUSES.has(status)) {
    return { ...base, status: "pending" };
  }

  if (code !== "000") {
    throw new VtpassError(
      `VTpass rejected the top-up (${code || "no code"}${description ? `: ${description}` : ""})`,
      stage,
      true,
      { code },
    );
  }

  if (status === "delivered" || status === "successful") {
    return { ...base, status: "delivered" };
  }
  if (PENDING_STATUSES.has(status)) {
    return { ...base, status: "pending" };
  }

  // A handled response with a terminal non-delivery status (failed, reversed…).
  throw new VtpassError(
    `VTpass did not deliver (${status || "no status"}${description ? `: ${description}` : ""})`,
    stage,
    true,
    { code, status },
  );
}

/**
 * Buy airtime. Returns delivered or pending, and throws VtpassError on a
 * refusal or an unreadable response. Any throw means "never mark this PAID".
 */
export async function buyAirtime(
  cfg: VtpassConfig,
  topUp: VtpassTopUp,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<VtpassResult> {
  const msisdn = String(topUp.msisdn ?? "").trim();
  const amountNgn = Math.round(Number(topUp.amountNgn));
  if (!/^\+234[789]\d{9}$/.test(msisdn)) {
    throw new VtpassError(
      "Invalid msisdn — expected E.164 Nigerian mobile (+23480… / +23470… / +23490…)",
      "config",
      true,
    );
  }
  if (!Number.isFinite(amountNgn) || amountNgn < 50) {
    throw new VtpassError("Amount must be at least 50 NGN of airtime", "config", true);
  }
  if (!topUp.serviceID) {
    throw new VtpassError("No serviceID for this MSISDN", "config", true);
  }
  if (!topUp.requestId || topUp.requestId.length < 12) {
    throw new VtpassError("VTpass request_id must be at least 12 characters", "config", true);
  }

  let res: Response;
  try {
    res = await fetchImpl(`${cfg.baseUrl}/pay`, {
      method: "POST",
      headers: {
        "api-key": cfg.apiKey,
        "secret-key": cfg.secretKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        request_id: topUp.requestId,
        serviceID: topUp.serviceID,
        amount: amountNgn,
        phone: localMsisdn(msisdn),
      }),
    });
  } catch (err) {
    throw new VtpassError(
      `VTpass network failure: ${(err as Error).message}`,
      "purchase",
      false,
    );
  }

  const raw = await res.text().catch(() => "");
  if (!res.ok) {
    throw new VtpassError(
      `VTpass top-up rejected (HTTP ${res.status})${raw ? `: ${shortBody(raw)}` : ""}`,
      "purchase",
      res.status >= 400 && res.status < 500,
      { status: res.status },
    );
  }

  let env: VtpassEnvelope;
  try {
    env = JSON.parse(raw) as VtpassEnvelope;
  } catch {
    throw new VtpassError("VTpass returned unreadable JSON", "purchase", false);
  }
  return parseEnvelope(env, "purchase", amountNgn, topUp.requestId);
}

/**
 * Requery a request that came back pending. Same result shape; a definitive
 * failure here means the top-up was not delivered.
 */
export async function requeryAirtime(
  cfg: VtpassConfig,
  requestId: string,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<VtpassResult> {
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.baseUrl}/requery`, {
      method: "POST",
      headers: {
        "api-key": cfg.apiKey,
        "secret-key": cfg.secretKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ request_id: requestId }),
    });
  } catch (err) {
    throw new VtpassError(
      `VTpass requery network failure: ${(err as Error).message}`,
      "requery",
      false,
    );
  }

  const raw = await res.text().catch(() => "");
  if (!res.ok) {
    throw new VtpassError(
      `VTpass requery rejected (HTTP ${res.status})${raw ? `: ${shortBody(raw)}` : ""}`,
      "requery",
      res.status >= 400 && res.status < 500,
      { status: res.status },
    );
  }
  let env: VtpassEnvelope;
  try {
    env = JSON.parse(raw) as VtpassEnvelope;
  } catch {
    throw new VtpassError("VTpass requery returned unreadable JSON", "requery", false);
  }
  return parseEnvelope(env, "requery", Number(env?.amount ?? 0), requestId);
}
