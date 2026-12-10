# PesaRoute 🌍

> **Autonomous cross-border payments for Africa.**
> Sender pays Naira → recipient gets Shilling in their M-PESA wallet — routed by an agent that finds the cheapest, safest path, settled in USDG on Robinhood Chain + Arbitrum, payable by other apps via x402.

**Track:** Arbitrum Open House São Paulo: Online Buildathon (Feb 8–28, 2027)
**Prize target:** Overall Prize + Promising Products Track + milestone grants

---

## 🏁 Judges start here

| Do this | You'll see | Time |
|---|---|---|
| `npm test` | **201 tests green** — routing, fraud scoring, recipients, x402 payment verification, M-PESA payout, receipts, restart-survival, contracts | 1 min |
| `npm run dev:api` → `http://localhost:3000` | **product UI** — chat console (quote → assess → execute) + receipt tape with payout timeline | — |
| `cd api && node --test src/breakit.test.ts` | **24 attacks, 24 defended** — payment forgery, replay, evidence lying, wrong-country phones, blocklisted SIMs, tampering, chain death | 30 s |
| `cd agent && node src/index.ts` | agent quotes → risk-checks (chain reads for wallets, SIM signals for phones) → prepares → *"user signs once"* | 10 s |
| `npm run dev:api`, then `curl localhost:3000/v1/transfers` | **x402**: 402 quote → pay 0.5 USDG on-chain → retry with tx hash → 202 with on-chain proof | 30 s |
| Read [docs/BREAK_IT.md](docs/BREAK_IT.md) | every attack we tried, the defence that stops it, and our honest limitations | 3 min |
| Read [docs/JUDGING.md](docs/JUDGING.md) | rubric mapping + prize/milestone mechanics | 2 min |

No `npm install` — zero runtime dependencies. Node ≥ 24 (native TS + built-in SQLite) + Foundry.

## The problem

Sending $200 from Lagos to Nairobi currently costs ~10% in fees and takes 2–3 days.
Correspondent banking rails are slow, opaque, and priced for institutions — not for a
sister receiving shilling for rent.

## The product

| | |
|---|---|
| **Input** | Naira (NGN) |
| **Recipient** | **Phone number** (M-PESA) *or* **wallet address** (on-chain) — Opay-style |
| **Output** | Kenyan Shilling (KES) → M-PESA, or USDG to a 0x wallet |
| **Settlement** | USDG stablecoin (6 decimals) |
| **Chains** | Robinhood Chain (primary) + Arbitrum (liquidity leg) |
| **Speed** | ~40s — pre-funded liquidity pools mean no waiting on fiat ramps |
| **Interface** | Conversational agent + public REST API with **x402** machine-payable payments |

## How it works

```
  "Send $200 to my sister in Nairobi — she's on +254712345678"
              │
              ▼
   ┌─────────────────────┐
   │  Agent (LLM loop)   │  3 tools: get_quote / assess_risk / execute
   └─────────┬───────────┘   level-B autonomy: agent prepares, human signs
             ▼
   ┌─────────────────────┐     ┌──────────────────────────────┐
   │  Routing engine     │────▶│  Fraud scorer                │
   │  cheapest safe path │     │  PASS / REVIEW / BLOCK       │
   │  real gas evidence  │     │  wallet → real chain reads   │
   └─────────┬───────────┘     │  phone  → SIM/velocity signals│
             ▼                 └──────────────────────────────┘
   ┌─────────────────────┐
   │  RemittanceEscrow   │  USDG settle on Robinhood Chain ↔ Arbitrum
   │  + MemoAnchor       │  receipt hash anchored on-chain
   └─────────┬───────────┘
             ▼
   phone: M-PESA payout (KES)      wallet: on-chain USDG
```

**Other apps plug in too (x402, machine-payable):**

```
POST /v1/transfers   recipient = "+2547…" (M-PESA) or "0x…" (wallet)
→ 402 { payTo, asset: "USDG", amount: 500000 }        ← exact x402 terms
→ client pays on-chain, retries with X-Payment-Signature: <tx hash>
→ server verifies the receipt on-chain (Transfer log, right token,
  right treasury, ≥ price, status 0x1, single-use)      ← real verification
→ 202 { transfer_id, status, recipientType, receipt: { hash } }
```

## What's real vs modelled (nothing implied)

| Piece | Status | Evidence |
|---|---|---|
| Escrow + anchor contracts | **Real** — deployed & exercised on anvil, 21 Foundry tests | `forge test` |
| Chain reads (risk evidence) | **Real** JSON-RPC: nonce, balance, code — overrides client claims | `engine/src/chain.ts` |
| Phone recipients (Opay-style) | **Real** validation — E.164 normalisation, corridor dial-code check; SIM age/velocity/blocklist signals, never fake chain reads | `engine/src/recipients.ts` |
| x402 payment verification | **Real** — tx receipt + Transfer log proof, single-use, fail-closed | `api/src/payments.ts` |
| Quote gas evidence | **Real** `eth_gasPrice` when `QUOTE_RPC` set — labelled offline otherwise | `Quote.evidence` |
| Receipt integrity | **Real** — canonical JSON → SHA-256 → anchored on-chain, re-verifiable | `MemoAnchor` |
| Transfer state | **Real SQLite** (`node:sqlite`, still zero npm deps) — transfers, level-B approvals and consumed x402 nonces survive a restart; replay stays dead across one | `api/src/store.ts` |
| FX rate, venue liquidity | **Modelled** — labelled `reference-rate` / `venue-model` in every quote | honesty by design |
| M-PESA disbursement | **Live-sandbox wired** — OAuth issues, B2C accepted (ResponseCode 0), ResultURL callbacks arrive and flip state fail-closed; first `ResultCode 0` payout pending the shared sandbox initiator's lock clearing | `api/src/mpesa.ts` · [docs/TESTNET.md](docs/TESTNET.md) |

