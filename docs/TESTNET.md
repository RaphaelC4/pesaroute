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

## Deploy commands

```powershell
# 0. setup
Copy-Item .env.example .env   # fill PRIVATE_KEY, PAYOUT_OPERATOR
cd contracts

# 1. test locally first
forge test

# 2. deploy to Robinhood testnet
$env:USDG_ADDRESS = $env:USDG_ROBINHOOD_TESTNET
$env:PAYOUT_OPERATOR = "<your operator address>"
forge script script/Deploy.s.sol --rpc-url $env:ROBINHOOD_TESTNET_RPC --broadcast

# 3. deploy to Arbitrum Sepolia (same bytecode — proves corridor-agnostic)
$env:USDG_ADDRESS = $env:USDG_ARBITRUM_SEPOLIA
forge script script/Deploy.s.sol --rpc-url $env:ARBITRUM_SEPOLIA_RPC --broadcast

# 4. verify (optional, needs ETHERSCAN_API_KEY)
forge script script/Deploy.s.sol --rpc-url $env:ROBINHOOD_TESTNET_RPC --broadcast --verify
```

## Smoke test after deploy

```powershell
# Should return the deployed escrow address's code (0x60… not 0x)
Invoke-RestMethod -Uri $env:ROBINHOOD_TESTNET_RPC -Method Post `
  -ContentType "application/json" `
  -Body '{"jsonrpc":"2.0","id":1,"method":"eth_getCode","params":["<ESCROW_ADDRESS>","latest"]}'
```

## Day-1 checklist

- [ ] Faucet tokens on both chains
- [ ] `.env` created (never committed — gitignored)
- [ ] `forge test` green locally
- [ ] Escrow deployed on **Robinhood testnet** + **Arbitrum Sepolia**
- [ ] tUSDG minted/approved, one `createQuote` + `settle` round-trip on-chain
- [ ] **Daraja sandbox application submitted** (biggest external dependency)
