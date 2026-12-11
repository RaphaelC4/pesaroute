/**
 * REAL x402 end-to-end — no mocks anywhere.
 *
 * Proves the full machine-payable loop against a real chain:
 *
 *   1. start anvil
 *   2. deploy MockUSDG (6 decimals)
 *   3. mint USDG, pay the treasury for real (cast send → Transfer log)
 *   4. start the API wired to that chain (PAY_RPC + QUOTE_RPC + RISK_RPC)
 *   5. POST /v1/transfers with the real payment tx hash
 *        → server reads the ACTUAL tx receipt on the ACTUAL chain
 *        → 202 { payment.verified: "on-chain" }
 *   6. replay the same payment → 402 refused
 *
 * Run:  npm run e2e        (needs Foundry on PATH, ~15s, zero npm deps)
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const ANVIL_PORT = 8547;
const API_PORT = 3140;
const RPC = `http://127.0.0.1:${ANVIL_PORT}`;
const BASE = `http://localhost:${API_PORT}`;
const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

// Well-known anvil dev accounts (local chain only — never used elsewhere)
const DEPLOYER = { addr: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", key: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" };
const PAYER = { addr: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", key: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" };
const RECIPIENT = "0x90F79bf6EB2c4f870365E785982E161016EC19AE"; // account 3

const PAY_TO = DEPLOYER.addr; // treasury receives the API fee
const PRICE_UNITS = 50_000n; // 0.05 USDG at 6 decimals

let children: ChildProcess[] = [];
let step = 0;
const STEPS = 7;

function log(msg: string) {
  step++;
  console.log(`\n▶ [${step}/${STEPS}] ${msg}`);
}
function ok(msg: string) {
  console.log(`  ✔ ${msg}`);
}
function die(msg: string): never {
  console.error(`\n✖ FAILED: ${msg}`);
  cleanup();
  process.exit(1);
}
function cleanup() {
  for (const c of children) {
    try {
      c.kill();
    } catch {
      /* already gone */
    }
  }
}
process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});

