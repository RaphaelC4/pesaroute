/**
 * The agent's complete tool surface — exactly 3 tools, nothing more.
 *
 * The intelligence lives in the engine (routing + risk); the agent just
 * decides *when* to call what. Keep this list short — it's the demo story.
 *
 * Safety: every path into `execute` runs through the fail-closed guard —
 * if chain evidence cannot be gathered, the transfer is REFUSED, not queued.
 * The agent prepares; the human signs (level-B autonomy).
 */
import { getQuotes } from "../../engine/src/router.ts";
import { assessRisk } from "../../engine/src/risk.ts";
import { failClosed, assertProceed } from "../../engine/src/guard.ts";
import { createRpc, gatherEvidence } from "../../engine/src/chain.ts";
import type { RiskInput, RiskResult } from "../../engine/src/types.ts";

export interface ToolResult {
  tool: string;
  ok: boolean;
  data: unknown;
}

/** Tool 1 — ranked routes for a corridor. */
export function getQuote(corridor: "NGN_KES", amountUsdg: number): ToolResult {
  try {
    const quote = getQuotes(corridor, amountUsdg);
    const best = quote.routes[0];
    return {
      tool: "get_quote",
      ok: true,
      data: {
        ...quote,
        recommendation: {
          routeId: best.id,
          why: `Cheapest viable route: ${best.totalCostUsdg} USDG fee, ~${best.etaSeconds}s`,
        },
      },
    };
  } catch (err) {
    return { tool: "get_quote", ok: false, data: { error: (err as Error).message } };
  }
}

/**
 * Attach real chain evidence when EVIDENCE_RPC is configured.
 * Returns null when verification could not complete (caller must fail closed).
 */
async function withEvidence(input: RiskInput): Promise<RiskInput | null> {
  const rpcUrl = process.env.EVIDENCE_RPC;
  if (!rpcUrl) return input; // no RPC configured — client-supplied signals, flagged below

  const guard = await failClosed("chain evidence", () =>
    gatherEvidence(createRpc(rpcUrl), input.address),
  );
  if (!guard.ok || !guard.value) return null;
  return { ...input, evidence: guard.value };
}

/** Tool 2 — fraud/scam verdict before any payout. */
export async function assess(input: RiskInput): Promise<ToolResult> {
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
      evidenceSource: withEv.evidence ? "chain" : "client-supplied",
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
  recipient: string;
  /** Optional override — otherwise cheapest route is used. */
  routeId?: string;
}

/**
 * Tool 3 — prepare the transfer for settlement.
 *
 * Level-B autonomy: the agent *prepares* everything, the human signs once.
 * No key ever lives in the agent process, and the transfer is refused
 * unless risk verification SUCCEEDED (fail closed).
 */
export async function execute(input: ExecuteInput): Promise<ToolResult> {
  // 1. Risk must be *verified* — a failed check means no transfer
  const riskRes = await assess({
    address: input.recipient,
    amountUsdg: input.amountUsdg,
  });
  if (!riskRes.ok) {
    return {
      tool: "execute",
      ok: false,
      data: {
        failClosed: true,
        reason: (riskRes.data as { reason: string }).reason,
        message: "Refusing to prepare transfer: risk verification did not complete",
      },
    };
  }

  const risk = (riskRes.data as { evidence?: unknown } & RiskResult);
  const proceed = assertProceed(risk.verdict);
  if (!proceed.ok) {
    return {
      tool: "execute",
      ok: false,
      data: {
        refused: true,
        risk,
        message: proceed.reason,
      },
    };
  }

  // 2. Route it
  const quote = getQuotes(input.corridor, input.amountUsdg);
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
      recipient: input.recipient,
      amountInUsdg: input.amountUsdg,
      payoutMinor: route.amountOutMinor,
      chain: "robinhood-testnet",
      risk: { verdict: risk.verdict, riskScore: risk.riskScore, evidenceSource: risk.evidence ? "chain" : "client-supplied" },
      next: "user signs createQuote() → payout operator settles → M-PESA disbursement",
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
      },
      required: ["corridor", "amountUsdg"],
    },
  },
  {
    name: "assess_risk",
    description: "Score a payout address for fraud before transferring.",
    parameters: {
      type: "object",
      properties: {
        address: { type: "string" },
        amountUsdg: { type: "number" },
        addressAgeDays: { type: "number" },
        priorTxCount: { type: "number" },
        velocity24h: { type: "number" },
        knownBad: { type: "boolean" },
      },
      required: ["address", "amountUsdg"],
    },
  },
  {
    name: "execute",
    description: "Prepare the transfer. Returns a payload for the user to sign once. Refuses if risk verification fails.",
    parameters: {
      type: "object",
      properties: {
        corridor: { type: "string", enum: ["NGN_KES"] },
        amountUsdg: { type: "number" },
        recipient: { type: "string" },
        routeId: { type: "string" },
      },
      required: ["corridor", "amountUsdg", "recipient"],
    },
  },
] as const;
