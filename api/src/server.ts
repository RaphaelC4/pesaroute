/**
 * PesaRoute API — REST + x402 machine-payable payments.
 *
 * Zero dependencies: node:http only.
 *
 * Flow:
 *   POST /v1/transfers            → 402 Payment Required (x402 quote)
 *   POST /v1/transfers (paid)     → 202 Accepted { transfer_id, status }
 *   GET  /v1/transfers/:id        → transfer status
 *   GET  /health                  → ok
 *
 * Run: npm run dev -w @pesaroute/api
 */
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getQuotes, getQuotesAsync, USDG_TO_NGN, FX } from "../../engine/src/router.ts";
import { assessRisk } from "../../engine/src/risk.ts";
import { detectRecipient, recipientHint, type Recipient } from "../../engine/src/recipients.ts";
import { failClosed } from "../../engine/src/guard.ts";
import { createRpc, gatherEvidence } from "../../engine/src/chain.ts";
import { CORRIDORS, type RiskInput, type Corridor } from "../../engine/src/types.ts";
import { runAgentPlan } from "../../agent/src/plan.ts";
import { receiptHash, verifyReceipt, type TransferReceipt } from "./receipt.ts";
import { appendReceipt, listReceipts, getReceipt, appendCallback } from "./ledger.ts";
import { verifyPayment } from "./payments.ts";
import { verifySettlement } from "./settle.ts";
import { verifyQuoteCreation, verifyErc20Transfer } from "./escrow.ts";
import { castSend, settlePrivateKeyFromEnv, SignerUnavailableError } from "./signer.ts";
import { b2cPayment, darajaConfigFromEnv, parseDarajaCallback, stkPush, parseStkCallback } from "./mpesa.ts";
import {
  nairaPayout,
  nairaRequery,
  nairaConfigFromEnv,
  isEphemeralCallbackHost,
  parseNairaCallback,
  verifyNairalineSignature,
} from "./naira.ts";
import { airtimePayout, airtimeConfigFromEnv, parseAirtimeCallback } from "./airtime.ts";
import {
  buyAirtime,
  networkFor,
  requeryAirtime,
  vtpassConfigFromEnv,
  vtpassRequestId,
  VtpassError,
  type VtpassServiceId,
} from "./vtpass.ts";
import {
  createVirtualAccount,
  initializePaystackCheckout,
  fetchPaystackTransaction,
  payinConfigFromEnv,
  parsePayinCallback,
  verifyPaystackSignature,
  isPaystackSecret,
} from "./payin.ts";
import { timingSafeEqual } from "node:crypto";
import { getStateStore, type Transfer } from "./store.ts";

const PORT = Number(process.env.PORT ?? 3000);
/**
 * Bind address — loopback by default (mainnet posture: nothing listens on
 * the LAN unless you ask). Set HOST=0.0.0.0 to expose the API, and set
 * API_TOKEN with it, or every PII/money route would be world-readable.
 */
const HOST = process.env.HOST || "127.0.0.1";
/**
 * Shared secret for the PII + money-moving routes (ledger, transfer list
 * and status, memo reads, approve / payout / fund / payin-check).
 * Unset = no gate — acceptable only behind the loopback default bind.
 * The UI carries it as Authorization: Bearer … (entered once via ?token=
 * on the URL, kept in sessionStorage, stripped from the address bar).
 */
const API_TOKEN = process.env.API_TOKEN || "";
const API_PRICE_USDG = 0.05; // price per transfer call, paid in USDG via x402
const API_PRICE_UNITS = BigInt(Math.round(API_PRICE_USDG * 1e6)); // USDG = 6 decimals
const PAY_TO = process.env.PAY_TO_ADDRESS ?? "0xYourTreasuryAddress";
/** When set, risk decisions use real chain reads and fail closed if the RPC dies. */
const RISK_RPC = process.env.RISK_RPC;
/**
 * When set, x402 payments are verified on-chain (tx receipt + Transfer log
 * to PAY_TO). When unset, demo mode: header presence = paid (local only).
 * A dead PAY_RPC means 503 fail-closed — never a blind accept.
 */
const PAY_RPC = process.env.PAY_RPC;
/**
 * The network name the 402 acceptance advertises. The browser maps it through
 * PAY_NET_CHAIN to a chain ID, so an unmapped value means the UI can never pay.
 * Defaults keep the old behaviour: testnet x402 with PAY_RPC, demo otherwise.
 */
const PAY_NETWORK =
  process.env.PAY_NETWORK || (PAY_RPC ? "robinhood-testnet" : "arbitrum-sepolia");
/** USDG token contract on the payment chain — restricts which logs count. */
const USDG_TOKEN = process.env.USDG_TOKEN;
/**
 * Wallet-exit settlement: the RemittanceEscrow address on the payment chain
 * and the RPC used to verify the operator's settle() transaction. The
 * default is the public testnet escrow (same address on both testnets);
 * override it for another deployment. Without an RPC the route refuses 503 —
 * an unreadable chain can never mark a wallet transfer PAID.
 */
const ESCROW_ADDRESS =
  process.env.ESCROW_ADDRESS || "0x924bF9b5292DaA5DD415119cF909a40aEB8B812C";
const SETTLE_RPC = process.env.SETTLE_RPC || PAY_RPC || "";
/**
 * Server-side key that signs settle() and the recipient payout. Falls back
 * to PRIVATE_KEY so a single-operator deployment needs no second secret.
 * Never leaves this process; the browser never sees it.
 */
const SETTLE_PRIVATE_KEY = settlePrivateKeyFromEnv();
/** Foundry cast binary for the signing shell-out. */
const CAST_BIN = process.env.CAST_BIN || "cast";
/** The operator address (the key's account) — payout logs must come from it. */
const PAYOUT_OPERATOR = process.env.PAYOUT_OPERATOR;
/** A second /settle for the same transfer while the first is signing. */
const settlingInFlight = new Set<string>();
/**
 * When set, /v1/quote reads real eth_gasPrice and labels it in the
 * response evidence. Dead RPC → 503 fail-closed, never a modelled number
 * dressed up as a chain read.
 */
const QUOTE_RPC = process.env.QUOTE_RPC;

/**
 * Recipient as stored on the transfer: an MSISDN for phones, a 0x address
 * for wallets, the raw `ng:NUBAN:bankcode` / `air:msisdn` strings for the
 * hub exits (the raw prefix IS the exit selector — keep it verbatim).
 */
function recValue(r: Recipient): string {
  return r.type === "phone" ? r.msisdn : r.type === "wallet" ? r.address : r.raw;
}

/**
 * Sandbox SIM knowledge — the registered Daraja test MSISDNs and the SIM age
 * the sandbox "knows" for each. +254720999999 is the fresh-balance number
 * reserved for the big payout, so it is two days old: a plain form fill of
 * 1,900 USDG lands on REVIEW without any client-supplied hint. An explicit
 * body.phoneAgeDays still wins (agents and tests carry their own signals).
 */
const SANDBOX_SIM_AGE_DAYS: Record<string, number> = {
  "+254720999999": 2,
  "+254708374149": 800,
};

/**
 * Single-use payments, persisted: a consumed tx hash can never be replayed
 * — not within a run, and not after a restart (see store.consumePayment).
 */

/** The one-page product UI — served at GET /. */
const UI_PATH = new URL("../../web/index.html", import.meta.url);

/** The 8-slide pitch deck — served at GET /deck (print to PDF from the browser). */
const DECK_PATH = new URL("../../web/deck.html", import.meta.url);

/**
 * Self-hosted variable fonts — served at GET /fonts/<name>.woff2 so the
 * demo renders with no network (no CDN, no npm deps). Strict allowlist:
 * a request must name one of these keys verbatim, so no encoded path
 * (..%2f, %2e%2e, an absolute path) can reach the filesystem — there is
 * nothing to traverse into.
 */
const FONTS: Record<string, URL> = {
  "Geist-Variable.woff2": new URL("../../web/fonts/Geist-Variable.woff2", import.meta.url),
  "GeistMono-Variable.woff2": new URL("../../web/fonts/GeistMono-Variable.woff2", import.meta.url),
};

/**
 * Working set, rehydrated from the durable store on boot — a restart never
 * loses an in-flight transfer (approvals, submitted payouts, callbacks).
 * If the store cannot open, this throws and the API refuses to start:
 * serving with amnesia would silently break replay protection.
 */
const transfers = new Map<string, Transfer>(
  getStateStore().allTransfers().map((t) => [t.id, t]),
);

/** Write-through: memory first, disk before the response goes out. */
function putTransfer(t: Transfer): void {
  transfers.set(t.id, t);
  getStateStore().saveTransfer(t);
}

/** A deterministic 32-byte id from a route label ("arb_curve" → bytes32). */
function routeIdBytes32(label: string): string {
  const utf8Hex = Buffer.from(label, "utf8").toString("hex");
  if (utf8Hex.length <= 64) return "0x" + utf8Hex.padEnd(64, "0");
  return "0x" + createHash("sha256").update(label, "utf8").digest("hex");
}

/**
 * The escrow quote's routeId for a transfer. New records carry it; older
 * ones get it from their signed receipt (the locked route that created
 * them), and a receipt-less leftover falls back to the transfer id hash —
 * still a stable bytes32, never a made-up rate.
 */
function routeIdFor(t: Transfer): string {
  if (t.routeId && /^0x[0-9a-fA-F]{64}$/.test(t.routeId)) return t.routeId;
  const route = getReceipt(t.id)?.route?.id;
  if (route) return routeIdBytes32(route);
  return "0x" + createHash("sha256").update(t.id, "utf8").digest("hex");
}

function json(res: import("node:http").ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    "Access-Control-Allow-Origin": "*",
  });
  res.end(payload);
}

/**
 * Bearer check for the API_TOKEN gate (PII + money-moving routes).
 * No API_TOKEN configured → no gate; safe only behind the loopback
 * default bind (HOST=127.0.0.1). Comparison is timing-safe.
 */
