# Build Plan — 3 Weeks (Feb 8 → Feb 28, 2027)

**North star:** one ugly demo that works in week 1, one that looks like a product in week 2,
one that wins in week 3. *Never cut the demo. Cut features.*

---

## Week 1 — "It works end-to-end, ugly"

**Goal:** `node demo.js` prints a full NG→KE route and settles on testnet.

| Day | Task | Done when |
|-----|------|-----------|
| 1 | Faucets (Robinhood Chain, Arbitrum Sepolia), repo scaffold, **Daraja sandbox application submitted**, chain RPCs verified | testnet funds in wallet |
| 2–3 | Contracts: `quote` + `settle`, 10+ tests, deploy to **both** testnets | `forge test` green, verified on explorer |
| 4–5 | Routing engine: mock liquidity, ranked quotes, unit tests | router returns ranked routes with reasons |
| 6–7 | Glue script: quote → settle → event emitted. **Demo v0 passes** | end-to-end script succeeds on testnet |

> ✅ **Local equivalent done (Dec 9):** `script/LocalDemo.s.sol` runs the full
> quote→settle round trip on anvil — sender 800 / escrow 0 / operator 200.

**⚠️ Day 1 external dependency:** M-PESA Daraja sandbox access — apply immediately.
If not approved by Day 5 → mock the payout with a clean UI and note "sandbox integration ready."

## Week 2 — "It looks like a product"

**Goal:** say *"send $200 to Nairobi"* → agent quotes → flags risk → settles → receipt.

| Day | Task | Done when |
|-----|------|-----------|
| 8–9 | Fraud scorer rules + two demo cases (block / pass) | scorer flags bad address, passes clean one |
| 10–11 | Agent: 3 tools wired to real engine, conversation loop | natural-language request produces a settlement |
| 12–13 | UI: one page — chat left, transfer receipt right. Clean, not fancy | demo flows through browser |
| 14 | x402 endpoint live, test script pays USDG | `POST /v1/transfers` → 402 → pay → 200 |

## Week 3 — "It wins"

**Goal:** polished, rehearsed, submitted **4 days early**.

| Day | Task | Done when |
|-----|------|-----------|
| 15–16 | Demo rehearsal — record it, time it, break it, fix it | 60s demo passes 10/10 runs |
| 17–18 | Contract polish: NatSpec, edge-case tests, ReentrancyGuard, self-audit | judges' "quality" box ticked |
| 19 | Pitch deck (8 slides) + README architecture diagram | ✅ deck shipped (`GET /deck`, 450 tests) — rehearsal still owed |
| 20 | **Submit early.** Keep improving until Feb 28 | submission confirmed |

---

## Product vision — USDG hub (the full picture)

The agreed north star: **USDG is the pivot asset.** Value comes in as USDG on
Arbitrum + Robinhood Chain and off-ramps to wherever the recipient actually is —
Naira, Shilling, airtime, or straight on-chain USDG. One product, corridor-
agnostic, rail-agnostic. Phase 1 proves the hub on the NG→KE corridor; the rest
is spokes.

