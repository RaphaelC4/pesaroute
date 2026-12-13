/**
 * Escrow funding proofs — the principal really left the sender's wallet.
 *
 * A wallet exit has two on-chain legs the API must prove before money moves:
 *
 *   1. the sender escrowed the principal with
 *      RemittanceEscrow.createQuote(recipient, amountIn, amountOut, routeId, ttl),
 *   2. after the operator settles, the recipient actually received that
 *      principal as a USDG transfer.
 *
 * Like settle.ts, RPC failures THROW so the route wraps them in failClosed():
 * an unreadable chain is a 503 refusal, never a quiet "funded". A readable
 * but non-matching transaction returns ok:false with a reason.
 *
 * Decoding rules follow the deployed contract:
 *   QuoteCreated(bytes32 indexed quoteId, address indexed sender,
 *                address indexed recipient, uint256 amountIn,
 *                uint256 amountOut, bytes32 routeId, uint256 expiresAt)
 *   Transfer(address indexed from, address indexed to, uint256 value)
 */
import type { RpcClient } from "../../engine/src/chain.ts";

/** keccak256("QuoteCreated(bytes32,address,address,uint256,uint256,bytes32,uint256)") */
export const QUOTE_CREATED_TOPIC =
  "0xe3562859e95ea9c4bd1ba5e8f35fa9a8ce707fd64545c1660b6a0d4df89e0587";

/** keccak256("Transfer(address,address,uint256)") — ERC-20 Transfer. */
export const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** bytes4(keccak256("quotes(bytes32)")) — the public mapping getter. */
const QUOTES_SELECTOR = "0x25329eaf";

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const WORD_RE = /^[0-9a-fA-F]{64}$/;

export interface QuoteConfig {
  rpc: RpcClient;
  /** RemittanceEscrow address on the payment chain. */
  escrow: string;
  /** The transfer's wallet address — the quote's beneficiary must match. */
  recipient: string;
  /** Expected escrowed principal in 6-decimal USDG units. */
  amountUsdgUnits: bigint;
}

export interface QuoteDetails {
  txHash: string;
  blockNumber: string;
  quoteId: string;
  sender: string;
  recipient: string;
  /** 6-decimal USDG units, decimal string. */
  amountIn: string;
  /** Quote's destination amount (KES minor units), decimal string. */
  amountOut: string;
  /** The quote's route identifier, bytes32 hex. */
  routeId: string;
  /** Unix seconds after which the quote is refundable. */
  expiresAt: number;
}

export type QuoteVerdict =
  | { ok: true; details: QuoteDetails }
  | { ok: false; reason: string };

export interface Erc20Config {
  rpc: RpcClient;
  /** USDG token contract — only logs from this address count. */
  token: string;
}

export interface Erc20Expectation {
  /** Expected payer (the operator), when known. */
  from?: string;
  /** The transfer's wallet recipient. */
  to: string;
  /** Expected amount in 6-decimal units. */
  amountUnits: bigint;
}

export interface TransferDetails {
  txHash: string;
  blockNumber: string;
  from: string;
  to: string;
  /** 6-decimal units, decimal string. */
  amount: string;
}

export type TransferVerdict =
  | { ok: true; details: TransferDetails }
  | { ok: false; reason: string };

interface ChainLog {
  address: string;
  topics: string[];
  data: string;
}