function isAuthorized(req: import("node:http").IncomingMessage): boolean {
  if (!API_TOKEN) return true;
  const h = req.headers["authorization"];
  if (typeof h !== "string" || !h.startsWith("Bearer ")) return false;
  const got = Buffer.from(h.slice(7));
  const want = Buffer.from(API_TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Refuse a gated route — auth is checked before any store lookup. */
function refuseAuth(res: import("node:http").ServerResponse) {
  return json(res, 401, {
    error: "unauthorized",
    hint: "send Authorization: Bearer <API_TOKEN>",
  });
}

async function handle(
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
) {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type,X-Payment-Signature",
    });
    res.end();
    return;
  }

  // ── Health ────────────────────────────────────────────────
  if (req.method === "GET" && url.pathname === "/health") {
    return json(res, 200, {
      ok: true,
      service: "pesaroute-api",
      x402: true,
      // Whether this node can prove a wallet escrow release on-chain. The UI
      // says so up front instead of leaving the sender on an endless wait.
      settlement: Boolean(SETTLE_RPC && ESCROW_ADDRESS),
      // Whether it can also sign settle() + the recipient payout. A node
      // that verifies but cannot sign must not invite anyone to escrow.
      signing: Boolean(SETTLE_RPC && ESCROW_ADDRESS && USDG_TOKEN && SETTLE_PRIVATE_KEY),
    });
  }

  // ── Product UI (one page: chat left, receipt right) ───────
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    try {
      const html = await readFile(UI_PATH, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": Buffer.byteLength(html),
        "Cache-Control": "no-cache",
      });
      res.end(html);
    } catch {
      return json(res, 404, { error: "UI not found (web/index.html missing)" });
    }
    return;
  }

  // ── Pitch deck (8 slides, self-contained) ─────────────────
  if (req.method === "GET" && url.pathname === "/deck") {
    try {
      const html = await readFile(DECK_PATH, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": Buffer.byteLength(html),
        "Cache-Control": "no-cache",
      });
      res.end(html);
    } catch {
      return json(res, 404, { error: "Deck not found (web/deck.html missing)" });
    }
    return;
  }

  // ── Self-hosted fonts (the demo must render with no network) ──
  if (req.method === "GET" && url.pathname.startsWith("/fonts/")) {
    const raw = url.pathname.slice("/fonts/".length);
    // A malformed escape (%zz) must be a 404, not an uncaught URIError.
    let name: string;
    try {
      name = decodeURIComponent(raw);
    } catch {
      return json(res, 404, { error: "unknown font" });
    }
    const target = FONTS[name];
    if (!target) return json(res, 404, { error: "unknown font" });
    try {
      const buf = await readFile(target);
      res.writeHead(200, {
        "Content-Type": "font/woff2",
        "Content-Length": buf.length,
        // The filename changes whenever the font is swapped, so the copy
        // behind it can be immutable.
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(buf);
    } catch {
      return json(res, 404, { error: "Font not found (web/fonts missing)" });
    }
    return;
  }

  // ── Quote (free, no payment needed) ───────────────────────
  if (req.method === "GET" && url.pathname === "/v1/quote") {
    // Unknown corridors are refused before any maths: FX[unknown] would
    // be undefined and every downstream number NaN.
    const corridorRaw = url.searchParams.get("corridor") ?? "NGN_KES";
    if (!(CORRIDORS as readonly string[]).includes(corridorRaw)) {
      return json(res, 400, {
        error: `unknown corridor '${corridorRaw}'`,
        hint: `corridor must be one of: ${CORRIDORS.join(", ")}`,
      });
    }
    const corridor = corridorRaw as Corridor;
    const amount = Number(url.searchParams.get("amount"));
    const payoutRaw = url.searchParams.get("payout");
    if (
      payoutRaw &&
      payoutRaw !== "phone" &&
      payoutRaw !== "wallet" &&
      payoutRaw !== "naira" &&
      payoutRaw !== "airtime"
    ) {
      return json(res, 400, {
        error:
          "payout must be 'phone' (M-PESA), 'wallet' (on-chain), 'naira' (NGN bank) or 'airtime' (top-up)",
      });
    }
    const payout =
      payoutRaw === "wallet"
        ? ("wallet" as const)
        : payoutRaw === "naira"
          ? ("naira" as const)
          : payoutRaw === "airtime"
            ? ("airtime" as const)
            : ("phone" as const);
    // Airtime currency follows the SIM: pass the recipient (air:+234… → NGN,
    // air:+254… → KES) and the leg is priced in that currency. Without a
    // recipient the quote defaults to KES (the corridor's destination SIM).
    let airtimeCurrency: "KES" | "NGN" | undefined;
    if (payout === "airtime") {
      const rec = detectRecipient(url.searchParams.get("recipient") ?? "", corridor);
      if (rec?.type === "airtime") airtimeCurrency = rec.currency;
    }
    // coverFees=1 → amount is what the recipient must get; the rail fee is
    // grossed up on top so small sends are possible (the sender pays
    // target + fee). Default stays deduct-from-principal.
    const coverFees =
      url.searchParams.get("coverFees") === "1" || url.searchParams.get("coverFees") === "true";
    try {
      if (QUOTE_RPC) {
        // Pure-math pre-check BEFORE failClosed: the guard maps every
        // throw to 503, which would misreport a client error (e.g. an
        // amount below break-even) as an infrastructure failure.
        getQuotes(corridor, amount, { payout, coverFees, ...(airtimeCurrency ? { airtimeCurrency } : {}) });
        // Live gas evidence — a dead RPC must refuse (fail closed), not
        // silently return numbers that look like chain reads.
        const guard = await failClosed("quote gas evidence", () =>
          getQuotesAsync(corridor, amount, { rpc: createRpc(QUOTE_RPC), payout, coverFees, ...(airtimeCurrency ? { airtimeCurrency } : {}) }),
        );
        if (!guard.ok || !guard.value) {
          return json(res, 503, {
            error: "quote_unavailable",
            failClosed: true,
            reason: guard.reason,
            message: "Quote refused: gas evidence could not be read from the chain",
          });
        }
        return json(res, 200, guard.value);
      }
      return json(res, 200, getQuotes(corridor, amount, { payout, coverFees, ...(airtimeCurrency ? { airtimeCurrency } : {}) }));
    } catch (err) {
      return json(res, 400, { error: (err as Error).message });
    }
  }

  // ── Agent plan (free): the same 3 tools the CLI agent runs ─
  // The browser used to show only HTTP calls, so the agent looked invisible.
  // This endpoint executes get_quote → assess_risk → execute in-process and
  // returns the trace (thought, observation, data) the UI renders step by
  // step. Refusals are a normal 200 payload — they are part of the trace.
  if (req.method === "GET" && url.pathname === "/v1/agent/plan") {
    const corridorRaw = url.searchParams.get("corridor") ?? "NGN_KES";
    if (!(CORRIDORS as readonly string[]).includes(corridorRaw)) {
      return json(res, 400, {
        error: `unknown corridor '${corridorRaw}'`,
        hint: `corridor must be one of: ${CORRIDORS.join(", ")}`,
      });
    }
    const planCorridor = corridorRaw as Corridor;
    const amount = Number(url.searchParams.get("amount"));
    if (!Number.isFinite(amount) || amount <= 0) {
      return json(res, 400, { error: "amount must be a positive number" });
    }
    const recipient = url.searchParams.get("recipient") ?? "";
    const rec = detectRecipient(recipient, planCorridor);
    if (!rec) {
      return json(res, 400, { error: "invalid_recipient", hint: recipientHint(planCorridor) });
    }
    const payoutRaw = url.searchParams.get("payout") ?? "phone";
    if (
      payoutRaw !== "phone" &&
      payoutRaw !== "wallet" &&
      payoutRaw !== "naira" &&
      payoutRaw !== "airtime"
    ) {
      return json(res, 400, {
        error:
          "payout must be 'phone' (M-PESA), 'wallet' (on-chain), 'naira' (NGN bank) or 'airtime' (top-up)",
      });
    }
    const coverFees =
      url.searchParams.get("coverFees") === "1" || url.searchParams.get("coverFees") === "true";
    const phoneAgeParam = Number(url.searchParams.get("phoneAgeDays"));
    const phoneAgeDays =
      url.searchParams.get("phoneAgeDays") !== null && Number.isFinite(phoneAgeParam)
        ? phoneAgeParam
        : rec.type === "phone" || rec.type === "airtime"
          ? SANDBOX_SIM_AGE_DAYS[recValue(rec)]
          : undefined;
    const velocityParam = Number(url.searchParams.get("velocity24h"));
    const velocity24h =
      url.searchParams.get("velocity24h") !== null && Number.isFinite(velocityParam)
        ? velocityParam
        : 0;
    const plan = await runAgentPlan({
      corridor: planCorridor,
      amountUsdg: amount,
      recipient,
      payout: payoutRaw,
      coverFees,
      velocity24h,
      ...(phoneAgeDays !== undefined ? { phoneAgeDays } : {}),
    });
    return json(res, 200, plan);
  }

  // ── Risk assessment (free — know before you pay) ──────────
  // Same scorer the transfer path runs, exposed so any client (and the
  // UI's assess_risk step) can pre-check a recipient without burning a
  // payment. Fail-closed identical to /v1/transfers: wallet evidence
  // must be readable when RISK_RPC is set, phones never touch the chain.
  if (req.method === "POST" && url.pathname === "/v1/assess") {
    let body: any;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "invalid JSON" });
    }
    const { recipient, amountUsdg } = body ?? {};
    if (!recipient || amountUsdg === undefined) {
      return json(res, 400, { error: "recipient and amountUsdg are required" });
    }
    const amountNum = Number(amountUsdg);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      return json(res, 400, { error: "amountUsdg must be a positive number" });
    }
    // corridor-aware: a free pre-check must refuse what create would refuse
    // (a reverse recipient judged by forward rules would pass then 400 later)
    const assessCorridorRaw = String(body.corridor ?? "NGN_KES");
    if (!(CORRIDORS as readonly string[]).includes(assessCorridorRaw)) {
      return json(res, 400, {
        error: `unknown corridor '${assessCorridorRaw}'`,
        hint: `corridor must be one of: ${CORRIDORS.join(", ")}`,
      });
    }
    const assessCorridor = assessCorridorRaw as Corridor;
    const rec = detectRecipient(String(recipient), assessCorridor);
    if (!rec) {
      return json(res, 400, { error: "invalid_recipient", hint: recipientHint(assessCorridor) });
    }

    const riskInput: RiskInput = {
      address: recValue(rec),
      recipientType: rec.type,
      amountUsdg: amountNum,
      velocity24h: body?.velocity24h ?? 0,
      knownBad: body?.knownBad,
      ...(rec.type === "phone" || rec.type === "airtime"
        ? {
            // both phone exits are SIM targets: SIM age / blocklist signals
            ...(body?.phoneAgeDays !== undefined
              ? { phoneAgeDays: Number(body.phoneAgeDays) }
              : SANDBOX_SIM_AGE_DAYS[recValue(rec)] !== undefined
                ? { phoneAgeDays: SANDBOX_SIM_AGE_DAYS[recValue(rec)] }
                : {}),
            ...(body?.phoneKnownBad !== undefined
              ? { phoneKnownBad: Boolean(body.phoneKnownBad) }
              : {}),
          }
        : rec.type === "naira"
          ? // bank rails: no SIM age, no chain age — amount/velocity only
            {}
          : {
              ...(body?.addressAgeDays !== undefined
                ? { addressAgeDays: Number(body.addressAgeDays) }
                : {}),
              ...(body?.priorTxCount !== undefined
                ? { priorTxCount: Number(body.priorTxCount) }
                : {}),
            }),
    };

    if (RISK_RPC && rec.type === "wallet") {
      const guard = await failClosed("chain evidence", () =>
        gatherEvidence(createRpc(RISK_RPC), rec.address),
      );
      if (!guard.ok || !guard.value) {
        return json(res, 503, {
          error: "verification_unavailable",
          failClosed: true,
          reason: guard.reason,
          message: "Assessment refused: risk verification could not complete",
        });
      }
      riskInput.evidence = guard.value;
    }

    const risk = assessRisk(riskInput);
    return json(res, 200, {
      recipient: recValue(rec),
      recipientType: rec.type,
      verdict: risk.verdict,
      riskScore: risk.riskScore,
      reasons: risk.reasons,
      evidenceSource: risk.evidenceSource,
      ...(risk.evidence ? { evidence: risk.evidence } : {}),
      action:
        risk.verdict === "BLOCK"
          ? "DO NOT payout — inform the sender"
          : risk.verdict === "REVIEW"
            ? "Hold for manual review"
            : "Proceed to execute",
    });
  }

  // ── Create transfer (x402 gated) ──────────────────────────
  if (req.method === "POST" && url.pathname === "/v1/transfers") {
    let body: any;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "invalid JSON" });
    }

    // Validate BEFORE charging — a malformed or unroutable request must
    // never burn a payment (and must never throw: the handler is crash-proof).
    const { corridor: corridorRaw = "NGN_KES", amountUsdg, recipient, payWith, payIn } = body ?? {};
    if (!(CORRIDORS as readonly string[]).includes(String(corridorRaw))) {
      return json(res, 400, {
        error: `unknown corridor '${String(corridorRaw)}'`,
        hint: `corridor must be one of: ${CORRIDORS.join(", ")}`,
      });
    }
    const corridor = corridorRaw as Corridor;
    if (!amountUsdg || !recipient) {
      return json(res, 400, { error: "amountUsdg and recipient are required" });
    }
    const amountNum = Number(amountUsdg);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      return json(res, 400, { error: "amountUsdg must be a positive number" });
    }

    // Opay-style: recipient is either a phone number (M-PESA) or a wallet.
    // Detected and validated BEFORE any payment is taken.
    const rec = detectRecipient(String(recipient), corridor);
    if (!rec) {
      return json(res, 400, { error: "invalid_recipient", hint: recipientHint(corridor) });
    }

    // Pay-with: modelled in-leg — the payer funds in NGN or KES and USDG
    // settles under the hood at the reference rate (real on-ramps land
    // post-submit). The x402 fee always stays USDG. Invalid values are
    // rejected BEFORE any payment is taken.
    const payCur = payWith === undefined || payWith === null ? "USDG" : String(payWith);
    if (payCur !== "USDG" && payCur !== "NGN" && payCur !== "KES") {
      return json(res, 400, { error: "payWith must be 'USDG', 'NGN' or 'KES'" });
    }

    // Pay-in: REAL fiat collection — the transfer waits in AWAITING_FUNDS
    // until a rail callback confirms the credit, then the normal payout
    // machinery runs. The x402 gate is skipped: the collected fiat IS the
    // payment (the API_PRICE_USDG fee is embedded in the conversion below).
    const payInCur = payIn === undefined || payIn === null ? null : String(payIn);
    if (payInCur !== null && payInCur !== "NGN" && payInCur !== "KES") {
      return json(res, 400, { error: "payIn must be 'NGN' or 'KES'" });
    }
    if (payInCur && payCur !== "USDG") {
      return json(res, 400, {
        error: "payWith and payIn are mutually exclusive",
        hint: "payWith = modelled conversion at creation, payIn = real fiat collection after creation",
      });
    }

    let best;
    try {
      best = getQuotes(corridor, amountNum, {
        payout: rec.type,
        // airtime currency follows the SIM: air:+234 prices in NGN, air:+254 in KES
        ...(rec.type === "airtime" ? { airtimeCurrency: rec.currency } : {}),
      }).routes[0];
    } catch (err) {
      // e.g. "No route has liquidity for X" — a client error, not a crash
      return json(res, 400, { error: (err as Error).message });
    }

    // Real airtime: the sender's USDG principal must be collected, not paid
    // from the operator's float. The 402 asks for principal + toll in ONE
    // transfer (the quote already deducts the rail cost from the principal),
    // so a top-up can never be a gift. Fiat pay-in is exempt: the collected
    // fiat IS the principal.
    const prepaidAirtime = rec.type === "airtime" && !payInCur;
    const x402Units = prepaidAirtime
      ? BigInt(Math.round((amountNum + API_PRICE_USDG) * 1e6))
      : API_PRICE_UNITS;
    const x402Usdg = Number(x402Units) / 1e6;

    // Pay-with record — honest about what is happening. The modelled
    // flavour is a reference-rate conversion (USDG settles under the hood);
    // the pay-in flavour is REAL collection (the fee rides inside it).
    const payCur2 = payInCur ?? payCur;
    const payWithInfo =
      payCur2 === "USDG"
        ? undefined
        : {
            currency: payCur2 as "NGN" | "KES",
            amountLocal:
              Math.round(
                (amountNum + (payInCur ? API_PRICE_USDG : 0)) *
                  (payCur2 === "NGN" ? USDG_TO_NGN : FX[corridor]) *
                  100,
              ) / 100,
            rate: payCur2 === "NGN" ? USDG_TO_NGN : FX[corridor],
            modelled: !payInCur,
            note: payInCur
              ? payInCur === "NGN"
                ? `NGN collected via bank transfer — ${API_PRICE_USDG} USDG x402 fee embedded in this conversion`
                : `KES collected via M-PESA STK push — ${API_PRICE_USDG} USDG x402 fee embedded in this conversion`
              : payCur === "NGN"
                ? "modelled NGN on-ramp — USDG settles under the hood (reference rate, modelled for demo)"
                : "modelled KES on-ramp — USDG settles under the hood (reference rate, modelled for demo)",
          };

    // Payment gate: x402 — if no valid payment presented, ask for it.
    // Skipped for pay-in: the collected fiat IS the payment (the fee is
    // embedded in the conversion above), so a pay-in transfer is
    // created without any payment header — the x402 fee stays on every
    // USDG flow, it is never charged twice.
    let paymentProof: Record<string, unknown>;
    let prepaidCharge: Transfer["prepaid"];
    if (payInCur) {
      paymentProof = {
        verified: "pay-in",
        fee: `${API_PRICE_USDG} USDG embedded in the ${payInCur} conversion`,
      };
    } else {
      const paymentHeader = req.headers["x-payment-signature"];
      if (!paymentHeader) {
        return json(res, 402, {
          x402: {
            // false whenever payments are re-read on-chain (PAY_RPC set): a
            // made-up nonce can never satisfy it, so the UI must not offer a
            // button that is guaranteed to be refused.
            acceptsDemoNonce: !PAY_RPC,
            accepts: [
              {
                scheme: "exact",
                network: PAY_NETWORK,
                asset: "USDG",
                payTo: PAY_TO,
                maxAmountRequired: String(x402Units), // USDG = 6 decimals
                resource: "/v1/transfers",
                description: "PesaRoute transfer creation",
                maxTimeoutSeconds: 60,
                // Present on a real airtime top-up: the quote's price is the
                // principal + the toll, not a 5¢ fee on someone else's money.
                ...(prepaidAirtime ? { prepaidPrincipalUsdg: amountNum } : {}),
              },
            ],
            error: `Payment required: pay ${x402Usdg} USDG then retry with X-Payment-Signature: <payment tx hash>`,
          },
        });
      }

      const paymentNonce = String(paymentHeader);

      // On-chain verification mode (PAY_RPC set): the header carries the
      // payment tx hash and must be proven against the chain — fail closed
      // if the chain is unreachable, reject if the proof is weak.
      if (PAY_RPC) {
        const guard = await failClosed("x402 payment verification", () =>
          verifyPayment(
            {
              rpc: createRpc(PAY_RPC),
              payTo: PAY_TO,
              ...(USDG_TOKEN ? { token: USDG_TOKEN } : {}),
              minAmount: x402Units,
            },
            paymentNonce,
          ),
        );
        if (!guard.ok || !guard.value) {
          return json(res, 503, {
            error: "payment_verification_unavailable",
            failClosed: true,
            reason: guard.reason,
            message: "Transfer refused: payment could not be verified on-chain",
          });
        }
        const verdict = guard.value;
        if (!verdict.ok) {
          return json(res, 402, {
            x402: { error: `Payment rejected: ${verdict.reason}` },
            hint: "pay the quoted amount, then send the tx hash in X-Payment-Signature",
          });
        }
        // Check-and-mark in ONE durable INSERT: the nonce is rejected on the
        // second attempt even if the process restarted in between.
        if (!getStateStore().consumePayment(paymentNonce.toLowerCase())) {
          return json(res, 402, {
            x402: { error: "Payment rejected: tx hash already used (replay)" },
            hint: "each payment tx authorises exactly one request",
          });
        }
        paymentProof = { ...verdict.details, verified: "on-chain" as const };
        if (prepaidAirtime) {
          prepaidCharge = {
            usdg: amountNum,
            tollUsdg: API_PRICE_USDG,
            txHash: paymentNonce,
            from: verdict.details.from,
            verified: "on-chain",
          };
        }
      } else {
        // Demo mode (local only): header presence = paid. Never for production.
        paymentProof = { nonce: paymentNonce, verified: "demo" as const };
      }
    }

    // Pre-flight risk check — the fraud scorer has veto power.
    // Wallets: with RISK_RPC set, evidence comes from real chain reads; if
    // the RPC is unreachable the transfer is REFUSED (fail closed), never
    // queued blind. Phones: there is no chain for an MSISDN — phone signals
    // (SIM age, velocity, blocklist) apply instead, no fake chain reads.
    const riskInput: RiskInput = {
      address: recValue(rec),
      recipientType: rec.type,
      amountUsdg: amountNum,
      velocity24h: body?.velocity24h ?? 0,
      knownBad: body?.knownBad,
      ...(rec.type === "phone" || rec.type === "airtime"
        ? {
            // both phone exits are SIM targets: SIM age / blocklist signals
            ...(body?.phoneAgeDays !== undefined
              ? { phoneAgeDays: Number(body.phoneAgeDays) }
              : SANDBOX_SIM_AGE_DAYS[recValue(rec)] !== undefined
                ? { phoneAgeDays: SANDBOX_SIM_AGE_DAYS[recValue(rec)] }
                : {}),
            ...(body?.phoneKnownBad !== undefined
              ? { phoneKnownBad: Boolean(body.phoneKnownBad) }
              : {}),
          }
        : rec.type === "naira"
          ? // bank rails: no SIM age, no chain age — amount/velocity only
            {}
          : {
              ...(body?.addressAgeDays !== undefined
                ? { addressAgeDays: Number(body.addressAgeDays) }
                : {}),
              ...(body?.priorTxCount !== undefined
                ? { priorTxCount: Number(body.priorTxCount) }
                : {}),
            }),
    };

    if (RISK_RPC && rec.type === "wallet") {
      const guard = await failClosed("chain evidence", () =>
        gatherEvidence(createRpc(RISK_RPC), rec.type === "wallet" ? rec.address : ""),
      );
      if (!guard.ok || !guard.value) {
        return json(res, 503, {
          error: "verification_unavailable",
          failClosed: true,
          reason: guard.reason,
          message: "Transfer refused: risk verification could not complete",
        });
      }
      riskInput.evidence = guard.value;
    }

    const risk = assessRisk(riskInput);
    if (risk.verdict === "BLOCK") {
      return json(res, 403, { error: "blocked_by_risk_scorer", risk });
    }

    const id = randomUUID();
    // Pay-in transfers wait for the rail's credit before they can be
    // queued; a REVIEW verdict is remembered as nextStatus and applied
    // by the funding callback — the level-B gate is never bypassed.
    const status = payInCur
      ? "AWAITING_FUNDS"
      : risk.verdict === "REVIEW"
        ? "REVIEW"
        : "QUEUED";
    putTransfer({
      id,
      status,
      corridor,
      recipient: recValue(rec),
      recipientType: rec.type,
      amountUsdg: amountNum,
      // the exit leg's recipient currency: USDG on-chain (no FX), NGN on the
      // naira off-ramp and on NGN airtime (air:+234), KES otherwise
      ...(rec.type === "wallet"
        ? { amountOutUsdg: best.amountOutMinor }
        : rec.type === "naira" || (rec.type === "airtime" && rec.currency === "NGN")
          ? { amountOutNgn: best.amountOutMinor }
          : { amountOutKes: best.amountOutMinor }),
      // the escrow quote's routeId — bytes32, so the sender's wallet can
      // call createQuote() without guessing a hash from a label
      routeId: routeIdBytes32(best.id),
      ...(prepaidCharge ? { prepaid: prepaidCharge } : {}),
      ...(payWithInfo ? { payWith: payWithInfo } : {}),
      ...(payInCur
        ? {
            payIn: {
              feeUsdg: API_PRICE_USDG,
              nextStatus: (risk.verdict === "REVIEW" ? "REVIEW" : "QUEUED") as
                | "QUEUED"
                | "REVIEW",
            },
          }
        : {}),
      createdAt: Date.now(),
    });

    // Signed-decision memo: canonical receipt + SHA-256, anchored on-chain later
    const receipt: TransferReceipt = {
      version: 1,
      id,
      corridor,
      amountUsdg: amountNum,
      recipient: recValue(rec),
      recipientType: rec.type,
      route: {
        id: best.id,
        label: best.label,
        totalCostUsdg: best.totalCostUsdg,
        etaSeconds: best.etaSeconds,
      },
      risk: { verdict: risk.verdict, riskScore: risk.riskScore, reasons: risk.reasons },
      evidenceSource: risk.evidenceSource ?? "client-supplied",
      status,
      // only recorded when the payer picked NGN/KES (modelled in-leg) —
      // default USDG receipts stay byte-identical to the ones already signed
      ...(payWithInfo ? { payWith: payWithInfo } : {}),
      createdAt: Date.now(),
    };
    const memoHash = receiptHash(receipt);
    appendReceipt(receipt, memoHash);

    putTransfer({ ...transfers.get(id)!, status });

    return json(res, 202, {
      transfer_id: id,
      status,
      corridor,
      amountUsdg: amountNum,
      recipient: recValue(rec),
      recipientType: rec.type,
      payout:
        rec.type === "phone"
          ? "M-PESA (operator disburses to MSISDN)"
          : rec.type === "naira"
            ? "NGN bank payout (USDG-hub off-ramp)"
            : rec.type === "airtime"
              ? rec.currency === "NGN"
                ? "Airtime top-up (NGN) — USDG-hub spoke, air:+234"
                : "Airtime top-up (USDG-hub spoke)"
              : "on-chain USDG",
      ...(payWithInfo ? { payWith: payWithInfo } : {}),
      // exit-leg amount in the recipient's currency — without it the first
      // tape render can't tell NGN airtime from KES (status refresh fixes
      // it a beat later, but the receipt should be right the first time)
      ...(rec.type === "wallet"
        ? { amountOutUsdg: best.amountOutMinor }
        : rec.type === "naira" || (rec.type === "airtime" && rec.currency === "NGN")
          ? { amountOutNgn: best.amountOutMinor }
          : { amountOutKes: best.amountOutMinor }),
      // bytes32 route id the sender's createQuote() must carry
      routeId: transfers.get(id)!.routeId ?? routeIdFor(transfers.get(id)!),
      route: best,
      risk,
      evidenceSource: receipt.evidenceSource,
      receipt: { hash: `0x${memoHash}`, verify: "POST /api/memo/verify" },
      ...(payInCur
        ? {
            payIn: transfers.get(id)!.payIn,
            fund: `POST /v1/transfers/${id}/fund`,
          }
        : {}),
      payment: {
        charged: payInCur
          ? `${API_PRICE_USDG} USDG (embedded in the ${payInCur} conversion)`
          : `${API_PRICE_USDG} USDG`,
        ...paymentProof,
      },
    });
  }

  // ── Ledger + memos (audit trail) ───────────────────────────
  if (req.method === "GET" && url.pathname === "/api/ledger") {
    if (!isAuthorized(req)) return refuseAuth(res);
    const receipts = listReceipts();
    return json(res, 200, { count: receipts.length, receipts });
  }

  const memoMatch = url.pathname.match(/^\/api\/memo\/([\w-]+)$/);
  if (req.method === "GET" && memoMatch) {
    if (!isAuthorized(req)) return refuseAuth(res);
    const r = getReceipt(memoMatch[1]);
    if (!r) return json(res, 404, { error: "memo not found" });
    return json(res, 200, { receipt: r, hash: `0x${receiptHash(r)}` });
  }

  if (req.method === "POST" && url.pathname === "/api/memo/verify") {
    let body: any;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "invalid JSON" });
    }
    const { receipt, hash } = body ?? {};
    if (!receipt || !hash) {
      return json(res, 400, { error: "receipt and hash are required" });
    }
    const result = verifyReceipt(receipt as TransferReceipt, String(hash));
    return json(res, 200, {
      ...result,
      verdict: result.matches ? "INTEGRITY OK — receipt unchanged" : "TAMPERED — digest mismatch",
    });
  }

  // ── Transfer list (wallet activity: one round-trip instead of
  //    per-row status probes that 404 on ledger-only receipts) ──
  if (req.method === "GET" && url.pathname === "/v1/transfers") {
    if (!isAuthorized(req)) return refuseAuth(res);
    const all = Array.from(transfers.values())
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map((t) => ({ ...t, routeId: routeIdFor(t) }));
    return json(res, 200, { count: all.length, transfers: all });
  }

  // ── Transfer status ───────────────────────────────────────
  const statusMatch = url.pathname.match(/^\/v1\/transfers\/([\w-]+)$/);
  if (req.method === "GET" && statusMatch) {
    if (!isAuthorized(req)) return refuseAuth(res);
    const t = transfers.get(statusMatch[1]);
    if (!t) return json(res, 404, { error: "transfer not found" });
    return json(res, 200, { ...t, routeId: routeIdFor(t) });
  }

  // ── Human approval (level-B autonomy gate) ────────────────
  // The agent decides everything up to REVIEW; here a human signs once.
  // Only REVIEW transfers can be approved, only once, and the approver is
  // recorded on the transfer for the audit trail. After this the payout
  // leg is unblocked — agent never holds keys, human never keys details.
  const approveMatch = url.pathname.match(/^\/v1\/transfers\/([\w-]+)\/approve$/);
  if (req.method === "POST" && approveMatch) {
    if (!isAuthorized(req)) return refuseAuth(res);
    const id = approveMatch[1];
    const t = transfers.get(id);
    if (!t) return json(res, 404, { error: "transfer not found" });
    if (t.status !== "REVIEW") {
      return json(res, 409, {
        error: "not_in_review",
        message: `Only REVIEW transfers need approval (this one is ${t.status})`,
      });
    }
    const approvedBy = String(req.headers["x-approver"] ?? "human-operator");
    putTransfer({
      ...t,
      status: "QUEUED",
      approvedBy,
      approvedAt: Date.now(),
    });
    return json(res, 200, {
      transfer_id: id,
      status: "QUEUED",
      approvedBy,
      note: "level-B approval recorded — payout leg unblocked",
    });
  }

  // ── Fund a pay-in transfer (the fiat collection leg) ────────
  // Not x402-gated: the collected fiat IS the payment — the fee rides
  // inside the conversion recorded at creation. This initiates the
  // rail (virtual account / STK push); the transfer only leaves
  // AWAITING_FUNDS when the rail's callback reports the real credit —
  // accepted ≠ funded, same contract as every payout rail here.
  const fundMatch = url.pathname.match(/^\/v1\/transfers\/([\w-]+)\/fund$/);
  if (req.method === "POST" && fundMatch) {
    if (!isAuthorized(req)) return refuseAuth(res);
    const id = fundMatch[1];
    const t = transfers.get(id);
    if (!t) return json(res, 404, { error: "transfer not found" });
    if (!t.payIn || !t.payWith) {
      return json(res, 409, {
        error: "not_payin_transfer",
        message: "This transfer funds in USDG (x402) — no fiat collection leg exists",
      });
    }
    if (t.status !== "AWAITING_FUNDS") {
      return json(res, 409, {
        error: `transfer is ${t.status}`,
        message: "Only AWAITING_FUNDS transfers can collect funds",
      });
    }
    let fundBody: any;
    try {
      fundBody = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "invalid JSON" });
    }

    // ── NGN leg: Paystack checkout (ungated) or a virtual account
    // on the legacy static-key rail ─────────────────────────────
    if (t.payWith.currency === "NGN") {
      const pcfg = payinConfigFromEnv();
      if (!pcfg) {
        return json(res, 503, {
          error: "fund_unavailable",
          failClosed: true,
          reason: "PAYIN_NGN_* not configured (no collection partner connected — refusing, not simulating)",
          message: "Collection refused: pay-in rail credentials are not configured",
        });
      }
      try {
        const amountNgn = Math.round(t.payWith.amountLocal);

        // Paystack: open a hosted checkout session. The sender pays on
        // Paystack's page (Transfer issues a one-time account for ~30
        // minutes); our reference = the transfer id, so the credit is
        // confirmed by a signed webhook OR by POST …/payin-check —
        // no public callback URL required. DVA stays entitlement-gated.
        if (isPaystackSecret(pcfg.apiSecret)) {
          const session = await initializePaystackCheckout(pcfg, {
            reference: id,
            amountNgn,
          });
          putTransfer({
            ...t,
            payIn: {
              ...t.payIn,
              instrument: "paystack_checkout",
              paymentUrl: session.paymentUrl,
              initiatedAt: Date.now(),
            },
          });
          return json(res, 200, {
            transfer_id: id,
            status: "AWAITING_FUNDS",
            collection: {
              currency: "NGN",
              amountLocal: amountNgn,
              instrument: "paystack_checkout",
              paymentUrl: session.paymentUrl,
              reference: id,
            },
            note: "transfer is funded when Paystack confirms the payment (signed webhook or POST /v1/transfers/:id/payin-check)",
          });
        }

        const acc = await createVirtualAccount(pcfg, {
          reference: id,
          amountNgn,
          name: "PesaRoute sender",
        });
        putTransfer({
          ...t,
          payIn: {
            ...t.payIn,
            instrument: "virtual_account",
            accountNumber: acc.accountNumber,
            bankName: acc.bankName,
            initiatedAt: Date.now(),
          },
        });
        return json(res, 200, {
          transfer_id: id,
          status: "AWAITING_FUNDS",
          collection: {
            currency: "NGN",
            amountLocal: Math.round(t.payWith.amountLocal),
            instrument: "virtual_account",
            accountNumber: acc.accountNumber,
            bankName: acc.bankName,
            reference: id,
          },
          note: "transfer is funded when the rail webhooks POST /api/payin/ngn/callback",
        });
      } catch (err) {
        // Fail closed: the transfer stays AWAITING_FUNDS, nothing moves.
        return json(res, 503, {
          error: "fund_failed",
          failClosed: true,
          reason: (err as Error).message,
          message: "Collection refused — transfer remains AWAITING_FUNDS",
        });
      }
    }

    // ── KES leg: STK push to the sender's handset ─────────────
    const dcfg = darajaConfigFromEnv();
    if (!dcfg) {
      return json(res, 503, {
        error: "fund_unavailable",
        failClosed: true,
        reason: "DARAJA_* not configured (STK push needs sandbox credentials)",
        message: "Collection refused: M-PESA STK credentials are not configured",
      });
    }
    const msisdn = fundBody?.msisdn ?? process.env.SENDER_MSISDN;
    if (!msisdn) {
      return json(res, 400, {
        error: "sender_msisdn_required",
        hint: "pass msisdn in the body or set SENDER_MSISDN in .env",
      });
    }
    try {
      const ack = await stkPush(dcfg, {
        msisdn: String(msisdn),
        amountKes: Math.round(t.payWith.amountLocal),
        accountReference: `PesaRoute ${id.slice(0, 8)}`,
      });
      putTransfer({
        ...t,
        payIn: {
          ...t.payIn,
          instrument: "stk_push",
          mpesaRequestId: ack.checkoutRequestId,
          msisdn: ack.msisdn,
          initiatedAt: Date.now(),
        },
      });
      return json(res, 200, {
        transfer_id: id,
        status: "AWAITING_FUNDS",
        collection: {
          currency: "KES",
          amountLocal: Math.round(t.payWith.amountLocal),
          instrument: "stk_push",
          mpesaRequestId: ack.checkoutRequestId,
          msisdn: ack.msisdn,
        },
        note: "STK push sent — approve on the handset; outcome arrives via POST /api/stk/callback",
      });
    } catch (err) {
      // Fail closed: the transfer stays AWAITING_FUNDS, nothing moves.
      return json(res, 503, {
        error: "fund_failed",
        failClosed: true,
        reason: (err as Error).message,
        message: "Collection refused — transfer remains AWAITING_FUNDS",
      });
    }
  }

  // ── Confirm an NGN checkout payment (poll) ───────────────────
  // The payer paid on Paystack's hosted page; with no public
  // webhook URL we ask Paystack directly whether OUR reference
  // settled. Same contract as the webhook: accepted ≠ funded, the
  // amount must match the quote, only a success row moves the
  // transfer, and every check is audited to the ledger.
  const checkMatch = url.pathname.match(/^\/v1\/transfers\/([\w-]+)\/payin-check$/);
  if (req.method === "POST" && checkMatch) {
    if (!isAuthorized(req)) return refuseAuth(res);
    const id = checkMatch[1];
    const t = transfers.get(id);
    if (!t) return json(res, 404, { error: "transfer not found" });
    if (!t.payIn || !t.payWith || t.payWith.currency !== "NGN") {
      return json(res, 409, {
        error: "not_payin_transfer",
        message: "Only NGN pay-in transfers confirm through Paystack",
      });
    }
    if (t.payIn.fundedAt) {
      // Idempotent: a repeated check must not rewrite a funded transfer.
      return json(res, 200, {
        transfer_id: id,
        status: t.status,
        funded: true,
        note: "already processed",
      });
    }
    if (t.status !== "AWAITING_FUNDS") {
      return json(res, 409, {
        error: `transfer is ${t.status}`,
        message: "Only AWAITING_FUNDS transfers are waiting on a payment",
      });
    }
    const pcfg = payinConfigFromEnv();
    if (!pcfg) {
      return json(res, 503, {
        error: "payin_unconfigured",
        failClosed: true,
        reason: "PAYIN_NGN_* not configured — refusing, not simulating",
      });
    }
    if (!isPaystackSecret(pcfg.apiSecret)) {
      // The legacy static-key rail has no transaction API to poll —
      // it confirms by webhook, exactly as before.
      return json(res, 409, {
        error: "poll_unsupported",
        message: "This rail confirms by webhook only — no pollable transaction API",
      });
    }
    try {
      const tx = await fetchPaystackTransaction(pcfg, id);
      if (!tx) {
        return json(res, 200, {
          transfer_id: id,
          status: t.status,
          funded: false,
          note: "no payment session matches this reference yet",
        });
      }
      appendCallback({
        rail: "payin",
        conversationId: id,
        resultCode: tx.status === "success" ? 0 : 1,
        resultDesc:
          tx.status === "success"
            ? "NGN payment confirmed on Paystack checkout"
            : (tx.gatewayResponse ?? `provider status ${tx.providerStatus}`),
        ...(tx.transactionId ? { reference: tx.transactionId } : {}),
        ...(tx.amountNgn !== undefined ? { amountNgn: tx.amountNgn } : {}),
      });
      if (tx.status !== "success") {
        return json(res, 200, {
          transfer_id: id,
          status: t.status,
          funded: false,
          providerStatus: tx.providerStatus,
          note:
            tx.status === "failed"
              ? (tx.gatewayResponse ?? "payment failed")
              : "payment not confirmed yet",
        });
      }
      // Never fund on a mismatched credit — the amount must match the quote.
      const expectedNgn = Math.round(t.payWith.amountLocal);
      if (tx.amountNgn !== undefined && Math.abs(tx.amountNgn - expectedNgn) > 1) {
        return json(res, 400, {
          error: "amount_mismatch",
          expected: expectedNgn,
          received: tx.amountNgn,
          message: "NGN credit does not match the transfer amount — not funding",
        });
      }
      putTransfer({
        ...t,
        status: t.payIn.nextStatus,
        payIn: {
          ...t.payIn,
          fundedAt: Date.now(),
          settlementRef: tx.transactionId ?? id,
        },
      });
      return json(res, 200, {
        transfer_id: id,
        status: t.payIn.nextStatus,
        funded: true,
        providerStatus: "success",
        note: "funds received — payout leg unblocked",
      });
    } catch (err) {
      // Fail closed: a rail we cannot ask must never be assumed paid.
      return json(res, 503, {
        error: "payin_check_failed",
        failClosed: true,
        reason: (err as Error).message,
        message: "Could not confirm the payment — transfer remains AWAITING_FUNDS",
      });
    }
  }

  // ── Wallet escrow funding (the principal really moved) ──────
  // The sender's wallet approve()s USDG and calls createQuote(); this route
  // proves that tx against the escrow before recording the quote. Nothing
  // here moves money — it only refuses to believe a hash that doesn't prove
  // the transfer's own principal is escrowed.
  const escrowMatch = url.pathname.match(/^\/v1\/transfers\/([\w-]+)\/escrow$/);
  if (req.method === "POST" && escrowMatch) {
    if (!isAuthorized(req)) return refuseAuth(res);
    const id = escrowMatch[1];
    const t = transfers.get(id);
    if (!t) return json(res, 404, { error: "transfer not found" });
    if (t.recipientType !== "wallet") {
      return json(res, 409, {
        error: "not_a_wallet_transfer",
        message: "Only wallet exits escrow a quote — rail exits use /payout",
      });
    }
    let body: any;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "invalid JSON" });
    }
    const createQuoteTx = String(body?.createQuoteTx ?? "");
    if (!/^0x[0-9a-fA-F]{64}$/.test(createQuoteTx)) {
      return json(res, 400, {
        error: "invalid_tx_hash",
        message: "Body must carry { createQuoteTx: 0x… 64 hex characters }",
      });
    }

    // Idempotent for the same funding tx; a second, different quote can
    // never overwrite the one this transfer is already bound to.
    if (t.escrow) {
      if (t.escrow.createQuoteTx.toLowerCase() === createQuoteTx.toLowerCase()) {
        return json(res, 200, {
          transfer_id: id,
          status: t.status,
          escrow: t.escrow,
          note: "already recorded",
        });
      }
      return json(res, 409, {
        error: "escrow_already_recorded",
        message: "This transfer is already bound to a different escrow quote",
        escrow: t.escrow,
      });
    }
    if (t.status !== "QUEUED") {
      return json(res, 409, {
        error: `transfer is ${t.status}`,
        message: "Only QUEUED wallet transfers can be escrowed",
      });
    }
    if (!SETTLE_RPC || !ESCROW_ADDRESS) {
      return json(res, 503, {
        error: "escrow_verification_unavailable",
        failClosed: true,
        reason: "ESCROW_ADDRESS and SETTLE_RPC (or PAY_RPC) are not configured",
        message: "Escrow not recorded: the chain cannot be read",
      });
    }

    const units = BigInt(Math.round(t.amountUsdg * 1e6));
    const guard = await failClosed("escrow verification", () =>
      verifyQuoteCreation(
        {
          rpc: createRpc(SETTLE_RPC),
          escrow: ESCROW_ADDRESS,
          recipient: t.recipient,
          amountUsdgUnits: units,
        },
        createQuoteTx,
      ),
    );
    if (!guard.ok) {
      return json(res, 503, {
        error: "escrow_verification_unavailable",
        failClosed: true,
        reason: guard.reason,
        message: "Escrow not recorded: the chain could not be read",
      });
    }
    if (!guard.value.ok) {
      return json(res, 409, {
        error: "escrow_not_verified",
        reason: guard.value.reason,
        message: "Not recorded — this tx does not prove the principal was escrowed for this transfer",
      });
    }

    const q = guard.value.details;
    if (q.expiresAt * 1000 <= Date.now()) {
      return json(res, 409, {
        error: "escrow_expired",
        reason: `quote expired at ${new Date(q.expiresAt * 1000).toISOString()}`,
        message: "The quote expired before it could be settled — fund a fresh quote",
      });
    }

    const escrow = {
      quoteId: q.quoteId,
      createQuoteTx,
      sender: q.sender,
      amountIn: q.amountIn,
      amountOut: q.amountOut,
      routeId: q.routeId,
      expiresAt: q.expiresAt,
      recordedAt: Date.now(),
    };
    putTransfer({ ...t, escrow });
    return json(res, 200, {
      transfer_id: id,
      status: t.status,
      escrow,
      note: "createQuote verified on-chain — the principal is escrowed",
    });
  }

  // ── Wallet settlement (on-chain USDG exit) ─────────────────
  // Two shapes, same route:
  //   { txHash }  → verify-only (manual operator escape hatch, unchanged)
  //   {} / empty  → the agent signs settle(), then pays the recipient, and
  //                 verifies both before flipping QUEUED → PAID.
  // The x402 fee is a separate treasury payment and is never part of this.
  const settleMatch = url.pathname.match(/^\/v1\/transfers\/([\w-]+)\/settle$/);
  if (req.method === "POST" && settleMatch) {
    if (!isAuthorized(req)) return refuseAuth(res);
    const id = settleMatch[1];
    const t = transfers.get(id);
    if (!t) return json(res, 404, { error: "transfer not found" });
    if (t.recipientType !== "wallet") {
      return json(res, 409, {
        error: "not_a_wallet_transfer",
        message: "Only wallet exits settle through the escrow — use /payout for rail exits",
      });
    }
    let body: any;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "invalid JSON" });
    }

    const hasManualTx =
      body !== null && typeof body === "object" && Object.prototype.hasOwnProperty.call(body, "txHash");

    if (!hasManualTx) {
      // Agent auto-settle: the API holds the operator key server-side and
      // releases the escrow itself, then pays the wallet recipient.
      return await autoSettleTransfer(t, res);
    }

    const txHash = String(body.txHash ?? "").trim();
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      return json(res, 400, {
        error: "invalid_tx_hash",
        message: "Body must carry { txHash: 0x… 64 hex characters }",
      });
    }
    if (t.status === "PAID") {
      // Idempotent for the same proof; a different tx cannot rewrite history.
      if (t.walletSettlement?.txHash?.toLowerCase() === txHash.toLowerCase()) {
        return json(res, 200, {
          transfer_id: id,
          status: "PAID",
          settlement: t.walletSettlement,
          note: "already processed",
        });
      }
      return json(res, 409, {
        error: "already_paid",
        message: "Transfer is already PAID by a different settlement tx",
      });
    }
    if (t.status !== "QUEUED") {
      return json(res, 409, {
        error: `transfer is ${t.status}`,
        message: "Only QUEUED wallet transfers can be settled",
      });
    }
    if (!SETTLE_RPC || !ESCROW_ADDRESS) {
      return json(res, 503, {
        error: "settlement_verification_unavailable",
        failClosed: true,
        reason: "ESCROW_ADDRESS and SETTLE_RPC (or PAY_RPC) are not configured",
        message: "Settlement not recorded: the chain cannot be read",
      });
    }

    const units = BigInt(Math.round(t.amountUsdg * 1e6));
    const guard = await failClosed("settlement verification", () =>
      verifySettlement(
        {
          rpc: createRpc(SETTLE_RPC),
          escrow: ESCROW_ADDRESS,
          recipient: t.recipient,
          amountUsdgUnits: units,
        },
        txHash,
      ),
    );
    if (!guard.ok) {
      return json(res, 503, {
        error: "settlement_verification_unavailable",
        failClosed: true,
        reason: guard.reason,
        message: "Settlement not recorded: the chain could not be read",
      });
    }
    if (!guard.value.ok) {
      return json(res, 409, {
        error: "settlement_not_verified",
        reason: guard.value.reason,
        message: "Not marked paid — this tx does not prove the escrow settled for this transfer",
      });
    }

    const settlement = { ...guard.value.details, recordedAt: Date.now() };
    putTransfer({ ...t, status: "PAID", walletSettlement: settlement });
    return json(res, 200, {
      transfer_id: id,
      status: "PAID",
      settlement,
      note: "settle() verified on-chain — payout leg complete",
    });
  }

  // ── M-PESA payout (phone exit) ────────────────────────────
  // Operator-side action: submits Daraja B2C. Not x402-gated — it is our
  // own disbursement leg, called after the human-approved transfer is
  // queued. Level-B: REVIEW transfers are refused here (human first).
  const payoutMatch = url.pathname.match(/^\/v1\/transfers\/([\w-]+)\/payout$/);
  if (req.method === "POST" && payoutMatch) {
    if (!isAuthorized(req)) return refuseAuth(res);
    const id = payoutMatch[1];
    const t = transfers.get(id);
    if (!t) return json(res, 404, { error: "transfer not found" });
    if (t.recipientType === "wallet") {
      return json(res, 409, {
        error: "wallet_transfer_settles_on_chain",
        message:
          "Wallet exits settle through the escrow — report the settle() tx to POST /v1/transfers/:id/settle",
      });
    }
    if (t.status === "AWAITING_FUNDS") {
      return json(res, 409, {
        error: "awaiting_funds",
        message: "Transfer is not funded yet — collect via POST /v1/transfers/:id/fund first",
      });
    }
    if (t.status === "REVIEW") {
      return json(res, 409, {
        error: "manual_review_required",
        message: "Risk verdict is REVIEW — level-B: a human must approve before payout",
      });
    }
    if (t.status !== "QUEUED") {
      return json(res, 409, {
        error: `transfer is ${t.status}`,
        message: "Only QUEUED transfers can be paid out",
      });
    }

    // ── Naira payout (NGN bank exit — USDG-hub off-ramp) ────────
    // Additive leg behind the same endpoint: same level-B gate, same
    // PAYOUT_SUBMITTED → callback → PAID/FAILED lifecycle, same fail-closed
    // rule — unconfigured rail refuses, nothing is ever marked paid blind.
    if (t.recipientType === "naira") {
      const nrec = detectRecipient(t.recipient);
      if (nrec?.type !== "naira") {
        return json(res, 409, {
          error: "invalid_naira_recipient",
          message: "Stored recipient is not a valid naira account (ng:NUBAN:bankcode)",
        });
      }
      const ncfg = nairaConfigFromEnv();
      if (!ncfg) {
        return json(res, 503, {
          error: "payout_unavailable",
          failClosed: true,
          reason: "NAIRALINE_* not configured (mock rail — partner credentials pending)",
          message: "Payout refused: NairaLine credentials are not configured",
        });
      }
      if (!t.amountOutNgn || t.amountOutNgn < 1) {
        return json(res, 409, { error: "transfer has no NGN amount to pay out" });
      }
      try {
        const ack = await nairaPayout(ncfg, {
          account: nrec.account,
          bankCode: nrec.bankCode,
          amountNgn: Math.round(t.amountOutNgn),
          reference: `PesaRoute ${id}`,
        });
        putTransfer({
          ...t,
          status: "PAYOUT_SUBMITTED",
          naira: {
            traceId: ack.traceId,
            reference: ack.reference,
            submittedAt: Date.now(),
          },
        });
        // Accepted ≠ paid: NairaLine settles async and reports the real
        // outcome to the callback URL (POST /api/nairaline/callback).
        return json(res, 200, {
          transfer_id: id,
          status: "PAYOUT_SUBMITTED",
          naira: { traceId: ack.traceId, reference: ack.reference },
          note: "accepted by NairaLine — final outcome arrives via callback",
        });
      } catch (err) {
        // Fail closed: the transfer stays QUEUED, nothing is marked paid.
        return json(res, 503, {
          error: "payout_failed",
          failClosed: true,
          reason: (err as Error).message,
          message: "Payout refused — transfer remains QUEUED",
        });
      }
    }

    // ── Airtime payout (prepaid top-up exit — USDG-hub spoke #2) ─
    // Additive leg behind the same endpoint: same level-B gate, same
    // PAYOUT_SUBMITTED → callback → PAID/FAILED lifecycle, same fail-closed
    // rule — unconfigured rail refuses, nothing is ever marked paid blind.
    if (t.recipientType === "airtime") {
      const arec = detectRecipient(t.recipient);
      if (arec?.type !== "airtime") {
        return json(res, 409, {
          error: "invalid_airtime_recipient",
          message: "Stored recipient is not a valid airtime target (air:msisdn)",
        });
      }
      // Currency follows the SIM: air:+234 tops up in NGN (min 50),
      // air:+254 in KES (min 10) — the amount must match the leg that
      // was quoted, never a guess.
      const ngAirtime = arec.currency === "NGN";
      const amountLocal = ngAirtime ? t.amountOutNgn : t.amountOutKes;
      const minLocal = ngAirtime ? 50 : 10;
      if (!amountLocal || amountLocal < minLocal) {
        return json(res, 409, {
          error: ngAirtime
            ? "transfer has no NGN airtime amount to top up"
            : "transfer has no KES airtime amount to top up",
        });
      }

      // Real money in flight: never top up from the operator's float. On a
      // node that verifies x402 on-chain every airtime transfer must carry
      // the prepaid principal (or a fiat pay-in that already collected it).
      if (PAY_RPC && !t.prepaid && !t.payIn) {
        return json(res, 409, {
          error: "principal_not_collected",
          message:
            "This airtime transfer never collected the sender's USDG principal. " +
            "Recreate it so the x402 payment includes principal + toll — refusing to top up from float.",
        });
      }

      // ── Real NGN airtime: VTpass (synchronous) ──────────────
      // The local VTU aggregator: one NGN wallet, POST /pay, and the result
      // comes back in the same call. delivered = PAID; pending = requery;
      // anything else = fail closed and refund the prepaid principal.
      const vcfg = ngAirtime ? vtpassConfigFromEnv() : null;
      if (vcfg) {
        const derived = networkFor(arec.msisdn);
        const serviceID = derived ?? (vcfg.defaultServiceId as VtpassServiceId | undefined);
        if (!serviceID) {
          return json(res, 409, {
            error: "unknown_network",
            message:
              "This MSISDN does not match a Nigerian mobile range — refusing to guess a network",
          });
        }
        const requestId = vtpassRequestId();
        // Persist the request_id BEFORE the call: if the process dies mid-flight
        // the top-up is recoverable with /airtime/requery, never invisible.
        const baseTrail = {
          traceId: requestId,
          reference: `PesaRoute ${id}`,
          submittedAt: Date.now(),
          provider: "vtpass" as const,
          requestId,
          serviceID,
          resultDesc: "submitted to VTpass",
        };
        putTransfer({ ...t, status: "PAYOUT_SUBMITTED", airtime: baseTrail });

        let out;
        try {
          out = await buyAirtime(vcfg, {
            msisdn: arec.msisdn,
            amountNgn: Math.round(amountLocal),
            serviceID,
            requestId,
          });
        } catch (err) {
          return await failAirtime({ ...t, status: "PAYOUT_SUBMITTED", airtime: baseTrail }, res, err);
        }

        if (out.status === "delivered") {
          const trail = {
            ...baseTrail,
            ...(out.transactionId ? { providerReference: out.transactionId } : {}),
            resultDesc: out.description || "airtime delivered",
          };
          putTransfer({ ...t, status: "PAID", airtime: trail });
          return json(res, 200, {
            transfer_id: id,
            status: "PAID",
            airtime: trail,
            note: "delivered by VTpass — the SIM has credit",
          });
        }

        const trail = { ...baseTrail, resultDesc: "pending at VTpass — requery" };
        putTransfer({ ...t, status: "PAYOUT_SUBMITTED", airtime: trail });
        return json(res, 202, {
          transfer_id: id,
          status: "PAYOUT_SUBMITTED",
          airtime: trail,
          note: "pending at VTpass — POST /v1/transfers/:id/airtime/requery to settle",
        });
      }

      // ── Modelled AirtimeLine rail (KES, or a configured NGN mock) ──
      const acfg = airtimeConfigFromEnv();
      if (!acfg) {
        return json(res, 503, {
          error: "payout_unavailable",
          failClosed: true,
          reason: ngAirtime
            ? "VTPASS_* not configured (real NGN rail) and AIRTIMELINE_* unset (mock)"
            : "AIRTIMELINE_* not configured (mock rail — aggregator credentials pending)",
          message: ngAirtime
            ? "Payout refused: configure VTpass for real Nigerian airtime"
            : "Payout refused: AirtimeLine credentials are not configured",
        });
      }
      try {
        const ack = await airtimePayout(
          acfg,
          ngAirtime
            ? {
                msisdn: arec.msisdn,
                amountNgn: Math.round(amountLocal),
                currency: "NGN",
                reference: `PesaRoute ${id}`,
              }
            : {
                msisdn: arec.msisdn,
                amountKes: Math.round(amountLocal),
                reference: `PesaRoute ${id}`,
              },
        );
        putTransfer({
          ...t,
          status: "PAYOUT_SUBMITTED",
          airtime: {
            traceId: ack.traceId,
            reference: ack.reference,
            submittedAt: Date.now(),
          },
        });
        // Accepted ≠ paid: AirtimeLine delivers async and reports the real
        // outcome to the callback URL (POST /api/airtime/callback).
        return json(res, 200, {
          transfer_id: id,
          status: "PAYOUT_SUBMITTED",
          airtime: { traceId: ack.traceId, reference: ack.reference },
          note: "accepted by AirtimeLine — final outcome arrives via callback",
        });
      } catch (err) {
        // Fail closed: the transfer stays QUEUED, nothing is marked paid.
        return json(res, 503, {
          error: "payout_failed",
          failClosed: true,
          reason: (err as Error).message,
          message: "Payout refused — transfer remains QUEUED",
        });
      }
    }

    // ── M-PESA payout (phone exit) ────────────────────────────
    const cfg = darajaConfigFromEnv();
    if (!cfg) {
      return json(res, 503, {
        error: "payout_unavailable",
        failClosed: true,
        reason: "DARAJA_* not configured (sandbox credentials pending)",
        message: "Payout refused: M-PESA credentials are not configured",
      });
    }
    if (!t.amountOutKes || t.amountOutKes < 1) {
      return json(res, 409, { error: "transfer has no KES amount to pay out" });
    }
    try {
      const ack = await b2cPayment(cfg, {
        msisdn: t.recipient,
        amountKes: Math.round(t.amountOutKes),
        remarks: `PesaRoute ${id}`,
      });
      putTransfer({
        ...t,
        status: "PAYOUT_SUBMITTED",
        mpesa: {
          conversationId: ack.conversationId,
          ...(ack.originatorConversationId
            ? { originatorConversationId: ack.originatorConversationId }
            : {}),
          submittedAt: Date.now(),
        },
      });
      // Accepted ≠ paid: Daraja processes async and reports the real
      // outcome to ResultURL (POST /api/daraja/callback).
      return json(res, 200, {
        transfer_id: id,
        status: "PAYOUT_SUBMITTED",
        mpesa: {
          conversationId: ack.conversationId,
          responseDescription: ack.responseDescription,
        },
        note: "accepted by Daraja — final outcome arrives via ResultURL callback",
      });
    } catch (err) {
      // Fail closed: the transfer stays QUEUED, nothing is marked paid.
      return json(res, 503, {
        error: "payout_failed",
        failClosed: true,
        reason: (err as Error).message,
        message: "Payout refused — transfer remains QUEUED",
      });
    }
  }

  // ── VTpass requery (resolve a pending real top-up) ────────
  // A pending POST /pay is not paid. The request_id persisted before the
  // call is the durable key: requery here and only a `delivered` flips it.
  const airtimeRequery = url.pathname.match(/^\/v1\/transfers\/([\w-]+)\/airtime\/requery$/);
  if (req.method === "POST" && airtimeRequery) {
    if (!isAuthorized(req)) return refuseAuth(res);
    const id = airtimeRequery[1];
    const t = transfers.get(id);
    if (!t) return json(res, 404, { error: "transfer not found" });
    if (t.recipientType !== "airtime") {
      return json(res, 409, { error: "not_an_airtime_transfer" });
    }
    if (t.status === "PAID") {
      return json(res, 200, { transfer_id: id, status: "PAID", note: "already processed" });
    }
    if (t.status !== "PAYOUT_SUBMITTED" || t.airtime?.provider !== "vtpass" || !t.airtime.requestId) {
      return json(res, 409, {
        error: "nothing_to_requery",
        message: "Only a submitted VTpass top-up can be requeried",
      });
    }
    const vcfg = vtpassConfigFromEnv();
    if (!vcfg) {
      return json(res, 503, {
        error: "payout_unavailable",
        failClosed: true,
        reason: "VTPASS_* not configured",
        message: "Requery refused: VTpass credentials are not configured",
      });
    }
    try {
      const out = await requeryAirtime(vcfg, t.airtime.requestId);
      if (out.status === "delivered") {
        const trail = {
          ...t.airtime,
          ...(out.transactionId ? { providerReference: out.transactionId } : {}),
          resultDesc: out.description || "airtime delivered",
        };
        putTransfer({ ...t, status: "PAID", airtime: trail });
        return json(res, 200, {
          transfer_id: id,
          status: "PAID",
          airtime: trail,
          note: "delivered by VTpass — confirmed by requery",
        });
      }
      return json(res, 202, {
        transfer_id: id,
        status: "PAYOUT_SUBMITTED",
        note: "still pending at VTpass — requery again shortly",
      });
    } catch (err) {
      return await failAirtime(t, res, err);
    }
  }

  // ── NairaLine requery (recover a payout whose callback was lost) ─
  // A callback-only rail with no pull path strands money: the rail settles,
  // our ledger still says submitted, and no timer anywhere reconciles them.
  // The traceId persisted at submit is the durable key. Only an explicit
  // "PAID" flips the transfer — pending leaves it untouched, and any fault
  // fails closed with the state exactly as it was.
  const nairaRequeryMatch = url.pathname.match(/^\/v1\/transfers\/([\w-]+)\/naira\/requery$/);
  if (req.method === "POST" && nairaRequeryMatch) {
    if (!isAuthorized(req)) return refuseAuth(res);
    const id = nairaRequeryMatch[1];
    const t = transfers.get(id);
    if (!t) return json(res, 404, { error: "transfer not found" });
    if (t.recipientType !== "naira") {
      return json(res, 409, { error: "not_a_naira_transfer" });
    }
    if (t.status === "PAID") {
      return json(res, 200, { transfer_id: id, status: "PAID", note: "already processed" });
    }
    if (t.status !== "PAYOUT_SUBMITTED" || !t.naira?.traceId) {
      return json(res, 409, {
        error: "nothing_to_requery",
        message: "Only a submitted NairaLine payout can be requeried",
      });
    }
    const ncfg = nairaConfigFromEnv();
    if (!ncfg) {
      return json(res, 503, {
        error: "payout_unavailable",
        failClosed: true,
        reason: "NAIRALINE_* not configured",
        message: "Requery refused: NairaLine credentials are not configured",
      });
    }
    try {
      const out = await nairaRequery(ncfg, t.naira.traceId);
      if (out.status === "PAID") {
        const trail = {
          ...t.naira,
          ...(out.reference ? { providerReference: out.reference } : {}),
          resultDesc: "settled to beneficiary account",
        };
        putTransfer({ ...t, status: "PAID", naira: trail });
        return json(res, 200, {
          transfer_id: id,
          status: "PAID",
          naira: trail,
          note: "settled by NairaLine — confirmed by requery",
        });
      }
      if (out.status === "FAILED") {
        // Same terminal verdict as a FAILED callback: principal + toll have
        // already been refunded on-chain, so the UI offers a fresh send.
        const trail = {
          ...t.naira,
          resultDesc: out.failureReason ?? "payout failed",
        };
        putTransfer({ ...t, status: "PAYOUT_FAILED", naira: trail });
        return json(res, 200, {
          transfer_id: id,
          status: "PAYOUT_FAILED",
          naira: trail,
          note: "NairaLine reports the payout failed",
        });
      }
      return json(res, 202, {
        transfer_id: id,
        status: "PAYOUT_SUBMITTED",
        note: "still in flight at NairaLine — requery again shortly",
      });
    } catch (err) {
      // Fail closed: the transfer keeps its PAYOUT_SUBMITTED state, and the
      // callback path remains open if it lands later.
      return json(res, 503, {
        error: "requery_failed",
        failClosed: true,
        reason: (err as Error).message,
        message: "Requery could not confirm the outcome — transfer unchanged",
      });
    }
  }

  // ── Daraja ResultURL callback (the real payout outcome) ───
  // Unauthenticated by design (Daraja posts from their IPs); in production
  // restrict by source IP / shared secret — documented limitation.
  if (req.method === "POST" && url.pathname === "/api/daraja/callback") {
    let body: any;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "invalid JSON" });
    }
    let cb;
    try {
      cb = parseDarajaCallback(body);
    } catch (err) {
      // A malformed callback must never mark anything paid.
      return json(res, 400, { error: (err as Error).message });
    }
    // Audit every delivery — matched or not (source of truth stays the store).
    appendCallback({
      conversationId: cb.conversationId,
      resultCode: cb.resultCode,
      resultDesc: cb.resultDesc,
      ...(cb.transactionId ? { transactionId: cb.transactionId } : {}),
    });
    const entry = [...transfers.values()].find(
      (t) => t.mpesa?.conversationId === cb.conversationId,
    );
    if (!entry) {
      // Uncorrelated callback (e.g. a diagnostic probe): surface the verdict
      // in the response so the sender learns WHY it's unknown — and log it,
      // because an uncorrelated payout outcome is an operational event.
      console.log(
        `daraja callback: unknown conversation ${cb.conversationId} → ResultCode ${cb.resultCode} (${cb.resultDesc})`,
      );
      return json(res, 404, {
        error: "unknown conversation",
        conversationId: cb.conversationId,
        resultCode: cb.resultCode,
        resultDesc: cb.resultDesc,
      });
    }
    if (entry.status === "PAID") {
      return json(res, 200, {
        Result: { ResultCode: 0, ResultDesc: "already processed" },
        transfer_id: entry.id,
        status: "PAID",
      });
    }
    const paid = cb.resultCode === 0;
    putTransfer({
      ...entry,
      status: paid ? "PAID" : "PAYOUT_FAILED",
      mpesa: {
        ...entry.mpesa!,
        ...(cb.transactionId ? { transactionId: cb.transactionId } : {}),
        resultDesc: cb.resultDesc,
      },
    });
    return json(res, 200, {
      Result: { ResultCode: 0, ResultDesc: "accepted" },
      transfer_id: entry.id,
      status: paid ? "PAID" : "PAYOUT_FAILED",
    });
  }

  // ── STK callback (the real pay-in funding outcome) ──────────
  // Same contract as the other rail callbacks: unauthenticated by design
  // (Daraja posts from their IPs); in production restrict by source IP /
  // shared secret — documented limitation. Correlates on
  // CheckoutRequestID = payIn.mpesaRequestId (see the nairaline callback
  // for why the AWAITING transfer is preferred over the first match).
  if (req.method === "POST" && url.pathname === "/api/stk/callback") {
    let body: any;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "invalid JSON" });
    }
    let cb;
    try {
      cb = parseStkCallback(body);
    } catch (err) {
      // A malformed callback must never fund anything.
      return json(res, 400, { error: (err as Error).message });
    }
    // Audit every delivery — matched or not (source of truth stays the store).
    appendCallback({
      rail: "stk",
      conversationId: cb.checkoutRequestId,
      resultCode: cb.resultCode,
      resultDesc: cb.resultDesc,
      ...(cb.mpesaReceiptNumber ? { transactionId: cb.mpesaReceiptNumber } : {}),
      ...(cb.amount !== undefined ? { amountKes: cb.amount } : {}),
    });
    const sMatches = [...transfers.values()].filter(
      (t) => t.payIn?.mpesaRequestId === cb.checkoutRequestId,
    );
    const entry = sMatches.find((t) => t.status === "AWAITING_FUNDS") ?? sMatches[0];
    if (!entry) {
      console.log(
        `stk callback: unknown checkout ${cb.checkoutRequestId} → ResultCode ${cb.resultCode} (${cb.resultDesc})`,
      );
      return json(res, 404, {
        error: "unknown checkout",
        checkoutRequestId: cb.checkoutRequestId,
        resultCode: cb.resultCode,
        resultDesc: cb.resultDesc,
      });
    }
    if (entry.payIn?.fundedAt) {
      // Idempotent: a replayed callback must not rewrite a funded transfer.
      return json(res, 200, {
        transfer_id: entry.id,
        status: entry.status,
        funded: true,
        note: "already processed",
      });
    }
    if (cb.resultCode !== 0) {
      // Handset declined / timeout — the transfer stays AWAITING_FUNDS.
      return json(res, 200, {
        transfer_id: entry.id,
        status: entry.status,
        funded: false,
        note: cb.resultDesc || "STK push not completed",
      });
    }
    // Never fund on a mismatched debit — the credit must match the quote.
    const expectedKes = Math.round(entry.payWith?.amountLocal ?? 0);
    if (cb.amount !== undefined && Math.abs(cb.amount - expectedKes) > 1) {
      return json(res, 400, {
        error: "amount_mismatch",
        expected: expectedKes,
        received: cb.amount,
        message: "STK credit does not match the transfer amount — not funding",
      });
    }
    putTransfer({
      ...entry,
      status: entry.payIn!.nextStatus,
      payIn: {
        ...entry.payIn!,
        fundedAt: Date.now(),
        settlementRef: cb.mpesaReceiptNumber ?? cb.checkoutRequestId,
      },
    });
    return json(res, 200, {
      transfer_id: entry.id,
      status: entry.payIn!.nextStatus,
      funded: true,
      note: "funds received — payout leg unblocked",
    });
  }

  // ── Pay-in webhook (the real NGN collection outcome) ────────
  // Two delivery shapes:
  //   Paystack — every delivery carries x-paystack-signature (HMAC-SHA512
  //     over the raw body) and is verified fail-closed before anything is
  //     parsed; when our keys are Paystack's (sk_*), unsigned deliveries
  //     of ANY shape are refused, so the legacy reference/status body
  //     can't be forged either. A dedicated-account charge correlates on
  //     the collection account number; a checkout charge correlates on
  //     OUR reference (= the transfer id the session was opened with).
  //   Legacy static-key rails — unauthenticated by design (the rail posts
  //     from their IPs); in production restrict by source IP / shared
  //     secret — documented limitation. Correlate on the reference we
  //     minted at collection time (= the transfer id).
  if (req.method === "POST" && url.pathname === "/api/payin/ngn/callback") {
    const raw = await readBody(req);
    let body: any;
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      return json(res, 400, { error: "invalid JSON" });
    }

    const pcfg = payinConfigFromEnv();
    const eventShaped = typeof body?.event === "string";
    const mustVerify = eventShaped || Boolean(pcfg && isPaystackSecret(pcfg.apiSecret));
    if (mustVerify) {
      if (!pcfg) {
        // A signed delivery with no secret to check it against — refuse.
        return json(res, 503, {
          error: "payin_unconfigured",
          failClosed: true,
          reason: "callback arrived but PAYIN_NGN_* is not configured — refusing",
        });
      }
      if (!verifyPaystackSignature(raw, req.headers["x-paystack-signature"], pcfg.apiSecret)) {
        appendCallback({
          rail: "payin",
          conversationId: String(body?.data?.reference ?? body?.event ?? "unsigned"),
          resultCode: 1,
          resultDesc: "rejected: missing or invalid x-paystack-signature",
        });
        return json(res, 401, {
          error: "invalid_signature",
          message: "callback signature does not verify — refused",
        });
      }
    }

    // Paystack sends every event on the account; only the two that can
    // move money proceed. Everything else is acknowledged with 200 so
    // the provider stops retrying, and audited as ignored.
    if (eventShaped) {
      const ev = String(body.event);
      if (ev !== "charge.success" && ev !== "charge.failed") {
        appendCallback({
          rail: "payin",
          conversationId: ev,
          resultCode: 0,
          resultDesc: `ignored: ${ev}`,
        });
        return json(res, 200, { ignored: true, event: ev });
      }
      const receiver = body.data?.authorization?.receiver_bank_account_number;
      const eventRef =
        typeof body.data?.reference === "string" ? body.data.reference.trim() : "";
      // Correlate on either carrier: a dedicated-account charge names the
      // collection account; a checkout charge names OUR reference (the
      // one-time session account is never stored). Neither → not ours —
      // a foreign charge is never an error to retry.
      const ours =
        (typeof receiver === "string" && Boolean(receiver.trim())) ||
        Boolean(eventRef && transfers.get(eventRef)?.payWith?.currency === "NGN");
      if (!ours) {
        appendCallback({
          rail: "payin",
          conversationId: String(body.data?.reference ?? ev),
          resultCode: 0,
          resultDesc: "ignored: charge not to a PesaRoute collection account",
        });
        return json(res, 200, { ignored: true, event: ev });
      }
    }

    let cb;
    try {
      cb = parsePayinCallback(body);
    } catch (err) {
      // A malformed callback must never fund anything.
      return json(res, 400, { error: (err as Error).message });
    }
    // Audit every delivery — matched or not (source of truth stays the store).
    appendCallback({
      rail: "payin",
      conversationId: cb.reference || cb.accountNumber || "payin-callback",
      resultCode: cb.status === "SUCCESS" ? 0 : 1,
      resultDesc:
        cb.status === "SUCCESS"
          ? "NGN credited to collection account"
          : (cb.failureReason ?? "collection failed"),
      ...(cb.transactionRef ? { reference: cb.transactionRef } : {}),
      ...(cb.amountNgn !== undefined ? { amountNgn: cb.amountNgn } : {}),
    });
    // Paystack correlates on the collection account number (dedicated
    // account) or on OUR reference (checkout session — the one-time
    // session account is never stored); legacy rails carry the reference
    // we minted at collection time (= the transfer id).
    const byAccount = cb.accountNumber
      ? [...transfers.values()].find(
          (t) => t.payWith?.currency === "NGN" && t.payIn?.accountNumber === cb.accountNumber,
        )
      : undefined;
    const entry = byAccount ?? transfers.get(cb.reference);
    if (!entry?.payIn || entry.payWith?.currency !== "NGN") {
      console.log(
        `payin callback: unknown ${cb.accountNumber ? `account ${cb.accountNumber}` : `reference ${cb.reference}`} → ${cb.status}`,
      );
      return json(res, 404, {
        error: "unknown reference",
        reference: cb.reference,
        ...(cb.accountNumber ? { accountNumber: cb.accountNumber } : {}),
        status: cb.status,
      });
    }
    if (entry.payIn.fundedAt) {
      // Idempotent: a replayed callback must not rewrite a funded transfer.
      return json(res, 200, {
        transfer_id: entry.id,
        status: entry.status,
        funded: true,
        note: "already processed",
      });
    }
    if (cb.status !== "SUCCESS") {
      // Collection failed — the transfer stays AWAITING_FUNDS.
      return json(res, 200, {
        transfer_id: entry.id,
        status: entry.status,
        funded: false,
        note: cb.failureReason ?? "collection failed",
      });
    }
    // Never fund on a mismatched credit — the amount must match the quote.
    const expectedNgn = Math.round(entry.payWith.amountLocal);
    if (cb.amountNgn !== undefined && Math.abs(cb.amountNgn - expectedNgn) > 1) {
      return json(res, 400, {
        error: "amount_mismatch",
        expected: expectedNgn,
        received: cb.amountNgn,
        message: "NGN credit does not match the transfer amount — not funding",
      });
    }
    putTransfer({
      ...entry,
      status: entry.payIn.nextStatus,
      payIn: {
        ...entry.payIn,
        fundedAt: Date.now(),
        settlementRef: cb.transactionRef ?? cb.reference,
      },
    });
    return json(res, 200, {
      transfer_id: entry.id,
      status: entry.payIn.nextStatus,
      funded: true,
      note: "funds received — payout leg unblocked",
    });
  }

  // ── NairaLine callback (the real off-ramp outcome) ─────────
  // The outcome this endpoint carries is the thing that says "money
  // delivered", and the URL is public — so when NAIRALINE_CALLBACK_SECRET
  // is set the raw body must prove the rail sent it (HMAC-SHA256, verified
  // BEFORE parsing, exactly like x-paystack-signature). With no secret set
  // the legacy unauthenticated contract still applies (rail posts from
  // their IPs) and startup warns that anyone who can reach the URL can
  // forge a settlement.
  if (req.method === "POST" && url.pathname === "/api/nairaline/callback") {
    const raw = await readBody(req);
    const cbSecret = process.env.NAIRALINE_CALLBACK_SECRET ?? "";
    if (cbSecret) {
      if (!verifyNairalineSignature(raw, req.headers["x-nairaline-signature"], cbSecret)) {
        // Audit the refused delivery (the store stays the source of truth),
        // then refuse without parsing — an unsigned body never reaches the
        // state machine, so it can never mark anything paid.
        let claimed = "unsigned";
        try {
          const probe = JSON.parse(raw || "{}") as { traceId?: unknown };
          if (typeof probe?.traceId === "string" && probe.traceId.trim()) {
            claimed = probe.traceId.trim();
          }
        } catch {
          /* unparsable — "unsigned" is the honest label */
        }
        appendCallback({
          rail: "nairaline",
          conversationId: claimed,
          resultCode: 1,
          resultDesc: "rejected: missing or invalid x-nairaline-signature",
        });
        return json(res, 401, {
          error: "invalid_signature",
          message: "callback signature does not verify — refused",
        });
      }
    }
    let body: any;
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      return json(res, 400, { error: "invalid JSON" });
    }
    let cb;
    try {
      cb = parseNairaCallback(body);
    } catch (err) {
      // A malformed callback must never mark anything paid.
      return json(res, 400, { error: (err as Error).message });
    }
    // Audit every delivery — matched or not (source of truth stays the store).
    appendCallback({
      rail: "nairaline",
      conversationId: cb.traceId,
      resultCode: cb.status === "PAID" ? 0 : 1,
      resultDesc: cb.status === "PAID" ? "settled to beneficiary account" : (cb.failureReason ?? "payout failed"),
      ...(cb.reference ? { reference: cb.reference } : {}),
      ...(cb.amountNgn !== undefined ? { amountNgn: cb.amountNgn } : {}),
    });
    // Correlate to the transfer AWAITING this outcome: a rail that restarts
    // can reuse trace IDs, so a stale settled transfer holding the same ID
    // must never swallow a fresh result. Falls back to the first match so a
    // replayed callback still finds its already-settled transfer.
    const nMatches = [...transfers.values()].filter((t) => t.naira?.traceId === cb.traceId);
    const entry = nMatches.find((t) => t.status === "PAYOUT_SUBMITTED") ?? nMatches[0];
    if (!entry) {
      // Uncorrelated callback (e.g. a diagnostic probe): surface the verdict
      // and log it — an uncorrelated payout outcome is an operational event.
      console.log(
        `nairaline callback: unknown trace ${cb.traceId} → ${cb.status}`,
      );
      return json(res, 404, {
        error: "unknown trace",
        traceId: cb.traceId,
        status: cb.status,
      });
    }
    if (entry.status === "PAID") {
      // Idempotent: a replayed callback must not rewrite a settled transfer.
      return json(res, 200, {
        transfer_id: entry.id,
        status: "PAID",
        note: "already processed",
      });
    }
    const paid = cb.status === "PAID";
    putTransfer({
      ...entry,
      status: paid ? "PAID" : "PAYOUT_FAILED",
      naira: {
        ...entry.naira!,
        ...(cb.reference ? { providerReference: cb.reference } : {}),
        resultDesc: paid ? "settled to beneficiary account" : (cb.failureReason ?? "payout failed"),
      },
    });
    return json(res, 200, {
      transfer_id: entry.id,
      status: paid ? "PAID" : "PAYOUT_FAILED",
    });
  }

  // ── AirtimeLine callback (the real top-up outcome) ──────────
  // Same contract as the NairaLine / Daraja callbacks: unauthenticated by
  // design (the rail posts from their IPs); in production restrict by
  // source IP / shared secret — documented limitation.
  if (req.method === "POST" && url.pathname === "/api/airtime/callback") {
    let body: any;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "invalid JSON" });
    }
    let cb;
    try {
      cb = parseAirtimeCallback(body);
    } catch (err) {
      // A malformed callback must never mark anything paid.
      return json(res, 400, { error: (err as Error).message });
    }
    // Audit every delivery — matched or not (source of truth stays the store).
    appendCallback({
      rail: "airtime",
      conversationId: cb.traceId,
      resultCode: cb.status === "PAID" ? 0 : 1,
      resultDesc: cb.status === "PAID" ? "airtime credit delivered to SIM" : (cb.failureReason ?? "top-up failed"),
      ...(cb.reference ? { reference: cb.reference } : {}),
      ...(cb.amountKes !== undefined ? { amountKes: cb.amountKes } : {}),
      ...(cb.amountNgn !== undefined ? { amountNgn: cb.amountNgn } : {}),
    });
    // Correlate to the transfer AWAITING this outcome (see nairaline
    // callback): a restarted rail reuses trace IDs, and a stale settled
    // transfer must never swallow a fresh result.
    const aMatches = [...transfers.values()].filter((t) => t.airtime?.traceId === cb.traceId);
    const entry = aMatches.find((t) => t.status === "PAYOUT_SUBMITTED") ?? aMatches[0];
    if (!entry) {
      // Uncorrelated callback (e.g. a diagnostic probe): surface the verdict
      // and log it — an uncorrelated payout outcome is an operational event.
      console.log(
        `airtime callback: unknown trace ${cb.traceId} → ${cb.status}`,
      );
      return json(res, 404, {
        error: "unknown trace",
        traceId: cb.traceId,
        status: cb.status,
      });
    }
    if (entry.status === "PAID") {
      // Idempotent: a replayed callback must not rewrite a settled transfer.
      return json(res, 200, {
        transfer_id: entry.id,
        status: "PAID",
        note: "already processed",
      });
    }
    const paid = cb.status === "PAID";
    putTransfer({
      ...entry,
      status: paid ? "PAID" : "PAYOUT_FAILED",
      airtime: {
        ...entry.airtime!,
        ...(cb.reference ? { providerReference: cb.reference } : {}),
        resultDesc: paid ? "airtime credit delivered to SIM" : (cb.failureReason ?? "top-up failed"),
      },
    });
    return json(res, 200, {
      transfer_id: entry.id,
      status: paid ? "PAID" : "PAYOUT_FAILED",
    });
  }

  return json(res, 404, { error: "not found" });
}

