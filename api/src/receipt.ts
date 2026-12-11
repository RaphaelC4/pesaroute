/**
 * Transfer receipts — canonical JSON + SHA-256, Truvian-style integrity.
 *
 * A receipt records *how a decision was made*: the route picked, the risk
 * verdict with its evidence source, costs and timestamps. Canonical JSON
 * (recursively sorted keys, no whitespace ambiguity) means the same receipt
 * always hashes to the same digest — change one byte and verification fails.
 *
 * The digest is what gets anchored on-chain (MemoAnchor contract).
 */
import { createHash } from "node:crypto";

export interface TransferReceipt {
  version: 1;
  id: string;
  corridor: string;
  amountUsdg: number;
  recipient: string;
  route: { id: string; label: string; totalCostUsdg: number; etaSeconds: number };
  /** Who gets the money: MSISDN (M-PESA), 0x wallet (on-chain), NUBAN (NGN) or SIM (airtime). */
  recipientType: "phone" | "wallet" | "naira" | "airtime";
  risk: { verdict: string; riskScore: number; reasons: string[] };
  evidenceSource: "chain" | "client-supplied";
  status: string;
  /**
   * Pay-with — present only when the payer funded in NGN/KES instead of
   * USDG. `modelled: true` = reference-rate demo conversion; `modelled:
   * false` = real fiat collection (pay-in, fee embedded in amountLocal).
   * Default-USDG receipts carry no such field, so their digests are
   * unchanged.
   */
  payWith?: {
    currency: "NGN" | "KES";
    amountLocal: number;
    rate: number;
    modelled: boolean;
    note: string;
  };
  createdAt: number;
}

/**
 * Deterministic JSON: object keys sorted recursively, arrays kept in order,
 * numbers/strings passed through. Two structurally equal objects always
 * produce byte-identical output.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** SHA-256 hex digest of any JSON-serialisable value via its canonical form. */
export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Hash a receipt: SHA-256 over its canonical JSON. */
export function receiptHash(receipt: TransferReceipt): string {
  return sha256Hex(canonicalJson(receipt));
}

export interface VerifyResult {
  matches: boolean;
  computed: string;
  claimed: string;
}

/**
 * Recompute a receipt's hash and compare with the claimed digest.
 * Accepts the digest with or without a 0x prefix.
 * Tamper with any field → matches=false (this is the "Break it" beat).
 */
export function verifyReceipt(receipt: TransferReceipt, claimedHash: string): VerifyResult {
  const computed = receiptHash(receipt);
  const claimed = claimedHash.toLowerCase().replace(/^0x/, "");
  return {
    matches: computed === claimed,
    computed,
    claimed,
  };
}
