#!/usr/bin/env node
/**
 * dev-stack - start the API plus every mock rail the .env points at, in one
 * command, so a payout leg can never fail with "network failure: fetch failed"
 * just because the mock rail was not running.
 *
 *   npm run dev:stack
 *
 * What it does:
 *   1. Reads .env (process env wins, so PORT=... overrides still work).
 *   2. Starts a mock rail only when its *_BASE_URL points at loopback:
 *        NAIRALINE_BASE_URL   -> api/src/mocks/nairaline.ts  (default 3155)
 *        AIRTIMELINE_BASE_URL -> api/src/mocks/airtime.ts    (default 3156)
 *        PAYIN_NGN_BASE_URL   -> api/src/mocks/payin.ts      (default 3157)
 *        DARAJA_BASE_URL      -> api/src/mocks/daraja.ts     (default 3125)
 *      An external URL (e.g. Safaricom sandbox) is left alone and shown as
 *      "external" - no mock is started for it.
 *   3. If .env has no AIRTIMELINE_* at all, starts the airtime mock on 3156
 *      and injects AIRTIMELINE_BASE_URL + dummy key/secret into the API child
 *      only. Nothing is written to .env; the fallback is printed at startup.
 *   4. Starts the API (same command as `npm run dev:api`) and waits for
 *      /health, then keeps streaming every child's output with a prefix.
 *
 * Ctrl+C stops everything this script started. Ports already in use are
 * treated as "already up" and left running - this script never kills a
 * process it did not spawn.
 *
 * Mock rails never move real money. They exist to exercise the fail-closed
 * payout lifecycle (submit -> accepted -> callback -> PAID/FAILED).
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Minimal .env reader: KEY=VALUE, optional quotes, # comments. */
function readEnvFile(path) {
  const out = {};
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (
      v.length >= 2 &&
      ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
    ) {
      v = v.slice(1, -1);
    }
    out[m[1]] = v;
  }
  return out;
}

const fileEnv = readEnvFile(join(ROOT, ".env"));
/** Real process env wins over .env, same rule as --env-file. */
const env = { ...fileEnv, ...process.env };

/** Port when the URL points at this machine, else 0 (external). */
function loopbackPort(raw) {
  if (!raw) return 0;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return 0;
  }
  const host = u.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return 0;
  const p = Number(u.port || (u.protocol === "https:" ? 443 : 80));
  return Number.isFinite(p) && p > 0 ? p : 0;
}

