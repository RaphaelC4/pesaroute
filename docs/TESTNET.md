# Testnet Deploy Runbook (Day 1)

Verified live: **Dec 9, 2026** — both RPCs responded with the chain IDs below.

## Networks

| | Robinhood Chain Testnet | Arbitrum Sepolia |
|---|---|---|
| Chain ID | **46630** (`0x46630`) | **421614** (`0x421614`) |
| RPC | `https://rpc.testnet.chain.robinhood.com` | `https://sepolia-rollup.arbitrum.io/rpc` |
| Explorer | `https://explorer.testnet.chain.robinhood.com` | `https://sepolia.arbiscan.io` |
| Gas token | ETH (settles to Ethereum Sepolia) | ETH |
| Stack | Arbitrum Orbit | Arbitrum Rollup |

## Token addresses (official — Paxos docs)

| | Robinhood Testnet | Arbitrum Sepolia |
|---|---|---|
| **tUSDG** (6 decimals) | `0x7E955252E15c84f5768B83c41a71F9eba181802F` | `0xFFC95faa3d63Cde504a05B567C600B78C0b41892` |
| Supply control (minter) | `0x4549bb98c667aAb626627C118102c28065E8f54C` | `0xDDF7d873F5738c2A191624b1ba1Aba7042621E43` |

Source: https://docs.paxos.com/guides/stablecoin/usdg/testnet

Verified on-chain **Dec 9, 2026**: both tUSDG addresses returned non-empty
bytecode on their respective testnets (`eth_getCode`), and both RPCs reported
the chain IDs above.

> ⚠️ **USDG has 6 decimals, not 18.** The escrow contract moves raw units so it's
> decimals-agnostic — but any off-chain math (API pricing, UI display) must use `1e6`.

## Faucets (get these in this order — Day 1)

1. **Gas on Robinhood testnet:** https://faucet.testnet.chain.robinhood.com/
2. **Gas on Arbitrum Sepolia:** https://arbitrum.faucet.dev/ (or quicknode/l2faucet)
3. **tUSDG:** https://faucet.paxos.com/ — or call `mint()` on the Supply Control contract
4. (If needed) Ethereum Sepolia gas → bridge: https://sepoliafaucet.com/ → https://bridge.arbitrum.io/

## Local round-trip demo (works today, no faucet needed)

Proves the full flow — deploy → mint → approve → createQuote → settle — on a local node:

```powershell
# terminal 1
anvil

# terminal 2
cd contracts
forge script script/LocalDemo.s.sol --tc LocalDemo --broadcast `
  --rpc-url http://127.0.0.1:8545 `
  --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
```

Expected output: `Sender balance: 800 USDG · Escrow: 0 · Operator received: 200 USDG` ✅
(the anvil key is the public local-dev key — never use it anywhere real)

> ✅ Verified working — Dec 9, 2026

## Deploy (one command — both testnets)

```powershell
# deploys RemittanceEscrow + MemoAnchor to BOTH chains, verifies code via
# eth_getCode, and prints a paste-ready deploy record
powershell -File scripts/deploy-testnet.ps1

# flags: -SkipRobinhood / -SkipArbitrum to do one chain at a time
```

The script loads `.env`, refuses to run with a zero balance, and fails loudly
if `eth_getCode` comes back empty. Manual equivalent (per chain):

```powershell
cd contracts
# 1. test locally first
forge test

# 2. deploy (USDG_ADDRESS differs per chain)
$env:USDG_ADDRESS = $env:USDG_ROBINHOOD_TESTNET   # or USDG_ARBITRUM_SEPOLIA
$env:PAYOUT_OPERATOR = "<operator address>"
forge script script/Deploy.s.sol --rpc-url $env:ROBINHOOD_TESTNET_RPC --broadcast

