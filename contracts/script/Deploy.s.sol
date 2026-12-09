// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/Console.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RemittanceEscrow} from "../src/RemittanceEscrow.sol";

/// @notice Deploys RemittanceEscrow.
/// @dev Usage:
///   USDG_ADDRESS=0x... PAYOUT_OPERATOR=0x... \
///   forge script script/Deploy.s.sol --rpc-url $RPC --broadcast --verify
contract Deploy is Script {
    function run() external returns (RemittanceEscrow escrow) {
        address usdgAddr = vm.envAddress("USDG_ADDRESS");
        address payoutOperator = vm.envAddress("PAYOUT_OPERATOR");

        vm.startBroadcast();
        escrow = new RemittanceEscrow(IERC20(usdgAddr), payoutOperator);
        vm.stopBroadcast();

        console.log("RemittanceEscrow deployed at:", address(escrow));
        console.log("USDG:", usdgAddr);
        console.log("Payout operator:", payoutOperator);
    }
}
