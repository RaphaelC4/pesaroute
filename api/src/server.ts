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
import { randomUUID } from "node:crypto";
import { getQuotes } from "../../engine/src/router.ts";
import { assessRisk } from "../../engine/src/risk.ts";
import { failClosed } from "../../engine/src/guard.ts";
import { createRpc, gatherEvidence } from "../../engine/src/chain.ts";
import type { RiskInput } from "../../engine/src/types.ts";

const PORT = Number(process.env.PORT ?? 3000);
const API_PRICE_USDG = 0.5; // price per transfer call, paid in USDG via x402
const PAY_TO = process.env.PAY_TO_ADDRESS ?? "0xYourTreasuryAddress";
/** When set, risk decisions use real chain reads and fail closed if the RPC dies. */
const RISK_RPC = process.env.RISK_RPC;

/** In-memory store — swap for a real DB later. */
const transfers = new Map<
  string,
  { id: string; status: string; corridor: string; amountUsdg: number; createdAt: number }
>();

function json(res: import("node:http").ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    "Access-Control-Allow-Origin": "*",
  });
  res.end(payload);
}

const server = createServer(async (req, res) => {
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
    return json(res, 200, { ok: true, service: "pesaroute-api", x402: true });
  }

  // ── Quote (free, no payment needed) ───────────────────────
  if (req.method === "GET" && url.pathname === "/v1/quote") {
    const corridor = (url.searchParams.get("corridor") ?? "NGN_KES") as "NGN_KES";
    const amount = Number(url.searchParams.get("amount"));
    try {
      return json(res, 200, getQuotes(corridor, amount));
    } catch (err) {
      return json(res, 400, { error: (err as Error).message });
    }
  }

  // ── Create transfer (x402 gated) ──────────────────────────
  if (req.method === "POST" && url.pathname === "/v1/transfers") {
    let body: any;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return json(res, 400, { error: "invalid JSON" });
    }

    // Payment gate: x402 — if no valid payment presented, ask for it.
    // Demo-grade: presence of the signature header = paid. TODO(week 2):
    // verify the on-chain USDG payment via an x402 facilitator before accepting.
    const paymentHeader = req.headers["x-payment-signature"];
    if (!paymentHeader) {
      return json(res, 402, {
        x402: {
          accepts: [
            {
              scheme: "exact",
              network: "arbitrum-sepolia",
              asset: "USDG",
              payTo: PAY_TO,
              maxAmountRequired: String(Math.round(API_PRICE_USDG * 1e6)), // USDG = 6 decimals
              resource: "/v1/transfers",
              description: "PesaRoute transfer creation",
              maxTimeoutSeconds: 60,
            },
          ],
          error: "Payment required: pay 0.50 USDG then retry with X-Payment-Signature header",
        },
      });
    }

    // Paid — validate & create
    const { corridor = "NGN_KES", amountUsdg, recipient } = body ?? {};
    if (!amountUsdg || !recipient) {
      return json(res, 400, { error: "amountUsdg and recipient are required" });
    }

    // Pre-flight risk check — the fraud scorer has veto power.
    // With RISK_RPC set, evidence comes from real chain reads; if the RPC is
    // unreachable the transfer is REFUSED (fail closed), never queued blind.
    const riskInput: RiskInput = {
      address: recipient,
      amountUsdg: Number(amountUsdg),
      velocity24h: body?.velocity24h ?? 0,
      knownBad: body?.knownBad,
      ...(body?.addressAgeDays !== undefined ? { addressAgeDays: Number(body.addressAgeDays) } : {}),
      ...(body?.priorTxCount !== undefined ? { priorTxCount: Number(body.priorTxCount) } : {}),
    };

    if (RISK_RPC) {
      const guard = await failClosed("chain evidence", () =>
        gatherEvidence(createRpc(RISK_RPC), String(recipient)),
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
    transfers.set(id, {
      id,
      status: risk.verdict === "REVIEW" ? "REVIEW" : "QUEUED",
      corridor,
      amountUsdg: Number(amountUsdg),
      createdAt: Date.now(),
    });

    const best = getQuotes(corridor, Number(amountUsdg)).routes[0];
    return json(res, 202, {
      transfer_id: id,
      status: transfers.get(id)!.status,
      route: best,
      risk,
      evidenceSource: risk.evidence ? "chain" : "client-supplied",
      payment: { charged: `${API_PRICE_USDG} USDG`, nonce: paymentHeader },
    });
  }

  // ── Transfer status ───────────────────────────────────────
  const statusMatch = url.pathname.match(/^\/v1\/transfers\/([\w-]+)$/);
  if (req.method === "GET" && statusMatch) {
    const t = transfers.get(statusMatch[1]);
    if (!t) return json(res, 404, { error: "transfer not found" });
    return json(res, 200, t);
  }

  return json(res, 404, { error: "not found" });
});

function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

server.listen(PORT, () => {
  console.log(`\nPesaRoute API → http://localhost:${PORT}`);
  console.log(`  GET  /health`);
  console.log(`  GET  /v1/quote?corridor=NGN_KES&amount=200`);
  console.log(`  POST /v1/transfers          (402 → pay → retry)`);
  console.log(`  GET  /v1/transfers/:id\n`);
});
