/**
 * Shared types for the PesaRoute engine.
 */
import type { ChainEvidence } from "./chain.ts";

/** Supported corridors. NG→KE ships first; GHS is pitch-deck-only for now. */
export type Corridor = "NGN_KES" | "GHS_KES";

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
  /** What the recipient gets, in KES minor units (2 decimals). */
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
  /** USDG→KES conversion rate applied. */
  fx: SourceTag & { usdgToKes: number };
  /** Pre-funded venue liquidity numbers. */
  liquidity: SourceTag;
}

/** Ranked quote returned to the agent / API client. */
export interface Quote {
  corridor: Corridor;
  amountInUsdg: number;
  /** Best route first. */
  routes: RouteOption[];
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
}

/** Inputs to the fraud scorer. */
export interface RiskInput {
  /** Recipient / payout address (or hashed M-PESA identity). */
  address: string;
  amountUsdg: number;
  /** Age of the address in days (from an indexer when available). */
  addressAgeDays?: number;
  /** Prior transactions seen from this address (overridden by evidence). */
  priorTxCount?: number;
  /** Transfers from this sender to this address in the last 24h. */
  velocity24h?: number;
  /** Whether the address appears on a known-bad list. */
  knownBad?: boolean;
  /** Real chain reads — when present, overrides claimed signals. */
  evidence?: ChainEvidence;
}
