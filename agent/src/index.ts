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
    console.log('💬 User: "Send $200 to my sister in Nairobi — she\'s on +254712345678"\n');

    console.log("🤖 Agent calls get_quote(NGN_KES, 200):");
    const quote = getQuote("NGN_KES", 200, "phone");
    const rec = (quote.data as any).recommendation;
    console.log(`   → picks ${rec.routeId}: ${rec.why}`);
    console.log(`   → recipient gets ${(quote.data as any).routes[0].amountOutMinor} KES\n`);

    console.log("🤖 Agent calls assess_risk(+254712345678):");
    const risk = await assess({
      address: "+254712345678",
      amountUsdg: 200,
      phoneAgeDays: 800,
      velocity24h: 0,
    });
    console.log(`   → ${(risk.data as any).verdict} (${(risk.data as any).riskScore}) — ${(risk.data as any).action}`);
    console.log(`   → evidence: ${(risk.data as any).evidenceSource} (no chain reads for an MSISDN)\n`);

    console.log("🤖 Agent calls execute(recipient: phone):");
    const exec = await execute({
      corridor: "NGN_KES",
      amountUsdg: 200,
      recipient: "+254712345678",
      phoneAgeDays: 800,
    });
    const d = exec.data as any;
    console.log(`   → status: ${d.status ?? "REFUSED"}`);
    console.log(`   → recipient: ${d.recipient} (${d.recipientType}) → ${d.payout}`);
    console.log(`   → ${d.next ?? d.message}\n`);

    console.log("💥 Drama: attacker tries a blocklisted SIM:");
    const blocked = await execute({
      corridor: "NGN_KES",
      amountUsdg: 200,
      recipient: "+254700000001",
      phoneKnownBad: true,
    });
    const b = blocked.data as any;
    console.log(`   → REFUSED: ${b.message ?? b.reason}\n`);

    console.log("✍️  User signs once. Demo complete. 🎉\n");
  })();
}

// ── Real LLM loop (optional) ──────────────────────────────────────

const TOOLS: Record<string, (args: any) => ReturnType<typeof getQuote> | Promise<ReturnType<typeof getQuote>>> = {
  get_quote: (a) => getQuote(a.corridor, a.amountUsdg, a.payout ?? "phone", a.recipient),
  assess_risk: (a) => assess(a),
  execute: (a) => execute(a),
};

async function runWithLLM(apiKey: string) {
  const messages: any[] = [
    {
      role: "system",
      content:
        "You are the PesaRoute agent. Use tools to quote, risk-assess and prepare a transfer. " +
        "Recipients are phone numbers (+254…, M-PESA payout), wallet addresses (0x…, on-chain payout), " +
        "naira accounts (ng:NUBAN:bankcode, USDG→NGN off-ramp), " +
        "or airtime top-ups (air:+254… in KES, air:+234… in NGN — the currency follows the SIM). " +
        "You never hold keys — always end with AWAITING_SIGNATURE for the user to sign.",
    },
    { role: "user", content: "Send $200 to my sister in Nairobi — she's on +254712345678" },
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
