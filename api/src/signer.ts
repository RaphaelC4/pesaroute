/**
 * Operator signer — server-side `cast send` for the two release steps.
 *
 * The wallet exit needs the API itself to sign:
 *   1. RemittanceEscrow.settle(quoteId)  — release the escrowed principal
 *      to the payout operator (this key IS the operator, by deployment),
 *   2. USDG.transfer(recipient, units)   — hand the principal to the wallet
 *      the sender named.
 *
 * Foundry's `cast` already owns nonce, gas, EIP-1559 and receipt waiting, so
 * this module is a thin, audited shell-out rather than a home-grown signer.
 * Verified against cast 1.9.0: it does NOT read a private key from the
 * environment (ETH_PRIVATE_KEY is ignored), so the key is passed as an argv
 * item to the child process. It is never logged, never written to a file,
 * never put in an error, and is redacted from stderr before any error
 * message is built.
 *
 * Every failure throws. The route turns that into a 503 failClosed — an
 * unsigned or unconfirmed transaction must never look like a payout.
 */
import { execFile } from "node:child_process";

/** Configuration for one signing shell-out. */
export interface SignerConfig {
  /** Payment-chain RPC the transaction is sent to. */
  rpc: string;
  /** Operator private key (SETTLE_PRIVATE_KEY || PRIVATE_KEY). */
  privateKey: string;
  /** Foundry cast binary (default: CAST_BIN, then `cast` on PATH). */
  castBin?: string;
}

export interface SentTransaction {
  txHash: string;
  /** Receipt status as reported by cast: "0x1" on success. */
  status: string;
}

/** Thrown when the node has no key to sign with — a fail-closed refusal. */
export class SignerUnavailableError extends Error {
  readonly code = "settlement_signing_unavailable";
  constructor(message = "no settlement key configured (SETTLE_PRIVATE_KEY / PRIVATE_KEY)") {
    super(message);
    this.name = "SignerUnavailableError";
  }
}

/** Thrown when the transaction could not be signed or mined. */
export class SignerError extends Error {
  readonly code = "settlement_failed";
  constructor(message: string) {
    super(message);
    this.name = "SignerError";
  }
}

/**
 * The key the operator signs with. SETTLE_PRIVATE_KEY wins so the settlement
 * hot key can be rotated independently of the demo PRIVATE_KEY.
 */
export function settlePrivateKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = (env.SETTLE_PRIVATE_KEY || env.PRIVATE_KEY || "").trim();
  return key.length > 0 ? key : null;
}

/** Keep the key out of anything that might be logged or returned. */
function redact(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

/** Last few stderr lines — enough to debug, never the whole argv. */
function stderrTail(text: string): string {
  return text.trim().split(/\r?\n/).slice(-6).join(" | ").slice(0, 600);
}

/**
 * Run `cast send <to> "<signature>" <args...>` and return the mined receipt's
 * hash and status. `--timeout 120` makes cast wait for one block; a hang past
 * that is killed and reported as a failure.
 */
export async function castSend(
  cfg: SignerConfig,
  to: string,
  signature: string,
  args: string[],
): Promise<SentTransaction> {
  if (!cfg.privateKey) throw new SignerUnavailableError();
  if (!/^0x[0-9a-fA-F]{40}$/.test(to)) {
    throw new SignerError(`refusing to send to a malformed contract address: ${to}`);
  }
  if (!signature) throw new SignerError("refusing to send an empty signature");

  const bin = cfg.castBin || process.env.CAST_BIN || "cast";
  const argv = [
    "send",
    to,
    signature,
    ...args,
    "--rpc-url",
    cfg.rpc,
    "--private-key",
    cfg.privateKey,
    "--json",
    "--timeout",
    "120",
  ];

  const raw = await new Promise<string>((resolve, reject) => {
    execFile(
      bin,
      argv,
      { timeout: 180_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderrTail(redact(String(stderr || ""), cfg.privateKey));
          const message =
            (err as NodeJS.ErrnoException).code === "ENOENT"
              ? `cast binary not found (${bin}) — set CAST_BIN`
              : `cast send failed${detail ? `: ${detail}` : `: ${redact(String(err.message), cfg.privateKey)}`}`;
          reject(new SignerError(message));
          return;
        }
        resolve(String(stdout || ""));
      },
    );
  });

  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SignerError("cast send returned unreadable JSON");
  }

  // Error envelopes: { schema_version, success:false, errors:[{message}] }.
  if (parsed && parsed.success === false) {
    const detail = Array.isArray(parsed.errors)
      ? parsed.errors.map((e: { message?: string }) => e.message).filter(Boolean).join(" | ")
      : "";
    throw new SignerError(`cast send failed${detail ? `: ${redact(detail, cfg.privateKey)}` : ""}`);
  }

  const receipt = parsed && parsed.transactionHash ? parsed : parsed?.data;
  const txHash = receipt?.transactionHash;
  if (typeof txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new SignerError("cast send returned no transaction hash");
  }
  const status = typeof receipt.status === "string" ? receipt.status : "0x0";
  return { txHash, status };
}
