/**
 * Durable state — transfers + consumed x402 payment nonces.
 *
 * Zero dependencies: `node:sqlite` (DatabaseSync) ships with Node ≥ 22.5 —
 * a real embedded database without a single npm package.
 *
 * Write-through contract: every mutation is persisted before the API
 * responds, and the working set is rehydrated on boot. Consequences:
 *   - a restart never loses an in-flight transfer (level-B approvals and
 *     PAYOUT_SUBMITTED transfers awaiting their ResultURL callback survive)
 *   - a consumed x402 payment nonce can never be replayed after a restart
 *   - if the store cannot open, the API refuses to boot — no amnesiac mode
 *
 * Swap point: the surface is three methods (save / load / consume), so a
 * hosted database later changes nothing above this file.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The transfer record the API serves — persisted whole (payload = JSON). */
export interface Transfer {
  id: string;
  status: string;
  corridor: string;
  recipient: string;
  /** phone = M-PESA, wallet = on-chain USDG, naira = NGN bank, airtime = prepaid top-up. */
  recipientType: "phone" | "wallet" | "naira" | "airtime";
  amountUsdg: number;
  /** KES the recipient gets (from the locked route) — what Daraja pays out. */
  amountOutKes?: number;
  /** NGN the recipient gets on the naira exit (USDG-hub off-ramp spoke). */
  amountOutNgn?: number;
  /** USDG the recipient gets on the on-chain wallet exit (no FX). */
  amountOutUsdg?: number;
  /**
   * The chosen route as bytes32 (the escrow quote's routeId). Written at
   * creation; older transfers derive it from their receipt when served.
   */
  routeId?: string;
  createdAt: number;
  /** Level-B human approval (present only when a REVIEW was approved). */
  approvedBy?: string;
  approvedAt?: number;
  /** M-PESA payout trail (phone exit only). */
  mpesa?: {
    conversationId: string;
    originatorConversationId?: string;
    submittedAt: number;
    transactionId?: string;
    resultDesc?: string;
  };
  /** Naira payout trail (naira exit only — same accepted ≠ paid lifecycle). */
  naira?: {
    traceId: string;
    reference: string;
    submittedAt: number;
    providerReference?: string;
    resultDesc?: string;
  };
  /** Airtime top-up trail (airtime exit only — same lifecycle). */
  airtime?: {
    traceId: string;
    reference: string;
    submittedAt: number;
    providerReference?: string;
    resultDesc?: string;
    /** "vtpass" = the real NGN rail; absent = the modelled AirtimeLine mock. */
    provider?: "vtpass";
    /** VTpass request_id — the key for /requery. */
    requestId?: string;
    /** VTpass serviceID (mtn | glo | airtel | etisalat). */
    serviceID?: string;
  };
  /**
   * Real airtime: the sender's USDG principal + toll, collected on-chain
   * BEFORE the top-up. Rail exits used to charge only the x402 toll and pay
   * from the operator's float; that would make every real top-up a gift.
   */
  prepaid?: {
    /** Principal in USDG (what funds the airtime). */
    usdg: number;
    /** x402 toll in USDG (the API call price). */
    tollUsdg: number;
    txHash?: string;
    /** Payer address — the refund destination on a failed top-up. */
    from?: string;
    verified: "on-chain" | "demo";
  };
  /** A prepaid charge sent back to the payer after a definitive failure. */
  refund?: {
    txHash: string;
    amountUsdg: number;
    at: number;
    reason: string;
  };
  /**
   * Wallet exit — the sender's escrow funding. The principal (amountUsdg)
   * is held by RemittanceEscrow until the API settles it; the x402 fee is a
   * separate payment to the treasury and never part of this record.
   */
  escrow?: {
    quoteId: string;
    createQuoteTx: string;
    sender: string;
    /** 6-decimal USDG units, decimal string. */
    amountIn: string;
    /** KES minor units, decimal string. */
    amountOut: string;
    routeId: string;
    /** Unix seconds. */
    expiresAt: number;
    recordedAt: number;
    /** Written immediately after settle() is mined (before the payout leg). */
    settleTx?: string;
  };
  /**
   * Wallet exit — the verified operator → recipient USDG transfer that
   * completes the payout leg. Written only after the API reads the token's
   * Transfer event back from the chain.
   */
  walletPayout?: {
    txHash: string;
    blockNumber: string;
    from: string;
    to: string;
    /** 6-decimal USDG units, decimal string. */
    amount: string;
    recordedAt: number;
  };
  /**
   * Wallet exit — the verified escrow settlement that turns QUEUED into
   * PAID. Written only after the API reads the Settled event AND the
   * quote's recipient/amount/settled flag back from the chain.
   */
  walletSettlement?: {
    txHash: string;
    blockNumber: string;
    quoteId: string;
    routeId: string;
    sender: string;
    recipient: string;
    /** 6-decimal USDG units, decimal string. */
    amountIn: string;
    /** KES minor units from the locked quote, decimal string. */
    amountOut: string;
    recordedAt: number;
  };
  /**
   * Pay-with (payer side): the sender funded in NGN or KES instead of
   * USDG. Two honest flavours behind the same record:
   *   modelled: true  — reference-rate conversion, USDG settles under the
   *                     hood (demo in-leg, see the pay-with selector)
   *   modelled: false — REAL fiat collection (pay-in): the rail actually
   *                     collected the local amount before payout (the
   *                     x402 fee is embedded in amountLocal)
   * Absent when the payer funded in USDG (the default).
   */
  payWith?: {
    currency: "NGN" | "KES";
    amountLocal: number;
    rate: number;
    modelled: boolean;
    note: string;
  };
  /**
   * Pay-in collection trail (only when payWith.modelled === false): how
   * the fiat was (or is being) collected. The transfer sits in
   * AWAITING_FUNDS until a rail callback funds it, then flips to
   * nextStatus (QUEUED, or REVIEW when the scorer demanded a human).
   */
  payIn?: {
    /** The x402 fee — embedded in payWith.amountLocal, never charged twice. */
    feeUsdg: number;
    /** Where a successful funding callback lands the transfer. */
    nextStatus: "QUEUED" | "REVIEW";
    /** Which collection instrument /fund created. */
    instrument?: "virtual_account" | "stk_push" | "paystack_checkout";
    /** NGN leg: where the sender pays — a virtual account (legacy rail)
     *  or the Paystack checkout paymentUrl. */
    accountNumber?: string;
    bankName?: string;
    /** NGN leg (Paystack checkout): hosted payment page the sender pays on. */
    paymentUrl?: string;
    /** KES leg: STK push correlation id (Daraja CheckoutRequestID). */
    mpesaRequestId?: string;
    /** KES leg: the sender's handset the push was sent to. */
    msisdn?: string;
    initiatedAt?: number;
    /** Set exactly once by a successful funding callback. */
    fundedAt?: number;
    /** What the rail reported as the credit reference (receipt number / tx ref). */
    settlementRef?: string;
  };
}

