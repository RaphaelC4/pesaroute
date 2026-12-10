/**
 * Transfer ledger — append-only JSON files (zero dependencies).
 *
 * Every accepted transfer writes:
 *   - api/data/ledger.json        the full receipt list (audit trail)
 *   - api/data/pending-anchors.json  hashes awaiting on-chain anchoring
 *     (consumed by contracts/script/AnchorMemos.s.sol)
 *
 * Swap for a real DB when this outgrows a file — the API surface stays.
 *
 * Single-writer by design: one API process appends synchronously (safe —
 * JS is single-threaded). Multiple CONCURRENT processes would race the
 * whole-file rewrite, so tests give each file its own LEDGER_DIR.
 */
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TransferReceipt } from "./receipt.ts";

const DATA_DIR = process.env.LEDGER_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const LEDGER_PATH = join(DATA_DIR, "ledger.json");
const PENDING_PATH = join(DATA_DIR, "pending-anchors.json");

function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf8");
}

/** Append a receipt + queue its hash for on-chain anchoring. */
export function appendReceipt(receipt: TransferReceipt, memoHash: string): void {
  const ledger = readJson<TransferReceipt[]>(LEDGER_PATH, []);
  ledger.push(receipt);
  writeJson(LEDGER_PATH, ledger);

  const pending = readJson<{ hashes: string[] }>(PENDING_PATH, { hashes: [] });
  const prefixed = `0x${memoHash}`;
  if (!pending.hashes.includes(prefixed)) {
    pending.hashes.push(prefixed);
    writeJson(PENDING_PATH, pending);
  }
}

/** Full audit trail, newest last. */
export function listReceipts(): TransferReceipt[] {
  return readJson<TransferReceipt[]>(LEDGER_PATH, []);
}

/** One receipt by transfer id. */
export function getReceipt(id: string): TransferReceipt | undefined {
  return listReceipts().find((r) => r.id === id);
}

/** Hashes not yet anchored on-chain (read by the forge anchor script). */
export function pendingAnchors(): string[] {
  return readJson<{ hashes: string[] }>(PENDING_PATH, { hashes: [] }).hashes;
}

const CALLBACK_PATH = join(DATA_DIR, "daraja-callbacks.jsonl");

/**
 * Append one raw Daraja callback outcome (JSONL, one line per callback).
 * Every ResultURL delivery lands here — matched to a transfer or not — so
 * the payout outcome is auditable even when the correlation fails, and
 * diagnostic probes can read their verdict back.
 * Secondary trail: a write failure is logged, never allowed to break the
 * callback response (the transfer state in the store is the source of truth).
 */
export function appendCallback(entry: Record<string, unknown>): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    appendFileSync(CALLBACK_PATH, JSON.stringify({ at: Date.now(), ...entry }) + "\n", "utf8");
  } catch (err) {
    console.error(`callback audit write failed: ${(err as Error).message}`);
  }
}

/** Test helper — wipe the ledger. */
export function resetLedger(): void {
  writeJson(LEDGER_PATH, []);
  writeJson(PENDING_PATH, { hashes: [] });
}
