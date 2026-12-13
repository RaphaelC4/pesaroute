/**
 * Wallet-exit settlement proof — a real on-chain callback, not a promise.
 *
 * Wallet transfers do not have an M-PESA ResultURL: the payout operator
 * releases the escrowed USDG with RemittanceEscrow.settle(quoteId), then
 * reports that transaction here. We never take the operator's word for it.
 * The tx is read from the chain and must satisfy ALL of:
 *
 *   1. eth_getTransactionReceipt(txHash) exists and status == 0x1
 *   2. the receipt carries a Settled(quoteId, routeId, amountIn, amountOut)
 *      log emitted by the configured escrow contract
 *   3. that quote, read back via quotes(quoteId), has:
 *        - recipient == the transfer's wallet recipient
 *        - amountIn  == the transfer's USDG amount (6-decimal units)
 *        - settled   == true
 *
 * Only then may the API flip QUEUED → PAID. RPC errors THROW so the route
 * wraps them in failClosed(): an unreadable chain is a 503 refusal, never a
 * blind "paid". A well-formed but non-matching tx returns ok:false.
 */
import type { RpcClient } from "../../engine/src/chain.ts";

/** keccak256("Settled(bytes32,bytes32,uint256,uint256)") */
export const SETTLED_TOPIC =
  "0x3d366a4e7a8f55c96fdefb618ae465b00ea521df10c8287a3c1de2305e4aeddd";

/** bytes4(keccak256("quotes(bytes32)")) — the public mapping getter. */
const QUOTES_SELECTOR = "0x25329eaf";

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const WORD_RE = /^[0-9a-fA-F]{64}$/;

export interface SettlementConfig {
  rpc: RpcClient;
  /** RemittanceEscrow address on the payment chain. */
  escrow: string;
  /** The transfer's wallet recipient — the quote's beneficiary must match. */
  recipient: string;
  /** Expected escrowed amount in 6-decimal USDG units. */
  amountUsdgUnits: bigint;
}

export interface SettlementDetails {
  txHash: string;
  blockNumber: string;
  quoteId: string;
  routeId: string;
  sender: string;
  recipient: string;
  /** 6-decimal USDG units, as a decimal string. */
  amountIn: string;
  /** Quote's destination amount (KES minor units), decimal string. */
  amountOut: string;
}

export type SettlementVerdict =
  | { ok: true; details: SettlementDetails }
  | { ok: false; reason: string };

interface SettlementLog {
  address: string;
  topics: string[];
  data: string;
}

interface TxReceipt {
  status: string;
  blockNumber: string;
  logs: SettlementLog[];
}

function word(hex: string, index: number): string {
  return hex.slice(2 + index * 64, 2 + (index + 1) * 64);
}

function amountOf(hex: string): bigint | null {
  try {
    return BigInt("0x" + hex);
  } catch {
    return null;
  }
}

/**
 * Verify a settle transaction against the escrow and the transfer.
 * Throws on RPC failure (caller must failClosed); returns ok:false only
 * for a readable chain answer that does not prove this transfer settled.
 */
export async function verifySettlement(
  cfg: SettlementConfig,
  txHash: string,
): Promise<SettlementVerdict> {
  if (!TX_HASH_RE.test(txHash)) {
    return { ok: false, reason: "malformed settlement tx hash" };
  }

  const receipt = await cfg.rpc.call<TxReceipt | null>("eth_getTransactionReceipt", [txHash]);
  if (!receipt) {
    return { ok: false, reason: "settlement tx not found on-chain (not mined yet?)" };
  }
  if (receipt.status !== "0x1") {
    return { ok: false, reason: "settlement tx failed on-chain (status != 0x1)" };
  }

  const escrow = cfg.escrow.toLowerCase();
  const log = (receipt.logs ?? []).find(
    (l) =>
      l.address?.toLowerCase() === escrow &&
      l.topics?.[0]?.toLowerCase() === SETTLED_TOPIC,
  );
  if (!log) {
    return {
      ok: false,
      reason: "no Settled event from the configured escrow in this tx",
    };
  }

  const quoteId = log.topics[1];
  if (!quoteId || !TX_HASH_RE.test(quoteId)) {
    return { ok: false, reason: "Settled event has a malformed quoteId" };
  }

  const data = (log.data ?? "").replace(/^0x/, "");
  if (data.length < 128) {
    return { ok: false, reason: "Settled event data is truncated" };
  }
  const amountIn = amountOf(data.slice(0, 64));
  const amountOut = amountOf(data.slice(64, 128));
  if (amountIn === null || amountOut === null) {
    return { ok: false, reason: "Settled event amounts are undecodable" };
  }
  if (amountIn !== cfg.amountUsdgUnits) {
    return {
      ok: false,
      reason: `Settled escrowed ${amountIn} but the transfer is ${cfg.amountUsdgUnits} USDG units`,
    };
  }

  // Read the quote back — the event alone does not name the beneficiary.
  const quoteRaw = await cfg.rpc.call<string>("eth_call", [
    { to: cfg.escrow, data: QUOTES_SELECTOR + quoteId.slice(2) },
    "latest",
  ]);
  if (!quoteRaw || quoteRaw === "0x") {
    return { ok: false, reason: "escrow returned no quote for that settlement" };
  }
  const body = quoteRaw.slice(2);
  if (body.length < 7 * 64) {
    return { ok: false, reason: "escrow quote response is truncated" };
  }
  const words = [0, 1, 2, 3, 4, 5, 6].map((i) => word(quoteRaw, i));
  if (!words.every((w) => WORD_RE.test(w))) {
    return { ok: false, reason: "escrow quote response is malformed" };
  }

  const sender = "0x" + words[0].slice(24);
  const recipient = "0x" + words[1].slice(24);
  const quoteAmountIn = BigInt("0x" + words[2]);
  const quoteAmountOut = BigInt("0x" + words[3]);
  const routeId = "0x" + words[4];
  const settled = BigInt("0x" + words[6]) === 1n;

  if (recipient.toLowerCase() !== cfg.recipient.toLowerCase()) {
    return {
      ok: false,
      reason: `quote pays ${recipient}, not the transfer recipient ${cfg.recipient}`,
    };
  }
  if (quoteAmountIn !== cfg.amountUsdgUnits) {
    return {
      ok: false,
      reason: `quote escrowed ${quoteAmountIn} but the transfer is ${cfg.amountUsdgUnits} USDG units`,
    };
  }
  if (!settled) {
    return { ok: false, reason: "escrow quote is not settled" };
  }

  return {
    ok: true,
    details: {
      txHash,
      blockNumber: receipt.blockNumber,
      quoteId,
      routeId,
      sender,
      recipient,
      amountIn: quoteAmountIn.toString(),
      amountOut: quoteAmountOut.toString(),
    },
  };
}
