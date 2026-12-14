# Mainnet Runbook — Arbitrum One

Real money. Everything here moves actual ETH (gas) and actual USDG (principal).
Read the cost table before you start; the whole point of this file is that you
spend the smallest amount that still proves the product end to end.

Testnet is documented in `docs/TESTNET.md` and is what the hackathon demo runs
on. This file is the step after that: one real transfer, on a chain judges can
open in a block explorer.

## What it costs

| Item | Amount | Comes back? |
|---|---|---|
| Deploy `RemittanceEscrow` + `MemoAnchor` | ~$0.05–$0.50 of ETH | no — gas |
| Principal you escrow ($20 is enough) | $20.00 | **yes** — lands in the recipient |
| x402 fee per API call | $0.05 USDG | yes — goes to *your* treasury |
| Gas for approve + createQuote + settle + payout | ~$0.05–$0.20 | no — gas |

So a full run costs **roughly $1–$2 of real spend** if you already hold a little
ETH and USDG on Arbitrum One. Start with **$20**, not $200.

**The smallest real proof (about $0.11).** A wallet exit to your own address is
enough to exercise the whole path: approve → createQuote → settle → payout, each
verified on-chain. Send **2 USDG**, leave the fee mode on the default (deducted):
the quote pays the recipient **1.04 USDG** and the ~$0.95 rail cost stays on the
operator side. The escrow and the 0.05 USDG x402 toll both land back in your own
wallet, so the money actually spent is gas: **~$0.10 to deploy** (measured:
0.0000652 ETH) plus ~$0.01 for the four calls. Fund **2.05 USDG + ~0.0002 ETH**;
the 2 USDG is principal, not a fee.

Tick **I cover the fee** in the Send form and the recipient gets the full $20
(your debit is ~$21: the rail fee rides on top). Leave it unticked and the
~$0.95 rail cost comes out of the $20 instead. The wallet exit quotes and pays
**USDG** — it is the one exit with no FX, so the tape reads "recipient gets
19.02 USDG", not KES.

Why not $1: every route carries a ~$0.95 fixed cost (the rail, bridge and
payout), so the router refuses sends under ~$1.01 in deduct mode — that floor
has nothing to do with the x402 fee. With **I cover the fee** even $1 works
(the recipient gets 129.39 KES; you pay ~$2.00, because a fixed rail cost
dominates a tiny principal). $20 is the smallest amount that behaves like a
real remittance.

Why Arbitrum One and not Ethereum L1: the same deploy on Ethereum mainnet is
$20–$100+. Arbitrum One is cents, and USDG is natively issued there.

## Facts (ground truth for `api/src/ui-chains.test.ts`)

| | Arbitrum One |
|---|---|
| Chain ID | **42161** (`0xa4b1`) |
| RPC | `https://arb1.arbitrum.io/rpc` |
| Explorer | `https://arbiscan.io` |
| Gas token | ETH |
| **USDG** (6 decimals) | `0x004B506865409877C9fA29bfb1ebA929984B9bbC` |
| **RemittanceEscrow** | not deployed |
| **MemoAnchor** | not deployed |

Source: https://docs.paxos.com/guides/stablecoin/usdg/mainnet

> **USDG has 6 decimals.** Every off-chain amount (`API_PRICE_USDG`, balances,
> escrow units) is `1e6`, never `1e18`.

The two rows above are the documentation this repo's chain test reads. When you
deploy, replace the `not deployed` cell with the address in **backticks**
(`` `0x…` ``) — that is the exact shape `api/src/ui-chains.test.ts` parses — and
paste the same escrow into `web/index.html` → `CHAINS["0xa4b1"].escrow`. Until
then the UI fails closed: `No escrow address is configured for Arbitrum One.`

## 1. Prerequisites

You need, on **Arbitrum One**:

- a deployer wallet with a few dollars of **ETH** for gas
- the same wallet holding the **USDG** principal ($20 is plenty)
- a payout operator address — can be the same wallet

Getting USDG there: withdraw USDG directly from an exchange that supports
Arbitrum One (no bridge, no L1 gas). Bridging from Ethereum works but costs more
than the entire run.

`.env` (never committed — it is gitignored):

```powershell
ARBITRUM_ONE_RPC=https://arb1.arbitrum.io/rpc
USDG_ARBITRUM_ONE=0x004B506865409877C9fA29bfb1ebA929984B9bbC
PRIVATE_KEY=0x...            # never paste this into chat or a screen recording
PAYOUT_OPERATOR=0x...        # must equal the settled escrow's payoutOperator
```

## 2. Deploy

The script refuses to run unless you pass `-Confirm`, because the next thing it
touches is real value. It prints the deployer, both balances, the addresses, and
the gas actually spent.

```powershell
powershell -File scripts/deploy-mainnet.ps1 -Confirm
```

Manual equivalent:

```powershell
cd contracts
$env:USDG_ADDRESS = $env:USDG_ARBITRUM_ONE
$env:PAYOUT_OPERATOR = "<operator address>"
forge script script/Deploy.s.sol --rpc-url $env:ARBITRUM_ONE_RPC --broadcast
```

