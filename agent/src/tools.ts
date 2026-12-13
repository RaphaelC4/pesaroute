/**
 * The agent's complete tool surface — exactly 3 tools, nothing more.
 *
 * The intelligence lives in the engine (routing + risk); the agent just
 * decides *when* to call what. Keep this list short — it's the demo story.
 *
 * Safety: every path into `execute` runs through the fail-closed guard —
 * if chain evidence cannot be gathered for a WALLET recipient, the transfer
 * is REFUSED, not queued. Phone recipients never touch the chain (an MSISDN
 * has no chain — phone signals apply instead, and we never fake a read).
 * The agent prepares; the human signs (level-B autonomy).
 */
import { getQuotes } from "../../engine/src/router.ts";
import { assessRisk } from "../../engine/src/risk.ts";
import { failClosed, assertProceed } from "../../engine/src/guard.ts";
import { createRpc, gatherEvidence } from "../../engine/src/chain.ts";
import { detectRecipient, RECIPIENT_HINT } from "../../engine/src/recipients.ts";
import type { RiskInput, RiskResult } from "../../engine/src/types.ts";

export interface ToolResult {
  tool: string;
  ok: boolean;
  data: unknown;
}

/** Tool 1 — ranked routes for a corridor. */
export function getQuote(
  corridor: "NGN_KES",
  amountUsdg: number,
  payout: "phone" | "wallet" | "naira" | "airtime" = "phone",
  /** Optional recipient — airtime currency follows the SIM (air:+234 → NGN). */
  recipient?: string,
  /** true = amountUsdg is what the recipient gets; rail fee rides on top. */
  coverFees = false,
): ToolResult {
  try {
    let airtimeCurrency: "KES" | "NGN" | undefined;
    if (payout === "airtime" && recipient) {
      const rec = detectRecipient(recipient);
      if (rec?.type === "airtime") airtimeCurrency = rec.currency;
    }
    const quote = getQuotes(corridor, amountUsdg, { payout, coverFees, ...(airtimeCurrency ? { airtimeCurrency } : {}) });
    const best = quote.routes[0];
    return {
      tool: "get_quote",
      ok: true,
      data: {
        ...quote,
        recommendation: {
          routeId: best.id,
          why: `Cheapest viable route: ${best.totalCostUsdg} USDG fee, ~${best.etaSeconds}s, exits via ${
            payout === "phone"
              ? "M-PESA"
              : payout === "naira"
                ? "Naira bank payout"
                : payout === "airtime"
                  ? airtimeCurrency === "NGN"
                    ? "NGN airtime top-up"
                    : "Airtime top-up"
                  : "on-chain USDG"
          }`,
        },
      },
    };
  } catch (err) {
    return { tool: "get_quote", ok: false, data: { error: (err as Error).message } };
  }
}

/**
 * Resolve the recipient and attach real chain evidence for WALLETS when
 * EVIDENCE_RPC is configured. Phones, airtime targets and naira accounts
 * skip the chain entirely (no chain exists for an MSISDN or a NUBAN —
 * rules apply). Returns null when wallet verification could not complete
 * (caller must fail closed).
 */
async function withEvidence(input: RiskInput): Promise<RiskInput | null> {
  const rec = detectRecipient(input.address);
  if (!rec) {
    return null; // neither wallet, phone, naira, nor airtime → refuse (fail closed)
  }
  const base: RiskInput = {
    ...input,
    address: rec.type === "phone" ? rec.msisdn : rec.type === "wallet" ? rec.address : rec.raw,
    recipientType: rec.type,
  };

  // EVIDENCE_RPC is the agent's own knob; the API calls the same read
  // RISK_RPC (server-side name). Either one means "read the real chain".
  const rpcUrl = process.env.EVIDENCE_RPC || process.env.RISK_RPC;
  if (!rpcUrl || rec.type !== "wallet") return base; // chain reads exist only for wallets

  const guard = await failClosed("chain evidence", () =>
    gatherEvidence(createRpc(rpcUrl), rec.address),
  );
  if (!guard.ok || !guard.value) return null;
  return { ...base, evidence: guard.value };
}

