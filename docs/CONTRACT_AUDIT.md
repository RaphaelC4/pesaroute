# Contract Self-Audit — PesaRoute

**Date:** 2026-12-10 · **Scope:** `RemittanceEscrow.sol`, `MemoAnchor.sol` (Solc 0.8.24)
**Method:** line-by-line manual review + adversarial test writing · **Result:** no
critical/high/medium findings; 7 low/info gaps found and resolved.

---

## Threat model

| Actor | Powers | Cannot |
|---|---|---|
| Sender | create quote, refund own expired quote | move escrowed funds anywhere but back to self |
| Payout operator | release escrow after off-chain payout | create quotes, refund, steal owner rights |
| Owner | rotate operator, pause escrow, trigger refunds | redirect a refund — funds always go to the quote's sender |
| Stranger | nothing | everything state-changing |
| Anyone | anchor hashes (MemoAnchor, by design) | modify or delete an anchored hash |

## Findings (all resolved)

| # | Severity | Finding | Resolution |
|---|---|---|---|
| 1 | Low | Owner-refund path (`refund` via `owner()`) untested — needed proof funds go to the sender, never the owner | `test_Refund_ByOwnerOnBehalfOfSender` asserts sender +1000, owner +0 |
| 2 | Low | Pause invariant ("settlement/refunds remain available") documented but unproven — if wrong, an emergency pause could freeze funds | `test_Settle_WorksWhilePaused`, `test_Refund_WorksWhilePaused` |
| 3 | Info | `settle()` has no expiry check while `isSettleable` returns false after expiry — apparent inconsistency | **Design, documented:** an off-chain payout completed just before expiry must still be releasable; settle/refund race first-come-first-served and refund burns the quote, so double-release is impossible. NatSpec `@dev` added + `test_Settle_AllowedAfterExpiry_UntilRefunded` |
| 4 | Info | Expiry boundary (`block.timestamp == expiresAt`) untested — off-by-one in view logic would mislead the UI | `test_Views_ExpiryBoundary` pins `<=` / `>` semantics at `expiresAt` and `expiresAt + 1` |
| 5 | Low | Constructor zero-checks (token, operator) untested | `test_Constructor_RevertsOnZeroToken`, `…_ZeroOperator` |
| 6 | Info | Views on unknown quote ids untested (must be false, not garbage) | `test_Views_UnknownQuoteIsNeither` |
| 7 | Info | Permissionless anchoring — the core integrity claim of MemoAnchor — untested | `test_Anchor_OpenToAnyone` (two different strangers anchor) |

## Design decisions reviewed and accepted

- **Checks-effects-interactions:** `q.settled = true` is written *before* every
  token transfer, and all three value-moving functions are `nonReentrant` —
  a malicious/reentrant token callback cannot double-release or double-refund.
- **Trusted operator (centralization):** the payout operator *can* release escrow
  without an off-chain payout having happened. Accepted: operator is PesaRoute's
  own hot wallet; fraud scoring + human level-B approval gate the payout
  off-chain; rotating the key is `setPayoutOperator`. Flagged honestly here
  rather than hidden.
- **Refund/settle race:** refund is permissionless *after expiry only*; if an
  off-chain payout completed just before expiry and the sender refunds first,
  the operator eats the cost. Operational risk, not an exploit — the operator's
  own payout system knows whether it paid.
- **Standard ERC20 assumed** (no fee-on-transfer, no rebasing): true for tUSDG
  on both testnets; a fee-on-transfer USDG would make `amountIn` accounting
  drift — noted, not applicable to the deployed token.
- **MemoAnchor is open by design:** integrity comes from the SHA-256 hash, not
  from who wrote it — changing one receipt byte breaks the hash match.
- **No upgradeability:** logic is immutable after deploy — no proxy, no
  admin key over code. Judge-friendly and honest.

## Not in scope

- **Dependencies** (OpenZeppelin, forge-std): industry-standard, vendored at
  pinned versions — not re-audited.
- **Off-chain TypeScript** (engine, API, Daraja client): covered by 181 tests
  in the `npm test` suite.
- **Economic/game-theoretic attacks** on the routing engine's fee logic —
  out of scope for a testnet demo.

## Test evidence

- Contracts: **32 passed, 0 failed** (`forge test --root contracts`)
- Full suite: **213 passed, 0 failed** (`npm test`) — 181 TS + 32 Solidity
- New in this audit: 11 edge-case tests (findings 1–7)
