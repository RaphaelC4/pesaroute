// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/Console.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RemittanceEscrow} from "../src/RemittanceEscrow.sol";
import {MemoAnchor} from "../src/MemoAnchor.sol";

/// @notice Deploys RemittanceEscrow + MemoAnchor (the full PesaRoute pair).
/// @dev Usage:
///   USDG_ADDRESS=0x... PAYOUT_OPERATOR=0x... \
///   forge script script/Deploy.s.sol --rpc-url $RPC --broadcast [--verify]
///   USDG_ADDRESS and PAYOUT_OPERATOR come from .env (USDG_* per network).
contract Deploy is Script {
    function run() external returns (RemittanceEscrow escrow, MemoAnchor anchor) {
        address usdgAddr = vm.envAddress("USDG_ADDRESS");
        address payoutOperator = vm.envAddress("PAYOUT_OPERATOR");

        vm.startBroadcast();
        escrow = new RemittanceEscrow(IERC20(usdgAddr), payoutOperator);
        anchor = new MemoAnchor();
        vm.stopBroadcast();

        console.log("RemittanceEscrow deployed at:", address(escrow));
        console.log("MemoAnchor deployed at:     ", address(anchor));
        console.log("USDG:", usdgAddr);
        console.log("Payout operator:", payoutOperator);
    }
}