/**
 * Send a prepaid rail charge back to the payer.
 *
 * Only a real on-chain prepayment is refundable: a demo nonce moved nothing.
 * The treasury that received the payment signs the refund (the operator key),
 * so the same wallet that holds the principal hands it back. Any failure is
 * reported, never swallowed — the caller surfaces "principal held" rather than
 * pretending the money came back.
 */
async function refundPrepaid(
  t: Transfer,
  reason: string,
): Promise<{ ok: boolean; txHash?: string; reason?: string }> {
  const p = t.prepaid;
  if (!p || p.verified !== "on-chain" || !p.from) {
    return { ok: false, reason: "no on-chain prepayment to refund" };
  }
  if (!SETTLE_RPC || !USDG_TOKEN || !SETTLE_PRIVATE_KEY) {
    return { ok: false, reason: "refund signer unavailable — principal held at treasury" };
  }
  const units = BigInt(Math.round((p.usdg + p.tollUsdg) * 1e6));
  if (units <= 0n) return { ok: false, reason: "nothing to refund" };
  try {
    const sent = await castSend(
      { rpc: SETTLE_RPC, privateKey: SETTLE_PRIVATE_KEY, castBin: CAST_BIN },
      USDG_TOKEN,
      "transfer(address,uint256)",
      [p.from, units.toString()],
    );
    if (sent.status !== "0x1") {
      return { ok: false, reason: "refund tx did not succeed on-chain" };
    }
    return { ok: true, txHash: sent.txHash };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

/**
 * A VTpass top-up that did not deliver. A definitive refusal (VTpass said no)
 * fails the transfer and refunds the prepaid principal + toll. An ambiguous
 * outcome (timeout, 5xx, unreadable body) leaves the transfer PAYOUT_SUBMITTED
 * with its request_id intact so /airtime/requery can resolve it — refunding an
 * unknown outcome would be as wrong as marking it paid.
 */
async function failAirtime(
  t: Transfer,
  res: import("node:http").ServerResponse,
  err: unknown,
): Promise<void> {
  const definitive = err instanceof VtpassError && err.definitive;
  const reason = (err as Error)?.message ?? "unknown VTpass failure";

  if (!definitive) {
    return json(res, 503, {
      error: "payout_unconfirmed",
      failClosed: true,
      reason,
      retry: `POST /v1/transfers/${t.id}/airtime/requery`,
      message: "Top-up outcome unknown — transfer stays submitted; requery before retrying",
    });
  }

  const refund = await refundPrepaid(t, `airtime failed: ${reason}`);
  const refundedUsdg = t.prepaid ? Math.round((t.prepaid.usdg + t.prepaid.tollUsdg) * 1e6) / 1e6 : 0;
  putTransfer({
    ...t,
    status: "PAYOUT_FAILED",
    ...(t.airtime ? { airtime: { ...t.airtime, resultDesc: reason } } : {}),
    ...(refund.ok
      ? {
          refund: {
            txHash: refund.txHash!,
            amountUsdg: refundedUsdg,
            at: Date.now(),
            reason,
          },
        }
      : {}),
  });

  return json(res, 502, {
    error: "payout_failed",
    failClosed: true,
    reason,
    ...(refund.ok
      ? { refund: { txHash: refund.txHash, amountUsdg: refundedUsdg } }
      : { refund: { pending: true, reason: refund.reason } }),
    message: refund.ok
      ? "Top-up refused by VTpass — the prepaid USDG was refunded to the payer"
      : "Top-up refused by VTpass — the prepaid principal is still held at the treasury",
  });
}

/**
 * Agent auto-settle — the API itself completes a funded wallet exit.
 *
 * Preconditions are all fail-closed: a quote must be recorded, the node
 * must be able to read the chain, verify the token transfer, and sign.
 * Steps, in order, each proved before the next:
 *
 *   1. settle(quoteId) signed by the operator key → settleTx persisted the
 *      moment it is mined, so a crash before payout can be retried without
 *      signing twice,
 *   2. settle() verified on-chain with the existing verifier,
 *   3. USDG.transfer(recipient, principal) signed by the same key,
 *   4. the token Transfer verified on-chain,
 *   5. the transfer flips to PAID with both proofs.
 *
 * Any throw leaves the transfer QUEUED (with settleTx recorded if step 1
 * landed) and answers 503 failClosed. Nothing here touches the x402 fee.
 */
async function autoSettleTransfer(
  initial: Transfer,
  res: import("node:http").ServerResponse,
): Promise<void> {
  const id = initial.id;

  if (initial.status === "PAID") {
    return json(res, 200, {
      transfer_id: id,
      status: "PAID",
      escrow: initial.escrow,
      settlement: initial.walletSettlement,
      ...(initial.walletPayout ? { payout: initial.walletPayout } : {}),
      note: "already processed",
    });
  }
  if (initial.status !== "QUEUED") {
    return json(res, 409, {
      error: `transfer is ${initial.status}`,
      message: "Only QUEUED wallet transfers can be settled",
    });
  }
  if (!initial.escrow) {
    return json(res, 409, {
      error: "escrow_not_funded",
      fund: `POST /v1/transfers/${id}/escrow`,
      message:
        "The principal was never escrowed, so there is no quote to settle. " +
        `The sender's wallet funds it first: POST /v1/transfers/${id}/escrow (approve USDG, then createQuote).`,
    });
  }
  const escrow = initial.escrow;
  if (!SETTLE_RPC || !ESCROW_ADDRESS) {
    return json(res, 503, {
      error: "settlement_verification_unavailable",
      failClosed: true,
      reason: "ESCROW_ADDRESS and SETTLE_RPC (or PAY_RPC) are not configured",
      message: "Settlement not attempted: the chain cannot be read",
    });
  }
  if (!USDG_TOKEN) {
    return json(res, 503, {
      error: "payout_verification_unavailable",
      failClosed: true,
      reason: "USDG_TOKEN is not configured",
      message: "Settlement not attempted: the payout token cannot be verified",
    });
  }
  if (!SETTLE_PRIVATE_KEY) {
    return json(res, 503, {
      error: "settlement_signing_unavailable",
      failClosed: true,
      reason: "SETTLE_PRIVATE_KEY / PRIVATE_KEY is not configured",
      message: "Settlement not attempted: this node cannot sign the release",
    });
  }
  if (settlingInFlight.has(id)) {
    return json(res, 409, {
      error: "settlement_in_progress",
      message: "A settlement for this transfer is already in flight",
    });
  }

  settlingInFlight.add(id);
  try {
    let t = initial;
    // The escrow holds the sender's debit (principal + fee in sender-pays
    // mode). The recipient gets the quote's NET payout; the operator keeps
    // the rail fee. Paying the gross would silently give away that fee.
    const units = BigInt(Math.round(t.amountUsdg * 1e6));
    const payoutUsdg = t.amountOutUsdg ?? t.amountUsdg;
    const payoutUnits = BigInt(Math.round(payoutUsdg * 1e6));
    if (payoutUnits <= 0n) {
      return json(res, 503, {
        error: "payout_amount_invalid",
        failClosed: true,
        reason: "the transfer has no positive net payout (amountOutUsdg)",
        message: "Settlement not attempted — a zero payout is never signed",
      });
    }
    const signerCfg = { rpc: SETTLE_RPC, privateKey: SETTLE_PRIVATE_KEY, castBin: CAST_BIN };

    // 1. settle(quoteId) — skip signing when a previous attempt landed.
    let settleTx = escrow.settleTx;
    if (!settleTx) {
      const sent = await castSend(signerCfg, ESCROW_ADDRESS, "settle(bytes32)", [escrow.quoteId]);
      if (sent.status !== "0x1") {
        return json(res, 503, {
          error: "settlement_failed",
          failClosed: true,
          reason: `settle() reverted on-chain (status ${sent.status}, tx ${sent.txHash})`,
          message: "Settlement not recorded — the transfer remains QUEUED",
        });
      }
      settleTx = sent.txHash;
      putTransfer({ ...t, escrow: { ...escrow, settleTx } });
      t = transfers.get(id)!;
    }

    // 2. verify the release proves THIS transfer's quote.
    const settleGuard = await failClosed("settlement verification", () =>
      verifySettlement(
        {
          rpc: createRpc(SETTLE_RPC),
          escrow: ESCROW_ADDRESS,
          recipient: t.recipient,
          amountUsdgUnits: units,
        },
        settleTx,
      ),
    );
    if (!settleGuard.ok) {
      return json(res, 503, {
        error: "settlement_verification_unavailable",
        failClosed: true,
        reason: settleGuard.reason,
        message: "Settlement signed but not verified: the chain could not be read",
      });
    }
    if (!settleGuard.value.ok) {
      return json(res, 409, {
        error: "settlement_not_verified",
        reason: settleGuard.value.reason,
        settleTx,
        message: "Not marked paid — this settle() tx does not prove the escrow released this transfer",
      });
    }
    const settlement = {
      ...settleGuard.value.details,
      txHash: settleTx,
      recordedAt: Date.now(),
    };

    // 3. pay the recipient — the quoted net, exactly.
    const paid = await castSend(signerCfg, USDG_TOKEN, "transfer(address,uint256)", [
      t.recipient,
      payoutUnits.toString(),
    ]);
    if (paid.status !== "0x1") {
      return json(res, 503, {
        error: "payout_failed",
        failClosed: true,
        reason: `payout reverted on-chain (status ${paid.status}, tx ${paid.txHash})`,
        settleTx,
        message: "Escrow released but the recipient payout failed — retry /settle",
      });
    }

    // 4. verify the recipient actually received it.
    const payoutGuard = await failClosed("payout verification", () =>
      verifyErc20Transfer(
        { rpc: createRpc(SETTLE_RPC), token: USDG_TOKEN },
        paid.txHash,
        {
          ...(PAYOUT_OPERATOR ? { from: PAYOUT_OPERATOR } : {}),
          to: t.recipient,
          amountUnits: payoutUnits,
        },
      ),
    );
    if (!payoutGuard.ok) {
      return json(res, 503, {
        error: "payout_verification_unavailable",
        failClosed: true,
        reason: payoutGuard.reason,
        settleTx,
        payoutTx: paid.txHash,
        message: "Payout signed but not verified: the chain could not be read",
      });
    }
    if (!payoutGuard.value.ok) {
      return json(res, 409, {
        error: "payout_not_verified",
        reason: payoutGuard.value.reason,
        settleTx,
        payoutTx: paid.txHash,
        message: "Not marked paid — this tx does not prove the recipient received the net payout",
      });
    }
    const payout = { ...payoutGuard.value.details, recordedAt: Date.now() };

    // 5. both proofs in hand — flip QUEUED → PAID.
    putTransfer({
      ...t,
      status: "PAID",
      escrow: { ...escrow, settleTx },
      walletSettlement: settlement,
      walletPayout: payout,
    });
    return json(res, 200, {
      transfer_id: id,
      status: "PAID",
      escrow: { ...escrow, settleTx },
      settlement,
      payout,
      note: "agent settled the escrow and paid the recipient — both verified on-chain",
    });
  } catch (err) {
    if (err instanceof SignerUnavailableError) {
      return json(res, 503, {
        error: "settlement_signing_unavailable",
        failClosed: true,
        reason: err.message,
        message: "Settlement not attempted: this node cannot sign the release",
      });
    }
    return json(res, 503, {
      error: "settlement_failed",
      failClosed: true,
      reason: (err as Error).message,
      message: "Settlement did not complete — the transfer remains QUEUED (settle tx is recorded if it landed)",
    });
  } finally {
    settlingInFlight.delete(id);
  }
}

/**
 * Crash-proof wrapper: any unexpected throw inside a request handler must
 * answer 500, never take the process down. The break-it suite proves a
 * hostile request cannot kill the server.
 */
const server = createServer((req, res) => {
  handle(req, res).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    if (!res.headersSent) {
      json(res, 500, { error: "internal_error", message });
    } else {
      res.end();
    }
  });
});

