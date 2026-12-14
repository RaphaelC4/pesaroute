# PesaRoute 🌍

> **Autonomous cross-border payments for Africa.**
> Sender pays Naira → recipient gets Shilling in their M-PESA wallet — routed by an agent that finds the cheapest, safest path, settled in USDG on Robinhood Chain + Arbitrum, payable by other apps via x402. The USDG pivot runs both ways: fiat in (₦ bank / M-PESA STK), any exit out (M-PESA · naira bank · airtime · wallet) — including the reverse KES→NGN corridor.

**Track:** Arbitrum Open House São Paulo: Online Buildathon (Feb 8–28, 2027)
**Prize target:** Overall Prize + Promising Products Track + milestone grants

---

## 🏁 Judges start here

| Do this | You'll see | Time |
|---|---|---|
| `npm test` | **525 tests green** — routing, fraud scoring, recipients, x402 payment verification, M-PESA/NGN/VTpass-airtime payouts, fiat pay-in, both corridors, escrow funding + agent-signed settlement, receipts, restart-survival, contracts | 1 min |
| `npm run dev:api` → `http://localhost:3000` | **product UI** — chat console (quote → assess → execute) + fund selector (x402 / ₦ bank / M-PESA STK) + receipt tape with payout timeline | — |
| `http://localhost:3000/deck` | **pitch deck** — 8 slides (hook, problem, agent, architecture, USDG×Arbitrum, proof, market, ask); Ctrl+P exports a PDF | 5 min |
| `cd api && node --test src/breakit.test.ts` | **24 attacks, 24 defended** — payment forgery, replay, evidence lying, wrong-country phones, blocklisted SIMs, tampering, chain death | 30 s |
| `cd agent && node src/index.ts` | agent quotes → risk-checks (chain reads for wallets, SIM signals for phones) → prepares → *"user signs once"* | 10 s |
| `npm run dev:api`, then `curl localhost:3000/v1/transfers` | **x402**: 402 quote → pay 0.05 USDG on-chain → retry with tx hash → 202 with on-chain proof | 30 s |
| Read [docs/BREAK_IT.md](docs/BREAK_IT.md) | every attack we tried, the defence that stops it, and our honest limitations | 3 min |
| Read [docs/JUDGING.md](docs/JUDGING.md) | rubric mapping + prize/milestone mechanics | 2 min |
| Read [docs/MAINNET.md](docs/MAINNET.md) | the real-money run: Arbitrum One deploy + one $20 transfer, ~$1 of spend | 5 min |

No `npm install` — zero runtime dependencies. Node ≥ 24 (native TS + built-in SQLite) + Foundry.

## The problem

Sending $200 from Lagos to Nairobi currently costs ~10% in fees and takes 2–3 days.
Correspondent banking rails are slow, opaque, and priced for institutions — not for a
sister receiving shilling for rent.

## The product

| | |
|---|---|
| **Input** | **USDG** (x402, 5¢ per call) *or* fiat pay-in: **₦ NGN** bank transfer (Paystack checkout) *or* **M-PESA STK in KES** — the agent converts to USDG internally, fee embedded |
| **Recipient** | **Phone number** (M-PESA) *or* **naira account** `ng:0123456789:033` *or* **airtime SIM** `air:+234…` / `air:+254…` *or* **wallet address** (0x) — Opay-style |
| **Output** | KES → M-PESA · NGN → bank (NairaLine) · airtime top-up (KES for +254, **NGN for +234**) · USDG → wallet |
| **Corridors** | **NG→KE** (phase 1) + **KE→NG reverse** (`corridor=KES_NGN` — same pipeline, direction is config) |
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
   phone: M-PESA (KES)   bank: NGN (NairaLine)
   airtime: KES/NGN      wallet: on-chain USDG
```

**Other apps plug in too (x402, machine-payable):**

```
GET  /v1/agent/plan   free: the agent's 3-tool trace (thought + observation + data)
GET  /v1/quote        free: ranked routes, gas/FX provenance, ?coverFees=1
POST /v1/assess       free: fraud verdict, fail-closed for wallets

POST /v1/transfers   recipient = "+2547…" | "ng:0123…" | "air:+234…" | "0x…"
→ 402 { payTo, asset: "USDG", amount: 50000 }        ← exact x402 terms (0.05 USDG)
→ client pays on-chain, retries with X-Payment-Signature: <tx hash>
→ server verifies the receipt on-chain (Transfer log, right token,
  right treasury, ≥ price, status 0x1, single-use)      ← real verification
