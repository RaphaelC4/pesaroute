/**
 * Fraud / scam scorer — decides PASS, REVIEW or BLOCK before payout.
 *
 * Deliberately rule-based: deterministic, explainable on stage, and trivially
 * auditable by judges. An ML model can rank signals later; the verdict API
 * stays the same.
 *
 * Signals can be client-supplied, but when real ChainEvidence is attached
 * (from engine/src/chain.ts) the on-chain numbers override claimed ones —
 * read the chain, never trust the caller.
 */
import type { ChainEvidence } from "./chain.ts";
import type { RiskInput, RiskResult } from "./types.ts";

interface Rule {
  id: string;
  description: string;
  /** Points added to the risk score when triggered. */
  weight: number;
  /** If true, trigger → immediate BLOCK regardless of score. */
  hardBlock?: boolean;
  /** Extra reason text appended on trigger. */
  reason: string;
  test: (i: RiskInput) => boolean;
}

const RULES: Rule[] = [
  {
    id: "known_bad_list",
    description: "Address appears on a known-bad / sanctioned list",
    weight: 100,
    hardBlock: true,
    reason: "Address is on the known-bad list",
    test: (i) => i.knownBad === true,
  },
  {
    id: "phone_known_bad",
    description: "Phone number appears on the M-PESA fraud / stolen-SIM list",
    weight: 100,
    hardBlock: true,
    reason: "Phone number is on the M-PESA fraud blocklist",
    test: (i) =>
      (i.recipientType === "phone" || i.recipientType === "airtime") &&
      i.phoneKnownBad === true,
  },
  {
    id: "high_value_new_address",
    description: "Fresh address receiving a large amount",
    weight: 45,
    reason: "New address receiving a high-value transfer",
    test: (i) =>
      // undefined = no exit claimed (direct engine callers) → chain rules
      // eligible, exactly like a wallet; phone/airtime/naira never match
      (i.recipientType === undefined || i.recipientType === "wallet") &&
      i.addressAgeDays !== undefined &&
      i.addressAgeDays < 7 &&
      i.amountUsdg > 1_000,
  },
  {
    id: "high_value_new_phone",
    description: "Brand-new SIM receiving a large amount",
    weight: 45,
    reason: "Brand-new SIM receiving a high-value transfer",
    test: (i) =>
      (i.recipientType === "phone" || i.recipientType === "airtime") &&
      i.phoneAgeDays !== undefined &&
      i.phoneAgeDays < 7 &&
      i.amountUsdg > 1_000,
  },
  {
    id: "no_history",
    description: "Address has never been seen before",
    weight: 20,
    reason: "No transaction history for this address",
    test: (i) =>
      (i.recipientType === undefined || i.recipientType === "wallet") &&
      i.priorTxCount === 0 &&
      i.addressAgeDays !== undefined &&
      i.addressAgeDays < 30,
  },
  {
    id: "velocity",
    description: "Too many transfers to this address in 24h",
    weight: 35,
    reason: "Unusual velocity: multiple transfers in the last 24h",
    test: (i) => i.velocity24h >= 5,
  },
  {
    id: "structuring",
    description: "Amount just under a reporting threshold (classic structuring)",
    weight: 30,
    reason: "Amount sits just under the $10k reporting threshold",
    test: (i) => i.amountUsdg >= 9_000 && i.amountUsdg < 10_000,
  },
  {
    id: "micro_probe",
    description: "Tiny first transfer to a fresh recipient (probe pattern)",
    weight: 15,
    reason: "Probe-sized transfer to an unproven recipient",
    test: (i) => i.amountUsdg < 5 && i.priorTxCount === 0,
  },
  {
    id: "empty_wallet_big_money",
    description: "Address with zero on-chain history AND zero balance receiving real money",
    weight: 25,
    reason: "Empty wallet (nonce 0, zero balance) receiving a high-value transfer",
    test: (i) =>
      i.evidence !== undefined &&
      i.evidence.txCount === 0 &&
      BigInt(i.evidence.balanceWei) === 0n &&
      i.amountUsdg >= 100,
  },
  {
    id: "not_an_eoa",
    description: "Payout target is a contract, not a wallet",
    weight: 30,
    reason: "Recipient is a contract address, not an externally-owned wallet",
    test: (i) => i.evidence?.isContract === true,
  },
];

const BLOCK_SCORE = 70;
const REVIEW_SCORE = 30;

/**
 * Score a transfer. Verdict:
 *  - BLOCK   : hard-block rule hit OR score ≥ 70
 *  - REVIEW  : score 30–69 (human/agent review before payout)
 *  - PASS    : score < 30
 *
 * When `input.evidence` (real chain reads) is present it overrides any
 * claimed `priorTxCount` — the chain is the source of truth.
 */
export function assessRisk(input: RiskInput): RiskResult {
  // Only wallets ever carry chain evidence — an MSISDN (cash or airtime)
  // and a NUBAN have no chain, and we never dress up client claims as reads.
  // Phone rules apply to both phone exits (M-PESA cash and airtime credit).
  // An omitted recipientType means nobody claimed otherwise (direct engine
  // callers) — evidence stays eligible, same as before the hub spokes.
  const ev =
    input.recipientType === undefined || input.recipientType === "wallet"
      ? input.evidence
      : undefined;
  const effective: RiskInput = ev
    ? { ...input, priorTxCount: ev.txCount }
    : input;

  const reasons: string[] = [];
  let score = 0;
  let hardBlocked = false;

  for (const rule of RULES) {
    if (rule.test(effective)) {
      score += rule.weight;
      reasons.push(rule.reason);
      if (rule.hardBlock) hardBlocked = true;
    }
  }

  score = Math.min(100, score);

  const verdict = hardBlocked || score >= BLOCK_SCORE ? "BLOCK" : score >= REVIEW_SCORE ? "REVIEW" : "PASS";

  if (reasons.length === 0) {
    reasons.push("No risk signals triggered");
  }

  return {
    verdict,
    riskScore: score,
    reasons,
    evidenceSource: ev
      ? "chain"
      : input.recipientType === "phone" || input.recipientType === "airtime"
        ? "phone-signals"
        : "client-supplied",
    ...(ev ? { evidence: ev } : {}),
  };
}

/** Rules exposed for the API / docs (helps judges see what's under the hood). */
export function listRules(): Array<Pick<Rule, "id" | "description" | "weight">> {
  return RULES.map(({ id, description, weight }) => ({ id, description, weight }));
}
