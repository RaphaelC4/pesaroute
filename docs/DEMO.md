# Demo film — run of show

Target: **90–120 seconds**, screen recording + voiceover. Every beat is a
real command — nothing staged. Record top-to-bottom in one pass, then trim.

Prep (before recording):

```bash
npm test                     # confirm 564 green
anvil --silent               # terminal 1 — local chain for receipt anchoring (Beat 5)
npm run dev:stack            # terminal 2 — API + UI on :3000 + every mock rail
                             # (NairaLine 3155, AirtimeLine 3156) so no payout
                             # can 503 with "network failure: fetch failed"
                             # then open http://localhost:3000 in a browser
                             # beat 3e: PAYIN_NGN_API_KEY + PAYIN_NGN_API_SECRET
                             # in .env (Paystack test keys — never on camera)
```

The UI has **one view**: the HTTP tool cards and the raw risk score are
always on, so every beat below works exactly as written — there is no
Simple/Demo toggle to remember.

Payment beats (3, 3c, 3d) settle on **Robinhood testnet** — with `PAY_RPC`
set the API re-reads each payment on-chain, so the UI only offers
**pay 0.05 USDG · from wallet** and refuses anything made up. Before
recording, connect the browser wallet to chain **46630** with a little ETH
for gas and enough USDG for a few 0.05 payments; you approve two popups on
camera, which is the point.

Beat 3e needs **no wallet** — the sender pays in naira through Paystack's
hosted checkout. It does need internet: the payment page is real.

Optional pre-roll: the 8-slide deck lives at `http://localhost:3000/deck`
(Ctrl+P → PDF if you want to hand judges a copy) — walk slides 1, 4 and 6
before you start the live demo, then close it and run the beats below.

> **Say the sandbox out loud, once, as a strength.** Every payout beat below is
> a *real integration* in sandbox mode: real OAuth, real request, real async
> callback, real state machine. The only thing missing is a licensed shortcode,
> which is a contract, not code. One line — "real Daraja API, sandbox
> credentials; production is a credential swap" — and never apologise for it.
> The after-the-win mainnet run is `docs/MAINNET.md` (Arbitrum One, ~$1).

---

## Beat 1 — The problem (10s)

Static: Lagos → Nairobi map, or just you on camera.
> "Twenty dollars from Lagos to Nairobi: 10% fees, three days. PesaRoute: forty seconds, one signature."

## Beat 2 — The agent decides (20s)

```bash
cd agent && node src/index.ts
```

Camera catches the loop:

- `get_quote` → cheapest route picked, recipient gets 25,711 KES via **M-PESA**
- `assess_risk(+254712345678)` → **phone signals** (SIM age, velocity, blocklist), PASS — no fake chain reads for an MSISDN
- `execute` → `AWAITING_SIGNATURE`
- 💥 drama: a blocklisted SIM comes back → **REFUSED**

> "Three tools, real evidence — chain reads for wallets, SIM signals for phones —
> and the money only moves when the human signs once. The LLM agent never holds
> a key: the wallet exit's operator key is server-side, and it only ever releases
> escrow to the operator, then to the recipient."

## Beat 3 — The x402 API (25s)

```bash
# 1. no payment → 402 with exact terms
curl -s localhost:3000/v1/transfers -H "Content-Type: application/json" \
  -d '{"amountUsdg":200,"recipient":"0x2222222222222222222222222222222222222222"}' | head -20

# 2. pay on-chain (Robinhood testnet), retry with the tx hash → 202 + receipt
curl -s localhost:3000/v1/transfers -H "Content-Type: application/json" \
  -H "X-Payment-Signature: <tx-hash-from-cast-send>" \
  -d '{"amountUsdg":200,"recipient":"0x2222222222222222222222222222222222222222","addressAgeDays":800}' | head -30

# 3. same API, Opay-style: pay to a PHONE number → M-PESA exit
#    (needs its own payment tx — hashes are single-use)
curl -s localhost:3000/v1/transfers -H "Content-Type: application/json" \
  -H "X-Payment-Signature: <second-tx-hash>" \
  -d '{"amountUsdg":200,"recipient":"0712345678","phoneAgeDays":800}' | head -30
# → recipientType: "phone", evidenceSource: "phone-signals", exit: M-PESA

# 4. wallet exit: the sender's wallet escrows the principal itself —
#    approve(escrow, 200 USDG), then createQuote(recipient, 200, KES-minor,
#    routeId, ttl). The API verifies that tx before recording the quote:
curl -s -X POST localhost:3000/v1/transfers/<wallet-transfer-id>/escrow \
  -H "Content-Type: application/json" -d '{"createQuoteTx":"0x<createQuote-tx>"}' | head -20
# → escrow.quoteId 0x…, status: QUEUED

# 5. the API signs settle() itself, pays the recipient, and verifies both:
curl -s -X POST localhost:3000/v1/transfers/<wallet-transfer-id>/settle \
  -H "Content-Type: application/json" -d '{}' | head -20
# → status: PAID, settlement.quoteId 0x…, payout.txHash 0x…
```

