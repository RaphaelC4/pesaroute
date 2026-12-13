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
const mainnetMd = readFileSync(join(repo, "docs", "MAINNET.md"), "utf8");
const indexHtml = readFileSync(join(repo, "web", "index.html"), "utf8");
const serverTs = readFileSync(join(repo, "api", "src", "server.ts"), "utf8");

/** The mainnet table is one column, so parse it on its own. */
function mainnetTruth(): { id: number; token: string; escrow: string } {
  const chainRow = mainnetMd.split("\n").find((l) => l.startsWith("| Chain ID |"));
  assert.ok(chainRow, "MAINNET.md must document a Chain ID row");
  const idMatch = chainRow.match(/\*\*(\d+)\*\*/);
  assert.ok(idMatch, "MAINNET.md Chain ID row must bold the chain id");

  const tokenRow = mainnetMd.split("\n").find((l) => l.startsWith("| **USDG**"));
  assert.ok(tokenRow, "MAINNET.md must document a USDG row");
  const tokenMatch = tokenRow.match(/`(0x[0-9a-fA-F]{40})`/);
  assert.ok(tokenMatch, "MAINNET.md USDG row must carry a 20-byte address");

  const escrowRow = mainnetMd
    .split("\n")
    .find((l) => l.startsWith("| **RemittanceEscrow**"));
  assert.ok(escrowRow, "MAINNET.md must document a RemittanceEscrow row");
  const escrowMatch = escrowRow.match(/`(0x[0-9a-fA-F]{40})`/);

  return {
    id: Number(idMatch[1]),
    token: tokenMatch[1],
    // empty until the runbook records a real deploy
    escrow: escrowMatch ? escrowMatch[1] : "",
  };
}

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
const main = mainnetTruth();
const mainKey = "0x" + main.id.toString(16);
const chains = uiChains();
const payNets = uiPayNets();

describe("UI chain config matches docs/TESTNET.md ground truth", () => {
  it("CHAINS contains exactly the documented chain IDs (2 testnets + mainnet)", () => {
    const ids = Object.keys(chains).map((h) => parseInt(h, 16)).sort((a, b) => a - b);
    const want = [truth.robinhoodId, truth.arbitrumId, main.id].sort((a, b) => a - b);
    assert.deepEqual(ids, want,
      `UI CHAINS ids [${ids}] must equal the documented ids [${want}] — a wallet asked to switch to a nonexistent chain can never pay`);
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

  it("PAY_NET_CHAIN arbitrum-one → the documented mainnet chain ID", () => {
    const hex = payNets["arbitrum-one"];
    assert.ok(hex, "PAY_NET_CHAIN must map arbitrum-one");
    assert.equal(parseInt(hex, 16), main.id,
      `arbitrum-one maps to ${hex} (${parseInt(hex, 16)}) but docs/MAINNET.md says ${main.id}`);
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

  it("the mainnet entry carries the documented USDG and no invented escrow", () => {
    const chain = chains[mainKey];
    assert.ok(chain, `CHAINS must define ${mainKey} (docs/MAINNET.md)`);
    assert.equal(chain.token, main.token, "Arbitrum One USDG mismatch — payments would be verified against the wrong token");
    // Until the runbook records a deploy, the UI must keep escrow empty so
    // fundEscrow() fails closed instead of pointing at a nonexistent contract.
    assert.equal(chain.escrow, main.escrow,
      main.escrow
        ? "CHAINS escrow must equal the address recorded in docs/MAINNET.md"
        : "docs/MAINNET.md records no deploy — CHAINS escrow must stay empty (fail closed)");
  });

  it("escrow funding follows the network the 402 advertised", () => {
    // The 402 acceptance names the chain this node settles on. On a mainnet
    // node that is not the testnet default, so funding must use it — a
    // hard-coded DEFAULT_CHAIN would escrow real USDG on the wrong chain.
    assert.match(indexHtml, /if \(acc\.network\) payNet = String\(acc\.network\)/,
      "the 402 branch must record acc.network (the settlement chain)");

    const start = indexHtml.indexOf("async function fundEscrow");
    assert.ok(start > 0, "web/index.html must define fundEscrow");
    const body = indexHtml.slice(start, indexHtml.indexOf("async function checkSettlement", start));
    assert.match(body, /PAY_NET_CHAIN\[payNet\]/,
      "fundEscrow must switch to PAY_NET_CHAIN[payNet], not a fixed testnet default");
    assert.doesNotMatch(body, /switchChain\(DEFAULT_CHAIN\)/,
      "a mainnet node would switch the sender back to a testnet");
  });

  it("the API's advertised x402 networks are all mapped in the UI", () => {
    const m = serverTs.match(
      /const PAY_NETWORK\s*=\s*process\.env\.PAY_NETWORK\s*\|\|\s*\(PAY_RPC \? "([^"]+)" : "([^"]+)"\)/,
    );
    assert.ok(m, "server.ts must derive PAY_NETWORK from env with per-mode defaults");
    for (const net of [m![1], m![2]]) {
      assert.ok(payNets[net], `server advertises network "${net}" but PAY_NET_CHAIN has no mapping — the UI could never pay it`);
    }
  });
});
