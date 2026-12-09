/**
 * Fail-closed guard — Truvian-grade safety principle.
 *
 * Rule: if we cannot verify, we do not send. Any error, timeout, missing
 * result or unreachable service means REFUSAL, never a default "ok".
 *
 * Used by the agent's execute tool and the API's risk path: verification
 * must *succeed* before money can move.
 */

export interface GuardResult<T> {
  ok: boolean;
  value?: T;
  /** Present when ok=false — always explains the refusal. */
  reason?: string;
}

/** Default verification timeout — a hung checker must not hang the money path. */
const DEFAULT_TIMEOUT_MS = 5_000;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Run a verification step. Returns ok=false on throw, timeout, null or
 * undefined — the caller must then refuse.
 *
 * @param label   What was being verified (appears in refusal reasons).
 * @param fn      Verification function; may be sync or async.
 * @param timeoutMs  Optional timeout for async work (default 5s).
 */
export async function failClosed<T>(
  label: string,
  fn: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<GuardResult<T>> {
  try {
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs).unref?.(),
    );
    const value = await Promise.race([Promise.resolve(fn()), timeout]);

    if (value === null || value === undefined) {
      return { ok: false, reason: `${label}: no result returned — failing closed` };
    }
    return { ok: true, value };
  } catch (e) {
    return { ok: false, reason: `${label}: ${errMsg(e)} — failing closed` };
  }
}

/**
 * Assert a verdict may proceed. BLOCK or anything unexpected → refusal.
 * REVIEW is allowed through only if `allowReview` is set (human already saw it).
 */
export function assertProceed(
  verdict: string,
  allowReview = false,
): GuardResult<true> {
  if (verdict === "PASS") return { ok: true, value: true };
  if (verdict === "REVIEW" && allowReview) return { ok: true, value: true };
  return { ok: false, reason: `risk verdict is ${verdict} — failing closed` };
}
