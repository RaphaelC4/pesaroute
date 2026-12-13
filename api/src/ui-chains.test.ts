/**
 * UI chain-config regression test.
 *
 * The wallet path in web/index.html hard-codes chain IDs (CHAINS,
 * PAY_NET_CHAIN) that must match the chain IDs the RPCs actually report.
 * docs/TESTNET.md is the ground truth (verified live against both RPCs).
 *
 * This test once caught a typo that made Robinhood-testnet wallet payments
 * impossible: the UI demanded 0xb616 (46614) while the real chain is
 * 0xb626 (46630) — so the network check could never pass and every
 * "pay from wallet" attempt looped on "switch your wallet to that network".
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const repo = join(HERE, "..", "..");
const testnetMd = readFileSync(join(repo, "docs", "TESTNET.md"), "utf8");
const indexHtml = readFileSync(join(repo, "web", "index.html"), "utf8");
const serverTs = readFileSync(join(repo, "api", "src", "server.ts"), "utf8");

/** Column order of the Networks table: Robinhood first, Arbitrum second. */
function groundTruth(): {
  robinhoodId: number;
  arbitrumId: number;
  robinhoodToken: string;
  arbitrumToken: string;
  robinhoodEscrow: string;
  arbitrumEscrow: string;
} {
  const chainRow = testnetMd.split("\n").find((l) => l.startsWith("| Chain ID |"));
  assert.ok(chainRow, "TESTNET.md must document a Chain ID row");
  const ids = [...chainRow.matchAll(/\*\*(\d+)\*\*/g)].map((m) => Number(m[1]));
  assert.equal(ids.length, 2, "Chain ID row must list both chains");

  const tokenRow = testnetMd.split("\n").find((l) => l.startsWith("| **tUSDG**"));
  assert.ok(tokenRow, "TESTNET.md must document a tUSDG row");
  const tokens = [...tokenRow.matchAll(/`(0x[0-9a-fA-F]+)`/g)].map((m) => m[1]);
  assert.equal(tokens.length, 2, "tUSDG row must list both tokens");

  const escrowRow = testnetMd.split("\n").find((l) => l.startsWith("| **RemittanceEscrow**"));
  assert.ok(escrowRow, "TESTNET.md must document a RemittanceEscrow row");
  const escrows = [...escrowRow.matchAll(/`(0x[0-9a-fA-F]+)`/g)].map((m) => m[1]);
  assert.equal(escrows.length, 2, "RemittanceEscrow row must list both chains");

  return {
    robinhoodId: ids[0],
    arbitrumId: ids[1],
    robinhoodToken: tokens[0],
    arbitrumToken: tokens[1],
    robinhoodEscrow: escrows[0],
    arbitrumEscrow: escrows[1],
  };
}

/** Extract `const NAME = { ... };` object literal text from the UI. */
function uiObject(name: string): string {
  const m = indexHtml.match(new RegExp(`const ${name} = \\{([\\s\\S]*?)\\};`));
  assert.ok(m, `web/index.html must define const ${name}`);
  return m[1];
}

/** Parse `"key": { ... }` chain entries: key → { name, token, escrow }. */
function uiChains(): Record<string, { name: string; token: string; escrow: string }> {
  const body = uiObject("CHAINS");
  const out: Record<string, { name: string; token: string; escrow: string }> = {};
  for (const m of body.matchAll(/"(0x[0-9a-fA-F]+)":\s*\{([\s\S]*?)\n  \}/g)) {
    const token = m[2].match(/token:\s*"(0x[0-9a-fA-F]+)"/);
    const escrow = m[2].match(/escrow:\s*"(0x[0-9a-fA-F]+)"/);
    out[m[1].toLowerCase()] = {
      name: m[1],
      token: token ? token[1] : "",
      escrow: escrow ? escrow[1] : "",
    };
  }
  assert.ok(Object.keys(out).length >= 2, "CHAINS must define both testnet chains");
  return out;
}