| Flow | Status |
|---|---|
| USDG in (x402) → Shilling out (M-PESA) | ✅ built (phase 1) |
| USDG in (x402) → USDG wallet out (on-chain) | ✅ built (phase 1) |
| USDG in → **Naira** out (NGN off-ramp) | ✅ built (spoke #1 — mock rail, `ng:` recipient) |
| USDG in → **airtime top-up** out | ✅ built (spoke #2 — mock rail, `air:` recipient — KES for `+254`, **NGN for `+234`**) |
| **Pay with NGN / KES / USDG** (modelled in-leg) | ✅ built — selector at the payment card, USDG settles under the hood, x402 fee stays USDG |
| **Fiat pay-in: ₦ NGN bank / M-PESA STK KES → USDG pivot → out** | ✅ built (spoke #3 — **real collection**: `payIn`, `AWAITING_FUNDS`, x402 skipped, fee embedded in the conversion; only the rail's confirmation with the exact credit opens payout — NGN on **real Paystack checkout** (test keys, ungated; signed webhook or `/payin-check` poll), KES STK live-verify pending) |
| **Shilling in → Naira out** (reverse corridor) | ✅ built (spoke #5 — `corridor=KES_NGN`: KES STK pay-in + NairaLine NGN payout, USDG pivots in the middle; plain phones refused by construction on both sides) |

**NGN leads the presentation:** naira is the home currency — the rate card
shows `1 USDG = 1,650 NGN` first (KES secondary), every quote's evidence
carries `usdgToNgn`, and quotes/receipts lead with NGN amounts.

## Phase 2 — the new spokes (spokes #1 and #2 done)

1. **Naira off-ramp (USDG → NGN).** ✅ shipped: engine exit, NairaLine
   adapter + mock rail, `ng:` recipient, quote leg, exit badge, callback →
   PAID. Behind the same `POST /v1/transfers/:id/payout`, same lifecycle.
2. **Airtime top-up exit.** ✅ shipped: `air:` recipient (prefix, inner SIM
   validated — `+254` tops up in KES, `+234` tops up in NGN, **currency
   follows the SIM**), AirtimeLine adapter + mock rail, currency-aware quote
   leg, SIM risk rules, callback → PAID. PMF story: the recipient keeps more
   (float 0.03 vs 0.05). NGN airtime is the "send airtime home" headline.
3. **Pay-with selector (NGN / KES / USDG).** ✅ shipped: at the x402 payment
   card the payer picks the funding currency; the server records the modelled
   conversion (reference rate, `modelled: true`) on the transfer **and inside
   the signed receipt** — USDG settles under the hood, the x402 fee stays
   USDG, honest labels everywhere. Real on-ramps land post-submit.
4. **Fiat pay-in (real in-leg).** ✅ shipped: sender pays ₦ NGN into a virtual
   account or approves a M-PESA STK push in KES → transfer parks in
   `AWAITING_FUNDS` (x402 skipped, `API_PRICE_USDG` fee embedded in the
   conversion) → the rail's callback with the **exact** amount opens the
   normal payout machinery (`nextStatus` QUEUED or REVIEW). Amount mismatch
   never funds, replays are idempotent, unconfigured rails fail closed 503.
5. **Reverse corridor: KES → NGN.** ✅ shipped — same pipeline flipped: the sender
   pays Shilling (M-PESA STK pay-in), the recipient gets Naira (NairaLine
   off-ramp), USDG pivots in the middle either way. `corridor=KES_NGN` flows
   through quote/assess/create with its own FX (the sender's KES leg at 129.4,
   the recipient's NGN from the home rate) and its own recipient matrix — no
   plain phones on either side: the reverse exits are exactly `ng:` (bank),
   `air:+234` (NGN airtime) and wallets, refused by construction. Unknown
   corridors 400 before any maths. This is what makes the deck's "corridor #2,
   architecture is corridor-agnostic" line *true* instead of a claim.

**Why phase 1 stays NG→KE only:** one locked Safaricom credential has cost us 7
days — doubling integration surface against the *same* rail risks the Feb 28 demo.
"Never cut the demo. Cut features." Every phase-2 spoke shares the hard part
(the rails, the escrow, the lifecycle) and only adds an adapter.

## Risks (ordered)

1. 🔴 **Daraja / M-PESA sandbox access** → apply Day 1
2. 🟡 **Scope creep in week 2** → cut features, never cut the demo
3. 🟢 **Robinhood Chain tooling unfamiliarity** → budget half a day for RPC/indexer quirks

## Scope lock — what we are NOT building (for now)

- ❌ Ghana / GHS corridor — *pitch deck only: "corridor #2, architecture is corridor-agnostic"*
- ❌ Fully autonomous key-holding agent — agent proposes, **human signs**
- ❌ KYC/compliance product — mention in deck, don't build
- ❌ Multi-language UI — English is fine

*(Reverse KES→NGN shipped as spoke #5 — no longer deferred.)*

## The 60-second stage demo

1. "Send $200 to my sister in Nairobi" *(type or speak)*
2. Agent calls `get_quote` → shows 2 ranked routes, picks cheapest
3. Agent calls `assess_risk` → PASS badge (then show a BLOCK case for drama)
4. Agent calls `execute` → user signs **once**
5. Tx settles on Robinhood Chain → M-PESA receipt lands
6. Punchline: *"and any app can do this with one API call — x402."*
