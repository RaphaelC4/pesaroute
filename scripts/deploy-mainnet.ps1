# PesaRoute MAINNET deploy - RemittanceEscrow + MemoAnchor on Arbitrum One.
# Real ETH is spent here. Reads .env (PRIVATE_KEY, PAYOUT_OPERATOR, RPC, USDG).
# Never prints the key. ASCII-only on purpose: PowerShell 5.1 reads no-BOM files
# as ANSI, and a UTF-8 em-dash (E2 80 94) inside a string decodes to a stray quote.
#
# Usage: powershell -File scripts/deploy-mainnet.ps1 -Confirm [-Verify]
#        -Confirm is required; without it this script only prints the plan.
# Runbook: docs/MAINNET.md
param(
  [switch]$Confirm,
  [switch]$Verify
)
$ErrorActionPreference = "Stop"
Set-Location "$PSScriptRoot\.."

if (-not $Confirm) {
  Write-Output "MAINNET DEPLOY - this spends real ETH for gas."
  Write-Output "Re-run with -Confirm to proceed:  powershell -File scripts/deploy-mainnet.ps1 -Confirm"
  Write-Output "Read docs/MAINNET.md first - the principal is refundable, the gas is not."
  exit 1
}

if (-not (Test-Path .env)) { Write-Output "ERROR: .env missing"; exit 1 }
foreach ($line in Get-Content .env) {
  if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
    [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2])
  }
}
if (-not $env:PRIVATE_KEY -or $env:PRIVATE_KEY -eq "0x...") { Write-Output "ERROR: PRIVATE_KEY not set in .env"; exit 1 }
if (-not $env:PAYOUT_OPERATOR -or $env:PAYOUT_OPERATOR -eq "0x...") { Write-Output "ERROR: PAYOUT_OPERATOR not set in .env"; exit 1 }
if (-not $env:ARBITRUM_ONE_RPC) { Write-Output "ERROR: ARBITRUM_ONE_RPC not set in .env"; exit 1 }
if (-not $env:USDG_ARBITRUM_ONE) { Write-Output "ERROR: USDG_ARBITRUM_ONE not set in .env"; exit 1 }

$rpc = $env:ARBITRUM_ONE_RPC
$usdg = $env:USDG_ARBITRUM_ONE
$deployer = cast wallet address --private-key $env:PRIVATE_KEY
Write-Output "network:  Arbitrum One (42161)"
Write-Output "deployer: $deployer"
Write-Output "operator: $($env:PAYOUT_OPERATOR)"
Write-Output "usdg:     $usdg"

$balBefore = [decimal]::Parse((cast balance $deployer --rpc-url $rpc).Trim())
$usdgRaw = (cast call $usdg "balanceOf(address)(uint256)" $deployer --rpc-url $rpc).Trim()
$usdgBal = [decimal]::Parse(($usdgRaw -split '\s+')[0]) / [decimal]1000000
Write-Output ("balance:  {0} ETH / {1} USDG" -f [math]::Round($balBefore / 1e18, 6), $usdgBal)
if ($balBefore -eq 0) { Write-Output "ERROR: deployer has no ETH on Arbitrum One - gas cannot be paid"; exit 1 }
if ($usdgBal -lt 1) { Write-Output "WARNING: under 1 USDG - you can deploy but the principal test needs >= 1" }

Write-Host ""
Write-Host "=== deploying to Arbitrum One ==="
$env:USDG_ADDRESS = $usdg   # Deploy.s.sol reads this via vm.envAddress
Push-Location contracts
try {
  $forgeArgs = @("script/Deploy.s.sol", "--rpc-url", $rpc, "--private-key", $env:PRIVATE_KEY, "--broadcast")
  if ($Verify) {
    if (-not $env:ETHERSCAN_API_KEY) { Write-Output "ERROR: -Verify needs ETHERSCAN_API_KEY in .env"; exit 1 }
    $forgeArgs += @("--verify", "--verifier", "etherscan", "--verifier-url", "https://api.etherscan.io/v2/api?chainid=42161")
  }
  $out = & forge @forgeArgs 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { Write-Host $out; Write-Host "ERROR: deploy failed"; exit 1 }
} finally {
  Pop-Location
}

$escrow = [regex]::Match($out, "RemittanceEscrow deployed at:\s+0x([0-9a-fA-F]{40})")
$anchor = [regex]::Match($out, "MemoAnchor deployed at:\s+0x([0-9a-fA-F]{40})")
if (-not $escrow.Success -or -not $anchor.Success) { Write-Host $out; Write-Host "ERROR: could not parse addresses"; exit 1 }
$escrowAddr = "0x" + $escrow.Groups[1].Value
$anchorAddr = "0x" + $anchor.Groups[1].Value

# confirm code is actually on-chain (a dry run prints addresses and deploys nothing)
$code1 = cast code $escrowAddr --rpc-url $rpc
$code2 = cast code $anchorAddr --rpc-url $rpc
if ($code1 -eq "0x" -or $code2 -eq "0x") { Write-Output "ERROR: eth_getCode is empty - nothing was deployed"; exit 1 }

$balAfter = [decimal]::Parse((cast balance $deployer --rpc-url $rpc).Trim())
$spent = ($balBefore - $balAfter) / [decimal]1e18

Write-Host ""
Write-Output "OK Arbitrum One (code verified via eth_getCode)"
Write-Output ("gas spent: {0} ETH" -f [math]::Round($spent, 8))
Write-Host ""
Write-Output "=== DEPLOY RECORD (paste into docs/MAINNET.md) ==="
Write-Output "RemittanceEscrow: $escrowAddr"
Write-Output "MemoAnchor:       $anchorAddr"
Write-Output "USDG:             $usdg"
Write-Host ""
Write-Output "=== NEXT (three places, same escrow address) ==="
Write-Output "$escrowAddr -> web/index.html  CHAINS[`"0xa4b1`"].escrow"
Write-Output "$escrowAddr -> .env  ESCROW_ADDRESS=$escrowAddr"
Write-Output "SETTLE_RPC=$rpc"
Write-Output "PAY_RPC=$rpc"
Write-Output "PAY_NETWORK=arbitrum-one"
Write-Output "USDG_TOKEN=$usdg"
Write-Output "SETTLE_PRIVATE_KEY=<operator key>   # must be PAYOUT_OPERATOR, server-side only"
Write-Host ""
Write-Output "explorer: https://arbiscan.io/address/$escrowAddr"
