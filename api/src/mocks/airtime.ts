/**
 * Mock AirtimeLine rail — TEST SUPPORT ONLY (never used in production).
 * USDG-hub spoke #2 test double: emulates exactly the one endpoint the
 * airtime payout leg calls, so the top-up exit is fully testable today with
 * no aggregator (real rail drops in post-submit — see api/src/airtime.ts).
 *
 *   POST /v1/airtime   → X-Api-Key + X-Api-Secret required
 *
 * Currency follows the msisdn: +254… tops up in KES (amountKes), +234…
 * tops up in NGN (amountNgn) — the send-airtime-home spoke.
 *
 * Refusal paths mirror a real aggregator so fail-closed behaviour is tested
 * against realistic shapes:
 *   missing key/secret       → 401 { error: "invalid_api_key" }
 *   Amount > 50,000 KES      → 422 { error: "AMOUNT_LIMIT", message: … }
 *   Amount > 500,000 NGN     → 422 { error: "AMOUNT_LIMIT", message: … }
 *   msisdn 254700000000      → 200 { status: "rejected", code: "INVALID_MSISDN" }
 *                             (rail-level refusal with HTTP 200 — common
 *                              shape for async top-up APIs)
 *
 * Run standalone: node src/mocks/airtime.ts <port>
 */
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export interface MockAirtimeLine {
  close: () => Promise<void>;
  /** Every top-up request received (for assertions on body shape). */
  topupRequests: unknown[];
}

export function startMockAirtimeLine(port: number): Promise<MockAirtimeLine> {
  let counter = 0;
  const topupRequests: unknown[] = [];

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const send = (code: number, body: unknown) => {
      const payload = JSON.stringify(body);
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(payload);
    };

    if (req.method === "POST" && url.pathname === "/v1/airtime") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const key = req.headers["x-api-key"];
        const secret = req.headers["x-api-secret"];
        if (!key || !secret) return send(401, { error: "invalid_api_key" });

        let body: Record<string, any> = {};
        try {
          body = JSON.parse(raw || "{}");
        } catch {
          return send(400, { error: "bad json" });
        }
        topupRequests.push(body);

        const msisdn = String(body.msisdn ?? "");
        // accept both bare and E.164-with-plus forms (the API sends +254… / +234…)
        if (
          msisdn === "254700000000" ||
          msisdn === "+254700000000" ||
          msisdn === "+2347000000000"
        ) {
          return send(200, {
            status: "rejected",
            code: "INVALID_MSISDN",
            reason: "MSISDN is not reachable for top-up",
          });
        }

        // ── NGN top-up (air:+234… — naira credit) ──────────────
        if (/^\+234[789]\d{9}$/.test(msisdn)) {
          const amountNgn = Number(body.amountNgn);
          if (!Number.isFinite(amountNgn) || amountNgn < 50) {
            return send(422, {
              error: "AMOUNT_LIMIT",
              message: "Amount below minimum of NGN 50",
            });
          }
          if (amountNgn > 500_000) {
            return send(422, {
              error: "AMOUNT_LIMIT",
              message: "Amount exceeds per-transaction limit of NGN 500,000",
            });
          }
          counter += 1;
          return send(200, {
            status: "accepted",
            traceId: `ATL-MOCK-${counter}`,
            reference: String(body.reference ?? ""),
            amountNgn,
          });
        }

        // ── KES top-up (air:+254… — shilling credit) ───────────
        const amountKes = Number(body.amountKes);
        if (!Number.isFinite(amountKes)) {
          return send(422, {
            error: "AMOUNT_LIMIT",
            message: "amountKes is required for a KES top-up",
          });
        }
        if (amountKes > 50_000) {
          return send(422, {
            error: "AMOUNT_LIMIT",
            message: "Amount exceeds per-transaction limit of KES 50,000",
          });
        }
        if (!/^\+254[17]\d{8}$/.test(msisdn)) {
          return send(422, {
            error: "INVALID_MSISDN",
            message: "msisdn must be E.164 Kenyan (+2547… / +2541…) or Nigerian (+234…) mobile",
          });
        }

        counter += 1;
        return send(200, {
          status: "accepted",
          traceId: `ATL-MOCK-${counter}`,
          reference: String(body.reference ?? ""),
          amountKes,
        });
      });
      return;
    }

    send(404, { error: "not found" });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({
        topupRequests,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

// Standalone mode: node src/mocks/airtime.ts <port>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 3143);
  startMockAirtimeLine(port).then(() => console.log(`mock AirtimeLine → http://127.0.0.1:${port}`));
}
