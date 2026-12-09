# PesaRoute testnet deploy - RemittanceEscrow + MemoAnchor on BOTH testnets.
# Reads .env (PRIVATE_KEY, PAYOUT_OPERATOR, RPCs, USDG_*). Never prints the key.
# ASCII-only on purpose: PowerShell 5.1 reads no-BOM files as ANSI, and a
# UTF-8 em-dash (E2 80 94) inside a string decodes to a stray quote.
# Usage: powershell -File scripts/deploy-testnet.ps1 [-SkipArbitrum] [-SkipRobinhood]
param(
  [switch]$SkipRobinhood,
  [switch]$SkipArbitrum
)
$ErrorActionPreference = "Stop"
Set-Location "$PSScriptRoot\.."

# load .env into process env
if (-not (Test-Path .env)) { Write-Output "ERROR: .env missing"; exit 1 }
foreach ($line in Get-Content .env) {
  if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
    [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2])
  }
}
if (-not $env:PRIVATE_KEY -or $env:PRIVATE_KEY -eq "0x...") { Write-Output "ERROR: PRIVATE_KEY not set in .env"; exit 1 }

$deployer = cast wallet address --private-key $env:PRIVATE_KEY
Write-Output "deployer: $deployer"
$bal1 = [decimal]::Parse((cast balance $deployer --rpc-url $env:ROBINHOOD_TESTNET_RPC).Trim())
$bal2 = [decimal]::Parse((cast balance $deployer --rpc-url $env:ARBITRUM_SEPOLIA_RPC).Trim())
Write-Output "balance robinhood: $([math]::Round($bal1/1e18,6)) ETH"
Write-Output "balance arbitrum:  $([math]::Round($bal2/1e18,6)) ETH"
if ($bal1 -eq 0 -or $bal2 -eq 0) { Write-Output "ERROR: fund the deployer at BOTH faucets first (docs/TESTNET.md)"; exit 1 }

$record = @()

function Deploy-One($name, $rpc, $usdg) {
  Write-Host ""
  Write-Host "=== deploying to $name ==="
  $env:USDG_ADDRESS = $usdg   # Deploy.s.sol reads this via vm.envAddress
  # forge must run inside the Foundry project (contracts/)
  Push-Location contracts
  try {
    $out = forge script script/Deploy.s.sol `
      --rpc-url $rpc `
      --private-key $env:PRIVATE_KEY `
      --broadcast 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { Write-Host $out; Write-Host "ERROR: deploy to $name failed"; exit 1 }
  } finally {
    Pop-Location
  }
  $escrow = [regex]::Match($out, "RemittanceEscrow deployed at:\s+(0x[0-9a-fA-F]{40})").Groups[1].Value
  $anchor = [regex]::Match($out, "MemoAnchor deployed at:\s+(0x[0-9a-fA-F]{40})").Groups[1].Value
  if (-not $escrow -or -not $anchor) { Write-Host $out; Write-Host "ERROR: could not parse addresses for $name"; exit 1 }
  # confirm code is actually on-chain
  $code1 = cast code $escrow --rpc-url $rpc
  $code2 = cast code $anchor --rpc-url $rpc
  if ($code1 -eq "0x" -or $code2 -eq "0x") { Write-Host "ERROR: $name deployed but eth_getCode is empty"; exit 1 }
  Write-Host "OK $name - escrow $escrow, anchor $anchor (code verified via eth_getCode)"
  return @{ name = $name; escrow = $escrow; anchor = $anchor; usdg = $usdg }
}

if (-not $SkipRobinhood) {
  $script:rh = Deploy-One "Robinhood testnet (46630)" $env:ROBINHOOD_TESTNET_RPC $env:USDG_ROBINHOOD_TESTNET
  $record += $rh
}
if (-not $SkipArbitrum) {
  $script:arb = Deploy-One "Arbitrum Sepolia (421614)" $env:ARBITRUM_SEPOLIA_RPC $env:USDG_ARBITRUM_SEPOLIA
  $record += $arb
}

Write-Host ""
Write-Output "=== DEPLOY RECORD (paste into docs/TESTNET.md) ==="
foreach ($r in $record) {
  Write-Output "$($r.name): escrow=$($r.escrow) anchor=$($r.anchor) usdg=$($r.usdg)"
}