function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

server.listen(PORT, HOST, () => {
  console.log(`\nPesaRoute API → http://${HOST}:${PORT}`);
  if (HOST !== "127.0.0.1" && HOST !== "localhost" && HOST !== "::1" && !API_TOKEN) {
    console.warn(
      "  WARNING: HOST is non-loopback and API_TOKEN is unset — " +
        "ledger, transfers and the operator routes are OPEN to anyone who can reach this host",
    );
  }
  // A naira payout is confirmed ONLY by the partner POSTing back to
  // NAIRALINE_CALLBACK_URL. An ephemeral/loopback host means that outcome
  // can never arrive: the transfer parks at PAYOUT_SUBMITTED forever while
  // the money has already left the float. Loud, because it is silent money.
  const ncfg = nairaConfigFromEnv();
  if (ncfg && isEphemeralCallbackHost(ncfg.callbackUrl)) {
    console.warn(
      `  WARNING: NAIRALINE_CALLBACK_URL is not a stable public host (${ncfg.callbackUrl}) — ` +
        "NairaLine payouts cannot auto-settle from here; the outcome would never be delivered. " +
        "Use a named tunnel or a real domain before going live.",
    );
  }
  if (ncfg && !process.env.NAIRALINE_CALLBACK_SECRET) {
    console.warn(
      "  WARNING: NAIRALINE_CALLBACK_SECRET is unset — /api/nairaline/callback accepts " +
        "unsigned POSTs, so anyone who can reach it can mark an unpaid transfer settled " +
        "(and suppress its refund). Set it before mainnet.",
    );
  }
  console.log(`  GET  /                    (product UI)`);
  console.log(`  GET  /health`);
  console.log(`  GET  /v1/quote?corridor=NGN_KES&amount=200`);
  console.log(`  POST /v1/assess           (risk pre-check, free)`);
  console.log(`  POST /v1/transfers          (402 → pay → retry)`);
  console.log(`  GET  /v1/transfers/:id`);
  console.log(`  POST /v1/transfers/:id/payout   (M-PESA B2C / NGN off-ramp / airtime)`);
  console.log(`  POST /v1/transfers/:id/settle   (wallet exit → verified escrow settle)`);
  console.log(`  POST /v1/transfers/:id/approve  (level-B human gate)`);
  console.log(`  POST /api/daraja/callback       (ResultURL → PAID/FAILED)`);
  console.log(`  POST /api/nairaline/callback    (NGN off-ramp → PAID/FAILED)`);
  console.log(`  POST /api/airtime/callback      (airtime top-up → PAID/FAILED)`);
  console.log(
    `  state: ${transfers.size} transfer(s) from ${getStateStore().path} (survives restart)\n`,
  );
});
