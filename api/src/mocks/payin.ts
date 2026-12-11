/**
 * Mock pay-in rail (NGN virtual accounts) — TEST SUPPORT ONLY (never
 * used in production). USDG-hub pay-in spoke test double: emulates
 * exactly the one endpoint the NGN collection leg calls, so the in-leg is
 * fully testable today with no licensed partner (real rail drops in
 * post-submit — see api/src/payin.ts).
 *
 *   POST /v1/virtual-accounts   → X-Api-Key + X-Api-Secret required
 *
 * The credit webhook (rail → POST /api/payin/ngn/callback) is simulated
 * by the test itself, exactly like the other rail suites.
 *
 * Refusal paths mirror a real PSP so fail-closed behaviour is tested
 * against realistic shapes:
 *   missing key/secret      → 401 { error: "invalid_api_key" }
 *   Amount > 5,000,000 NGN  → 422 { error: "AMOUNT_LIMIT", message: … }
 *   Amount < 50 NGN         → 422 { error: "AMOUNT_LIMIT", message: … }
 *   reference "blocked…"    → 200 { status: "rejected", code: "ACCOUNT_BLOCKED" }
 *                             (rail-level refusal with HTTP 200 — common
 *                             shape for virtual-account APIs)
 *
 * Run standalone: node src/mocks/payin.ts <port>
 */
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export interface MockPayin {
  close: () => Promise<void>;
  /** Every virtual-account request received (for assertions on body shape). */
  accountRequests: unknown[];
}

export function startMockPayin(port: number): Promise<MockPayin> {
  let counter = 0;
  const accountRequests: unknown[] = [];

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const send = (code: number, body: unknown) => {
      const payload = JSON.stringify(body);
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(payload);
    };

    if (req.method === "POST" && url.pathname === "/v1/virtual-accounts") {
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
        accountRequests.push(body);

        const amountNgn = Number(body.amountNgn);
        if (!Number.isFinite(amountNgn) || amountNgn < 50) {
          return send(422, {
            error: "AMOUNT_LIMIT",
            message: "Amount below minimum of NGN 50",
          });
        }
        if (amountNgn > 5_000_000) {
          return send(422, {
            error: "AMOUNT_LIMIT",
            message: "Amount exceeds per-transaction limit of NGN 5,000,000",
          });
        }
        if (String(body.reference ?? "").startsWith("blocked")) {
          return send(200, {
            status: "rejected",
            code: "ACCOUNT_BLOCKED",
            reason: "Account creation refused by compliance screen",
          });
        }
        if (!String(body.reference ?? "").trim()) {
          return send(422, {
            error: "REFERENCE_REQUIRED",
            message: "A payment reference is required",
          });
        }

        counter += 1;
        // Deterministic 10-digit NUBAN-shaped number, unique per account.
        const accountNumber = String(9800000000 + counter);
        return send(200, {
          status: "active",
          accountNumber,
          bankName: "PesaRoute Microfinance Bank",
          reference: String(body.reference),
        });
      });
      return;
    }

    // Test-support introspection: every account request received (used by
    // payin-rail.test.ts to assert the exact collectible amount).
    if (req.method === "GET" && url.pathname === "/__requests") {
      return send(200, { accountRequests });
    }

    send(404, { error: "not found" });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({
        accountRequests,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

// Standalone mode: node src/mocks/payin.ts <port>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 3146);
  startMockPayin(port).then(() => console.log(`mock pay-in → http://127.0.0.1:${port}`));
}
