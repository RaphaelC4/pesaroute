// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {RemittanceEscrow} from "../src/RemittanceEscrow.sol";
import {MockUSDG} from "../src/mocks/MockUSDG.sol";

contract RemittanceEscrowTest is Test {
    MockUSDG internal usdg;
    RemittanceEscrow internal escrow;

    address internal owner = address(this);
    address internal operator = makeAddr("operator");
    address internal sender = makeAddr("sender");
    address internal recipient = makeAddr("recipient");

    bytes32 internal constant ROUTE = keccak256("robinhood->arbitrum->mpesa");
    uint256 internal constant AMOUNT_IN = 200e6; // 200 USDG (6 decimals, like the real token)
    uint256 internal constant AMOUNT_OUT = 25_600_00; // 25,600.00 KES in minor units

    event QuoteCreated(
        bytes32 indexed quoteId,
        address indexed sender,
        address indexed recipient,
        uint256 amountIn,
        uint256 amountOut,
        bytes32 routeId,
        uint256 expiresAt
    );
    event Settled(bytes32 indexed quoteId, bytes32 indexed routeId, uint256 amountIn, uint256 amountOut);
    event Refunded(bytes32 indexed quoteId, uint256 amountIn);

    function setUp() public {
        usdg = new MockUSDG();
        escrow = new RemittanceEscrow(IERC20(address(usdg)), operator);

        usdg.mint(sender, 1_000e6);
        vm.prank(sender);
        usdg.approve(address(escrow), type(uint256).max);
    }

    // ------------------------------------------------------------- create

    function test_CreateQuote_EscrowsUsdgAndEmits() public {
        // quoteId is derived (keccak) — assert it after the emit instead of predicting it
        vm.expectEmit(false, true, true, false);
        emit QuoteCreated(bytes32(0), sender, recipient, AMOUNT_IN, AMOUNT_OUT, ROUTE, 0);

        vm.prank(sender);
        bytes32 id = escrow.createQuote(recipient, AMOUNT_IN, AMOUNT_OUT, ROUTE, 10 minutes);

        assertEq(usdg.balanceOf(address(escrow)), AMOUNT_IN, "escrow should hold funds");
        assertEq(usdg.balanceOf(sender), 800e6, "sender balance should decrease");

        (address s, address r, uint256 inAmt, uint256 outAmt,, uint256 expiresAt, bool settled) = escrow.quotes(id);
        assertEq(s, sender);
        assertEq(r, recipient);
        assertEq(inAmt, AMOUNT_IN);
        assertEq(outAmt, AMOUNT_OUT);
        assertEq(expiresAt, block.timestamp + 10 minutes);
        assertFalse(settled);
    }

    function test_CreateQuote_ClampsTtl() public {
        vm.prank(sender);
        bytes32 id = escrow.createQuote(recipient, AMOUNT_IN, AMOUNT_OUT, ROUTE, 1); // 1s < min

        (,,,,, uint256 expiresAt,) = escrow.quotes(id);
        assertEq(expiresAt, block.timestamp + 60, "ttl should clamp up to 60s");

        vm.prank(sender);
        bytes32 id2 = escrow.createQuote(recipient, AMOUNT_IN, AMOUNT_OUT, ROUTE, 30 days);

        (,,,,, uint256 expiresAt2,) = escrow.quotes(id2);
        assertEq(expiresAt2, block.timestamp + 1 hours, "ttl should clamp down to 1h");
    }

    function test_CreateQuote_RevertsOnBadInput() public {
        vm.startPrank(sender);
        vm.expectRevert("RemittanceEscrow: zero recipient");
        escrow.createQuote(address(0), AMOUNT_IN, AMOUNT_OUT, ROUTE, 10 minutes);

        vm.expectRevert("RemittanceEscrow: zero amount");
        escrow.createQuote(recipient, 0, AMOUNT_OUT, ROUTE, 10 minutes);

        vm.expectRevert("RemittanceEscrow: zero payout");
        escrow.createQuote(recipient, AMOUNT_IN, 0, ROUTE, 10 minutes);
        vm.stopPrank();
    }

    function test_CreateQuote_RevertsWhenPaused() public {
        escrow.pause();
        vm.prank(sender);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        escrow.createQuote(recipient, AMOUNT_IN, AMOUNT_OUT, ROUTE, 10 minutes);
    }

    // ------------------------------------------------------------- settle

    function test_Settle_ReleasesToOperator() public {
        bytes32 id = _createQuote();

        vm.expectEmit(true, true, true, true);
        emit Settled(id, ROUTE, AMOUNT_IN, AMOUNT_OUT);

        vm.prank(operator);
        escrow.settle(id);

        assertEq(usdg.balanceOf(operator), AMOUNT_IN, "operator receives escrow");
        assertEq(usdg.balanceOf(address(escrow)), 0, "escrow emptied");
    }

    function test_Settle_RevertsForNonOperator() public {
        bytes32 id = _createQuote();
        vm.prank(sender);
        vm.expectRevert("RemittanceEscrow: not operator");
        escrow.settle(id);
    }

    function test_Settle_RevertsTwice() public {
        bytes32 id = _createQuote();
        vm.prank(operator);
        escrow.settle(id);

        vm.prank(operator);
        vm.expectRevert("RemittanceEscrow: already settled");
        escrow.settle(id);
    }

    function test_Settle_RevertsOnUnknownQuote() public {
        vm.prank(operator);
        vm.expectRevert("RemittanceEscrow: no quote");
        escrow.settle(keccak256("nope"));
    }

    // ------------------------------------------------------------- refund

    function test_Refund_AfterExpiry() public {
        bytes32 id = _createQuote();

        vm.warp(block.timestamp + 11 minutes);

        vm.expectEmit(true, true, true, true);
        emit Refunded(id, AMOUNT_IN);

        vm.prank(sender);
        escrow.refund(id);

        assertEq(usdg.balanceOf(sender), 1_000e6, "sender made whole");
        assertEq(usdg.balanceOf(address(escrow)), 0);
    }

    function test_Refund_RevertsBeforeExpiry() public {
        bytes32 id = _createQuote();

        vm.prank(sender);
        vm.expectRevert("RemittanceEscrow: not expired");
        escrow.refund(id);
    }

    function test_Refund_RevertsAfterSettle() public {
        bytes32 id = _createQuote();
        vm.prank(operator);
        escrow.settle(id);

        vm.warp(block.timestamp + 11 minutes);

        vm.prank(sender);
        vm.expectRevert("RemittanceEscrow: already settled");
        escrow.refund(id);
    }

    function test_Refund_RevertsForStranger() public {
        bytes32 id = _createQuote();
        vm.warp(block.timestamp + 11 minutes);

        vm.prank(makeAddr("stranger"));
        vm.expectRevert("RemittanceEscrow: not sender");
        escrow.refund(id);
    }

    // -------------------------------------------------------------- views

    function test_Views_SettleableAndRefundable() public {
        bytes32 id = _createQuote();

        assertTrue(escrow.isSettleable(id), "fresh quote settleable");
        assertFalse(escrow.isRefundable(id), "fresh quote not refundable");

        vm.warp(block.timestamp + 11 minutes);

        assertFalse(escrow.isSettleable(id), "expired quote not settleable");
        assertTrue(escrow.isRefundable(id), "expired quote refundable");
    }

    // -------------------------------------------------------------- admin

    function test_SetPayoutOperator_OnlyOwner() public {
        address next = makeAddr("nextOperator");
        escrow.setPayoutOperator(next);
        assertEq(escrow.payoutOperator(), next);

        vm.prank(sender);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, sender));
        escrow.setPayoutOperator(sender);
    }

    function test_SetPayoutOperator_RevertsOnZero() public {
        vm.expectRevert("RemittanceEscrow: zero operator");
        escrow.setPayoutOperator(address(0));
    }

    // -------------------------------------------------------------- fuzz

    function testFuzz_CreateAndSettle(uint96 amountIn, uint96 amountOut) public {
        vm.assume(amountIn > 0 && amountOut > 0);
        usdg.mint(sender, amountIn);

        vm.prank(sender);
        bytes32 id = escrow.createQuote(recipient, amountIn, amountOut, ROUTE, 10 minutes);

        vm.prank(operator);
        escrow.settle(id);

        assertEq(usdg.balanceOf(operator), amountIn);
        assertEq(usdg.balanceOf(address(escrow)), 0);
    }

    // -------------------------------------------------- edge cases (self-audit)

    function test_Constructor_RevertsOnZeroToken() public {
        vm.expectRevert("RemittanceEscrow: zero token");
        new RemittanceEscrow(IERC20(address(0)), operator);
    }

    function test_Constructor_RevertsOnZeroOperator() public {
        vm.expectRevert("RemittanceEscrow: zero operator");
        new RemittanceEscrow(IERC20(address(usdg)), address(0));
    }

    function test_Refund_ByOwnerOnBehalfOfSender() public {
        // owner may trigger a refund, but funds always go back to the SENDER -
        // the owner path must never be able to intercept value
        bytes32 id = _createQuote();
        vm.warp(block.timestamp + 11 minutes);

        escrow.refund(id); // test contract is the owner

        assertEq(usdg.balanceOf(sender), 1_000e6, "funds returned to sender");
        assertEq(usdg.balanceOf(address(this)), 0, "owner cannot intercept");
    }

    function test_Settle_WorksWhilePaused() public {
        // documented invariant: pause stops NEW escrows only - settlement stays
        // available so funds are never frozen by an emergency pause
        bytes32 id = _createQuote();
        escrow.pause();

        vm.prank(operator);
        escrow.settle(id);

        assertEq(usdg.balanceOf(operator), AMOUNT_IN, "settle available while paused");
    }

    function test_Refund_WorksWhilePaused() public {
        // documented invariant: refunds stay available while paused
        bytes32 id = _createQuote();
        escrow.pause();
        vm.warp(block.timestamp + 11 minutes);

        vm.prank(sender);
        escrow.refund(id);

        assertEq(usdg.balanceOf(sender), 1_000e6, "refund available while paused");
    }

    function test_Unpause_ResumesEscrowing() public {
        escrow.pause();
        escrow.unpause();

        vm.prank(sender);
        escrow.createQuote(recipient, AMOUNT_IN, AMOUNT_OUT, ROUTE, 10 minutes);

        assertEq(usdg.balanceOf(address(escrow)), AMOUNT_IN, "escrow resumed");
    }

    function test_Settle_AllowedAfterExpiry_UntilRefunded() public {
        // Design note: settle() deliberately has NO expiry check - an off-chain
        // payout completed just before expiry must still be releasable.
        // Settle and refund race first-come-first-served; refund burns the quote,
        // so double-release is impossible either way.
        bytes32 id = _createQuote();
        vm.warp(block.timestamp + 11 minutes);

        assertFalse(escrow.isSettleable(id), "view is advisory only");

        vm.prank(operator);
        escrow.settle(id);
        assertEq(usdg.balanceOf(operator), AMOUNT_IN, "expired-but-unrefunded still settles");

        vm.prank(sender);
        vm.expectRevert("RemittanceEscrow: already settled");
        escrow.refund(id);
    }

    function test_Views_UnknownQuoteIsNeither() public view {
        bytes32 id = keccak256("nope");
        assertFalse(escrow.isSettleable(id));
        assertFalse(escrow.isRefundable(id));
    }

    function test_Views_ExpiryBoundary() public {
        bytes32 id = _createQuote();
        (,,,,, uint256 expiresAt,) = escrow.quotes(id);

        vm.warp(expiresAt); // exactly at expiry
        assertTrue(escrow.isSettleable(id), "boundary: settleable at expiresAt");
        assertFalse(escrow.isRefundable(id), "boundary: not refundable at expiresAt");

        vm.warp(expiresAt + 1);
        assertFalse(escrow.isSettleable(id), "one second later: not settleable");
        assertTrue(escrow.isRefundable(id), "one second later: refundable");
    }

    function testFuzz_CreateAndRefund(uint96 amountIn) public {
        vm.assume(amountIn > 0);
        usdg.mint(sender, amountIn);

        vm.prank(sender);
        bytes32 id = escrow.createQuote(recipient, amountIn, AMOUNT_OUT, ROUTE, 10 minutes);

        vm.warp(block.timestamp + 11 minutes);
        vm.prank(sender);
        escrow.refund(id);

        assertEq(usdg.balanceOf(sender), 1_000e6 + uint256(amountIn), "sender made whole");
        assertEq(usdg.balanceOf(address(escrow)), 0, "escrow emptied");
    }

    // ------------------------------------------------------------- helpers

    function _createQuote() internal returns (bytes32) {
        vm.prank(sender);
        return escrow.createQuote(recipient, AMOUNT_IN, AMOUNT_OUT, ROUTE, 10 minutes);
    }
}
