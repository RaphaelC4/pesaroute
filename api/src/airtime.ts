/**
 * AirtimeLine client — the airtime-exit payout leg (USDG → prepaid top-up).
 * USDG-hub spoke #2: additive rail, never used by the NG→KE cash demo path.
 *
 * Zero dependencies: fetch only. Every network/API failure THROWS — the API
 * maps throws → 503 fail-closed. A payout is never reported as done unless
 * AirtimeLine acknowledged it. Same accepted ≠ paid contract as Daraja and
 * NairaLine:
 *
 *   1. airtimePayout()      → POST /v1/airtime → status "accepted" + traceId
 *                             (NOT yet delivered — the rail tops up async)
 *   2. callback             — AirtimeLine POSTs the real outcome later
 *                             → parseAirtimeCallback() → PAID / PAYOUT_FAILED
 *
 * Auth: static per-partner key + secret as X-Api-Key / X-Api-Secret headers
 * (same shape as NairaLine — no OAuth hop to cache). The secret is never
 * logged and never appears in error messages.
 *
 * The real aggregator (post-submit: Africa's Talking, befree, Safaricom
 * partner…) drops in here: same submit → traceId → async callback shape,
 * credentials via .env (AIRTIMELINE_*).
 */
export interface AirtimeConfig {
  /** Partner API key (header X-Api-Key). */
  apiKey: string;
  /** Partner API secret (header X-Api-Secret) — never logged. */
  apiSecret: string;
  /** Where AirtimeLine posts the real outcome (must be publicly reachable). */
  callbackUrl: string;
  /** Sandbox default; override for prod. */
  baseUrl: string;
}

const SANDBOX_BASE = "https://sandbox.airtimeline.test";

/** All vars required before we will attempt a top-up. */
export function isAirtimeConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(env.AIRTIMELINE_API_KEY && env.AIRTIMELINE_API_SECRET);
}

/** Build config from env, or null when not fully configured. */
export function airtimeConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): AirtimeConfig | null {
  if (!isAirtimeConfigured(env)) return null;
  return {
    apiKey: env.AIRTIMELINE_API_KEY!,
    apiSecret: env.AIRTIMELINE_API_SECRET!,
    callbackUrl: env.AIRTIMELINE_CALLBACK_URL ?? "",
    baseUrl: env.AIRTIMELINE_BASE_URL?.replace(/\/$/, "") || SANDBOX_BASE,
  };
}

export class AirtimeError extends Error {
  readonly stage: "config" | "payout" | "callback";
  readonly detail?: Record<string, unknown>;

  constructor(
    message: string,
    stage: "config" | "payout" | "callback",
    detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AirtimeError";
    this.stage = stage;
    this.detail = detail;
  }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

// ── Top-up request ──────────────────────────────────────────────
export interface AirtimePayout {
  /** Normalised E.164, e.g. "+254712345678" — the SIM receiving credit. */
  msisdn: string;
  /** Whole KES of prepaid credit (top-ups are integer shillings; min 10). */
  amountKes: number;
  reference?: string;
}

export interface AirtimeSubmitResult {
  /** Use this to match the later callback. */
  traceId: string;
  reference: string;
  status: "accepted";
}

/** Normalise + validate a top-up request. Throws AirtimeError on bad input. */
export function validateAirtime(p: AirtimePayout): {
  msisdn: string;
  amountKes: number;
  reference: string;
} {
  const msisdn = String(p.msisdn ?? "").trim();
  if (!/^\+254[17]\d{8}$/.test(msisdn)) {
    throw new AirtimeError(
      "Invalid msisdn — expected E.164 Kenyan mobile (+2547… / +2541…)",
      "config",
    );
  }
  const amountKes = Math.round(Number(p.amountKes));
  if (!Number.isFinite(amountKes) || amountKes < 10) {
    throw new AirtimeError("Amount must be at least 10 KES of airtime", "config");
  }
  const reference = String(p.reference ?? "").trim().slice(0, 64) || "PesaRoute top-up";
  return { msisdn, amountKes, reference };
}

/**
 * Submit an airtime top-up. status "accepted" = accepted for processing
 * (NOT yet delivered — the callback carries the real outcome).
 * Any failure throws — callers must fail closed.
 */
export async function airtimePayout(
  cfg: AirtimeConfig,
  payment: AirtimePayout,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<AirtimeSubmitResult> {
  const { msisdn, amountKes, reference } = validateAirtime(payment);

  const body = {
    msisdn,
    amountKes,
    reference,
    callbackUrl: cfg.callbackUrl,
  };

  let res: Response;
  try {
    res = await fetchImpl(`${cfg.baseUrl}/v1/airtime`, {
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
    throw new AirtimeError(`AirtimeLine network failure: ${(err as Error).message}`, "payout");
  }

  if (!res.ok) {
    // Surface the rail's own error (they carry no secrets) — a bare status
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
    throw new AirtimeError(
      `AirtimeLine top-up rejected (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
      "payout",
      { status: res.status },
    );
  }

  const ack = (await res.json()) as {
    status?: string;
    traceId?: string;
    reference?: string;
    code?: string;
    reason?: string;
  };

  // Rail-level refusal with HTTP 200 (bad MSISDN, limits…) — anything but
  // "accepted" fails closed, never reported as submitted.
  if (ack.status !== "accepted") {
    throw new AirtimeError(
      `AirtimeLine refused top-up: ${ack.reason ?? ack.code ?? "unknown error"}`,
      "payout",
      { code: ack.code },
    );
  }
  if (!ack.traceId) {
    throw new AirtimeError("AirtimeLine ack missing traceId", "payout");
  }

  return { traceId: ack.traceId, reference: ack.reference ?? reference, status: "accepted" };
}

// ── Callback (the real outcome) ──────────────────────────────────
export interface AirtimeCallback {
  traceId: string;
  /** "PAID" = credit delivered to the SIM, else failed. */
  status: "PAID" | "FAILED";
  reference?: string;
  amountKes?: number;
  failureReason?: string;
}

/**
 * Parse the payload AirtimeLine POSTs to our callback URL.
 * Throws on anything that isn't a recognisable result — a malformed
 * callback must never be able to mark a transfer paid.
 */
export function parseAirtimeCallback(raw: unknown): AirtimeCallback {
  const r = raw as {
    traceId?: unknown;
    status?: unknown;
    reference?: unknown;
    amountKes?: unknown;
    failureReason?: unknown;
  };
  const traceId = typeof r?.traceId === "string" ? r.traceId.trim() : "";
  const status = r?.status;
  if (!traceId || (status !== "PAID" && status !== "FAILED")) {
    throw new AirtimeError(
      "Malformed AirtimeLine callback (need traceId + status PAID|FAILED)",
      "callback",
    );
  }
  return {
    traceId,
    status,
    ...(typeof r.reference === "string" && r.reference ? { reference: r.reference } : {}),
    ...(typeof r.amountKes === "number" ? { amountKes: r.amountKes } : {}),
    ...(typeof r.failureReason === "string" && r.failureReason
      ? { failureReason: r.failureReason }
      : {}),
  };
}
