/**
 * The agent's complete tool surface — exactly 3 tools, nothing more.
 *
 * The intelligence lives in the engine (routing + risk); the agent just
 * decides *when* to call what. Keep this list short — it's the demo story.
 */
import { getQuotes, bestRoute } from "../../engine/src/router.ts";
import { assessRisk } from "../../engine/src/risk.ts";
import type { Corridor, RiskInput } from "../../engine/src/types.ts";

export interface ToolResult {
  tool: string;
  ok: boolean;
  data: unknown;
}

/** Tool 1 — ranked routes for a corridor. */
export function getQuote(corridor: Corridor, amountUsdg: number): ToolResult {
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

/** Tool 2 — fraud/scam verdict before any payout. */
export function assess(input: RiskInput): ToolResult {
  const result = assessRisk(input);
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
  corridor: Corridor;
  amountUsdg: number;
  recipient: string;
  /** Optional override — otherwise cheapest route is used. */
  routeId?: string;
}

/**
 * Tool 3 — prepare the transfer for settlement.
 *
 * Level-B autonomy: the agent *prepares* everything, the human signs once.
 * No key ever lives in the agent process.
 */
export function execute(input: ExecuteInput): ToolResult {
  const quote = getQuotes(input.corridor, input.amountUsdg);
  const route = input.routeId
    ? quote.routes.find((r) => r.id === input.routeId)
    : quote.routes[0];

  if (!route) {
    return { tool: "execute", ok: false, data: { error: `Route ${input.routeId} not available` } };
  }

  const risk = assessRisk({
    address: input.recipient,
    amountUsdg: input.amountUsdg,
    addressAgeDays: 0, // real values come from the indexer at call time
    priorTxCount: 0,
    velocity24h: 0,
  });

  if (risk.verdict === "BLOCK") {
    return {
      tool: "execute",
      ok: false,
      data: { blocked: true, risk, message: "Transfer blocked by fraud scorer" },
    };
  }

  return {
    tool: "execute",
    ok: true,
    data: {
      status: "AWAITING_SIGNATURE", // level-B: human signs once, agent never holds keys
      route: route,
      recipient: input.recipient,
      amountInUsdg: input.amountUsdg,
      payoutMinor: route.amountOutMinor,
      chain: "robinhood-testnet",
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
    description: "Prepare the transfer. Returns a payload for the user to sign once.",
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