→ 202 { transfer_id, status, recipientType, receipt: { hash } }
```

## What's real vs modelled (nothing implied)

| Piece | Status | Evidence |
|---|---|---|
| Escrow + anchor contracts | **Real** — deployed & exercised on anvil, 32 Foundry tests | `forge test` |
| Chain reads (risk evidence) | **Real** JSON-RPC: nonce, balance, code — overrides client claims | `engine/src/chain.ts` |
| Phone recipients (Opay-style) | **Real** validation — E.164 normalisation, corridor dial-code check; SIM age/velocity/blocklist signals, never fake chain reads | `engine/src/recipients.ts` |
| x402 payment verification | **Real** — tx receipt + Transfer log proof, single-use, fail-closed | `api/src/payments.ts` |
| Quote gas evidence | **Real** `eth_gasPrice` when `QUOTE_RPC` set — labelled offline otherwise | `Quote.evidence` |
| Receipt integrity | **Real** — canonical JSON → SHA-256 → anchored on-chain, re-verifiable | `MemoAnchor` |
| Transfer state | **Real SQLite** (`node:sqlite`, still zero npm deps) — transfers, level-B approvals and consumed x402 nonces survive a restart; replay stays dead across one | `api/src/store.ts` |
| FX rate, venue liquidity | **Modelled** — labelled `reference-rate` / `venue-model` in every quote | honesty by design |
| M-PESA disbursement | **Live-sandbox verified** — OAuth issues, B2C accepted (ResponseCode 0), ResultURL callbacks arrive and flip state fail-closed; **first live `ResultCode 0` payout landed Dec 10** (M-PESA tx `ULA030GWHY`) | `api/src/mpesa.ts` · [docs/TESTNET.md](docs/TESTNET.md) |
| Fiat pay-in (₦ bank transfer / M-PESA STK) | **Real collection logic** — `AWAITING_FUNDS`, x402 skipped, fee embedded, exact-amount confirmation funds (signed `x-paystack-signature` webhook **or** `POST /v1/transfers/:id/payin-check` poll — no public callback URL needed) or STK `ResultCode 0`; amount mismatch never funds; unconfigured rail refuses 503. NGN runs on **real Paystack checkout** (test keys — works pre-go-live; the dedicated virtual account stays gated until go-live), live STK awaits the portal passkey | `api/src/payin.ts` · `api/src/paystack-payin.test.ts` |
| Naira off-ramp | **Mock rail, real lifecycle** — accepted → callback → PAID/FAILED, fail-closed, replays idempotent; swap `NAIRALINE_*` creds for live | `api/src/naira.ts` |
| Nigerian airtime (MTN/Glo/Airtel/9mobile) | **Real rail** — VTpass `POST /pay` is synchronous: `delivered` → PAID, `pending` → requery until confirmed, any refusal → fail + refund, never marked paid on submission. The sender's USDG **principal + 5¢ toll** is collected in one x402 transfer (a real top-up is never a gift). **Sandbox proven end-to-end** (₦50 direct, ₦1,678 through the product flow, plus `/requery`); one live ₦500 top-up to follow | `api/src/vtpass.ts` · [docs/AIRTIME.md](docs/AIRTIME.md) |
| Kenyan airtime (KES) | **Mock rail, real lifecycle** — AirtimeLine accepted → callback → PAID/FAILED; swap `AIRTIMELINE_*` for live | `api/src/airtime.ts` |
| Reverse corridor (KES→NGN) | **Real** — corridor validated before any payment, own FX legs + recipient matrix (no plain phones either side), full KES-in → NGN-out e2e | `api/src/reverse-rail.test.ts` |

## Why this wins

Judging criteria → our answer:

- **Smart contract quality** — `RemittanceEscrow` (quote → settle/refund, OZ guards, NatSpec) + `MemoAnchor` (tamper-evident receipts); 32 tests incl. fuzz
- **Product-market fit** — $50B+ remittance market into sub-Saharan Africa
  ([World Bank data](https://data.worldbank.org/indicator/BX.TRF.PWKR.CD.DT?locations=ZG)),
  7–10% fee pain — average cost to SSA was **8.46%** in Q3 2025
  ([World Bank Remittance Prices Worldwide](https://remittanceprices.worldbank.org/));
  send to a **phone number or wallet** (how people actually receive money); API-first so any app can build on us
- **Innovation & creativity** — autonomous agent + x402 machine-payable API + cheapest-route selection + on-chain decision receipts
- **Real problem solving** — NG→KE corridor families actually use, priced for real people, fraud-scored before payout
- **Corridor-agnostic, proven** — NG→KE *and* KE→NG run the same pipeline; corridor #2 is a config value, not a rewrite
- **USDG integration** ✅ USDG is the settlement asset *and* the API payment currency (6-decimal correct)
- **Both reserved slots** ✅ Robinhood Chain (primary settlement) *and* Arbitrum (liquidity leg)

**Autonomy stance:** level-B — *"Autonomous decisioning, human authorisation."* The agent
decides route and risk; a human signs off a REVIEW. The wallet exit's operator key
lives server-side, never in the browser: it releases escrow to the operator, then
the principal to the recipient, and both txs are verified before PAID. Fail-closed:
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
  corridor parameter is data, not code — proven, not claimed: the reverse
  KES→NGN corridor shipped as config + tests on the same pipeline.
- **"Sandbox today — then what?"** Same code path in production: live Daraja,
  production RPCs in `PAY_RPC`/`RISK_RPC`, the payout operator key in an HSM
  (today it is a server-side `SETTLE_PRIVATE_KEY` — the browser never sees it).
  USDG settlement and anchoring are chain-agnostic — already proven on two testnets.

## Proof

- **525 tests**: 100 engine + 393 API + 32 contracts — `npm test`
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
└── docs/          BUILD_PLAN · JUDGING · TESTNET · MAINNET · AIRTIME · BREAK_IT · DEMO
```

