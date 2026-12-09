// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {MemoAnchor} from "../src/MemoAnchor.sol";

/// @title AnchorMemos
/// @notice Anchors pending transfer-receipt hashes on-chain.
///
///      The API writes pending hashes to api/data/pending-anchors.json
///      (shape: { "hashes": ["0x…", …] }). This script reads that file and
///      anchors every hash that is not yet anchored, making each receipt's
///      integrity provable from the explorer.
///
/// Usage:
///   LEDGER_FILE=../api/data/pending-anchors.json \
///   ANCHOR_ADDRESS=0x...   (optional — reuse an existing anchor) \
///   forge script script/AnchorMemos.s.sol --tc AnchorMemos --broadcast --rpc-url $RPC
contract AnchorMemos is Script {
    function run() external returns (uint256 anchoredCount, uint256 skipped) {
        string memory file = vm.envString("LEDGER_FILE");
        string memory raw = vm.readFile(file);
        string[] memory hashes = vm.parseJsonStringArray(raw, ".hashes");

        address existing = vm.envOr("ANCHOR_ADDRESS", address(0));

        vm.startBroadcast();
        MemoAnchor anchor = existing == address(0) ? new MemoAnchor() : MemoAnchor(existing);

        for (uint256 i = 0; i < hashes.length; i++) {
            bytes32 h = vm.parseBytes32(hashes[i]);
            if (anchor.isAnchored(h)) {
                skipped++;
                continue;
            }
            anchor.anchor(h);
            anchoredCount++;
        }
        vm.stopBroadcast();

        console.log("Anchor contract:", address(anchor));
        console.log("Anchored:       ", anchoredCount);
        console.log("Already done:   ", skipped);
    }
}
