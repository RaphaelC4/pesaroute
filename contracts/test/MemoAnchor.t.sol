// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MemoAnchor} from "../src/MemoAnchor.sol";

contract MemoAnchorTest is Test {
    MemoAnchor internal anchor;

    bytes32 internal constant HASH_A = keccak256("receipt-a");
    bytes32 internal constant HASH_B = keccak256("receipt-b");

    event MemoAnchored(bytes32 indexed memoHash, uint256 at);

    function setUp() public {
        anchor = new MemoAnchor();
    }

    function test_Anchor_MarksAndEmits() public {
        vm.expectEmit(true, false, false, true);
        emit MemoAnchored(HASH_A, block.timestamp);
        anchor.anchor(HASH_A);

        assertTrue(anchor.isAnchored(HASH_A), "must be anchored after anchor()");
    }

    function test_Anchor_RevertsOnDuplicate() public {
        anchor.anchor(HASH_A);
        vm.expectRevert("MemoAnchor: already anchored");
        anchor.anchor(HASH_A);
    }

    function test_Anchor_IndependentHashes() public {
        anchor.anchor(HASH_A);
        assertFalse(anchor.isAnchored(HASH_B), "other hashes unaffected");
        anchor.anchor(HASH_B);
        assertTrue(anchor.isAnchored(HASH_B));
    }

    function test_IsAnchored_UnknownHashIsFalse() public view {
        assertFalse(anchor.isAnchored(bytes32(0)));
        assertFalse(anchor.isAnchored(keccak256("never-submitted")));
    }

    function test_Anchor_OpenToAnyone() public {
        // anchoring is intentionally permissionless - integrity comes from the
        // hash itself, not from who wrote it (see contract @dev)
        vm.prank(makeAddr("alice"));
        anchor.anchor(HASH_A);

        vm.prank(makeAddr("bob"));
        anchor.anchor(HASH_B);

        assertTrue(anchor.isAnchored(HASH_A), "alice's hash anchored");
        assertTrue(anchor.isAnchored(HASH_B), "bob's hash anchored");
    }

    function testFuzz_AnchorOnce(bytes32 h) public {
        anchor.anchor(h);
        assertTrue(anchor.isAnchored(h));

        vm.expectRevert("MemoAnchor: already anchored");
        anchor.anchor(h);
    }
}
