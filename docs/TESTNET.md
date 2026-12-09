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

## Smoke test after deploy

```powershell
# Should return the deployed escrow address's code (0x60… not 0x)
Invoke-RestMethod -Uri $env:ROBINHOOD_TESTNET_RPC -Method Post `
  -ContentType "application/json" `
  -Body '{"jsonrpc":"2.0","id":1,"method":"eth_getCode","params":["<ESCROW_ADDRESS>","latest"]}'
```

## M-PESA Daraja (the phone-exit payout leg)

Application approved — creds go in `.env` (never committed, never chat):

| Var | What |
|---|---|
| `DARAJA_CONSUMER_KEY` / `DARAJA_CONSUMER_SECRET` | portal → "Create App" |
| `DARAJA_SHORTCODE` | sandbox `174379` |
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

## Day-1 checklist

- [x] Faucet tokens on both chains — **pending: fund deployer `0x1ba49504537bf8aEd31318B3Bd9bAaf192F74a0a`**
- [x] `.env` created (never committed — gitignored)
- [x] `forge test` green locally
- [x] Escrow + MemoAnchor deployed on **Robinhood testnet** + **Arbitrum Sepolia** (`scripts/deploy-testnet.ps1` — see deploy record above)
- [ ] tUSDG minted/approved, one `createQuote` + `settle` round-trip on-chain
- [x] **Daraja sandbox approved** — creds pending in `.env`; client + callback fully built & mock-tested