## Why this wins

Judging criteria → our answer:

- **Smart contract quality** — `RemittanceEscrow` (quote → settle/refund, OZ guards, NatSpec) + `MemoAnchor` (tamper-evident receipts); 21 tests incl. fuzz
- **Product-market fit** — $50B+ African remittance market, 7–10% fee pain; send to a **phone number or wallet** (how people actually receive money); API-first so any app can build on us
- **Innovation & creativity** — autonomous agent + x402 machine-payable API + cheapest-route selection + on-chain decision receipts
- **Real problem solving** — NG→KE corridor families actually use, priced for real people, fraud-scored before payout
- **USDG integration** ✅ USDG is the settlement asset *and* the API payment currency (6-decimal correct)
- **Both reserved slots** ✅ Robinhood Chain (primary settlement) *and* Arbitrum (liquidity leg)

**Autonomy stance:** level-B — *"Autonomous decisioning, human authorisation."* The agent
decides route and risk; the human signs once; no key ever lives in the agent. Fail-closed:
if we cannot verify, we do not send.

## Straight answers (what judges ask)

- **"How agentic is it?"** The stance above, precisely: the agent makes *bounded*
  decisions (route, price, risk verdict) that are unit-tested like any other code;
  money movement needs a human signature. We claim autonomous decisioning with
  human authorisation — not autonomous money movement.
- **"Where's KYC/compliance?"** PesaRoute is the payout rail, not the licence
  holder: KYC/AML sits with the regulated entity at each end (the M-PESA operator
  on exit, the funded liquidity provider on entry). What we ship is the
  transaction layer a licensee plugs compliance into — fraud scoring, limits,
  tamper-evident receipts, fail-closed payouts, full audit trail.
- **"Why NG→KE?"** One corridor done properly beats ten done nominally. It's a
  real priced corridor (diaspora, students, small business) whose recipient exit
  is already a phone number — so the hardest part (last-mile disbursement) is
  solved by the market and our engine owns price, risk and settlement. Every
  corridor parameter is data, not code: the next corridor is configuration.
- **"Sandbox today — then what?"** Same code path in production: live Daraja,
  production RPCs in `PAY_RPC`/`RISK_RPC`, the payout operator key in an HSM
  (the API already assumes the agent never holds keys). USDG settlement and
  anchoring are chain-agnostic — already proven on two testnets.

## Proof

- **201 tests**: 63 engine + 117 API + 21 contracts — `npm test`
- **Restart survival**: kill the API mid-flight, boot it on the same state file —
  transfers, level-B approvals and replay protection intact (`persistence.test.ts`)
- **Break-it matrix**: 24 end-to-end attacks against a live server + mock chain — [docs/BREAK_IT.md](docs/BREAK_IT.md)
- **Anchoring e2e**: API receipt → SHA-256 → `forge script AnchorMemos` → `cast call isAnchored` → `true`
- **Crash-proof**: hostile input can't kill the server (proven in the suite)

## Repo layout

```
pesaroute/
├── contracts/     Foundry — RemittanceEscrow, MemoAnchor, demo + anchor scripts
├── engine/        Routing (real gas evidence) + fraud scorer + fail-closed guard
├── agent/         LLM agent loop with 3 tools (real OpenAI when key set)
├── api/           REST + real x402 verification + receipts + break-it suite
├── web/           Product UI — one file, zero deps (chat + receipt tape)
└── docs/          BUILD_PLAN · JUDGING · TESTNET · BREAK_IT · DEMO
```

## Quick start

```bash
npm test                # 201 tests — engine + api + contracts
cd agent && node src/index.ts        # agent demo (scripted, no key needed)
npm run dev:api         # API on :3000 → open http://localhost:3000 (the UI)
```

Real LLM: set `OPENAI_API_KEY`. Real chain reads: set `RISK_RPC` / `QUOTE_RPC` /
`PAY_RPC` (see `.env.example`) — with them set, dead RPCs refuse (503 fail-closed)
instead of guessing.

## Status

✅ **Testnets:** `RemittanceEscrow` + `MemoAnchor` deployed on Robinhood testnet
(46630) *and* Arbitrum Sepolia (421614) — full tUSDG round-trip (approve →
createQuote → settle) **passed on both chains**: [docs/TESTNET.md](docs/TESTNET.md).
✅ Contracts, engine, agent, API, phone-or-wallet recipients, x402 verification,
receipts/anchoring, break-it suite, **product UI** (chat console + receipt tape
at `GET /`), **durable state** (SQLite — restart-proof transfers + replay
protection) — **201 tests green**.
⏳ **Daraja live sandbox:** OAuth, B2C acceptance and ResultURL callbacks all
verified against the real sandbox (fail-closed `PAYOUT_FAILED` recorded with the
real result) — waiting out the shared sandbox initiator's credential lock for
the first `ResultCode 0` payout.
⏭ Next: demo film ([docs/DEMO.md](docs/DEMO.md)), then GitHub push.
See [docs/BUILD_PLAN.md](docs/BUILD_PLAN.md) for the week-by-week plan.
