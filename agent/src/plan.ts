/**
 * One run of the PesaRoute agent, as a structured trace.
 *
 * This is the SAME tool loop the CLI agent runs (`agent/src/index.ts`):
 * get_quote → assess_risk → execute. The CLI prints it to a terminal; the
 * API returns it as JSON so the browser can show every decision instead of
 * only its end result.
 *
 * Mode is honest:
 *   - deterministic: the policy below, no network, no key (default)
 *   - llm: the CLI loop drives the same tools with a model when
 *     OPENAI_API_KEY is set. `/v1/agent/plan` does not call paids models,
 *     so it reports `mode: "deterministic"` and says so.
 *
 * The agent never signs. `execute` stops at AWAITING_SIGNATURE.
 */
import { getQuote, assess, execute } from "./tools.ts";
import type { Quote, RiskResult } from "../../engine/src/types.ts";

export type PlanStepStatus = "done" | "refused" | "skipped";

export interface PlanStep {
  n: number;
  /** Tool the agent called (or would have called). */
  tool: "get_quote" | "assess_risk" | "execute";
  /** One-line label for the UI. */
  title: string;
  /** Why the agent takes this step. */
  thought: string;
  status: PlanStepStatus;
  /** What came back — always derived from the actual tool result. */
  observation: string;
  data?: unknown;
}

export interface AgentPlan {
  /** What the agent was asked to do. */
  goal: string;
  /** true when the loop reached a signable transfer. */
  ok: boolean;
  mode: "deterministic" | "llm";
  brain: {
    llm: boolean;
    model: string;
    note: string;
  };
  steps: PlanStep[];
  quote?: Quote & { recommendation?: { routeId: string; why: string } };
  risk?: RiskResult;
  transfer?: unknown;
  refused?: { tool: string; message: string; hint?: string };
}

export interface PlanInput {
  corridor: "NGN_KES";
  /** Recipient amount when coverFees, otherwise the amount to send. */
  amountUsdg: number;
  recipient: string;
  payout?: "phone" | "wallet" | "naira" | "airtime";
  coverFees?: boolean;
  phoneAgeDays?: number;
  velocity24h?: number;
  knownBad?: boolean;
  phoneKnownBad?: boolean;
  addressAgeDays?: number;
  priorTxCount?: number;
}

const TITLES = {
  get_quote: "Price every rail",
  assess_risk: "Screen the recipient",
  execute: "Prepare the signature",
} as const;

const THOUGHTS = {
  get_quote:
    "Cheapest viable route wins on all-in cost, not on a label — price every rail before asking anyone for money.",
  assess_risk:
    "Money must not move on an unverified recipient. A failed check stops the transfer (fail closed), it never guesses.",
  execute:
    "Prepare the signable transfer. The agent never holds keys — the human signs exactly once.",
} as const;