/** Parse `"network-name": "0xchainid"` entries from PAY_NET_CHAIN. */
function uiPayNets(): Record<string, string> {
  const body = uiObject("PAY_NET_CHAIN");
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/"([^"]+)":\s*"(0x[0-9a-fA-F]+)"/g)) out[m[1]] = m[2].toLowerCase();
  assert.ok(Object.keys(out).length >= 2, "PAY_NET_CHAIN must map both networks");
  return out;
}

const truth = groundTruth();
const chains = uiChains();
const payNets = uiPayNets();

describe("UI chain config matches docs/TESTNET.md ground truth", () => {
  it("CHAINS contains exactly the documented chain IDs", () => {
    const ids = Object.keys(chains).map((h) => parseInt(h, 16)).sort((a, b) => a - b);
    const want = [truth.robinhoodId, truth.arbitrumId].sort((a, b) => a - b);
    assert.deepEqual(ids, want,
      `UI CHAINS ids [${ids}] must equal TESTNET.md ids [${want}] — a wallet asked to switch to a nonexistent chain can never pay`);
  });

  it("PAY_NET_CHAIN robinhood-testnet → the real Robinhood chain ID", () => {
    const hex = payNets["robinhood-testnet"];
    assert.ok(hex, "PAY_NET_CHAIN must map robinhood-testnet");
    assert.equal(parseInt(hex, 16), truth.robinhoodId,
      `robinhood-testnet maps to ${hex} (${parseInt(hex, 16)}) but the RPC reports ${truth.robinhoodId}`);
  });

  it("PAY_NET_CHAIN arbitrum-sepolia → the real Arbitrum Sepolia chain ID", () => {
    const hex = payNets["arbitrum-sepolia"];
    assert.ok(hex, "PAY_NET_CHAIN must map arbitrum-sepolia");
    assert.equal(parseInt(hex, 16), truth.arbitrumId,
      `arbitrum-sepolia maps to ${hex} (${parseInt(hex, 16)}) but the RPC reports ${truth.arbitrumId}`);
  });

  it("every PAY_NET_CHAIN target exists in CHAINS (balance + switch both work)", () => {
    for (const [net, hex] of Object.entries(payNets)) {
      assert.ok(chains[hex], `PAY_NET_CHAIN[${net}] → ${hex} has no CHAINS entry — readBalance would say "wrong network"`);
    }
  });

  it("CHAINS tokens match the documented tUSDG addresses", () => {
    const rh = Object.entries(chains).find(([, v]) => parseInt(v.name, 16) === truth.robinhoodId);
    const arb = Object.entries(chains).find(([, v]) => parseInt(v.name, 16) === truth.arbitrumId);
    assert.ok(rh && arb, "both documented chains must be present");
    assert.equal(rh[1].token, truth.robinhoodToken, "Robinhood tUSDG token mismatch");
    assert.equal(arb[1].token, truth.arbitrumToken, "Arbitrum tUSDG token mismatch");
  });

  it("CHAINS escrow addresses match the documented RemittanceEscrow", () => {
    const rh = Object.entries(chains).find(([, v]) => parseInt(v.name, 16) === truth.robinhoodId);
    const arb = Object.entries(chains).find(([, v]) => parseInt(v.name, 16) === truth.arbitrumId);
    assert.ok(rh && arb, "both documented chains must be present");
    assert.equal(rh[1].escrow, truth.robinhoodEscrow, "Robinhood escrow mismatch — funding would revert");
    assert.equal(arb[1].escrow, truth.arbitrumEscrow, "Arbitrum escrow mismatch — funding would revert");
  });

  it("the API's advertised x402 networks are all mapped in the UI", () => {
    const advertised = [...serverTs.matchAll(/network:\s*PAY_RPC \? "([^"]+)" : "([^"]+)"/g)].flatMap((m) => [m[1], m[2]]);
    assert.ok(advertised.length >= 2, "server.ts must advertise its x402 networks");
    for (const net of advertised) {
      assert.ok(payNets[net], `server advertises network "${net}" but PAY_NET_CHAIN has no mapping — the UI could never pay it`);
    }
  });
});
