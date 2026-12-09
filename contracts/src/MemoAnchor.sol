// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title MemoAnchor
/// @author PesaRoute
/// @notice Anchors SHA-256 hashes of transfer decision memos on-chain.
///
/// @dev Every transfer PesaRoute creates produces a canonical-JSON receipt
///      (route picked, risk verdict, evidence source, cost, timestamps).
///      Its SHA-256 hash is anchored here so anyone can prove the receipt
///      existed, unchanged, from the anchor's block onward:
///
///        1. API computes hash = SHA-256(canonicalJson(receipt))
///        2. Operator runs script/AnchorMemos.s.sol → {anchor(hash)}
///        3. Anyone recomputes the hash off-chain and checks `anchored(hash)`
///
///      Anchoring is open (anyone may anchor a hash) — integrity comes from
///      the hash itself: change one byte of the receipt and the recomputed
///      hash no longer matches.
contract MemoAnchor {
    /// @notice memoHash => has been anchored.
    mapping(bytes32 => bool) public anchored;

    /// @notice Emitted once per anchored memo.
    /// @param memoHash SHA-256 of the canonical receipt JSON.
    /// @param at       Block timestamp of the anchor.
    event MemoAnchored(bytes32 indexed memoHash, uint256 at);

    /// @notice Anchor a memo hash. Reverts if already anchored (idempotent ledger).
    /// @param memoHash SHA-256 digest of the receipt.
    function anchor(bytes32 memoHash) external {
        require(!anchored[memoHash], "MemoAnchor: already anchored");
        anchored[memoHash] = true;
        emit MemoAnchored(memoHash, block.timestamp);
    }

    /// @notice Whether a memo hash has been anchored.
    /// @param memoHash The digest to check.
    /// @return True if anchored.
    function isAnchored(bytes32 memoHash) external view returns (bool) {
        return anchored[memoHash];
    }
}