/** DATA_DB overrides the location (tests point it at temp files). */
const DEFAULT_DB =
  process.env.DATA_DB ??
  join(dirname(fileURLToPath(import.meta.url)), "..", "data", "state.db");

export class StateStore {
  readonly path: string;
  private readonly db: DatabaseSync;

  constructor(path: string = DEFAULT_DB) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS transfers (
        id         TEXT PRIMARY KEY,
        status     TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        payload    TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS used_payments (
        nonce   TEXT PRIMARY KEY,
        used_at INTEGER NOT NULL
      );
    `);
  }

  /** Write-through save — INSERT … ON CONFLICT upserts by transfer id. */
  saveTransfer(t: Transfer): void {
    this.db
      .prepare(
        `INSERT INTO transfers (id, status, updated_at, payload) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status     = excluded.status,
           updated_at = excluded.updated_at,
           payload    = excluded.payload`,
      )
      .run(t.id, t.status, Date.now(), JSON.stringify(t));
  }

  /** Every persisted transfer (boot rehydration). */
  allTransfers(): Transfer[] {
    const rows = this.db.prepare(`SELECT payload FROM transfers`).all() as Array<{
      payload: string;
    }>;
    return rows.map((row) => JSON.parse(row.payload) as Transfer);
  }

  /**
   * Atomically consume an x402 payment nonce.
   * true = first use (accepted) · false = already used (replay → reject).
   * The PRIMARY KEY turns check-and-mark into one race-free statement.
   * Anything other than the UNIQUE violation rethrows — fail closed.
   */
  consumePayment(nonce: string): boolean {
    try {
      this.db
        .prepare(`INSERT INTO used_payments (nonce, used_at) VALUES (?, ?)`)
        .run(nonce, Date.now());
      return true;
    } catch (err) {
      const e = err as { code?: string; message?: string };
      if (e.code === "ERR_SQLITE_ERROR" && e.message?.includes("UNIQUE constraint failed")) {
        return false;
      }
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}

let shared: StateStore | null = null;

/**
 * Process-wide store (path from DATA_DB, default api/data/state.db).
 * Lazy: importing this module alone never touches the disk.
 */
export function getStateStore(): StateStore {
  shared ??= new StateStore();
  return shared;
}