> Foundry dry-runs by default. Without `--broadcast` you get addresses from a
> simulation and zero code on-chain.

## 3. Wire it in (two places, same address)

| Where | What |
|---|---|
| `.env` | `ESCROW_ADDRESS=<escrow>`, `SETTLE_RPC=$env:ARBITRUM_ONE_RPC`, `SETTLE_PRIVATE_KEY=<operator key>` |
| `web/index.html` | `CHAINS["0xa4b1"].escrow = "<escrow>"` |
| `docs/MAINNET.md` | replace `not deployed` in the table above |

The API also needs the payment network it advertises:

```powershell
PAY_RPC=$env:ARBITRUM_ONE_RPC
PAY_NETWORK=arbitrum-one
USDG_TOKEN=$env:USDG_ARBITRUM_ONE
```

`PAY_NETWORK` is what the 402 acceptance names and what the browser maps to a
chain in `PAY_NET_CHAIN`. Leave it unset and the API keeps advertising testnet.

## 4. One real transfer

```powershell
npm run dev:api
# http://localhost:3000 → Connect → the wallet switches to Arbitrum One
# Send → amount 20 (or 2 for the smallest proof) → recipient: your own address
#      → pay 0.05 USDG fee → fund escrow → PAID
```

The browser is the sender: it approves USDG and calls `createQuote`. The API
signs `settle()` (the operator key never ships to the browser), pays the
recipient the quote's **net** USDG (the rail fee stays with the operator), then
verifies the `Settled` log and the token `Transfer` on-chain before it flips to
`PAID`. A payout that does not match the quoted net is refused, not marked
paid.

To send to your own account, set the recipient to your own wallet address or
your exchange deposit address. That is the zero-onboarding cash-out: the escrow
pays *you*, and you sell USDG wherever you already hold crypto.

## 5. Verify on Arbiscan

```powershell
$env:ETHERSCAN_API_KEY = "<from .env>"
$enc = cast abi-encode "constructor(address,address)" $env:USDG_ARBITRUM_ONE $env:PAYOUT_OPERATOR
forge verify-contract <escrow> src/RemittanceEscrow.sol:RemittanceEscrow `
  --chain 42161 --constructor-args $enc --watch
forge verify-contract <anchor> src/MemoAnchor.sol:MemoAnchor --chain 42161 --watch
```

Etherscan V2 is the working endpoint (`api.etherscan.io/v2/api?chainid=42161`).
A sourcify side-check warning is harmless — etherscan is the verifier of record.

## 6. NGN off-ramp on mainnet (NairaLine)

The wallet exit above is the on-chain proof. The **naira exit** is a
different animal: NairaLine settles asynchronously and tells us the outcome
afterwards, so three things must be true before a real NGN payout runs.

**a. A stable, public callback URL.** `NAIRALINE_CALLBACK_URL` is where the
rail POSTs the outcome. A `*.trycloudflare.com` Quick Tunnel hostname is
minted per `cloudflared` run and dies with the process — the rail would be
posting into a void while the money has already left. Use a named tunnel or
a real domain. The API warns at startup if the host is a tunnel or loopback,
and `isNairaConfigured()` now *requires* the URL, so a payout can never be
attempted with nowhere for the answer to land.

**b. A requery, because callbacks get lost.** If the POST never arrives, the
transfer would otherwise be stranded at `PAYOUT_SUBMITTED` forever — settled
at the rail, "submitted" in our ledger, nothing reconciling them.

```powershell
# ask the rail for the real outcome (the durable key is the persisted traceId)
curl.exe -X POST http://localhost:3000/v1/transfers/<id>/naira/requery
# 200 PAID / 200 PAYOUT_FAILED / 202 still in flight / 503 transfer unchanged
```

In the UI a submitted naira payout shows **requery NairaLine → confirm
settlement** instead of a simulated callback. Only an explicit `PAID` flips
the transfer; pending and every fault leave it exactly where it was.

**c. A shared secret on the callback.** The URL is public and the outcome it
carries is what says "money delivered" — so unsigned, anyone who can reach it
can mark an unpaid transfer settled and suppress its refund. Set
`NAIRALINE_CALLBACK_SECRET`; the rail must then send
`x-nairaline-signature = HMAC-SHA256(raw body, secret)` (hex), verified
fail-closed *before* the body is parsed. Refusals are audited to
`daraja-callbacks.jsonl` and answered `401`. Left unset the legacy
unauthenticated contract still applies (demo/mocks) and startup warns.

## Guardrails

- **Do not run the demo on mainnet.** The demo is `docs/DEMO.md` on testnet; a
  live mainnet run is a one-off proof, recorded separately.
- **Twenty, not two hundred.** The escrow moves raw units; a typo is irreversible.
- **Never record the screen** while `.env` is open, and never log the key. The
  scripts load it into the process environment only.
- **The principal is refundable** until `settle()`: the escrow's `refund()`
  path returns it to the depositor after expiry.
- If anything looks wrong mid-flight, stop. A transfer stuck in `QUEUED` is the
  system working as designed — no `PAID` without on-chain proof.
