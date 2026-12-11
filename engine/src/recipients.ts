/**
 * Recipient resolution — Opay-style: send to a **phone number** or a
 * **wallet address**, same product, same flow. The USDG-hub adds exits:
 * a **Naira bank account** and **prepaid airtime** (phase-2 spokes,
 * mock-backed rails).
 *
 *   "+254712345678" | "0712345678"  →  phone (M-PESA payout via operator)
 *   "0x90F79bf6…"                    →  wallet (on-chain payout)
 *   "ng:0123456789:033"              →  naira (NGN bank payout: NUBAN:bankcode)
 *   "air:+254712345678"              →  airtime KES (prepaid top-up for a KE SIM)
 *   "air:+2348031234567"             →  airtime NGN (prepaid top-up for a NG SIM —
 *                                       the "send airtime home" spoke; the credit
 *                                       currency FOLLOWS THE SIM prefix)
 *
 * Phone numbers are normalised to E.164 and checked against the corridor's
 * destination country — a NG→KE transfer to a +234 number is a product
 * error, caught before any payment is taken. Airtime is the exception:
 * `air:` tops up a SIM, and a Nigerian sender sending airtime BACK HOME
 * targets a +234 SIM — so the airtime exit accepts the corridor's
 * destination SIM (KES credit) or a Nigerian SIM (NGN credit), and the
 * currency follows the prefix. Anything else still fails closed.
 *
 * Phones and airtime never get chain evidence (there is no chain for an
 * MSISDN — see risk.ts phone rules); wallets keep the real chain-read path;
 * naira accounts have no chain either (bank rails, account-format checks only).
 */
import type { Corridor } from "./types.ts";

export type RecipientType = "phone" | "wallet" | "naira" | "airtime";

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

export interface AirtimeRecipient {
  type: "airtime";
  /** Normalised E.164 — the SIM that receives the prepaid credit. */
  msisdn: string;
  /** Prepaid credit currency — follows the SIM: +234 → NGN, +254 → KES. */
  currency: "KES" | "NGN";
  raw: string;
}

export type Recipient = PhoneRecipient | WalletRecipient | NairaRecipient | AirtimeRecipient;

/** Destination country dial code per corridor (recipient side). NG/GH are source. */
const DEST_DIAL: Record<Corridor, string> = {
  NGN_KES: "+254",
  GHS_KES: "+254", // Ghana is corridor #2 (source); destination stays KE
  // Reverse corridor destination is Nigeria — but Nigeria has no phone
  // payout rail here: normalizeKePhone only ever yields +254, so a +254
  // phone fails this prefix and a +234 phone never normalises. Plain
  // phones are rejected by construction; the reverse exits are exactly
  // ng: (bank), air:+234 (NGN airtime) and 0x wallets.
  KES_NGN: "+234",
};

const WALLET_RE = /^0x[0-9a-fA-F]{40}$/;
/** Naira exit: `ng:<10-digit NUBAN>:<3-digit bank code>` — strict, fail closed. */
const NAIRA_RE = /^ng:(\d{10}):(\d{3})$/;
/** Airtime exit: `air:<phone>` — prefix keeps the exit unambiguous (a bare phone is M-PESA cash). */
const AIRTIME_RE = /^air:(.+)$/;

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
 * Normalise a Nigerian phone number to E.164.
 * Accepts: "+234 803 123 4567", "08031234567", "2348031234567".
 * Returns null for anything that isn't an NG mobile number.
 */
export function normalizeNgPhone(raw: string): string | null {
  const digits = raw.replace(/[^\d]/g, "");
  let national = "";
  if (digits.startsWith("234") && digits.length === 13) {
    national = digits;
  } else if (digits.startsWith("0") && digits.length === 11) {
    national = "234" + digits.slice(1);
  } else {
    return null;
  }
  // Nigerian mobile: 234 70… / 80… / 90… + 9 digits (10 national digits)
  if (!/^234[789]\d{9}$/.test(national)) return null;
  return `+${national}`;
}

/**
 * Detect what the recipient is. Returns null when it's neither a valid
 * wallet, a valid naira account, a valid airtime target, nor a valid
 * destination-country phone number — callers must reject with a 400 before
 * charging anything.
 */
export function detectRecipient(raw: string, corridor: Corridor = "NGN_KES"): Recipient | null {
  const s = String(raw ?? "").trim();
  if (WALLET_RE.test(s)) return { type: "wallet", address: s, raw: s };

  const naira = s.match(NAIRA_RE);
  if (naira) return { type: "naira", account: naira[1], bankCode: naira[2], raw: s };

  const airtime = s.match(AIRTIME_RE);
  if (airtime) {
    // "air:" is a prefix, never a bypass: the inner number must be a real
    // SIM — the corridor's destination SIM (KES credit) or a Nigerian SIM
    // (NGN credit, the send-airtime-home spoke). Currency follows the SIM.
    const inner = airtime[1];
    const ke = normalizeKePhone(inner);
    if (ke && ke.startsWith(DEST_DIAL[corridor])) {
      return { type: "airtime", msisdn: ke, currency: "KES", raw: s };
    }
    const ng = normalizeNgPhone(inner);
    if (ng) return { type: "airtime", msisdn: ng, currency: "NGN", raw: s };
    return null;
  }

  const msisdn = normalizeKePhone(s);
  if (msisdn && msisdn.startsWith(DEST_DIAL[corridor])) {
    return { type: "phone", msisdn, raw: s };
  }
  return null;
}

/** Human-readable hint used in 400 responses. */
export const RECIPIENT_HINT =
  "recipient must be a wallet (0x…), a Kenyan phone number (+2547… / 07…), " +
  "a naira account (ng:0123456789:033), or an airtime top-up " +
  "(air:+254712345678 in KES, air:+2348031234567 in NGN)";

/** Same hint, corridor-aware: the reverse corridor pays out in Nigeria,
 *  where this product has no phone rail — steer to bank / airtime / wallet. */
export function recipientHint(corridor: Corridor): string {
  if (corridor === "KES_NGN") {
    return (
      "recipient must be a wallet (0x…), a naira account (ng:0123456789:033), " +
      "or NGN airtime (air:+2348031234567) — the KES→NGN corridor pays out in Nigeria " +
      "(Kenyan phones belong to the NGN_KES corridor)"
    );
  }
  return RECIPIENT_HINT;
}
