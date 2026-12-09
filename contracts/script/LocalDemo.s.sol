// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RemittanceEscrow} from "../src/RemittanceEscrow.sol";
import {MockUSDG} from "../src/mocks/MockUSDG.sol";

/// @notice Stand-in payout operator so the demo shows distinct sender/operator balances.
contract DemoOperator {
    function settle(RemittanceEscrow escrow, bytes32 quoteId) external {
        escrow.settle(quoteId);
    }
}

/// @title LocalDemo
/// @notice Full ugly-demo round trip on a local anvil node:
///         deploy -> mint -> approve -> createQuote -> settle -> print balances.
///
/// Usage (terminal 1):  anvil
/// Usage (terminal 2):  forge script script/LocalDemo.s.sol --broadcast --rpc-url http://127.0.0.1:8545
contract LocalDemo is Script {
    function run() external {
        vm.startBroadcast();

        // 1. Deploy token + escrow (operator is a dedicated contract)
        MockUSDG usdg = new MockUSDG();
        DemoOperator operator = new DemoOperator();
        RemittanceEscrow escrow = new RemittanceEscrow(IERC20(address(usdg)), address(operator));

        // 2. Fund the sender: 1,000 USDG (6 decimals)
        address sender = msg.sender;
        address recipient = address(0xBEEF);
        usdg.mint(sender, 1_000e6);
        usdg.approve(address(escrow), type(uint256).max);

        // 3. Sender locks 200 USDG at a quoted rate for Nairobi
        bytes32 routeId = keccak256("rh_arb_curve_mpesa");
        bytes32 quoteId = escrow.createQuote(recipient, 200e6, 25_718_25, routeId, 10 minutes);

        // 4. Payout completes off-chain -> operator releases escrow
        operator.settle(escrow, quoteId);

        vm.stopBroadcast();

        // 5. Print the receipts
        console.log("");
        console.log("=== PesaRoute local demo - round trip complete ===");
        console.log("Escrow:            ", address(escrow));
        console.log("USDG token:        ", address(usdg));
        console.log("Quote id:          ", vm.toString(quoteId));
        console.log("Sender balance:    ", usdg.balanceOf(sender) / 1e6, "USDG");
        console.log("Escrow balance:    ", usdg.balanceOf(address(escrow)) / 1e6, "USDG");
        console.log("Operator received: ", usdg.balanceOf(address(operator)) / 1e6, "USDG");
        console.log("");
        console.log("Flow: createQuote(200 USDG) -> settle() -> operator funded [OK]");
        console.log("");
    }
}
