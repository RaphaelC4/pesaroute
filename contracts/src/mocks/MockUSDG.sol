// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title MockUSDG
/// @notice Test stand-in for Paxos USDG — matches the real token's 6 decimals
///         (see https://docs.paxos.com/guides/stablecoin/usdg/testnet).
/// @dev Testnet-only. Never deploy to mainnet.
contract MockUSDG is ERC20 {
    constructor() ERC20("Paxos USDG (mock)", "USDG") {}

    /// @dev Real USDG uses 6 decimals, not the ERC20 default of 18.
    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice Open mint — anyone can mint test tokens (testnet convenience).
    /// @param to Recipient.
    /// @param amount Amount in USDG units (6 decimals).
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
