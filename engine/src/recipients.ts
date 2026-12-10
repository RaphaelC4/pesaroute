/**
 * Recipient resolution — Opay-style: send to a **phone number** or a
 * **wallet address**, same product, same flow. The USDG-hub adds a third
 * exit: a **Naira bank account** (phase-2 spoke, mock-backed rail).
 *
 *   "+254712345678" | "0712345678"  →  phone (M-PESA payout via operator)
 *   "0x90F79bf6…"                    →  wallet (on-chain payout)
 *   "ng:0123456789:033"              →  naira (NGN bank payout: NUBAN:bankcode)
 *
 * Phone numbers are normalised to E.164 and checked against the corridor's
 * destination country — a NG→KE transfer to a +234 number is a product
 * error, caught before any payment is taken.
 *
 * Phones never get chain evidence (there is no chain for an MSISDN —
 * see risk.ts phone rules); wallets keep the real chain-read path;
 * naira accounts have no chain either (bank rails, account-format checks only).
 */
import type { Corridor } from "./types.ts";

export type RecipientType = "phone" | "wallet" | "naira";

export interface PhoneRecipient {
  type: "phone";
  /** Normalised E.164, e.g. "+254712345678" — what Daraja's B2C call wants. */
  msisdn: string;
  raw: string;
}

export interface WalletRecipient {
  type: "wallet";
  address: string;
  raw: string;
}

export interface NairaRecipient {
  type: "naira";
  /** 10-digit NUBAN, e.g. "0123456789" — what the payout rail debits to. */
  account: string;
  /** 3-digit CBN bank code, e.g. "033" (Zenith), "044" (GTBank). */
  bankCode: string;
  raw: string;
}

export type Recipient = PhoneRecipient | WalletRecipient | NairaRecipient;

/** Destination country dial code per corridor (recipient side). NG/GH are source. */
const DEST_DIAL: Record<Corridor, string> = {
  NGN_KES: "+254",
  GHS_KES: "+254", // Ghana is corridor #2 (source); destination stays KE
};

const WALLET_RE = /^0x[0-9a-fA-F]{40}$/;
/** Naira exit: `ng:<10-digit NUBAN>:<3-digit bank code>` — strict, fail closed. */
const NAIRA_RE = /^ng:(\d{10}):(\d{3})$/;

/**
 * Normalise a Kenyan phone number to E.164.
 * Accepts: "+254 712 345 678", "254712345678", "0712345678".
 * Returns null for anything that isn't a KE mobile number.
 */
export function normalizeKePhone(raw: string): string | null {
  const digits = raw.replace(/[^\d]/g, "");
  let national = "";
  if (digits.startsWith("254") && digits.length === 12) {
    national = digits;
  } else if (digits.startsWith("0") && digits.length === 10) {
    national = "254" + digits.slice(1);
  } else {
    return null;
  }
  // Kenyan mobile: 2547… / 2541… + 8 digits
  if (!/^254[17]\d{8}$/.test(national)) return null;
  return `+${national}`;
}

/**
 * Detect what the recipient is. Returns null when it's neither a valid
 * wallet, a valid naira account, nor a valid destination-country phone
 * number — callers must reject with a 400 before charging anything.
 */
export function detectRecipient(raw: string, corridor: Corridor = "NGN_KES"): Recipient | null {
  const s = String(raw ?? "").trim();
  if (WALLET_RE.test(s)) return { type: "wallet", address: s, raw: s };

  const naira = s.match(NAIRA_RE);
  if (naira) return { type: "naira", account: naira[1], bankCode: naira[2], raw: s };

  const msisdn = normalizeKePhone(s);
  if (msisdn && msisdn.startsWith(DEST_DIAL[corridor])) {
    return { type: "phone", msisdn, raw: s };
  }
  return null;
}

/** Human-readable hint used in 400 responses. */
export const RECIPIENT_HINT =
  "recipient must be a wallet (0x…), a Kenyan phone number (+2547… / 07…), " +
  "or a naira account (ng:0123456789:033)";
