/**
 * Engine demo — ranked routes + risk verdicts, straight from the CLI.
 * Run: npm run start -w @pesaroute/engine
 */
import { getQuotes } from "./router.ts";
import { assessRisk, listRules } from "./risk.ts";

const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });

console.log("\n═══ PesaRoute engine demo ═══\n");

// ── 1. Quotes for the NG→KE corridor ──────────────────────────────
const amount = 200;
console.log(`Quote: ${amount} USDG  Lagos → Nairobi (NGN_KES)\n`);

const quote = getQuotes("NGN_KES", amount);
quote.routes.forEach((r, i) => {
  const marker = i === 0 ? "★ CHEAPEST" : "";
  console.log(
    `  ${i + 1}. ${r.label}\n` +
      `     ${fmt(r.totalCostUsdg)} USDG fee  ·  recipient gets ${fmt(r.amountOutMinor)} KES  ·  ~${r.etaSeconds}s  ${marker}`,
  );
});

// ── 2. Risk verdicts ──────────────────────────────────────────────
console.log("\n── Risk assessment ──\n");

const cases = [
  {
    name: "Clean transfer (sister's usual wallet)",
    input: {
      address: "0xAbC...1234",
      amountUsdg: 200,
      addressAgeDays: 800,
      priorTxCount: 42,
      velocity24h: 0,
    },
  },
  {
    name: "Fresh address, big money",
    input: {
      address: "0xNew...9999",
      amountUsdg: 5_000,
      addressAgeDays: 2,
      priorTxCount: 0,
      velocity24h: 1,
    },
  },
  {
    name: "Known-bad address (the drama beat)",
    input: {
      address: "0xBad...dead",
      amountUsdg: 50,
      addressAgeDays: 900,
      priorTxCount: 300,
      velocity24h: 0,
      knownBad: true,
    },
  },
];

for (const c of cases) {
  const r = assessRisk(c.input);
  const icon = r.verdict === "PASS" ? "✅" : r.verdict === "REVIEW" ? "⚠️" : "🚫";
  console.log(`  ${icon} ${r.verdict} (${r.riskScore}) — ${c.name}`);
  for (const reason of r.reasons) console.log(`      · ${reason}`);
  console.log("");
}

// ── 3. Scoring rules (what judges inspect) ────────────────────────
console.log("── Scoring rules ──\n");
for (const rule of listRules()) {
  console.log(`  [${String(rule.weight).padStart(3)}] ${rule.id} — ${rule.description}`);
}
console.log("");
