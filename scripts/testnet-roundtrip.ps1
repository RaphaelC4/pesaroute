# PesaRoute testnet round-trip - approve -> createQuote -> settle, on BOTH testnets.
# Proves the escrow does real work with real tUSDG: locks20 USDG, then releases
# it to the payout operator. Prints a paste-ready record for docs/TESTNET.md.
# ASCII-only on purpose: PowerShell 5.1 reads no-BOM files as ANSI.
# Usage: powershell -File scripts/testnet-roundtrip.ps1 [-SkipArbitrum] [-SkipRobinhood]
param(
  [switch]$SkipRobinhood,
  [switch]$SkipArbitrum,
  [double]$AmountUsdg = 20
)
$ErrorActionPreference = "Stop"
Set-Location "$PSScriptRoot\.."

# load .env into process env (never prints values)
if (-not (Test-Path .env)) { Write-Host "ERROR: .env missing"; exit 1 }
foreach ($line in Get-Content .env) {
  if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
    [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2])
  }
}
if (-not $env:PRIVATE_KEY -or $env:PRIVATE_KEY -eq "0x...") {
  Write-Host "ERROR: PRIVATE_KEY not set in .env"; exit 1
}

$sender    = cast wallet address --private-key $env:PRIVATE_KEY
$escrow    = "0x924bF9b5292DaA5DD415119cF909a40aEB8B812C"
$recipient = "0x2222222222222222222222222222222222222222"   # demo wallet recipient
$decimals  = 6
$amountIn  = [string][bigint]([math]::Round($AmountUsdg * [math]::Pow(10, $decimals)))
$amountOut = "257118"   # KES minor units (~2571.18 KES at the engine's rate)
$ttl       = "3600"
$routeId   = (cast format-bytes32-string "arb_curve").Trim()
$quoteTopic = (cast keccak "QuoteCreated(bytes32,address,address,uint256,uint256,bytes32,uint256)").Trim()

Write-Host "sender:   $sender"
Write-Host "escrow:   $escrow"
Write-Host "amountIn: $amountIn (=$AmountUsdg USDG, 6 decimals)"
Write-Host "routeId:  $routeId"

function RoundTrip($name, $rpc, $token) {
  Write-Host ""
  Write-Host "=== $name ==="
  $balRaw = (cast call $token "balanceOf(address)(uint256)" $sender --rpc-url $rpc).Trim()
  $bal = [decimal](($balRaw -split ' ')[0])
  Write-Host "tUSDG before: $bal units ($($bal / 1e6) USDG)"
  if ($bal -lt [decimal]$amountIn) { Write-Host "ERROR: not enough tUSDG on $name"; exit 1 }

  # 1. approve the escrow to pull the escrowed amount
  Write-Host "1/3 approve..."
  $tx1 = cast send $token "approve(address,uint256)" $escrow $amountIn `
    --rpc-url $rpc --private-key $env:PRIVATE_KEY --json | ConvertFrom-Json
  if ($tx1.status -ne "0x1") { Write-Host "ERROR: approve reverted on $name"; exit 1 }
  Write-Host "   approve tx:       $($tx1.transactionHash)"

  # 2. createQuote: pulls amountIn into escrow, locks the route
  Write-Host "2/3 createQuote..."
  $tx2 = cast send $escrow "createQuote(address,uint256,uint256,bytes32,uint256)" `
    $recipient $amountIn $amountOut $routeId $ttl `
    --rpc-url $rpc --private-key $env:PRIVATE_KEY --json | ConvertFrom-Json
  if ($tx2.status -ne "0x1") { Write-Host "ERROR: createQuote reverted on $name"; exit 1 }
  Write-Host "   createQuote tx:   $($tx2.transactionHash)"
  $qlog = $tx2.logs | Where-Object { $_.address -ieq $escrow -and $_.topics[0] -ieq $quoteTopic } | Select-Object -First 1
  if (-not $qlog) { Write-Host "ERROR: QuoteCreated log not found on $name"; exit 1 }
  $quoteId = $qlog.topics[1]
  Write-Host "   quoteId:          $quoteId"

  # 3. settle: operator releases escrowed funds (payout leg completed off-chain)
  Write-Host "3/3 settle..."
  $tx3 = cast send $escrow "settle(bytes32)" $quoteId `
    --rpc-url $rpc --private-key $env:PRIVATE_KEY --json | ConvertFrom-Json
  if ($tx3.status -ne "0x1") { Write-Host "ERROR: settle reverted on $name"; exit 1 }
  Write-Host "   settle tx:        $($tx3.transactionHash)"

  # verify: escrow emptied, quote settled, quoteCount advanced
  $escBalRaw = (cast call $token "balanceOf(address)(uint256)" $escrow --rpc-url $rpc).Trim()
  $escBal = [decimal](($escBalRaw -split ' ')[0])
  $qc = (cast call $escrow "quoteCount()(uint256)" --rpc-url $rpc).Trim()
  $tuple = (cast call $escrow "quotes(bytes32)(address,address,uint256,uint256,bytes32,uint256,bool)" $quoteId --rpc-url $rpc).Trim()
  $settled = $tuple -match ', true\)?$' -or $tuple -match 'true'
  Write-Host "verify: escrow balance=$escBal (expect 0), quoteCount=$qc (expect 1), settled=$settled (expect true)"
  if ($escBal -ne 0 -or $qc -ne "1" -or -not $settled) { Write-Host "ERROR: post-settle verification failed on $name"; exit 1 }

  return [pscustomobject]@{
    name = $name; approve = $tx1.transactionHash; createQuote = $tx2.transactionHash
    settle = $tx3.transactionHash; quoteId = $quoteId
  }
}

$record = @()
if (-not $SkipRobinhood) {
  $record += RoundTrip "Robinhood testnet (46630)" $env:ROBINHOOD_TESTNET_RPC $env:USDG_ROBINHOOD_TESTNET
}
if (-not $SkipArbitrum) {
  $record += RoundTrip "Arbitrum Sepolia (421614)" $env:ARBITRUM_SEPOLIA_RPC $env:USDG_ARBITRUM_SEPOLIA
}

Write-Host ""
Write-Host "=== ROUND-TRIP RECORD (paste into docs/TESTNET.md) ==="
foreach ($r in $record) {
  Write-Host "$($r.name):"
  Write-Host "  approve     $($r.approve)"
  Write-Host "  createQuote $($r.createQuote)  quoteId=$($r.quoteId)"
  Write-Host "  settle      $($r.settle)"
}