function money(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function quoteObservation(q: Quote): string {
  const best = q.routes[0];
  const alts = q.routes.slice(1);
  const gaps = alts
    .map((r) => `+${money(Number((r.totalCostUsdg - best.totalCostUsdg).toFixed(4)))}`)
    .join(", ");
  return (
    `Priced ${q.routes.length} route(s) · chose ${best.label} at ${money(best.totalCostUsdg)} USDG, ` +
    `~${best.etaSeconds}s` +
    (gaps ? ` · runner-up gaps ${gaps} USDG` : "") +
    (q.coverFees
      ? ` · recipient gets ${money(q.requestedUsdg ?? 0)} USDG worth, you send ${money(q.amountInUsdg)} USDG (fee on top)`
      : "")
  );
}

/**
 * Run the agent's three tools in order and return the trace.
 * Never throws for a refused transfer — refusals are steps, not crashes.
 */
export async function runAgentPlan(input: PlanInput): Promise<AgentPlan> {
  const payout = input.payout ?? "phone";
  const coverFees = input.coverFees === true;
  const llm = Boolean(process.env.OPENAI_API_KEY);
  const steps: PlanStep[] = [];
  const plan: AgentPlan = {
    goal:
      `Send ${money(input.amountUsdg)} USDG to ${input.recipient} via ${payout}` +
      (coverFees ? " with the recipient receiving the full amount (fees on top)" : ""),
    ok: false,
    mode: "deterministic",
    brain: {
      llm,
      model: process.env.LLM_MODEL ?? "gpt-4o-mini",
      note: llm
        ? "deterministic policy for this HTTP call; the CLI agent runs the same tools under the model"
        : "deterministic policy — same 3 tools; set OPENAI_API_KEY for model-driven reasoning in the CLI",
    },
    steps,
  };

  // 1 ── get_quote
  const quoteRes = getQuote(input.corridor, input.amountUsdg, payout, input.recipient, coverFees);
  if (!quoteRes.ok) {
    const d = quoteRes.data as { error?: string };
    const message = d.error ?? "quote failed";
    steps.push({
      n: 1,
      tool: "get_quote",
      title: TITLES.get_quote,
      thought: THOUGHTS.get_quote,
      status: "refused",
      observation: `No route can cover this: ${message}`,
      data: quoteRes.data,
    });
    steps.push(skipped(2, "assess_risk", "the transfer has no viable route to screen"));
    steps.push(skipped(3, "execute", "nothing is signable without a viable route"));
    plan.refused = { tool: "get_quote", message };
    return plan;
  }

  const quote = quoteRes.data as Quote & { recommendation?: { routeId: string; why: string } };
  plan.quote = quote;
  steps.push({
    n: 1,
    tool: "get_quote",
    title: TITLES.get_quote,
    thought: THOUGHTS.get_quote,
    status: "done",
    observation: quoteObservation(quote),
    data: quote,
  });

  // The amount that actually leaves the sender (grossed up in coverFees mode).
  const chargeUsdg = quote.amountInUsdg;

  // 2 ── assess_risk
  const riskRes = await assess({
    address: input.recipient,
    amountUsdg: chargeUsdg,
    ...(input.phoneAgeDays !== undefined ? { phoneAgeDays: input.phoneAgeDays } : {}),
    ...(input.velocity24h !== undefined ? { velocity24h: input.velocity24h } : {}),
    ...(input.knownBad !== undefined ? { knownBad: input.knownBad } : {}),
    ...(input.phoneKnownBad !== undefined ? { phoneKnownBad: input.phoneKnownBad } : {}),
    ...(input.addressAgeDays !== undefined ? { addressAgeDays: input.addressAgeDays } : {}),
    ...(input.priorTxCount !== undefined ? { priorTxCount: input.priorTxCount } : {}),
  });
  if (!riskRes.ok) {
    const d = riskRes.data as { reason?: string; hint?: string };
    const message = d.reason ?? d.hint ?? "risk check did not complete";
    steps.push({
      n: 2,
      tool: "assess_risk",
      title: TITLES.assess_risk,
      thought: THOUGHTS.assess_risk,
      status: "refused",
      observation: `Refused (fail closed): ${message}`,
      data: riskRes.data,
    });
    steps.push(skipped(3, "execute", "risk verification did not complete"));
    plan.refused = { tool: "assess_risk", message };
    return plan;
  }

  const risk = riskRes.data as RiskResult & { action?: string };
  plan.risk = risk;
  steps.push({
    n: 2,
    tool: "assess_risk",
    title: TITLES.assess_risk,
    thought: THOUGHTS.assess_risk,
    status: risk.verdict === "BLOCK" ? "refused" : "done",
    observation:
      `${risk.verdict} · ${risk.riskScore}/100 · ${risk.evidenceSource} · ` +
      `${risk.reasons.join("; ")}` +
      (risk.action ? ` · ${risk.action}` : ""),
    data: risk,
  });

  // 3 ── execute (prepare only; never signs)
  const execRes = await execute({
    corridor: input.corridor,
    amountUsdg: input.amountUsdg,
    recipient: input.recipient,
    coverFees,
    // The human sees the REVIEW verdict in step 2 and signs once — the
    // plan must still produce the signable payload instead of dead-ending.
    allowReview: true,
    ...(input.phoneAgeDays !== undefined ? { phoneAgeDays: input.phoneAgeDays } : {}),
    ...(input.velocity24h !== undefined ? { velocity24h: input.velocity24h } : {}),
    ...(input.knownBad !== undefined ? { knownBad: input.knownBad } : {}),
    ...(input.phoneKnownBad !== undefined ? { phoneKnownBad: input.phoneKnownBad } : {}),
    ...(input.addressAgeDays !== undefined ? { addressAgeDays: input.addressAgeDays } : {}),
    ...(input.priorTxCount !== undefined ? { priorTxCount: input.priorTxCount } : {}),
  });
  if (!execRes.ok) {
    const d = execRes.data as { message?: string; reason?: string; error?: string };
    const message = d.message ?? d.reason ?? d.error ?? "transfer not prepared";
    steps.push({
      n: 3,
      tool: "execute",
      title: TITLES.execute,
      thought: THOUGHTS.execute,
      status: "refused",
      observation: message,
      data: execRes.data,
    });
    plan.refused = { tool: "execute", message };
    return plan;
  }

  const transfer = execRes.data as {
    status?: string;
    payout?: string;
    payoutMinor?: number;
    payoutCurrency?: string;
    next?: string;
  };
  plan.transfer = transfer;
  plan.ok = true;
  steps.push({
    n: 3,
    tool: "execute",
    title: TITLES.execute,
    thought: THOUGHTS.execute,
    status: "done",
    observation:
      `${transfer.status ?? "PREPARED"} · ${transfer.payout ?? payout} · ` +
      `${transfer.payoutMinor ?? "?"} ${transfer.payoutCurrency ?? ""} to ${input.recipient}` +
      (transfer.next ? ` · next: ${transfer.next}` : ""),
    data: transfer,
  });

  return plan;
}

function skipped(n: number, tool: PlanStep["tool"], why: string): PlanStep {
  return {
    n,
    tool,
    title: TITLES[tool],
    thought: THOUGHTS[tool],
    status: "skipped",
    observation: `Skipped — ${why}.`,
  };
}
