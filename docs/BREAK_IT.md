# BREAK-IT — attack matrix

Every hostile request we could think of, what it tries to do, and the
defence that stops it. One command runs the whole matrix:

```bash
cd api && node --test src/breakit.test.ts   # 24/24 defended
cd api && node --test                       # 106 — full API matrix incl. payout + approve legs
```

The suite boots **one API server wired to one mock chain**
(`PAY_RPC` + `QUOTE_RPC` + `RISK_RPC`) and attacks it end-to-end.
Unit-level defences live alongside their modules; this file maps the
full picture.

## Payment attacks (x402)

| # | Attack | Defence | Result |
|---|--------|---------|--------|
| 1 | Skip payment entirely | 402 with exact x402 terms (payTo, USDG, 6-decimals amount) | `402` |
| 2 | Forge a payment header (not a tx hash) | Format check before any RPC call | `402 malformed` |
| 3 | Reference a tx that doesn't exist | `eth_getTransactionReceipt` → null | `402 not found on-chain` |
| 4 | Replay one payment across requests | Single-use: tx hash consumed on success | `402 already used (replay)` |
| 5 | Underpay (amount < price) | Transfer log amount ≥ API price, 0.05 USDG (`payments.test.ts`) | `402` |
| 6 | Pay the wrong treasury / wrong token | topics[2] == payTo, log.address == USDG (`payments.test.ts`) | `402` |
| 7 | Failed on-chain tx (status 0x0) | Receipt status must be `0x1` (`payments.test.ts`) | `402` |
| 8 | Kill the payment chain mid-flight | `failClosed()` → refusal, never a blind accept | `503 failClosed` |

## Input attacks

| # | Attack | Defence | Result |
|---|--------|---------|--------|
| 9 | Malformed JSON body | Parse guard | `400` |
| 10 | Omit required fields | Validation **before** payment is taken | `400` |
| 11 | Negative amount | `amountUsdg must be a positive number` | `400` |
| 12 | NaN amount (`"give me money"`) | `Number.isFinite` check | `400` |
| 13 | Amount beyond all venue liquidity | Caught → client error, **not** a crash | `400` |
| 14 | Probe unknown transfer/memo id | 404, no enumeration leak | `404` |
| 15 | SQL/NoSQL-style garbage recipient | `detectRecipient` validation **before** payment | `400 invalid_recipient` |
| 16 | **Crash the server** with hostile input | Crash-proof handler wrapper — process survives | `health 200` |

## Fraud / evidence attacks

| # | Attack | Defence | Result |
|---|--------|---------|--------|
| 17 | Known-bad recipient | Hard-block rule | `403` |
| 18 | **Lie about history** (claim 999 txs, chain says nonce 0) | Chain evidence overrides claimed signals | `202 REVIEW`, cited `Empty wallet` |
| 19 | Fresh empty contract receiving $1,000 | nonce 0 + balance 0 + `isContract` (3 rules) | `403` |
| 20 | Risk RPC unreachable | `failClosed()` — refuse, never queue blind | `503 failClosed` |

## Integrity attacks

| # | Attack | Defence | Result |
|---|--------|---------|--------|
| 21 | Tamper a receipt field by one byte | Canonical JSON + SHA-256 recompute | `TAMPERED — digest mismatch` |
| 22 | Re-anchor / alter an anchored hash | Hash no longer matches → `MemoAnchor.isAnchored` fails (`forge test`) | contract test |
| 23 | Revert a settled escrow | OZ `ReentrancyGuard` + state-before-effects (`RemittanceEscrow.t.sol`) | contract test |
| 24 | Reuse an anchored memo hash | `MemoAnchor` reverts `already anchored` | contract test |

## Infrastructure attacks

| # | Attack | Defence | Result |
|---|--------|---------|--------|
| 25 | Kill the quote chain | `failClosed()` on `eth_gasPrice` | `503 failClosed` |
| 26 | Kill the risk chain | `failClosed()` on evidence reads | `503 failClosed` |
| 27 | Any unexpected handler throw | Wrapper answers 500, process never dies | `health 200` |

## Phone-recipient attacks (Opay-style payout)

| # | Attack | Defence | Result |
|---|--------|---------|--------|
| 28 | Wrong-country phone (`+234…`) on the KE corridor | Corridor dial-code check in `detectRecipient` | `400 invalid_recipient` |
| 29 | Malformed phone (`+254123`, `+254CALL-NOW`) | E.164 normaliser rejects before payment | `400` |
| 30 | Claim chain reads for an MSISDN | Phones never touch the chain — `evidenceSource: phone-signals` | `202`, no fake evidence |
| 31 | M-PESA blocklisted SIM | `phone_known_bad` hard-block rule | `403` |
| 32 | Brand-new SIM + $2,000 + velocity burst | `high_value_new_phone` + velocity (combined 80) | `403` |
| 33 | Reuse a wallet payment for a phone transfer | Single-use tx hash holds across recipient types | `402 replay` |
| 34 | Phone payout while the risk chain is dead | Phone signals need no chain — proceeds on `phone-signals` | `202` (wallet would be `503`) |

## M-PESA payout attacks (Daraja leg)

| # | Attack | Defence | Result |
|---|--------|---------|--------|
| 35 | Payout with no Daraja creds configured | `isDarajaConfigured` gate before any call | `503 failClosed`, stays QUEUED |
| 36 | Payout a REVIEW transfer (skip the human) | Level-B gate — only QUEUED is payable | `409 manual_review_required` |
| 37 | Forge a ResultURL callback (malformed / string code) | `parseDarajaCallback` shape check — numeric `ResultCode` + known `ConversationID` | `400`, state unchanged |
| 38 | Payout a wallet transfer (no M-PESA leg exists) | `recipientType !== "phone"` guard | `409 settles_on_chain` |
| 39 | Daraja refuses (e.g. 1032 recipient not found) | Fail-closed — never mark paid on a refusal | `503`, transfer stays QUEUED |
| 40 | Replay an already-processed callback | Idempotent: PAID stays PAID, no state churn | `200 already processed` |
| 41 | Approve a transfer that isn't in REVIEW (skip/double the gate) | `status !== "REVIEW"` guard — approval only ever flips REVIEW | `409 not_in_review` |
| 42 | Approve a nonexistent transfer | unknown id refused before any state change | `404` |

## Known, documented limitations (honesty section)

- **Demo mode**: without `PAY_RPC` set, payment is header-presence only —
  explicitly labelled `verified: "demo"` in responses. Never for production.
- **FX rate** is a modelled reference rate, labelled as such in
  `evidence.fx.source`. A live oracle is a plug-in point, not a claim.
- **Liquidity numbers** are venue-model simulations, labelled in
  `evidence.liquidity.source`.
- **Gas assumption**: native gas token ≈ $1.00 for USDG conversion
  (`NATIVE_USD_ASSUMPTION`), stated openly in `engine/src/router.ts`.

Judges: run the suite yourself — if any ATTACK row ever passes, the
build has regressed and the test will say so.