# 3. verify (optional, needs ETHERSCAN_API_KEY)
forge script script/Deploy.s.sol --rpc-url $env:ROBINHOOD_TESTNET_RPC --broadcast --verify
```

> Foundry ≥1.x: `forge script` **dry-runs by default** — `--broadcast` is
> required or nothing is sent (this bit us once: addresses printed from the
> simulation, zero code on-chain).

## Deploy record (verified Dec 9, 2026)

Deployed by `scripts/deploy-testnet.ps1`; `eth_getCode` non-empty on **both**
chains, constructor state read back via `cast call`:

| | Robinhood testnet (46630) | Arbitrum Sepolia (421614) |
|---|---|---|
| **RemittanceEscrow** | `0x924bF9b5292DaA5DD415119cF909a40aEB8B812C` | `0x924bF9b5292DaA5DD415119cF909a40aEB8B812C` |
| **MemoAnchor** | `0x925494d2276E170488438Daa880c10bD21f059e9` | `0x925494d2276E170488438Daa880c10bD21f059e9` |
| `usdg()` | `0x7E955252E15c84f5768B83c41a71F9eba181802F` ✓ per-network | `0xFFC95faa3d63Cde504a05B567C600B78C0b41892` ✓ per-network |
| `payoutOperator()` | `0x1ba49504537bf8aEd31318B3Bd9bAaf192F74a0a` ✓ | same ✓ |
| code size | escrow 4107 B, anchor 448 B | escrow 4107 B, anchor 448 B |

Same addresses on both chains is expected: same deployer, same nonce, same
bytecode (CREATE address = f(deployer, nonce)) — and it proves the deploy
ran identically on both networks.

```powershell
# re-verify from your machine
cast call 0x924bF9b5292DaA5DD415119cF909a40aEB8B812C "usdg()(address)" --rpc-url https://rpc.testnet.chain.robinhood.com
cast call 0x924bF9b5292DaA5DD415119cF909a40aEB8B812C "payoutOperator()(address)" --rpc-url https://rpc.testnet.chain.robinhood.com
```

## Source verification (Dec 11, 2026)

Both contracts are **source-verified on the Robinhood testnet explorer**
(Blockscout) — judges can read the source, ABI and compiler settings
(solc 0.8.24, optimizer 200, paris) right next to the address:

| Contract | Explorer |
|---|---|
| RemittanceEscrow | https://explorer.testnet.chain.robinhood.com/address/0x924bF9b5292DaA5DD415119cF909a40aEB8B812C |
| MemoAnchor | https://explorer.testnet.chain.robinhood.com/address/0x925494d2276E170488438Daa880c10bD21f059e9 |

Permissionless re-verification (the explorer accepts any key value):

```powershell
$env:ETHERSCAN_API_KEY="placeholder"
forge verify-contract 0x924bF9b5292DaA5DD415119cF909a40aEB8B812C src/RemittanceEscrow.sol:RemittanceEscrow `
  --chain 46630 --verifier etherscan --verifier-url https://explorer.testnet.chain.robinhood.com/api/ --watch
```

**Arbitrum Sepolia — verified Dec 11, 2026** (both contracts, `Pass -
Verified`, solc 0.8.24). Same deployer, **same addresses on both chains**:

| Contract | Explorer |
|---|---|
| RemittanceEscrow | https://sepolia.arbiscan.io/address/0x924bF9b5292DaA5DD415119cF909a40aEB8B812C |
| MemoAnchor | https://sepolia.arbiscan.io/address/0x925494d2276E170488438Daa880c10bD21f059e9 |

Etherscan **V2** is the working API — `api.etherscan.io/v2/api?chainid=421614`.
The old `api-sepolia.arbiscan.io` V1 endpoint is deprecated and answers with an
error string instead of data. The escrow needs constructor args, MemoAnchor
does not:

```powershell
$env:ETHERSCAN_API_KEY = "<from .env, never pasted into chat>"
$enc = cast abi-encode "constructor(address,address)" 0xFFC95faa3d63Cde504a05B567C600B78C0b41892 0x1ba49504537bf8aEd31318B3Bd9bAaf192F74a0a
forge verify-contract 0x924bF9b5292DaA5DD415119cF909a40aEB8B812C src/RemittanceEscrow.sol:RemittanceEscrow `
  --chain 421614 --constructor-args $enc --watch
