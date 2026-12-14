/**
 * NairaLine client — the naira-exit payout leg (USDG → NGN off-ramp).
 * USDG-hub spoke #1: additive rail, never used by the NG→KE demo path.
 *
 * Zero dependencies: fetch only. Every network/API failure THROWS — the API
 * maps throws → 503 fail-closed. A payout is never reported as done unless
 * NairaLine acknowledged it. Same accepted ≠ paid contract as Daraja:
 *
 *   1. nairaPayout()        — POST /v1/payouts → status "accepted" + traceId
 *                             (NOT yet paid — the rail settles async)
 *   2. callback             — NairaLine POSTs the real outcome later
 *                             → parseNairaCallback() → PAID / PAYOUT_FAILED
 *   3. nairaRequery()       — GET /v1/payouts/:traceId, the pull fallback
 *                             for a callback that never arrives
 *
 * Auth differs from Daraja on purpose: static per-partner key + secret sent
 * as X-Api-Key / X-Api-Secret headers (no OAuth hop to cache). The secret is
 * never logged and never appears in error messages.
 *
 * The real NGN rail partner (post-submit) drops in here: same submit →
 * traceId → async callback shape, credentials via .env (NAIRALINE_*).
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export interface NairaConfig {
  /** Partner API key (header X-Api-Key). */
  apiKey: string;
  /** Partner API secret (header X-Api-Secret) — never logged. */
  apiSecret: string;
  /** Our float NUBAN the payout is debited from. */
  payoutAccount: string;
  /** Where NairaLine posts the real outcome (must be publicly reachable). */
  callbackUrl: string;
  /** Sandbox default; override for prod. */
  baseUrl: string;
}

const SANDBOX_BASE = "https://sandbox.nairaline.test";

/**
 * All vars required before we will attempt a payout.
 *
 * The callback URL is REQUIRED, not optional: NairaLine settles async, so a
 * payout attempted with no callback destination can never be confirmed —
 * it would park at PAYOUT_SUBMITTED forever with the money already gone.
 * Refusing to start the payout is the fail-closed answer.
 */
export function isNairaConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(
    env.NAIRALINE_API_KEY &&
      env.NAIRALINE_API_SECRET &&
      env.NAIRALINE_PAYOUT_ACCOUNT &&
      env.NAIRALINE_CALLBACK_URL,
  );
}

/**
 * Hosts that cannot be a production callback destination.
 *
 * A `*.trycloudflare.com` Quick Tunnel hostname is minted per `cloudflared`
 * run and dies with the process — the rail would be POSTing the real outcome
 * into a void while our ledger says "submitted". Also catches loopback, which
 * a partner on the public internet cannot reach.
 *
 * Purely a detector: callers decide whether to warn or refuse.
 */
export function isEphemeralCallbackHost(callbackUrl: string): boolean {
  let host = "";
  try {
    host = new URL(callbackUrl).hostname.toLowerCase();
  } catch {
    // Unparseable is not "ephemeral" — it's invalid, and config validation
    // is a separate concern. Treat as not-ephemeral so we never mask the
    // real error behind a misleading warning.
    return false;
  }
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
    return true;
  }
  if (host.endsWith(".trycloudflare.com") || host === "trycloudflare.com") return true;
  // ngrok's legacy free subdomains rotate on restart.
  if (host.endsWith(".ngrok.io") || host.endsWith(".ngrok-free.app")) return true;
  if (host.endsWith(".loca.lt") || host.endsWith(".serveo.net")) return true;
  return false;
}

/** Build config from env, or null when not fully configured. */
export function nairaConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): NairaConfig | null {
  if (!isNairaConfigured(env)) return null;
  return {
    apiKey: env.NAIRALINE_API_KEY!,
    apiSecret: env.NAIRALINE_API_SECRET!,
    payoutAccount: env.NAIRALINE_PAYOUT_ACCOUNT!,
    callbackUrl: env.NAIRALINE_CALLBACK_URL!,
    baseUrl: env.NAIRALINE_BASE_URL?.replace(/\/$/, "") || SANDBOX_BASE,
  };
}

export class NairaError extends Error {
  readonly stage: "config" | "payout" | "callback" | "requery";
  readonly detail?: Record<string, unknown>;

