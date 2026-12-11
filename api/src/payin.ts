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
 *   1. createVirtualAccount()  — POST /v1/virtual-accounts → account
 *                                details (NOT yet funded — the rail
 *                                collects async)
 *   2. webhook                 — the rail POSTs the real credit later
 *                                → parsePayinCallback() → funded / stay
 *                                AWAITING_FUNDS
 *
 * Auth mirrors NairaLine on purpose: static per-partner key + secret as
 * X-Api-Key / X-Api-Secret headers (no OAuth hop). The secret is never
 * logged and never appears in error messages.
 *
 * The real NGN collection partner (post-submit) drops in here: same
 * create → accountNumber → async webhook shape, credentials via .env
 * (PAYIN_NGN_*).
 */
export interface PayinConfig {
  /** Partner API key (header X-Api-Key). */
  apiKey: string;
  /** Partner API secret (header X-Api-Secret) — never logged. */
  apiSecret: string;
  /** Where the rail posts credit webhooks (must be publicly reachable). */
  callbackUrl: string;
  /** Sandbox default; override for prod. */
  baseUrl: string;
}

const SANDBOX_BASE = "https://sandbox.payin.test";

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
  return {
    apiKey: env.PAYIN_NGN_API_KEY!,
    apiSecret: env.PAYIN_NGN_API_SECRET!,
    callbackUrl: env.PAYIN_NGN_CALLBACK_URL ?? "",
    baseUrl: env.PAYIN_NGN_BASE_URL?.replace(/\/$/, "") || SANDBOX_BASE,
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
  const { reference, amountNgn, name } = validateVirtualAccount(request);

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
  /** The transfer reference the credit belongs to. */
  reference: string;
  /** "SUCCESS" = money landed, else failed. */
  status: "SUCCESS" | "FAILED";
  amountNgn?: number;
  /** Rail-side transaction id for the credit. */
  transactionRef?: string;
  failureReason?: string;
}

/**
 * Parse the payload the rail POSTs to our callback URL.
 * Throws on anything that isn't a recognisable result — a malformed
 * callback must never be able to mark a transfer funded.
 */
export function parsePayinCallback(raw: unknown): PayinCallback {
  const r = raw as {
    reference?: unknown;
    status?: unknown;
    amountNgn?: unknown;
    transactionRef?: unknown;
    failureReason?: unknown;
  };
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