forge verify-contract 0x925494d2276E170488438Daa880c10bD21f059e9 src/MemoAnchor.sol:MemoAnchor `
  --chain 421614 --watch
```

Constructor args = Sepolia tUSDG (`0xFFC9…1892`) + payout operator
(`0x1ba4…a0a`). A sourcify side-check warning is harmless — etherscan is the
verifier of record.

## Smoke test after deploy

```powershell
# Should return the deployed escrow address's code (0x60… not 0x)
Invoke-RestMethod -Uri $env:ROBINHOOD_TESTNET_RPC -Method Post `
  -ContentType "application/json" `
  -Body '{"jsonrpc":"2.0","id":1,"method":"eth_getCode","params":["<ESCROW_ADDRESS>","latest"]}'
```

## Round-trip record (verified Dec 9, 2026 — BOTH chains)

Real tUSDG from the Paxos faucet → `approve` → `createQuote` (20 USDG
escrowed, route `arb_curve` locked, KES amountOut recorded) → `settle`
(operator release). Post-settle verification on each chain: escrow
balance `0`, `quoteCount 1`, `quotes(id).settled true`.

Run it yourself: `powershell -File scripts/testnet-roundtrip.ps1`

| Step | Robinhood testnet (46630) | Arbitrum Sepolia (421614) |
|---|---|---|
| approve | [`0x943d649b…49808`](https://explorer.testnet.chain.robinhood.com/tx/0x943d649bbb9699a6b01f4453d2dea2e3a54d9b319db12a287b4f78e515849808) | [`0x31c060e0…50720`](https://sepolia.arbiscan.io/tx/0x31c060e0a405940ce716045e7b0fc921bfe4f468015eb7059cab6af187a50720) |
| createQuote | [`0xcb33ac5c…4343cc`](https://explorer.testnet.chain.robinhood.com/tx/0xcb33ac5c1e795c8b09555ecfafc043a221c3f65d20a6e8a7e7832c09af4343cc) | [`0xf1eb1223…716cf`](https://sepolia.arbiscan.io/tx/0xf1eb12234974ff396e4ef385784b30abd07cf66617d3e0a2dfd60de23b9716cf) |
| settle | [`0x98172bd1…5b2d9`](https://explorer.testnet.chain.robinhood.com/tx/0x98172bd1ea6e54991772a2fadf338175d5818edbb1e6f2013af64c1cf7b5b2d9) | [`0x9872fc0b…585c9`](https://sepolia.arbiscan.io/tx/0x9872fc0bbcfcac9907f080c215b0e02920aaad90d1a6b71da32a097ab27585c9) |

quoteId (identical on both chains — derived from the quote inputs, so
the same transfer produces the same id everywhere):
`0xd1a5285e73def24f393ab4e17e44f314fa727c9252692d2bf65ff21fdf44b8a3`
(verified via `cast call quotes(bytes32)` on both chains: settled=true)

Balances after: deployer 80 USDG per chain (100 faucet − 20 escrowed + 20
released by settle), escrow 0.

### Wallet exit: escrow in, agent settles out

A wallet transfer in the API stays `QUEUED` until the principal is escrowed
and the agent settles it. The API signs `settle()` itself with
`SETTLE_PRIVATE_KEY` (falls back to `PRIVATE_KEY`) — that key's address
**must equal the deployed escrow's `payoutOperator`**, or `settle()` reverts
`not operator`. It never ships to the browser.

```bash
# one-time env: ESCROW_ADDRESS (above) + SETTLE_RPC (or PAY_RPC) + USDG_TOKEN
#                + SETTLE_PRIVATE_KEY (operator key, server-side only)

# 1. the sender's wallet already called approve() + createQuote(); record it
curl -s -X POST localhost:3000/v1/transfers/<id>/escrow \
  -H "Content-Type: application/json" \
  -d '{"createQuoteTx":"0x<createQuote-tx>"}'
# → escrow.quoteId, status QUEUED

# 2. no body: the agent signs settle(), pays the recipient, verifies both
curl -s -X POST localhost:3000/v1/transfers/<id>/settle \
  -H "Content-Type: application/json" -d '{}'
# → status PAID, settlement.quoteId / amountIn / recipient, payout.txHash
```

`/escrow` verification (fail-closed on RPC failure): receipt `status == 0x1`,
a `QuoteCreated` log from `ESCROW_ADDRESS` whose recipient and `amountIn`
match the transfer, then `quotes(quoteId)` must agree and still show
`settled == false`. Auto-settle verification: a `Settled(...)` log plus
`quotes(quoteId)` showing the transfer's wallet as recipient, that amount,
and `settled == true`; then a token `Transfer` from the operator to the
recipient for exactly the principal. A well-formed tx that fails any check
returns `409` and the transfer stays `QUEUED`.

The manual `{"txHash":"0x…"}` shape still works as a verify-only operator
escape hatch — no sender ever pastes a hash.

## M-PESA Daraja (the phone-exit payout leg)

Application approved — creds go in `.env` (never committed, never chat):

| Var | What |
|---|---|
| `DARAJA_CONSUMER_KEY` / `DARAJA_CONSUMER_SECRET` | portal → "Create App" |
| `DARAJA_SHORTCODE` | sandbox `174379` |
| `DARAJA_PARTY_A` | B2C `PartyA` = the **org** the initiator belongs to (sandbox `600426` — read it from portal → Test Credentials; it was `600984` before the app was recreated Dec 10); falls back to the shortcode when unset |
| `DARAJA_INITIATOR_NAME` | B2C initiator username |
| `DARAJA_SECURITY_CREDENTIAL` | encrypted password string from the portal |
| `DARAJA_RESULT_URL` / `DARAJA_QUEUE_TIMEOUT_URL` | publicly reachable URLs (ngrok in dev) |
| `DARAJA_BASE_URL` | `https://sandbox.safaricom.co.ke` (default) |

Flow (accepted ≠ paid — how Daraja really works):

```
POST /v1/transfers/:id/payout   → OAuth → B2C paymentrequest
                                → ResponseCode "0" → PAYOUT_SUBMITTED + conversationId
Daraja POSTs ResultURL          → POST /api/daraja/callback
                                → ResultCode 0 → PAID (+ transaction id)
                                → else         → PAYOUT_FAILED
```

Fail-closed everywhere: no creds → `503`, Daraja refusal → `503` (transfer
stays QUEUED for retry), malformed callback → `400` (can never fake a PAID),
REVIEW transfers → `409` (level-B: human approves first).

**Dev without creds** (what the test suite runs): local mock sandbox —

```powershell
node api/src/mocks/daraja.ts 3125        # terminal: mock Daraja
# then start the API with DARAJA_* pointing at it:
$env:DARAJA_BASE_URL = "http://127.0.0.1:3125"
$env:DARAJA_CONSUMER_KEY = "k"; $env:DARAJA_CONSUMER_SECRET = "s"
$env:DARAJA_SHORTCODE = "174379"; $env:DARAJA_INITIATOR_NAME = "pesaroute"
$env:DARAJA_SECURITY_CREDENTIAL = "mock"
npm run dev:api
```

Live sandbox note: `ResultURL` must be reachable from the internet — use
ngrok/cloudflared while developing. Without it the payment still processes,
but the async outcome callback can't arrive (we never mark PAID without it).

### Live sandbox field notes (verified Dec 10, 2026)

Every rule below was proven by differential probes against the real
sandbox (two PartyA variants per call, async verdicts captured on a
dedicated callback server) — not read off a blog:

| Observation | Meaning |
|---|---|
| B2C without `OriginatorConversationID` → sync `400.002.02` | field is mandatory; we mint a uuid per payout |
| `PartyA=174379` → async `2001` "initiator information is invalid" | initiator `testapi` is **not** attached to the shortcode org — lookup fails before credentials are checked |
| `PartyA=600984` → async `8006` "security credential is locked" | initiator **found** → passed lookup → hit the password lock (so `600984` was the correct `PartyA` for the app as of Dec 10 morning — superseded by `600426` after the app was recreated, see fix below) |
| `8006` | shared sandbox API user `testapi` locks after repeated failed password attempts (ours included — every wrong-PartyA payout counts). Clears with time / Safaricom-side unlock |

**8006 root cause + fix (resolved Dec 10, 2026, no admin unlock needed):**
the `DARAJA_SECURITY_CREDENTIAL` in `.env` was a stale blob encrypted with a
wrong/legacy initiator password — so every B2C attempt registered as a *wrong
password* against `testapi` and kept (re-)tripping the lock, even after
Safaricom-side unlocks. Fixed by regenerating it **self-service**:

1. Portal → Dashboard → **Test Credentials** (shows the preset sandbox
   initiator password and a "Generate Security Credential" tool)
2. Generate with environment = **Sandbox** → fresh 344-char RSA blob
3. Write it into `.env` (value never passes through chat) + align
   `DARAJA_PARTY_A` to the portal's current value (`600426` — the app was
   recreated Dec 10, old `600984` went stale with it)
4. One probe → `ResultCode 0` ✅

**Full product e2e — verified live Dec 10, 2026:** `POST /v1/transfers`
($50 → phone `254708374149`) → `POST …/payout` → real Daraja B2C accepted
(`PAYOUT_SUBMITTED`, conv `AG_20261210_010010031b5hoqay14nx`) → ResultURL
callback through the cloudflared tunnel → **`PAID`**, M-PESA tx
`ULA030GWHY`, 6,330.89 KES delivered. Transfer `334026ff-1819-4eb8-ae7f-baad1716579a`.
The 6-hour lock watcher is retired — its job (detecting the unlock) is done;
probing discipline above still applies if `8006` ever returns.

**Probe discipline while `8006`:** one probe every ~15 min, never a loop —
repeated attempts can keep resetting the lock. The rest of the pipeline
is already proven: OAuth issues tokens, B2C is accepted (HTTP 200 /
`ResponseCode "0"`), ResultURL callbacks arrive through the tunnel and
flip `PAYOUT_SUBMITTED → PAYOUT_FAILED` fail-closed with the real
`resultDesc`.

### STK push (pay-in leg) — RESOLVED Dec 11, 2026 (push 200 + callback funded)

**Outcome: the pay-in leg is proven end to end.** Enabling **M-PESA Express**
on the Daraja app (portal-side, no code change) took the push from
`404.001.03` to **HTTP 200** with a real `CheckoutRequestID`. The funding
callback then moved a live transfer **`AWAITING_FUNDS → QUEUED`** through the
real endpoint, real parser, real correlation and real amount check:

```
POST /api/stk/callback  →  rail "stk" · ws_CO_111220261658083708374149
                        ·  ResultCode 0 · amountKes 25886
transfer: AWAITING_FUNDS → QUEUED · fundedAt set · settlementRef UIMXJ42XF6
```

**Three sandbox limits found along the way (platform, not code):**

1. **Sandbox STK never reaches `ResultCode 0` on its own.** STK Query on our
   earlier pushes returns `1037 "DS timeout user cannot be reached."`; a live
   push sits at `4999 "still under processing"` and then times out the same
   way. There is no handset in the sandbox, so the debit can never happen.
2. **The portal's "M-Pesa Express Simulate" page is documentation only** — a
   canned request/response pair (sample `CallBackURL` is
   `https://mydomain.com/mp…`, timestamped example output) with no Send
   button. Firing it reaches nothing.
3. **The designed demo affordance is the UI button**, not Daraja: the
   transfer card's **"simulate funding callback → QUEUED"**
   (`doFundCallback()` in `web/index.html`) POSTs a genuine STK payload to the
   real `/api/stk/callback` carrying the **real** `CheckoutRequestID` — real
   parser, real correlation, real amount check. Same pattern as the
   nairaline/airtime callback buttons, and scripted in `docs/DEMO.md`.

**Callback routing was mis-routed until commit `f9a683c`:** `stkPush` inherited
`DARAJA_RESULT_URL` (the *B2C* path) as its `CallBackURL`, but an STK payload
nests under `Body.stkCallback` — `parseDarajaCallback` throws on it, the
endpoint answered 400, and the transfer would have hung in `AWAITING_FUNDS`
forever with no visible error. Now derived via `deriveStkCallbackUrl()`
(path swap → `/api/stk/callback`), with `stkPush()` refusing *before any
network call* when no callback URL resolves.

**Idempotency holds:** the real push's eventual `1037` callback hits the
`fundedAt` guard and is answered `already processed` — a replayed or late
callback can never rewrite a funded transfer.

Reachability was also proven independently: an uncorrelated probe through the
cloudflared tunnel → `/api/stk/callback` → parser → correlation returned
`404 unknown checkout` and left the transfer untouched.

#### Diagnosis history (what the push looked like before the portal fix)

The pay-in leg (`POST /v1/transfers/:id/fund` → `stkPush`) is wired end to
end and fails **fail-closed**: a refused push leaves the transfer
`AWAITING_FUNDS` and surfaces Daraja's own `errorCode/errorMessage` instead of
a bare status. Differential probes narrowed the refusal hard:

| Probe | Result | What it establishes |
|---|---|---|
| OAuth → token (28 chars) | HTTP 200 | credentials are valid |
| STK + **fresh** token | `404.001.03 Invalid Access Token` | not expiry, not a stale cache |
| STK + **garbage** token | `404.001.03` — *byte-identical* | STK never reaches a token check our token could pass |
| B2C + **garbage** token | `401.002.01` (echoes the token) | B2C *does* validate → the token genuinely is good |
| B2C + **fresh** token | `400.002.02` (past auth, into business validation) | same token accepted on the other leg |
| STK × shortcodes `174379` / `600426` / `999999` | `404.001.03` ×3 | not shortcode ownership |
| STK × node UA / browser UA | same | not User-Agent, not a WAF challenge |

Two different error families (`401.002.01` vs `404.001.03`) = two different
services; STK's rejects uniformly regardless of input.

**Confirmed:** the app was recreated Dec 10 (org `600984` → `600426`) without
*Lipa na M-Pesa Online / M-PESA Express* ticked, so every STK call failed with
`404.001.03` while B2C — a different, enabled product — sailed through. Every
probe above is consistent with this and nothing else. The user enabled
**M-PESA Express** in the portal on Dec 11 and the push immediately returned
HTTP 200 (see outcome at top of this section).

Also fixed alongside: `DARAJA_PARTY_A` had gone missing from `.env` — restored
to `600426`. It does not affect STK (whose `PartyA` is the sender's MSISDN) but
it silently degraded B2C, which falls back to the shortcode when unset.

## Day-1 checklist

- [x] Faucet tokens on both chains — deployer `0x1ba49504537bf8aEd31318B3Bd9bAaf192F74a0a` funded (100 USDG each)
- [x] `.env` created (never committed — gitignored)
- [x] `forge test` green locally
- [x] Escrow + MemoAnchor deployed on **Robinhood testnet** + **Arbitrum Sepolia** (`scripts/deploy-testnet.ps1` — see deploy record above)
- [x] tUSDG minted/approved, one `createQuote` + `settle` round-trip on-chain — **passed on BOTH chains** (see round-trip record above)
- [x] **Daraja sandbox approved** — all creds in `.env`; live-verified against the real sandbox: OAuth ✓ · B2C accepted ✓ · ResultURL callbacks arrive ✓ · **first `ResultCode 0` product payout → `PAID` (M-PESA tx `ULA030GWHY`, Dec 10 2026)** — the 8006 lock root-caused to a stale SecurityCredential and fixed self-service (see field notes above)
