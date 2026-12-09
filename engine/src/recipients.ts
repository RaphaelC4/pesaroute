/**
 * Recipient resolution — Opay-style: send to a **phone number** or a
 * **wallet address**, same product, same flow.
 *
 *   "+254712345678" | "0712345678"  →  phone (M-PESA payout via operator)
 *   "0x90F79bf6…"                    →  wallet (on-chain payout)
 *
 * Phone numbers are normalised to E.164 and checked against the corridor's
 * destination country — a NG→KE transfer to a +234 number is a product
 * error, caught before any payment is taken.
 *
 * Phones never get chain evidence (there is no chain for an MSISDN —
 * see risk.ts phone rules); wallets keep the real chain-read path.
 */
import type { Corridor } from "./types.ts";

export type RecipientType = "phone" | "wallet";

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

export type Recipient = PhoneRecipient | WalletRecipient;

/** Destination country dial code per corridor (recipient side). NG/GH are source. */
const DEST_DIAL: Record<Corridor, string> = {
  NGN_KES: "+254",
  GHS_KES: "+254", // Ghana is corridor #2 (source); destination stays KE
};

const WALLET_RE = /^0x[0-9a-fA-F]{40}$/;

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
 * wallet nor a valid destination-country phone number — callers must
 * reject with a 400 before charging anything.
 */
export function detectRecipient(raw: string, corridor: Corridor = "NGN_KES"): Recipient | null {
  const s = String(raw ?? "").trim();
  if (WALLET_RE.test(s)) return { type: "wallet", address: s, raw: s };

  const msisdn = normalizeKePhone(s);
  if (msisdn && msisdn.startsWith(DEST_DIAL[corridor])) {
    return { type: "phone", msisdn, raw: s };
  }
  return null;
}

/** Human-readable hint used in 400 responses. */
export const RECIPIENT_HINT =
  "recipient must be a wallet (0x…) or a Kenyan phone number (+2547… / 07…)";
