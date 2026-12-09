# PesaRoute 🌍

> **Autonomous cross-border payments for Africa.**
> Sender pays Naira → recipient gets Shilling in their M-PESA wallet — routed by an agent that finds the cheapest, safest path, settled in USDG on Robinhood Chain + Arbitrum, payable by other apps via x402.

**Track:** Arbitrum Open House São Paulo: Online Buildathon (Feb 8–28, 2027)
**Prize target:** Overall Prize + Promising Products Track + milestone grants

---

## The problem

Sending $200 from Lagos to Nairobi currently costs ~10% in fees and takes 2–3 days.
Correspondent banking rails are slow, opaque, and priced for institutions — not for a
sister receiving shilling for rent.

## The product

| | |
|---|---|
| **Input** | Naira (NGN) |
| **Output** | Kenyan Shilling (KES) → M-PESA wallet |
| **Settlement** | USDG stablecoin |
| **Chains** | Robinhood Chain (primary) + Arbitrum (liquidity leg) |
| **Speed** | ~40s — pre-funded liquidity pools mean no waiting on fiat ramps |
| **Interface** | Conversational agent + public REST API with **x402** machine-payable payments |

## How it works

```
  "Send $200 to my sister in Nairobi"
              │
              ▼
   ┌─────────────────────┐
   │  Agent (LLM loop)   │  3 tools: get_quote / assess_risk / execute
   └─────────┬───────────┘
             ▼
   ┌─────────────────────┐     ┌──────────────────────┐
   │  Routing engine     │────▶│  Fraud scorer        │
   │  cheapest safe path │     │  PASS / REVIEW/BLOCK │
   └─────────┬───────────┘     └──────────────────────┘
             ▼
   ┌─────────────────────┐
   │  RemittanceEscrow   │  USDG settle on Robinhood Chain ↔ Arbitrum
   └─────────┬───────────┘
             ▼
      M-PESA payout (KES)
```

**Other apps plug in too:**

```
POST /v1/transfers
→ 402 Payment Required { price: "0.50 USDG" }   ← x402
→ client pays on-chain
→ 200 { transfer_id, status }
```

## Why this wins

Judging criteria → our answer:

- **Smart contract quality** — small, single-purpose escrow, NatSpec'd, OpenZeppelin guards, full test suite
- **Product-market fit** — $50B+ African remittance market, 7–10% fee pain, API-first so any app can build on us
- **Innovation & creativity** — autonomous agent + x402 machine-payable payments + smart route selection
- **Real problem solving** — a corridor families actually use, priced for real people
- **USDG integration** ✅ extra consideration
- **Both reserved slots** ✅ building on Robinhood Chain *and* Arbitrum

## Repo layout

```
pesaroute/
├── contracts/     Foundry — RemittanceEscrow (quote → settle)
├── engine/        Routing engine + fraud scorer (TypeScript)
├── agent/         LLM agent loop with 3 tools (TypeScript)
├── api/           REST API + x402 payment gate
└── docs/          Build plan & judging strategy
```

## Quick start (when built)

```bash
npm install
cd contracts && forge install && forge test
npm run dev:api
```

## Status

🚧 In build — see [docs/BUILD_PLAN.md](docs/BUILD_PLAN.md) for the week-by-week plan.
