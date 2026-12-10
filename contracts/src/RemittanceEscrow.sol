// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title RemittanceEscrow
/// @author PesaRoute
/// @notice Escrows USDG for a cross-border remittance at a locked quote rate.
///
/// @dev Flow:
///   1. Sender calls {createQuote} — USDG is pulled into escrow, rate locked for `ttl` seconds.
///   2. The payout operator calls {settle} once the off-chain legs (routing, M-PESA payout)
///      are ready — escrow releases USDG to the operator and emits {Settled}.
///   3. If the quote expires unsettled, the sender reclaim funds via {refund}.
///
///   Designed to be small and auditable: one responsibility, no kitchen sink.
contract RemittanceEscrow is ReentrancyGuard, Pausable, Ownable {
    using SafeERC20 for IERC20;

    // ---------------------------------------------------------------- types

    /// @notice A locked rate quote for one transfer.
    /// @param sender       The payer.
    /// @param recipient    Final beneficiary: an MSISDN (M-PESA payout, hashed
    ///                     off-chain) or an 0x wallet (on-chain payout).
    /// @param amountIn     USDG amount escrowed (raw units — USDG has 6 decimals).
    /// @param amountOut    Destination amount in KES minor units (2 decimals).
    /// @param routeId      Identifier of the chosen route from the routing engine.
    /// @param expiresAt    Unix timestamp after which the quote is refundable.
    /// @param settled      Whether the payout has already been released.
    struct Quote {
        address sender;
        address recipient;
        uint256 amountIn;
        uint256 amountOut;
        bytes32 routeId;
        uint256 expiresAt;
        bool settled;
    }

    // -------------------------------------------------------------- storage

    /// @notice USDG token address (set at deployment).
    IERC20 public immutable usdg;

    /// @notice Address allowed to release escrowed funds once payout legs complete.
    address public payoutOperator;

    /// @notice Monotonic quote counter — used to derive unique quote ids.
    uint256 public quoteCount;

    /// @notice quoteId => quote
    mapping(bytes32 => Quote) public quotes;

    // --------------------------------------------------------------- events

    /// @notice Emitted when a quote is created and USDG escrowed.
    event QuoteCreated(
        bytes32 indexed quoteId,
        address indexed sender,
        address indexed recipient,
        uint256 amountIn,
        uint256 amountOut,
        bytes32 routeId,
        uint256 expiresAt
    );

    /// @notice Emitted when escrow is released to the payout operator.
    event Settled(bytes32 indexed quoteId, bytes32 indexed routeId, uint256 amountIn, uint256 amountOut);

    /// @notice Emitted when an expired, unsettled quote is refunded to its sender.
    event Refunded(bytes32 indexed quoteId, uint256 amountIn);

    /// @notice Emitted when the payout operator is rotated.
    event PayoutOperatorUpdated(address indexed previous, address indexed current);

    // ------------------------------------------------------------- modifiers

    /// @notice Restricts a function to the payout operator.
    modifier onlyOperator() {
        require(msg.sender == payoutOperator, "RemittanceEscrow: not operator");
        _;
    }

    // ----------------------------------------------------------- constructor

    /// @param usdg_         USDG token address.
    /// @param payoutOperator_ Address authorized to release settled escrows.
    constructor(IERC20 usdg_, address payoutOperator_) Ownable(msg.sender) {
        require(address(usdg_) != address(0), "RemittanceEscrow: zero token");
        require(payoutOperator_ != address(0), "RemittanceEscrow: zero operator");
        usdg = usdg_;
        payoutOperator = payoutOperator_;
    }

    // -------------------------------------------------------- quote lifecycle

    /// @notice Escrow `amountIn` USDG and lock the quoted rate for `ttl` seconds.
    /// @param recipient  Final beneficiary of the transfer.
    /// @param amountIn   USDG to escrow (pulled from `msg.sender` via {SafeERC20}).
    /// @param amountOut  Destination amount in KES minor units.
    /// @param routeId    Route chosen by the routing engine.
    /// @param ttl        Seconds the quote stays valid (clamped to [60, 1 hour]).
    /// @return quoteId   Unique id of the created quote.
    function createQuote(address recipient, uint256 amountIn, uint256 amountOut, bytes32 routeId, uint256 ttl)
        external
        nonReentrant
        whenNotPaused
        returns (bytes32 quoteId)
    {
        require(recipient != address(0), "RemittanceEscrow: zero recipient");
        require(amountIn > 0, "RemittanceEscrow: zero amount");
        require(amountOut > 0, "RemittanceEscrow: zero payout");

        uint256 ttlClamped = ttl < 60 ? 60 : (ttl > 1 hours ? 1 hours : ttl);
        uint256 expiresAt = block.timestamp + ttlClamped;

        quoteId = keccak256(abi.encode(address(this), ++quoteCount, msg.sender, recipient, amountIn, routeId));
        require(quotes[quoteId].sender == address(0), "RemittanceEscrow: dup id");

        quotes[quoteId] = Quote({
            sender: msg.sender,
            recipient: recipient,
            amountIn: amountIn,
            amountOut: amountOut,
            routeId: routeId,
            expiresAt: expiresAt,
            settled: false
        });

        usdg.safeTransferFrom(msg.sender, address(this), amountIn);

        emit QuoteCreated(quoteId, msg.sender, recipient, amountIn, amountOut, routeId, expiresAt);
    }

    /// @notice Release an escrowed quote to the payout operator after off-chain payout completes.
    /// @dev Deliberately has NO expiry check: an off-chain payout completed just
    ///      before expiry must still be releasable. {settle} and {refund} race
    ///      first-come-first-served — refund burns the quote, so double-release
    ///      is impossible either way. {isSettleable} is an advisory UI view.
    /// @param quoteId The quote to settle.
    function settle(bytes32 quoteId) external nonReentrant onlyOperator {
        Quote storage q = quotes[quoteId];
        require(q.sender != address(0), "RemittanceEscrow: no quote");
        require(!q.settled, "RemittanceEscrow: already settled");

        q.settled = true;

        usdg.safeTransfer(payoutOperator, q.amountIn);

        emit Settled(quoteId, q.routeId, q.amountIn, q.amountOut);
    }

    /// @notice Refund an unsettled quote after it has expired.
    /// @param quoteId The expired quote.
    function refund(bytes32 quoteId) external nonReentrant {
        Quote storage q = quotes[quoteId];
        require(q.sender != address(0), "RemittanceEscrow: no quote");
        require(!q.settled, "RemittanceEscrow: already settled");
        require(block.timestamp > q.expiresAt, "RemittanceEscrow: not expired");
        require(msg.sender == q.sender || msg.sender == owner(), "RemittanceEscrow: not sender");

        q.settled = true; // burn the quote so it can't be refunded twice

        usdg.safeTransfer(q.sender, q.amountIn);

        emit Refunded(quoteId, q.amountIn);
    }

    // ------------------------------------------------------------- admin

    /// @notice Rotate the payout operator (e.g. hot wallet rotation).
    /// @param newOperator New operator address.
    function setPayoutOperator(address newOperator) external onlyOwner {
        require(newOperator != address(0), "RemittanceEscrow: zero operator");
        emit PayoutOperatorUpdated(payoutOperator, newOperator);
        payoutOperator = newOperator;
    }

    /// @notice Pause escrowing in an emergency. Settlement/refunds remain available.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Resume escrowing.
    function unpause() external onlyOwner {
        _unpause();
    }

    // ------------------------------------------------------------- views

    /// @notice Whether a quote can still be settled at the current timestamp.
    /// @param quoteId The quote to check.
    function isSettleable(bytes32 quoteId) external view returns (bool) {
        Quote storage q = quotes[quoteId];
        return q.sender != address(0) && !q.settled && block.timestamp <= q.expiresAt;
    }

    /// @notice Whether a quote can be refunded at the current timestamp.
    /// @param quoteId The quote to check.
    function isRefundable(bytes32 quoteId) external view returns (bool) {
        Quote storage q = quotes[quoteId];
        return q.sender != address(0) && !q.settled && block.timestamp > q.expiresAt;
    }
}