/** Tool 2 — fraud/scam verdict before any payout. */
export async function assess(input: RiskInput): Promise<ToolResult> {
  if (!detectRecipient(input.address)) {
    return {
      tool: "assess_risk",
      ok: false,
      data: { invalidRecipient: true, hint: RECIPIENT_HINT },
    };
  }

  const withEv = await withEvidence(input);
  if (withEv === null) {
    return {
      tool: "assess_risk",
      ok: false,
      data: {
        failClosed: true,
        reason: "chain evidence unavailable — refusing to score (fail closed)",
      },
    };
  }

  const result = assessRisk(withEv);
  return {
    tool: "assess_risk",
    ok: true,
    data: {
      ...result,
      action:
        result.verdict === "BLOCK"
          ? "DO NOT payout — inform the sender"
          : result.verdict === "REVIEW"
            ? "Hold for manual review"
            : "Proceed to execute",
    },
  };
}

export interface ExecuteInput {
  corridor: "NGN_KES";
  amountUsdg: number;
  /** Wallet (0x…), phone (+254… / 07…), naira (ng:NUBAN:bankcode) or airtime (air:+254… / air:+234…) — Opay-style. */
  recipient: string;
  /** Optional override — otherwise cheapest route is used. */
  routeId?: string;
  /** true = amountUsdg is the recipient's amount; the rail fee is added on top. */
  coverFees?: boolean;
  /** true = a REVIEW verdict may still be prepared (a human will approve it). */
  allowReview?: boolean;
  /** Risk signals forwarded to the scorer (SIM age, velocity, blocklists…). */
  addressAgeDays?: number;
  priorTxCount?: number;
  velocity24h?: number;
  knownBad?: boolean;
  phoneAgeDays?: number;
  phoneKnownBad?: boolean;
}

/**
 * Tool 3 — prepare the transfer for settlement.
 *
 * Level-B autonomy: the agent *prepares* everything, the human signs once.
 * No key ever lives in the agent process, and the transfer is refused
 * unless risk verification SUCCEEDED (fail closed).
 */
export async function execute(input: ExecuteInput): Promise<ToolResult> {
  const rec = detectRecipient(input.recipient, input.corridor);
  if (!rec) {
    return { tool: "execute", ok: false, data: { invalidRecipient: true, hint: RECIPIENT_HINT } };
  }

  // 1. Risk must be *verified* — a failed check means no transfer
  const riskRes = await assess({
    address: rec.type === "phone" ? rec.msisdn : rec.type === "wallet" ? rec.address : rec.raw,
    amountUsdg: input.amountUsdg,
    ...(input.addressAgeDays !== undefined ? { addressAgeDays: input.addressAgeDays } : {}),
    ...(input.priorTxCount !== undefined ? { priorTxCount: input.priorTxCount } : {}),
    ...(input.velocity24h !== undefined ? { velocity24h: input.velocity24h } : {}),
    ...(input.knownBad !== undefined ? { knownBad: input.knownBad } : {}),
    ...(input.phoneAgeDays !== undefined ? { phoneAgeDays: input.phoneAgeDays } : {}),
    ...(input.phoneKnownBad !== undefined ? { phoneKnownBad: input.phoneKnownBad } : {}),
  });
  if (!riskRes.ok) {
    const d = riskRes.data as { reason?: string; hint?: string };
    return {
      tool: "execute",
      ok: false,
      data: {
        ...(d.hint ? { invalidRecipient: true, hint: d.hint } : { failClosed: true, reason: d.reason }),
        message: "Refusing to prepare transfer: risk verification did not complete",
      },
    };
  }

  const risk = riskRes.data as RiskResult;
  const proceed = assertProceed(risk.verdict, input.allowReview === true);
  if (!proceed.ok) {
    return {
      tool: "execute",
      ok: false,
      data: { refused: true, risk, message: proceed.reason },
    };
  }

  // 2. Route it — exit leg matches the recipient type (airtime currency
  //    follows the SIM: air:+234 prices in NGN, air:+254 in KES)
  let quote: ReturnType<typeof getQuotes>;
  try {
    quote = getQuotes(input.corridor, input.amountUsdg, {
      payout: rec.type,
      coverFees: input.coverFees === true,
      ...(rec.type === "airtime" ? { airtimeCurrency: rec.currency } : {}),
    });
  } catch (err) {
    // e.g. below break-even — a client error, reported, never crashed
    return { tool: "execute", ok: false, data: { error: (err as Error).message } };
  }
  const route = input.routeId ? quote.routes.find((r) => r.id === input.routeId) : quote.routes[0];
  if (!route) {
    return { tool: "execute", ok: false, data: { error: `Route ${input.routeId} not available` } };
  }

  // 3. Prepare the signable payload — human signs once, agent never holds keys
  return {
    tool: "execute",
    ok: true,
    data: {
      status: "AWAITING_SIGNATURE",
      route,
      recipient: rec.type === "phone" ? rec.msisdn : rec.type === "wallet" ? rec.address : rec.raw,
      recipientType: rec.type,
      payout:
        rec.type === "phone"
          ? "M-PESA (operator disburses to MSISDN)"
          : rec.type === "naira"
            ? "NGN bank payout (USDG-hub off-ramp)"
            : rec.type === "airtime"
              ? rec.currency === "NGN"
                ? "Airtime top-up (NGN) — USDG-hub spoke, air:+234"
                : "Airtime top-up (USDG-hub spoke)"
              : "on-chain USDG",
      amountInUsdg: quote.amountInUsdg,
      ...(quote.requestedUsdg !== undefined ? { requestedUsdg: quote.requestedUsdg } : {}),
      payoutMinor: route.amountOutMinor,
      payoutCurrency: rec.type === "airtime" ? rec.currency : rec.type === "naira" ? "NGN" : rec.type === "wallet" ? "USDG" : "KES",
      chain: process.env.PAY_NETWORK || "robinhood-testnet",
      risk: { verdict: risk.verdict, riskScore: risk.riskScore, evidenceSource: risk.evidenceSource },
      next:
        "user signs createQuote() → payout operator settles → " +
        (rec.type === "phone"
          ? "M-PESA disbursement"
          : rec.type === "naira"
            ? "NairaLine disbursement"
            : rec.type === "airtime"
              ? "AirtimeLine top-up"
              : "on-chain transfer"),
    },
  };
}