> "Other apps pay for this API in USDG — x402. The server doesn't trust the
> header: it reads the transaction receipt, checks the token, the treasury,
> the amount, and burns the hash so it can't be replayed."

## Beat 3b — the money lands (15s)

```bash
# phone transfer above → payout via Daraja B2C
# (dev setup: start the local Daraja mock + set DARAJA_* — docs/TESTNET.md § Daraja)
curl -s -X POST localhost:3000/v1/transfers/<transfer-id>/payout | head -20
# → status: PAYOUT_SUBMITTED, conversationId: AG-MOCK-1   (accepted ≠ paid)

# Daraja posts the real outcome to ResultURL — simulate it:
curl -s -X POST localhost:3000/api/daraja/callback \
  -H "Content-Type: application/json" \
  -d '{"Result":{"ResultCode":0,"ResultDesc":"ok","ConversationID":"AG-MOCK-1","TransactionID":"LK1234567"}}'
# → status: PAID

curl -s localhost:3000/v1/transfers/<transfer-id> | head -20   # PAID + M-PESA tx id
```

> "This is Safaricom's real Daraja API — real OAuth, a real B2C payment
> request, a real ResultURL callback — in sandbox because production needs a
> licensed shortcode. Accepted by M-PESA isn't paid: we wait for the callback
> that says so. No callback, no 'PAID'. The scorer's verdict, the payout
> state, the receipt: nothing gets marked done on a guess."

## Beat 3c — the console (15s)

Open `http://localhost:3000` — sidebar on the left (balance card with
today's rate, Add money / Send, Home · Send · Activity · Receipt, wallet +
theme toggle pinned at the bottom), the page area on the right. You land
on **Home**: greeting, four tiles, today's rate, recent activity. Click
**Send money**. Leave the pay-with pill on **USDG · x402** and fill the form
the way a user would:

- tab **Phone · M-PESA**, amount **1900**, recipient **+254720999999**,
  press **Continue**
- that is a registered sandbox MSISDN; the API knows its SIM is two days old,
  so risk lands on REVIEW without any scripted input (and it is 1,900, not
  2,000 — Daraja caps a single payout at ~250,000 KES)
- the **AGENT PLAN** card prints first: step 1 `get_quote` prices all 3 routes
  (with the rejected ones and their price gaps), step 2 `assess_risk` returns
  the verdict, step 3 `execute` prepares the signable transfer. Then one
  `POST /v1/transfers` tool card fires for the money call itself
- the x402 card asks for 0.05 USDG → **pay 0.05 USDG · from wallet** → `202`
- the tape (beside the form) prints: verdict REVIEW (45/100), route, payout timeline
- click **✓ human approve (level-B)** → **submit M-PESA payout** → the real
  Daraja ResultURL callback flips the tape to **PAID**, M-PESA tx id shows
  (**simulate ResultURL callback → PAID** sits there for the moment before
  the callback lands — accepted ≠ paid, it never marks itself done)