interface TxReceipt {
  status: string;
  blockNumber: string;
  logs: ChainLog[];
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

/** Addresses sit right-aligned in a 32-byte topic — take the last 20 bytes. */
function addressOf(topic: string | undefined): string | null {
  if (!topic || !WORD_RE.test(topic.replace(/^0x/, ""))) return null;
  return "0x" + topic.replace(/^0x/, "").slice(24).toLowerCase();
}

/**
 * Prove that `txHash` created the expected quote on the configured escrow.
 * Checks the receipt, the QuoteCreated event, the event's recipient/amount,
 * and finally the quote read back through quotes(quoteId) — including that
 * it is still unsettled, so a used quote can never fund a new transfer.
 *
 * Throws on RPC failure (caller must failClosed); ok:false means the chain
 * answered and the answer does not prove this escrow funding.
 */
export async function verifyQuoteCreation(
  cfg: QuoteConfig,
  txHash: string,
): Promise<QuoteVerdict> {
  if (!TX_HASH_RE.test(txHash)) {
    return { ok: false, reason: "malformed quote tx hash" };
  }

  const receipt = await cfg.rpc.call<TxReceipt | null>("eth_getTransactionReceipt", [txHash]);
  if (!receipt) {
    return { ok: false, reason: "quote tx not found on-chain (not mined yet?)" };
  }
  if (receipt.status !== "0x1") {
    return { ok: false, reason: "quote tx failed on-chain (status != 0x1)" };
  }

  const escrow = cfg.escrow.toLowerCase();
  const log = (receipt.logs ?? []).find(
    (l) =>
      l.address?.toLowerCase() === escrow &&
      l.topics?.[0]?.toLowerCase() === QUOTE_CREATED_TOPIC,
  );
  if (!log) {
    return {
      ok: false,
      reason: "no QuoteCreated event from the configured escrow in this tx",
    };
  }

  const quoteId = log.topics[1];
  if (!quoteId || !TX_HASH_RE.test(quoteId)) {
    return { ok: false, reason: "QuoteCreated event has a malformed quoteId" };
  }
  const eventSender = addressOf(log.topics[2]);
  const eventRecipient = addressOf(log.topics[3]);
  if (!eventSender || !eventRecipient) {
    return { ok: false, reason: "QuoteCreated event has malformed party topics" };
  }

  const data = (log.data ?? "").replace(/^0x/, "");
  if (data.length < 4 * 64) {
    return { ok: false, reason: "QuoteCreated event data is truncated" };
  }
  const eventAmountIn = amountOf(data.slice(0, 64));
  const eventAmountOut = amountOf(data.slice(64, 128));
  const eventExpiresAt = amountOf(data.slice(192, 256));
  if (eventAmountIn === null || eventAmountOut === null || eventExpiresAt === null) {
    return { ok: false, reason: "QuoteCreated event amounts are undecodable" };
  }
  if (eventAmountIn !== cfg.amountUsdgUnits) {
    return {
      ok: false,
      reason: `quote escrowed ${eventAmountIn} but the transfer is ${cfg.amountUsdgUnits} USDG units`,
    };
  }
  if (eventRecipient.toLowerCase() !== cfg.recipient.toLowerCase()) {
    return {
      ok: false,
      reason: `quote pays ${eventRecipient}, not the transfer recipient ${cfg.recipient}`,
    };
  }

  // Read the quote back — the event alone could be a lookalike contract.
  const quoteRaw = await cfg.rpc.call<string>("eth_call", [
    { to: cfg.escrow, data: QUOTES_SELECTOR + quoteId.slice(2) },
    "latest",
  ]);
  if (!quoteRaw || quoteRaw === "0x") {
    return { ok: false, reason: "escrow returned no quote for that funding tx" };
  }
  const body = quoteRaw.slice(2);
  if (body.length < 7 * 64) {
    return { ok: false, reason: "escrow quote response is truncated" };
  }
  const words = [0, 1, 2, 3, 4, 5, 6].map((i) => word(quoteRaw, i));
  if (!words.every((w) => WORD_RE.test(w))) {
    return { ok: false, reason: "escrow quote response is malformed" };
  }

  const sender = "0x" + words[0].slice(24).toLowerCase();
  const recipient = "0x" + words[1].slice(24).toLowerCase();
  const amountIn = BigInt("0x" + words[2]);
  const amountOut = BigInt("0x" + words[3]);
  const routeId = "0x" + words[4];
  const expiresAt = Number(BigInt("0x" + words[5]));
  const settled = BigInt("0x" + words[6]) === 1n;

  if (recipient.toLowerCase() !== cfg.recipient.toLowerCase()) {
    return {
      ok: false,
      reason: `quote pays ${recipient}, not the transfer recipient ${cfg.recipient}`,
    };
  }
  if (amountIn !== cfg.amountUsdgUnits) {
    return {
      ok: false,
      reason: `quote escrowed ${amountIn} but the transfer is ${cfg.amountUsdgUnits} USDG units`,
    };
  }
  if (settled) {
    return { ok: false, reason: "escrow quote is already settled" };
  }
  if (sender.toLowerCase() !== eventSender.toLowerCase()) {
    return { ok: false, reason: "quote sender does not match its QuoteCreated event" };
  }

  return {
    ok: true,
    details: {
      txHash,
      blockNumber: receipt.blockNumber,
      quoteId,
      sender,
      recipient,
      amountIn: amountIn.toString(),
      amountOut: amountOut.toString(),
      routeId,
      expiresAt,
    },
  };
}

/**
 * Prove that `txHash` moved exactly `expected.amountUnits` of the configured
 * token from the operator to the transfer's recipient.
 *
 * Throws on RPC failure; ok:false means the receipt is readable but does
 * not prove the payout.
 */
export async function verifyErc20Transfer(
  cfg: Erc20Config,
  txHash: string,
  expected: Erc20Expectation,
): Promise<TransferVerdict> {
  if (!TX_HASH_RE.test(txHash)) {
    return { ok: false, reason: "malformed payout tx hash" };
  }

  const receipt = await cfg.rpc.call<TxReceipt | null>("eth_getTransactionReceipt", [txHash]);
  if (!receipt) {
    return { ok: false, reason: "payout tx not found on-chain (not mined yet?)" };
  }
  if (receipt.status !== "0x1") {
    return { ok: false, reason: "payout tx failed on-chain (status != 0x1)" };
  }

  const token = cfg.token.toLowerCase();
  const log = (receipt.logs ?? []).find(
    (l) =>
      l.address?.toLowerCase() === token &&
      l.topics?.[0]?.toLowerCase() === ERC20_TRANSFER_TOPIC,
  );
  if (!log) {
    return {
      ok: false,
      reason: "no Transfer event from the configured USDG token in this tx",
    };
  }

  const from = addressOf(log.topics[1]);
  const to = addressOf(log.topics[2]);
  if (!from || !to) {
    return { ok: false, reason: "Transfer event has malformed party topics" };
  }
  const data = (log.data ?? "").replace(/^0x/, "");
  if (data.length < 64) {
    return { ok: false, reason: "Transfer event data is truncated" };
  }
  const amount = amountOf(data.slice(0, 64));
  if (amount === null) {
    return { ok: false, reason: "Transfer event amount is undecodable" };
  }

  if (expected.from && from.toLowerCase() !== expected.from.toLowerCase()) {
    return {
      ok: false,
      reason: `payout came from ${from}, not the operator ${expected.from}`,
    };
  }
  if (to.toLowerCase() !== expected.to.toLowerCase()) {
    return {
      ok: false,
      reason: `payout went to ${to}, not the transfer recipient ${expected.to}`,
    };
  }
  if (amount !== expected.amountUnits) {
    return {
      ok: false,
      reason: `payout moved ${amount} but the transfer is ${expected.amountUnits} USDG units`,
    };
  }

  return {
    ok: true,
    details: {
      txHash,
      blockNumber: receipt.blockNumber,
      from,
      to,
      amount: amount.toString(),
    },
  };
}
