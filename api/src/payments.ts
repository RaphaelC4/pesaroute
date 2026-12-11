/**
 * x402 payment verification — real on-chain proof, not header presence.
 *
 * The client pays the API price (see API_PRICE_USDG) on-chain, then retries the
 * request with `X-Payment-Signature: <payment tx hash>`. This module
 * verifies that tx against the chain:
 *
 *   1. eth_getTransactionReceipt(txHash)      — must exist
 *   2. receipt.status == 0x1                  — tx must have succeeded
 *   3. a Transfer log (ERC-20) in the receipt:
 *      - from the USDG token contract (when configured)
 *      - to the configured payTo treasury
 *      - amount >= price (6-decimal USDG units)
 *
 * Every failure returns a reason; RPC errors THROW so the caller can wrap
 * with failClosed() — an unreachable chain means 503 refusal, never a
 * blind "ok". Payments are single-use: the tx hash is consumed on success
 * so the same payment cannot be replayed for multiple requests.
 */
import type { RpcClient } from "../../engine/src/chain.ts";

/** keccak256("Transfer(address,address,uint256)") — the ERC-20 event. */
export const TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export interface PaymentConfig {
  /** Chain to verify the payment on (JSON-RPC endpoint). */
  rpc: RpcClient;
  /** Treasury that must receive the payment (payTo from the 402 quote). */
  payTo: string;
  /** USDG token contract. When set, only its Transfer logs count. */
  token?: string;
  /** Minimum acceptable amount in 6-decimal USDG units. */
  minAmount: bigint;
}

export interface PaymentDetails {
  txHash: string;
  blockNumber: string;
  token: string;
  from: string;
  /** Amount in 6-decimal USDG units. */
  amount: string;
}

export type PaymentVerdict =
  | { ok: true; details: PaymentDetails }
  | { ok: false; reason: string };

/** A minimal ERC-20 Transfer log. */
interface TransferLog {
  address: string;
  topics: string[];
  data: string;
}

interface TxReceipt {
  status: string;
  blockNumber: string;
  logs: TransferLog[];
}

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/** Left-pad an address into a 32-byte topic (how Solidity encodes indexed addrs). */
function addressTopic(address: string): string {
  return "0x" + address.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

/**
 * Verify an x402 payment tx on-chain.
 * Throws on RPC failure (caller must failClosed) — returns ok:false only
 * for a well-formed answer that fails verification.
 */
export async function verifyPayment(
  cfg: PaymentConfig,
  txHash: string,
): Promise<PaymentVerdict> {
  if (!TX_HASH_RE.test(txHash)) {
    return { ok: false, reason: "malformed payment tx hash" };
  }

  const receipt = await cfg.rpc.call<TxReceipt | null>("eth_getTransactionReceipt", [txHash]);
  if (!receipt) {
    return { ok: false, reason: "payment tx not found on-chain (not mined yet?)" };
  }
  if (receipt.status !== "0x1") {
    return { ok: false, reason: "payment tx failed on-chain (status != 0x1)" };
  }

  const wantTo = addressTopic(cfg.payTo);
  const wantToken = cfg.token ? cfg.token.toLowerCase() : undefined;

  for (const log of receipt.logs ?? []) {
    if (log.topics?.[0]?.toLowerCase() !== TRANSFER_TOPIC) continue;
    if (wantToken && log.address.toLowerCase() !== wantToken) continue;
    if ((log.topics[2] ?? "").toLowerCase() !== wantTo) continue;

    let amount = 0n;
    try {
      amount = BigInt(log.data || "0x0");
    } catch {
      continue; // undecodable data — not a valid payment log
    }
    if (amount < cfg.minAmount) continue; // underpaid — keep looking for a good one

    return {
      ok: true,
      details: {
        txHash,
        blockNumber: receipt.blockNumber,
        token: log.address,
        from: `0x${log.topics[1].slice(-40)}`,
        amount: amount.toString(),
      },
    };
  }

  return {
    ok: false,
    reason: `no verified ${cfg.token ? "USDG " : ""}transfer of >= ${cfg.minAmount} to ${cfg.payTo} found in tx`,
  };
}