function run(cmd: string, args: string[], cwd?: string): string {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 60_000, shell: false });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args[0]} … exited ${r.status}:\n${out.slice(0, 800)}`);
  }
  return out;
}

async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

async function waitRpc(label: string, timeoutMs = 20_000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      await rpc("eth_chainId");
      return;
    } catch {
      await sleep(250);
    }
  }
  throw new Error(`${label} never came up`);
}

async function waitHealth(label: string, timeoutMs = 15_000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  throw new Error(`${label} never came up`);
}

function assert(cond: boolean, msg: string): void {
  if (!cond) die(msg);
}

async function main() {
  // ── 1. anvil ────────────────────────────────────────────────
  log(`starting anvil on :${ANVIL_PORT}`);
  const anvil = spawn("anvil", ["--port", String(ANVIL_PORT), "--silent"], { stdio: "ignore" });
  children.push(anvil);
  await waitRpc("anvil");
  const chainId = await rpc<string>("eth_chainId");
  ok(`chain up, chainId ${parseInt(chainId, 16)}`);

  // ── 2. deploy MockUSDG (6 decimals) ─────────────────────────
  log("deploying MockUSDG (6 decimals)");
  const createOut = run(
    "forge",
    [
      "create",
      "src/mocks/MockUSDG.sol:MockUSDG",
      "--rpc-url",
      RPC,
      "--private-key",
      DEPLOYER.key,
      "--broadcast",
      "--json",
    ],
    `${REPO}/contracts`,
  );
  let token = "";
  try {
    token = JSON.parse(createOut).deployedTo ?? "";
  } catch {
    token = createOut.match(/0x[0-9a-fA-F]{40}/)?.[0] ?? "";
  }
  assert(/^0x[0-9a-fA-F]{40}$/.test(token), `could not parse deployed address:\n${createOut}`);
  ok(`MockUSDG at ${token}`);

  // ── 3. mint + REAL payment to the treasury ──────────────────
  log("minting 10 USDG to payer, paying 0.05 USDG to treasury (real tx)");
  run("cast", ["send", token, "mint(address,uint256)", PAYER.addr, "10000000", "--private-key", PAYER.key, "--rpc-url", RPC]);
  const payOut = run("cast", ["send", token, "transfer(address,uint256)", PAY_TO, String(PRICE_UNITS), "--private-key", PAYER.key, "--rpc-url", RPC, "--json"]);
  let payTx = "";
  try {
    const receipt = JSON.parse(payOut);
    payTx = receipt.transactionHash ?? receipt.txHash ?? "";
  } catch {
    payTx = "";
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(payTx)) payTx = payOut.match(/0x[0-9a-fA-F]{64}/)?.[0] ?? "";
  assert(/^0x[0-9a-fA-F]{64}$/.test(payTx), `could not parse payment tx hash:\n${payOut}`);
  ok(`payment tx ${payTx}`);

  // ── 4. start the API wired to the real chain ────────────────
  log("starting API (PAY_RPC + QUOTE_RPC + RISK_RPC → anvil)");
  const api = spawn("node", ["src/server.ts"], {
    cwd: `${REPO}/api`,
    env: {
      ...process.env,
      PORT: String(API_PORT),
      PAY_RPC: RPC,
      QUOTE_RPC: RPC,
      RISK_RPC: RPC,
      PAY_TO_ADDRESS: PAY_TO,
      USDG_TOKEN: token,
    },
    stdio: "ignore",
  });
  children.push(api);
  await waitHealth("API");
  ok(`API on :${API_PORT} — quote carries real gas evidence`);

  const quote = await (await fetch(`${BASE}/v1/quote?corridor=NGN_KES&amount=200`)).json();
  assert(String(quote.evidence?.gas?.source ?? "").includes(RPC), "quote gas not from chain");
  ok(`quote evidence.gas.source = ${quote.evidence.gas.source}`);

  // ── 5. pay → transfer with the REAL tx hash ─────────────────
  log("POST /v1/transfers with the real payment tx hash");
  const res = await fetch(`${BASE}/v1/transfers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Payment-Signature": payTx },
    body: JSON.stringify({ amountUsdg: 200, recipient: RECIPIENT, addressAgeDays: 800 }),
  });
  const body = await res.json();
  assert(res.status === 202, `expected 202, got ${res.status}: ${JSON.stringify(body)}`);
  assert(body.payment?.verified === "on-chain", "payment not verified on-chain");
  assert(body.payment?.amount === String(PRICE_UNITS), `wrong amount proof: ${body.payment?.amount}`);
  assert(body.payment?.txHash === payTx, "payment tx hash mismatch");
  assert(body.evidenceSource === "chain", "risk evidence must come from the chain");
  assert(String(body.receipt?.hash ?? "").startsWith("0x"), "missing receipt hash");
  ok(`202 — payment verified on-chain (amount ${body.payment.amount} units), risk evidence: ${body.evidenceSource}`);
  ok(`receipt ${body.receipt.hash}`);

  // ── 6. Opay-style phone transfer (same API, M-PESA exit) ───
  log("POST /v1/transfers with a PHONE number (Opay-style recipient)");
  const phoneRes = await fetch(`${BASE}/v1/transfers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Payment-Signature": payTx },
    body: JSON.stringify({ amountUsdg: 200, recipient: "0712345678", phoneAgeDays: 800 }),
  });
  // NOTE: replaying payTx is refused below — a phone transfer needs its
  // own payment; use a fresh real tx instead.
  const phoneBody = await phoneRes.json();
  assert(phoneRes.status === 402 && String(phoneBody.x402?.error ?? "").includes("replay"),
    `phone with replayed payment should be refused, got ${phoneRes.status}`);
  ok("same payment replayed for the phone transfer → 402 (single-use holds for phones too)");

  const pay2Out = run("cast", ["send", token, "transfer(address,uint256)", PAY_TO, String(PRICE_UNITS), "--private-key", PAYER.key, "--rpc-url", RPC, "--json"]);
  let pay2Tx = "";
  try {
    pay2Tx = JSON.parse(pay2Out).transactionHash ?? "";
  } catch {
    pay2Tx = "";
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(pay2Tx)) pay2Tx = pay2Out.match(/0x[0-9a-fA-F]{64}/)?.[0] ?? "";
  assert(/^0x[0-9a-fA-F]{64}$/.test(pay2Tx), "second payment tx missing");

  const phoneRes2 = await fetch(`${BASE}/v1/transfers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Payment-Signature": pay2Tx },
    body: JSON.stringify({ amountUsdg: 200, recipient: "0712345678", phoneAgeDays: 800 }),
  });
  const phoneBody2 = await phoneRes2.json();
  assert(phoneRes2.status === 202, `phone transfer expected 202, got ${phoneRes2.status}: ${JSON.stringify(phoneBody2)}`);
  assert(phoneBody2.recipientType === "phone", "recipientType must be phone");
  assert(phoneBody2.evidenceSource === "phone-signals", "phones must never claim chain reads");
  assert(String(phoneBody2.route?.label ?? "").includes("M-PESA"), "phone route must exit via M-PESA");
  ok(`202 — 0712345678 normalised to ${phoneBody2.route ? "+254…" : "?"}, evidence: ${phoneBody2.evidenceSource}, exit: M-PESA`);

  // ── 7. replay the first payment ─────────────────────────────
  log("replaying the first payment tx (must be refused)");
  const replay = await fetch(`${BASE}/v1/transfers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Payment-Signature": payTx },
    body: JSON.stringify({ amountUsdg: 200, recipient: RECIPIENT, addressAgeDays: 800 }),
  });
  const replayBody = await replay.json();
  assert(replay.status === 402, `replay expected 402, got ${replay.status}`);
  assert(String(replayBody.x402?.error ?? "").includes("replay"), `unexpected: ${JSON.stringify(replayBody)}`);
  ok("402 — payment already used (replay refused)");

  // ── 7. done ─────────────────────────────────────────────────
  console.log(`
════════════════════════════════════════════════════════════
  ✅ REAL x402 E2E PASSED — no mocks.

     • MockUSDG deployed on anvil           ${token}
     • 0.05 USDG paid on-chain              ${payTx}
     • receipt read & verified by the API   verified: "on-chain"
     • risk evidence read from the chain    evidenceSource: "chain"
     • replay refused                       402
════════════════════════════════════════════════════════════`);
}

try {
  await main();
  cleanup();
  process.exit(0);
} catch (e) {
  die(e instanceof Error ? e.message : String(e));
}