function portOpen(port, timeoutMs = 700) {
  return new Promise((done) => {
    const sock = connect({ port, host: "127.0.0.1" });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      done(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

async function waitForPort(port, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await portOpen(port)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${label} did not accept connections on :${port} within ${timeoutMs}ms`);
}

const children = [];
let shuttingDown = false;

function pump(name, stream, sink) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (line.length) sink.write(`[${name}] ${line}\n`);
    }
  });
  stream.on("end", () => {
    if (buf.length) sink.write(`[${name}] ${buf}\n`);
  });
}

function start(name, args, cwd, extraEnv, opts = {}) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  pump(name, child.stdout, process.stdout);
  pump(name, child.stderr, process.stderr);
  child.on("exit", (code, signal) => {
    const how = signal ? `signal ${signal}` : `code ${code}`;
    if (shuttingDown) return;
    console.log(`[${name}] exited (${how})`);
    if (opts.critical) shutdown(code === 0 ? 0 : 1);
  });
  children.push(child);
  return child;
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("\nstopping dev stack...");
  for (const child of children) {
    try {
      child.kill();
    } catch {
      // already gone
    }
  }
  setTimeout(() => process.exit(code), 400);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

// ---- what to run ---------------------------------------------------------
const apiPort = Number(env.PORT || 3000);

/** Rail definitions: mock file + the env var that says where the API looks. */
const railDefs = [
  {
    name: "naira",
    label: "NairaLine",
    file: "api/src/mocks/nairaline.ts",
    urlEnv: "NAIRALINE_BASE_URL",
    fallbackPort: 3155,
    inject: {},
  },
  {
    name: "airtime",
    label: "AirtimeLine",
    file: "api/src/mocks/airtime.ts",
    urlEnv: "AIRTIMELINE_BASE_URL",
    fallbackPort: 3156,
    // The airtime spoke is only reachable when credentials exist. With no
    // AIRTIMELINE_* in .env, start the mock and hand the API dummy creds
    // (child env only - .env stays untouched).
    fallbackEnv: (port) => ({
      AIRTIMELINE_BASE_URL: `http://127.0.0.1:${port}`,
      AIRTIMELINE_API_KEY: env.AIRTIMELINE_API_KEY || "dev-mock-key",
      AIRTIMELINE_API_SECRET: env.AIRTIMELINE_API_SECRET || "dev-mock-secret",
    }),
  },
  {
    name: "payin",
    label: "Payin NGN",
    file: "api/src/mocks/payin.ts",
    urlEnv: "PAYIN_NGN_BASE_URL",
    fallbackPort: 3157,
    inject: {},
  },
  {
    name: "daraja",
    label: "Daraja (M-PESA)",
    file: "api/src/mocks/daraja.ts",
    urlEnv: "DARAJA_BASE_URL",
    fallbackPort: 3125,
    inject: {},
  },
];

const railEnvForApi = {};
const plan = [];

for (const def of railDefs) {
  const configured = env[def.urlEnv];
  const externalPort = loopbackPort(configured);

  if (configured && !externalPort) {
    plan.push({ ...def, mode: "external", port: 0, url: configured });
    continue;
  }

  if (configured && externalPort) {
    plan.push({ ...def, mode: "mock", port: externalPort, url: configured });
    continue;
  }

  // Not configured at all: only airtime gets a demo fallback (the other
  // spokes need real partner credentials before a mock makes sense).
  if (def.fallbackEnv) {
    const port = def.fallbackPort;
    plan.push({ ...def, mode: "mock-fallback", port, url: `http://127.0.0.1:${port}` });
    Object.assign(railEnvForApi, def.fallbackEnv(port));
  }
}

// ---- print the plan ------------------------------------------------------
console.log("PesaRoute dev stack");
console.log(`  repo  ${ROOT}`);
console.log(`  api   http://localhost:${apiPort}  (PORT=${apiPort})`);
for (const p of plan) {
  const where = p.mode === "external" ? p.url : `http://127.0.0.1:${p.port}`;
  const kind =
    p.mode === "external"
      ? "external - left alone"
      : p.mode === "mock-fallback"
        ? "mock (no AIRTIMELINE_* in .env - demo only)"
        : "mock";
  console.log(`  rail  ${p.label.padEnd(16)} ${where.padEnd(32)} ${kind}`);
}
if (Object.keys(railEnvForApi).length) {
  console.log("  note  airtime mock creds are injected into the API child only; .env is untouched");
}
console.log("");

// ---- start the rails -----------------------------------------------------
for (const p of plan) {
  if (p.mode === "external") continue;
  if (await portOpen(p.port)) {
    console.log(`  = ${p.label} already listening on :${p.port} - reusing it`);
    continue;
  }
  console.log(`  + ${p.label} mock on :${p.port}`);
  start(p.name, [p.file, String(p.port)], ROOT, {});
}

try {
  await Promise.all(
    plan
      .filter((p) => p.mode !== "external")
      .map((p) => waitForPort(p.port, `${p.label} mock`)),
  );
} catch (err) {
  console.error(`\ndev stack failed: ${err.message}`);
  shutdown(1);
  throw err;
}

// ---- start the API -------------------------------------------------------
if (await portOpen(apiPort)) {
  console.log(`  = API already listening on :${apiPort} - reusing it (restart it to pick up injected env)`);
} else {
  console.log(`  + API on :${apiPort}`);
  start("api", ["--env-file-if-exists=../.env", "src/server.ts"], join(ROOT, "api"), railEnvForApi, {
    critical: true,
  });
  await waitForPort(apiPort, "API", 20000);
}

// Confirm it is our API, not just any listener.
try {
  const res = await fetch(`http://127.0.0.1:${apiPort}/health`);
  const body = await res.json();
  console.log(`  ok  /health -> ${JSON.stringify(body)}`);
} catch (err) {
  console.error(`  !! /health failed: ${err.message}`);
}

console.log("");
console.log("ready. mocks do not move money - they exercise fail-closed payouts.");
console.log("Ctrl+C stops everything this script started.");
console.log("");