- wallet exit (sender's wallet — three popups, no hash pasting): amount **20**
  recipient **0x2222…** → pay the 0.05 USDG fee → `QUEUED` → press
  **fund escrow · $20.00 USDG** → approve USDG → createQuote → the agent
  signs settle() and pays the recipient → tape **PAID** with
  `recipient gets 19.02 USDG` (the ~$0.98 rail cost stays with the operator;
  no FX on the on-chain exit). The manual **Operator:** disclosure stays for
  a CLI-verified settle tx, not for the sender.
- small-send beat: leave amount **1** and tick **I cover the fee** → the agent
  quotes a 2.003 USDG debit, the recipient gets **129.39 KES**, and the tape
  prints `you send 2.003 · rail fee on top` next to `recipient keeps $1`.
- back on **Home**, the Recent activity row reads **Delivered** (plain
  language, live status) — click any row to reopen its receipt on the
  **Receipt** page

> "Same loop the API does, but you can watch every decision print as a
> receipt. One human signature in the middle — the agent prepares, a human
> authorises."

## Beat 3d — the corridor flips (15s)

Back on **Send**, click the **M-PESA STK · KES** pill — the pill is the
direction: KES in means naira out. Nothing else changes, everything flips:

- header chip flips to **KE → NG · reverse**, the sidebar balance card and
  the Home rate panel re-quote to **129.40 KES** ("sender pays Shilling,
  recipient gets ₦1,650"), the tape footer prints `ke → ng · reverse corridor`
- fill the form the way a user would: tab **Bank account**, account
  **0123456789**, bank code **033**, amount **200**, press **Continue**
- route locked: **Naira bank payout — recipient gets 327,772.5 NGN** — the
  same rails, the direction is the only thing that changed
- with the **M-PESA STK · KES** fund pill: sender pays **25,886.47 KES** (fee
  embedded) → `AWAITING_FUNDS` → **send STK push** → Daraja accepts
  (`HTTP 200`, real `CheckoutRequestID`) — accepted ≠ funded, status holds →
  **simulate funding callback → QUEUED** (posts the real id to the real
  `/api/stk/callback`; sandbox has no handset, so the button is the
  affordance, and it says *simulate* because it is)
- switch the fund pill to **USDG · x402** (the direction stays KE → NG) →
  press **Continue** → **pay 0.05 USDG · from wallet**
  → `202 QUEUED` → **submit Naira payout** → NairaLine accepts
  (`NLR-MOCK-*`, accepted ≠ paid) → **simulate callback → PAID**

The KES-funded transfer continues through exactly the same payout beats —
`QUEUED` → **submit Naira payout** → `PAYOUT_SUBMITTED` (`NLR-MOCK-*`) →
**simulate callback → PAID** → **verify receipt integrity** (`INTEGRITY OK`).
Live-proven Dec 11, 2026 on transfer `172b839d`, full chain
`AWAITING_FUNDS → QUEUED → PAYOUT_SUBMITTED → PAID`.

> "One pipeline, two directions — corridor #2 is a config value, not a
> rewrite. The architecture is corridor-agnostic, and you just watched it."

## Beat 3e — naira in, real partner (20s)

The ₦ side is real money movement: Paystack's hosted checkout, exact-amount
confirmation, no callback URL needed. No wallet, no x402 — the fee is
embedded in the conversion.

- on **Send**, click the fund pill **₦ NGN bank** (the pill sets the
  direction back to NG → KE), then tab **Phone · M-PESA**, amount **200**,
  recipient **+254708374149**, press **Continue** → quote → assess → `202` —
  no 402 card this time
- the stream prints the fund card **collect funds · NGN bank transfer** →
  click **create payment session** → **Paystack checkout ready** shows
  the exact ₦ amount and reference = transfer id
- optional honesty beat: click **I've paid — check status** *before*
  paying → `Not confirmed yet … the transfer stays AWAITING_FUNDS`
  (claiming isn't paying — same rule as accepted ≠ funded)
- click **open payment page** → real Paystack checkout in a new tab →
  **Transfer** → one-time account → **I've sent the money** → paid
- back in PesaRoute: click **I've paid — check status** →
  **Payment confirmed — Paystack reports the NGN credit, status → `QUEUED`**
- from here it's the same payout beats as 3b — submit → callback → **PAID**

Operator notes (not voiceover): the Paystack page can sit on
"Checking transaction status" after paying — that's their page, not ours;
our poll is the authority. Test mode, so the transfer settles instantly.

> "Naira in through a real collection partner — Paystack holds the
> checkout, we poll for the exact credit, and only then does the transfer
> move. No callback URL, no trust: the amount has to match."

## Beat 3f — the off-ramp: cash out to your own account (15s)

The question every judge asks: "cool, but how does the money reach *me*?" The
app already answers it — the **wallet exit pays a wallet you own**, and the fiat
leg is wherever you already cash out.

- **Send** → tab **Crypto wallet** → recipient = **a wallet you own** (a second
  account, or the same one), amount **20** (anything under ~$1.01 is refused:
  the rail's fixed cost is ~$0.95) → pay 0.05 USDG → **fund escrow · $20.00
  USDG** → approve → createQuote → tape **PAID**. The principal is now in
  a wallet you control, not ours.
- Cash out where you already hold crypto. On mainnet (`docs/MAINNET.md`) that
  wallet is your exchange's Arbitrum One deposit address: sell the USDG there
  and withdraw to your bank. No CAC, no business onboarding, no provider
  signup — the app's job ends at *your* wallet.

> "That is the last mile, and it is already built: the escrow pays a wallet the
> user controls. The fiat step belongs to whatever app they already cash out
> with — an exchange, Seedless, any wallet that pays a Nigerian bank. When a
> licensed payout API signs, it drops in behind the same route: the provider is
> an adapter, not an architecture."

**Do not** claim a consumer app is integrated — it isn't, and a judge will ask.
The honest, strong sentence is: *"the demo proves the money movement; the fiat
leg is a credential swap."*

Operator note: this beat needs `ESCROW_ADDRESS`, `SETTLE_RPC` and
`SETTLE_PRIVATE_KEY` (docs/TESTNET.md § Wallet exit). On testnet it costs
nothing; the real-money version is `docs/MAINNET.md`.

## Beat 4 — Break it (20s)

```bash
cd api && node --test src/breakit.test.ts
```

Let the 24 ✔ rows scroll.

> "Forgery, replay, lying about wallet history, wrong-country phone numbers,
> blocklisted SIMs, tampered receipts, killing the chain mid-flight — twenty-four
> attacks, every one refused. And the server never crashes."

## Beat 5 — Receipts you can prove (15s)

```bash
curl -s localhost:3000/api/ledger | head -20          # append-only audit trail
curl -s localhost:3000/api/memo/<transfer-id>          # receipt + SHA-256

# anchor on-chain, then verify from the explorer
cd contracts && LEDGER_FILE=../api/data/pending-anchors.json \
  forge script script/AnchorMemos.s.sol --tc AnchorMemos --broadcast \
  --rpc-url http://127.0.0.1:8545 --private-key <anvil-key>
cast call <anchor-address> "isAnchored(bytes32)(bool)" <hash> --rpc-url http://127.0.0.1:8545
# → true

# wallet exit: the sender's wallet approve()s USDG and createQuote()s; the
# API signs settle() itself, pays the recipient, and verifies both on-chain
# before flipping QUEUED → PAID. No sender-side hash is ever pasted.
curl -s localhost:3000/v1/transfers/<wallet-transfer-id> | head -20
# → escrow.quoteId 0x…, walletSettlement.quoteId 0x…, walletPayout.txHash 0x…
# (the Operator: disclosure in the UI is the manual /settle {"txHash"} path)
```

> In the console a wallet transfer's tape shows **fund escrow · $X USDG**
> while unfunded, then **escrowed · quote 0x… · the agent is settling**, and
> flips to **PAID** by itself once the agent's settle() and recipient payout
> both verify. No proof, no PAID.

> "Every decision becomes a canonical receipt, hashed and anchored on-chain.
> Change one byte and verification screams TAMPERED."

## Beat 6 — Close (10s)

Back to camera:

> "Naira in, shilling out, forty seconds, settled in USDG on Robinhood Chain
> and Arbitrum. Four exits, two corridors, one pipeline — and every rail is an
> adapter, so going live is a credential swap, not a rewrite. Autonomous
> decisioning, human authorisation. Judges: start at the README."

---

## B-roll (optional, cut in where useful)

- `forge test -vv` — 21 contract tests scrolling
- `docs/BREAK_IT.md` — the attack table
- The architecture diagram from the README
- `cast call` outputs — real chain numbers

## Don'ts

- Don't edit out the 402 — the payment flow *is* the demo
- Don't call the sandbox "live" — say "real API, sandbox credentials" and move
  on. Don't apologise either: every rail here is an integration a licensed
  operator turns on with a credential swap.
- Don't claim a consumer cash-out app is integrated — show the wallet exit and
  say the fiat leg is a credential swap
- Don't show real keys, ever
- Don't send $1 in deduct mode: the router refuses it (the rail costs
  ~$0.95). Tick **I cover the fee** for a small-send beat, or use 20–200 —
  the fee is a percentage of *that*, not a bug.
