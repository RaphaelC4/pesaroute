/**
 * Shared types for the PesaRoute engine.
 */
import type { ChainEvidence } from "./chain.ts";

/** Supported corridors. NG→KE ships first; GHS is pitch-deck-only for now;
 *  KES_NGN is the reverse corridor (phase-2 spoke #5): sender pays Shilling,
 *  recipient gets Naira — USDG pivots in the middle either way. */
export type Corridor = "NGN_KES" | "GHS_KES" | "KES_NGN";

/** Runtime list — validation must never trust a client-supplied corridor
 *  string (an unknown key would NaN the FX maths downstream). */
export const CORRIDORS = ["NGN_KES", "GHS_KES", "KES_NGN"] as const satisfies readonly Corridor[];

/** Risk verdicts produced by the fraud scorer. */
export type RiskVerdict = "PASS" | "REVIEW" | "BLOCK";

/** A single candidate route for a transfer. */
export interface RouteOption {
  /** Stable identifier — becomes the on-chain `routeId`. */
  id: string;
  /** Human label, e.g. "Robinhood → Arbitrum → M-PESA". */
  label: string;
  /** Ordered chain/venue hops. */
  path: string[];
  /**
   * What the recipient gets, in recipient-currency minor units (2 decimals):
   * KES for the phone exit, KES prepaid credit for the airtime exit, NGN for
   * the naira exit (USDG-hub spokes), USDG for the wallet exit (no FX).
   */
  amountOutMinor: number;
  /** All-in cost in USDG: bridge + slippage + gas + fx spread. */
  totalCostUsdg: number;
  /** On-chain gas component of the cost (0 when offline — see evidence.gas). */
  gasCostUsdg: number;
  /** Estimated end-to-end time in seconds. */
  etaSeconds: number;
  /** Whether pre-funded liquidity covers the transfer size. */
  liquidityOk: boolean;
  /** Available liquidity in USDG for this route. */
  liquidityUsdg: number;
  /**
   * What leaves the sender for this route. Equals the transfer amount in
   * deduct mode; in coverFees mode it is the target plus the rail fee.
   */
  senderDebitUsdg?: number;
}

/** Where a quoted number came from — honesty labels for judges and auditors. */
export interface SourceTag {
  /** e.g. "chain:http://rpc…", "reference-rate", "venue-model", "offline". */
  source: string;
  /** When the value was read/computed (ms since epoch). */
  asOf?: number;
}

/** Provenance for every input that shaped the quote. */
export interface QuoteEvidence {
  /** Gas price used for per-route gas cost. gwei = 0 when offline. */
  gas: SourceTag & { gwei: number };
  /**
   * USDG→KES conversion rate applied (corridor rate).
   * `usdgToNgn` is present ONLY on the naira exit — the USDG-hub off-ramp
   * leg, modelled for the demo and labelled as such, like every other number.
   */
  fx: SourceTag & { usdgToKes: number; usdgToNgn?: number };
  /** Pre-funded venue liquidity numbers. */
  liquidity: SourceTag;
}

/**
 * Where the money lands: M-PESA (phone), an on-chain wallet, a Naira bank
 * account, or prepaid airtime credit (USDG-hub spokes — additive, mock-backed
 * rails).
 */
export type PayoutMode = "phone" | "wallet" | "naira" | "airtime";

/** Ranked quote returned to the agent / API client. */
export interface Quote {
  corridor: Corridor;
  /** What the sender is debited: the amount itself, or the grossed-up
   *  amount when `coverFees` is set. */
  amountInUsdg: number;
  /** The recipient amount that was requested (coverFees only). */
  requestedUsdg?: number;
  /** True when the fee rides on top instead of coming out of the principal. */
  coverFees?: boolean;
  /** Best route first. */
  routes: RouteOption[];
  /** Which exit leg the routes are priced for. */
  payout: PayoutMode;
  /** Provenance: which numbers were read from the chain vs modelled. */
  evidence: QuoteEvidence;
}

/** Result of the fraud scorer. */
export interface RiskResult {
  verdict: RiskVerdict;
  /** 0 (safe) – 100 (definitely bad). */
  riskScore: number;
  /** Human-readable explanations for the verdict. */
  reasons: string[];
  /** Present when the decision used real chain reads — the audit trail. */
  evidence?: ChainEvidence;
  /**
   * Where the verdict's signals came from:
   *  - "chain"          real JSON-RPC reads (wallet recipients)
   *  - "phone-signals"  SIM age / velocity / blocklist (phone recipients —
   *                    there is no chain for an MSISDN, and we never fake one)
   *  - "client-supplied" caller claims, unverified (no RPC configured)
   */
  evidenceSource?: "chain" | "phone-signals" | "client-supplied";
}

/** Who gets the money — an MSISDN (M-PESA), an 0x wallet (on-chain), or a Naira NUBAN. */
export type RecipientKind = "phone" | "wallet" | "naira" | "airtime";

/** Inputs to the fraud scorer. */
export interface RiskInput {
  /** Recipient / payout address (or hashed M-PESA identity). */
  address: string;
  amountUsdg: number;
  /** phone = M-PESA payout path, wallet = on-chain (drives which rules apply). */
  recipientType?: RecipientKind;
  /** Age of the address in days (from an indexer when available). */
  addressAgeDays?: number;
  /** Prior transactions seen from this address (overridden by evidence). */
  priorTxCount?: number;
  /** Transfers from this sender to this address in the last 24h. */
  velocity24h?: number;
  /** Whether the address appears on a known-bad list. */
  knownBad?: boolean;
  /** Phone recipients: days the SIM/MSISDN has existed (telecom KYC data). */
  phoneAgeDays?: number;
  /** Phone recipients: M-PESA fraud / stolen-SIM blocklist hit. */
  phoneKnownBad?: boolean;
  /** Real chain reads — when present, overrides claimed signals. */
  evidence?: ChainEvidence;
}