/** JSON schemas the LLM sees when choosing a tool. */
export const TOOL_SCHEMAS = [
  {
    name: "get_quote",
    description: "Get ranked routes (cheapest first) for a cross-border corridor.",
    parameters: {
      type: "object",
      properties: {
        corridor: { type: "string", enum: ["NGN_KES"] },
        amountUsdg: { type: "number", exclusiveMinimum: 0 },
        payout: { type: "string", enum: ["phone", "wallet", "naira", "airtime"], description: "phone = M-PESA exit (default), wallet = on-chain exit, naira = USDG→NGN off-ramp, airtime = USDG→prepaid top-up (currency follows the SIM)" },
        recipient: { type: "string", description: "optional — for airtime, the target SIM: air:+234… prices in NGN, air:+254… in KES" },
      },
      required: ["corridor", "amountUsdg"],
    },
  },
  {
    name: "assess_risk",
    description: "Score a recipient for fraud before transferring. Accepts a wallet (0x…), phone (+254…), naira account (ng:NUBAN:bankcode) or airtime target (air:+254… KES / air:+234… NGN). Phones and airtime use SIM/velocity signals, wallets use real chain reads, naira accounts use amount/velocity signals only (bank rails have no chain).",
    parameters: {
      type: "object",
      properties: {
        address: { type: "string", description: "wallet 0x… or phone +254…/07…" },
        amountUsdg: { type: "number" },
        addressAgeDays: { type: "number", description: "wallet: days since first seen" },
        priorTxCount: { type: "number" },
        velocity24h: { type: "number" },
        knownBad: { type: "boolean" },
        phoneAgeDays: { type: "number", description: "phone: SIM age in days" },
        phoneKnownBad: { type: "boolean", description: "phone: M-PESA fraud blocklist hit" },
      },
      required: ["address", "amountUsdg"],
    },
  },
  {
    name: "execute",
    description: "Prepare the transfer. Returns a payload for the user to sign once. Refuses if risk verification fails. Recipient can be a phone number, wallet address, naira account (ng:NUBAN:bankcode), or airtime top-up (air:+254… KES / air:+234… NGN).",
    parameters: {
      type: "object",
      properties: {
        corridor: { type: "string", enum: ["NGN_KES"] },
        amountUsdg: { type: "number" },
        recipient: { type: "string", description: "phone (+2547… / 07…), wallet (0x…), naira account (ng:0123456789:033), or airtime top-up (air:+254712345678 KES / air:+2348031234567 NGN)" },
        routeId: { type: "string" },
        phoneAgeDays: { type: "number" },
        phoneKnownBad: { type: "boolean" },
        addressAgeDays: { type: "number" },
        priorTxCount: { type: "number" },
        velocity24h: { type: "number" },
        knownBad: { type: "boolean" },
      },
      required: ["corridor", "amountUsdg", "recipient"],
    },
  },
] as const;
