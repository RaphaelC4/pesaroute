/**
 * PesaRoute agent — level-B autonomy.
 *
 * With OPENAI_API_KEY set: runs a real LLM tool-calling loop.
 * Without: runs the scripted demo (works offline, zero downloads).
 *
 * Level-B means: the agent quotes, routes and risk-scores — the *human*
 * signs once. The agent never holds private keys.
 *
 * Run: npm run start -w @pesaroute/agent
 */
import { getQuote, assess, execute, TOOL_SCHEMAS } from "./tools.ts";

// ── Scripted demo (offline) ───────────────────────────────────────

function runDemo() {
  void (async () => {
    console.log("\n═══ PesaRoute agent — demo mode (no API key) ═══\n");
    console.log('💬 User: "Send $200 to my sister in Nairobi"\n');

    console.log("🤖 Agent calls get_quote(NGN_KES, 200):");
    const quote = getQuote("NGN_KES", 200);
    const rec = (quote.data as any).recommendation;
    console.log(`   → picks ${rec.routeId}: ${rec.why}`);
    console.log(`   → recipient gets ${(quote.data as any).routes[0].amountOutMinor} KES\n`);

    console.log("🤖 Agent calls assess_risk(recipient):");
    const risk = await assess({
      address: "0xSister...wallet",
      amountUsdg: 200,
      addressAgeDays: 800,
      priorTxCount: 42,
      velocity24h: 0,
    });
    console.log(`   → ${(risk.data as any).verdict} (${(risk.data as any).riskScore}) — ${(risk.data as any).action}`);
    console.log(`   → evidence: ${(risk.data as any).evidenceSource}\n`);

    console.log("🤖 Agent calls execute(...):");
    const exec = await execute({ corridor: "NGN_KES", amountUsdg: 200, recipient: "0xSister...wallet" });
    console.log(`   → status: ${(exec.data as any).status ?? "REFUSED"}`);
    console.log(`   → ${(exec.data as any).next ?? (exec.data as any).message}\n`);

    console.log("✍️  User signs once. Demo complete. 🎉\n");
  })();
}

// ── Real LLM loop (optional) ──────────────────────────────────────

const TOOLS: Record<string, (args: any) => ReturnType<typeof getQuote> | Promise<ReturnType<typeof getQuote>>> = {
  get_quote: (a) => getQuote(a.corridor, a.amountUsdg),
  assess_risk: (a) => assess(a),
  execute: (a) => execute(a),
};

async function runWithLLM(apiKey: string) {
  const messages: any[] = [
    {
      role: "system",
      content:
        "You are the PesaRoute agent. Use tools to quote, risk-assess and prepare a transfer. " +
        "You never hold keys — always end with AWAITING_SIGNATURE for the user to sign.",
    },
    { role: "user", content: "Send $200 to my sister in Nairobi" },
  ];

  for (let turn = 0; turn < 6; turn++) {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: process.env.LLM_MODEL ?? "gpt-4o-mini",
        messages,
        tools: TOOL_SCHEMAS.map((t) => ({ type: "function", function: t })),
      }),
    });
    if (!res.ok) throw new Error(`LLM API ${res.status}: ${await res.text()}`);

    const data: any = await res.json();
    const msg = data.choices[0].message;
    messages.push(msg);

    if (!msg.tool_calls?.length) {
      console.log("\n🤖", msg.content);
      return;
    }

    for (const call of msg.tool_calls) {
      const fn = call.function.name;
      const args = JSON.parse(call.function.arguments || "{}");
      console.log(`🤖 ${fn}(${JSON.stringify(args)})`);

      const handler = TOOLS[fn];
      const result = handler ? await handler(args) : { tool: fn, ok: false, data: "unknown tool" };

      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
}

// ── Entry ─────────────────────────────────────────────────────────

const key = process.env.OPENAI_API_KEY;
if (key) {
  runWithLLM(key).catch((e) => {
    console.error(e);
    process.exit(1);
  });
} else {
  runDemo();
}