  constructor(
    message: string,
    stage: "config" | "payout" | "callback" | "requery",
    detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "NairaError";
    this.stage = stage;
    this.detail = detail;
  }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

// ── Payout request ───────────────────────────────────────────────
export interface NairaPayout {
  /** 10-digit NUBAN, e.g. "0123456789". */
  account: string;
  /** 3-digit CBN bank code, e.g. "033" (Zenith). */
  bankCode: string;
  /** Whole NGN (rails reject fractions; 50 NGN minimum below). */
  amountNgn: number;
  reference?: string;
}

export interface NairaSubmitResult {
  /** Use this to match the later callback. */
  traceId: string;
  reference: string;
  status: "accepted";
}

/** Normalise + validate a payout request. Throws NairaError on bad input. */
export function validateNaira(p: NairaPayout): {
  account: string;
  bankCode: string;
  amountNgn: number;
  reference: string;
} {
  const account = String(p.account ?? "").trim();
  if (!/^\d{10}$/.test(account)) {
    throw new NairaError("Invalid account number — expected a 10-digit NUBAN", "config");
  }
  const bankCode = String(p.bankCode ?? "").trim();
  if (!/^\d{3}$/.test(bankCode)) {
    throw new NairaError("Invalid bank code — expected a 3-digit CBN code", "config");
  }
  const amountNgn = Math.round(Number(p.amountNgn));
  if (!Number.isFinite(amountNgn) || amountNgn < 50) {
    throw new NairaError("Amount must be at least 50 NGN", "config");
  }
  const reference = String(p.reference ?? "").trim().slice(0, 64) || "PesaRoute payout";
  return { account, bankCode, amountNgn, reference };
}

/**
 * Submit a NGN payout. status "accepted" = accepted for processing
 * (NOT yet paid — the callback carries the real outcome).
 * Any failure throws — callers must fail closed.
 */
export async function nairaPayout(
  cfg: NairaConfig,
  payment: NairaPayout,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<NairaSubmitResult> {
  const { account, bankCode, amountNgn, reference } = validateNaira(payment);

  const body = {
    sourceAccount: cfg.payoutAccount,
    beneficiary: { account, bankCode },
    amountNgn,
    reference,
    callbackUrl: cfg.callbackUrl,
  };

  let res: Response;
  try {
    res = await fetchImpl(`${cfg.baseUrl}/v1/payouts`, {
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
    throw new NairaError(`NairaLine network failure: ${(err as Error).message}`, "payout");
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
    throw new NairaError(
      `NairaLine payout rejected (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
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

  // Rail-level refusal with HTTP 200 (bad beneficiary account, limits…) —
  // anything but "accepted" fails closed, never reported as submitted.
  if (ack.status !== "accepted") {
    throw new NairaError(
      `NairaLine refused payout: ${ack.reason ?? ack.code ?? "unknown error"}`,
      "payout",
      { code: ack.code },
    );
  }
  if (!ack.traceId) {
    throw new NairaError("NairaLine ack missing traceId", "payout");
  }

  return { traceId: ack.traceId, reference: ack.reference ?? reference, status: "accepted" };
}

// ── Requery (pull the outcome when the callback never lands) ─────
export type NairaRequeryResult =
  | { status: "PAID"; traceId: string; reference?: string; amountNgn?: number }
  | { status: "FAILED"; traceId: string; failureReason?: string }
  /** Still in flight at the rail — nothing to report yet, ask again later. */
  | { status: "PENDING"; traceId: string };

/**
 * Ask NairaLine for the real outcome of an already-accepted payout.
 *
 * This is the fallback for a callback that never arrives. Without it a
 * PAYOUT_SUBMITTED transfer is unrecoverable: the rail has settled, our
 * ledger says submitted, and no timer anywhere reconciles them — on mainnet
 * that is money already gone and no way to say so.
 *
 * GET /v1/payouts/:traceId — same key+secret headers as the submit.
 * Fail-closed: any network/HTTP/shape problem THROWS (the API maps it to
 * 503 and the transfer stays exactly where it was). An unrecognised status
 * reports PENDING rather than PAID, so garbage can never settle a transfer.
 */
export async function nairaRequery(
  cfg: NairaConfig,
  traceId: string,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<NairaRequeryResult> {
  const id = String(traceId ?? "").trim();
  if (!id) throw new NairaError("Requery needs the traceId persisted at submit", "requery");

  let res: Response;
  try {
    res = await fetchImpl(`${cfg.baseUrl}/v1/payouts/${encodeURIComponent(id)}`, {
      method: "GET",
      headers: {
        "X-Api-Key": cfg.apiKey,
        "X-Api-Secret": cfg.apiSecret,
        "Content-Type": "application/json",
      },
    });
  } catch (err) {
    // never echo the secret — it lives only in headers, keep the message short
    throw new NairaError(`NairaLine requery network failure: ${(err as Error).message}`, "requery");
  }

  if (!res.ok) {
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
    // 404 means the rail has no record of this trace: that is a real answer
    // about a real query, not a transport fault — surface it as such so the
    // operator knows to fall back to the callback rather than retry blindly.
    if (res.status === 404) {
      throw new NairaError(
        `NairaLine has no record of trace ${id} (HTTP 404)`,
        "requery",
        { status: 404 },
      );
    }
    throw new NairaError(
      `NairaLine requery rejected (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
      "requery",
      { status: res.status },
    );
  }

  let ack: {
    traceId?: unknown;
    status?: unknown;
    reference?: unknown;
    amountNgn?: unknown;
    failureReason?: unknown;
  };
  try {
    ack = (await res.json()) as typeof ack;
  } catch {
    throw new NairaError("NairaLine requery returned unreadable JSON", "requery");
  }

  // Correlation guard: a response naming a DIFFERENT trace must never settle
  // this transfer (stale cache, rail restart, wrong id echoed back).
  const got = typeof ack.traceId === "string" ? ack.traceId.trim() : "";
  if (got && got !== id) {
    throw new NairaError(
      `NairaLine requery returned trace ${got} for a query about ${id}`,
      "requery",
      { got, wanted: id },
    );
  }

  if (ack.status === "PAID") {
    return {
      status: "PAID",
      traceId: id,
      ...(typeof ack.reference === "string" && ack.reference ? { reference: ack.reference } : {}),
      ...(typeof ack.amountNgn === "number" ? { amountNgn: ack.amountNgn } : {}),
    };
  }
  if (ack.status === "FAILED") {
    return {
      status: "FAILED",
      traceId: id,
      ...(typeof ack.failureReason === "string" && ack.failureReason
        ? { failureReason: ack.failureReason }
        : {}),
    };
  }
  // "pending", "processing", "accepted", null, or anything unrecognised:
  // the only safe reading is "not settled yet".
  return { status: "PENDING", traceId: id };
}

// ── Callback authentication ──────────────────────────────────────
/**
 * x-nairaline-signature = HMAC-SHA256(raw body, NAIRALINE_CALLBACK_SECRET),
 * hex. Missing, malformed or mismatched → false (fail closed — the caller
 * refuses the delivery before parsing it). Compared timing-safe; the secret
 * never appears in the result or in any error.
 *
 * Why this exists: the callback URL is public and the outcome it carries is
 * the thing that says "money delivered". Unsigned, anyone who can guess the
 * URL can POST {"traceId":"…","status":"PAID"} and mark an unpaid transfer
 * settled — which also suppresses the fail-closed refund path.
 *
 * Enforced only when NAIRALINE_CALLBACK_SECRET is set, so the demo and the
 * mock rail keep working with no secret to hand; startup warns while it is
 * unset.
 */
export function verifyNairalineSignature(
  rawBody: string,
  signature: string | string[] | undefined,
  secret: string,
): boolean {
  if (!secret || typeof signature !== "string" || !signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  // Length check first: timingSafeEqual throws on differing lengths, and a
  // length oracle is not a secret leak here (both values are hex digests).
  return a.length === b.length && timingSafeEqual(a, b);
}

// ── Callback (the real outcome) ──────────────────────────────────
export interface NairaCallback {
  traceId: string;
  /** "PAID" = settled to the beneficiary's account, else failed. */
  status: "PAID" | "FAILED";
  reference?: string;
  amountNgn?: number;
  failureReason?: string;
}

/**
 * Parse the payload NairaLine POSTs to our callback URL.
 * Throws on anything that isn't a recognisable result — a malformed
 * callback must never be able to mark a transfer paid.
 */
export function parseNairaCallback(raw: unknown): NairaCallback {
  const r = raw as {
    traceId?: unknown;
    status?: unknown;
    reference?: unknown;
    amountNgn?: unknown;
    failureReason?: unknown;
  };
  const traceId = typeof r?.traceId === "string" ? r.traceId.trim() : "";
  const status = r?.status;
  if (!traceId || (status !== "PAID" && status !== "FAILED")) {
    throw new NairaError(
      "Malformed NairaLine callback (need traceId + status PAID|FAILED)",
      "callback",
    );
  }
  return {
    traceId,
    status,
    ...(typeof r.reference === "string" && r.reference ? { reference: r.reference } : {}),
    ...(typeof r.amountNgn === "number" ? { amountNgn: r.amountNgn } : {}),
    ...(typeof r.failureReason === "string" && r.failureReason
      ? { failureReason: r.failureReason }
      : {}),
  };
}