## Quick start

```bash
npm test                # 525 tests — engine + api + contracts
cd agent && node src/index.ts        # agent demo (scripted, no key needed)
npm run dev:stack       # API on :3000 + every mock rail .env points at
                        # → open http://localhost:3000 (the UI)
```

`npm run dev:api` still works if you only need the API. `npm run dev:stack`
additionally starts the mock rails behind any `*_BASE_URL` that points at
loopback (NairaLine 3155, AirtimeLine 3156, pay-in 3157, Daraja 3125), so a
payout leg cannot fail with `network failure: fetch failed` because a mock was
not running. External URLs (the Safaricom sandbox) are left alone.

Real LLM: set `OPENAI_API_KEY`. Real chain reads: set `RISK_RPC` / `QUOTE_RPC` /
`PAY_RPC` (see `.env.example`) — with them set, dead RPCs refuse (503 fail-closed)
instead of guessing. Real Nigerian airtime: set `VTPASS_API_KEY` /
`VTPASS_SECRET_KEY` (sandbox by default; `VTPASS_BASE_URL=https://vtpass.com/api`
for live) — see [docs/AIRTIME.md](docs/AIRTIME.md).

**No funded wallet?** Leave `PAY_RPC` empty: the 402 then offers a **demo nonce**
(a header, no chain payment — the card says so). With `PAY_RPC` set the 0.05 USDG
fee is verified on-chain, which is the real x402 proof. The fee is the product's
toll per API call, not a percentage: 0.025% on a $200 send, 5% on a $1 one — and
$1 is below the rail's ~$1.01 break-even in deduct mode — the ~$0.95 fixed
cost comes out of the principal, so the router refuses it. Tick **I cover the
fee** in the Send form (API: `?coverFees=1` on `/v1/quote` and
`/v1/agent/plan`) and the fee rides on top: a $1 send costs the sender ~$2.00
and the recipient still gets $1 worth. The tape prints `you send` next to
`rail fee on top`, so nobody has to guess.

**Seeing the agent:** `GET /v1/agent/plan` runs the same three tools the CLI
agent uses (`get_quote → assess_risk → execute`) and returns each step's
thought, observation and data. The Send page renders that trace as the
**AGENT PLAN** card before it calls `/v1/transfers`.

## Status

✅ **Testnets:** `RemittanceEscrow` + `MemoAnchor` deployed on Robinhood testnet
(46630) *and* Arbitrum Sepolia (421614). The API now signs the wallet exit
itself: sender `approve` → `createQuote` → `POST /escrow` → agent `settle` +
recipient payout, all three txs verified `0x1` on Robinhood testnet
(transfer `1a5c5df2`, quote `0x33325743…`): [docs/TESTNET.md](docs/TESTNET.md).
✅ Contracts, engine, agent, API, all four exits (M-PESA · naira bank ·
airtime KES/NGN · wallet), fiat pay-in (₦ Paystack bank transfer +
M-PESA STK), reverse corridor KES→NGN, x402 verification, receipts/anchoring, break-it
suite, **product UI** (chat console + fund selector + receipt tape at `GET /`),
**pitch deck** (8 slides at `GET /deck`, print-to-PDF),
**durable state** (SQLite — restart-proof transfers + replay protection) —
**525 tests green**.
✅ **Daraja live sandbox:** OAuth ✓ · B2C accepted ✓ · ResultURL callbacks ✓ ·
**first live `ResultCode 0` payout → `PAID` (M-PESA `ULA030GWHY`, Dec 10
2026)** — the 8006 lock was a stale SecurityCredential, fixed self-service
([docs/TESTNET.md](docs/TESTNET.md)). ⏳ KES STK pay-in still needs
`DARAJA_STK_PASSKEY` from the portal (fails closed 503 until then).
⏭ Next: demo film + rehearsal on request
([docs/DEMO.md](docs/DEMO.md)), then GitHub push.
See [docs/BUILD_PLAN.md](docs/BUILD_PLAN.md) for the week-by-week plan.
