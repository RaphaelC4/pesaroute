/**
 * Mock NairaLine rail — TEST SUPPORT ONLY (never used in production).
 * USDG-hub spoke #1 test double: emulates exactly the one endpoint the
 * naira payout leg calls, so the NGN off-ramp is fully testable today with
 * no licensed partner (real rail drops in post-submit — see api/src/naira.ts).
 *
 *   POST /v1/payouts   → X-Api-Key + X-Api-Secret required
 *
 * Refusal paths mirror a real PSP so fail-closed behaviour is tested
 * against realistic shapes:
 *   missing key/secret      → 401 { error: "invalid_api_key" }
 *   Amount > 5,000,000 NGN  → 422 { error: "AMOUNT_LIMIT", message: … }
 *   beneficiary "0000000000"→ 200 { status: "rejected", code: "INVALID_ACCOUNT" }
 *                             (rail-level refusal with HTTP 200 — common
 *                              shape for async payout APIs)
 *
 * Run standalone: node src/mocks/nairaline.ts <port>
 */
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export interface MockNairaLine {
  close: () => Promise<void>;
  /** Every payout request received (for assertions on body shape). */
  payoutRequests: unknown[];
}

export function startMockNairaLine(port: number): Promise<MockNairaLine> {
  let counter = 0;
  const payoutRequests: unknown[] = [];

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const send = (code: number, body: unknown) => {
      const payload = JSON.stringify(body);
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(payload);
    };

    if (req.method === "POST" && url.pathname === "/v1/payouts") {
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
        payoutRequests.push(body);

        const amountNgn = Number(body.amountNgn);
        if (amountNgn > 5_000_000) {
          return send(422, {
            error: "AMOUNT_LIMIT",
            message: "Amount exceeds per-transaction limit of NGN 5,000,000",
          });
        }
        const beneficiary = body.beneficiary ?? {};
        if (String(beneficiary.account ?? "") === "0000000000") {
          return send(200, {
            status: "rejected",
            code: "INVALID_ACCOUNT",
            reason: "Beneficiary account does not exist",
          });
        }
        if (!/^\d{10}$/.test(String(beneficiary.account ?? "")) ||
            !/^\d{3}$/.test(String(beneficiary.bankCode ?? ""))) {
          return send(422, {
            error: "INVALID_BENEFICIARY",
            message: "beneficiary must carry a 10-digit account and 3-digit bankCode",
          });
        }

        counter += 1;
        return send(200, {
          status: "accepted",
          traceId: `NLR-MOCK-${counter}`,
          reference: String(body.reference ?? ""),
          amountNgn,
        });
      });
      return;
    }

    send(404, { error: "not found" });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({
        payoutRequests,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

// Standalone mode: node src/mocks/nairaline.ts <port>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 3131);
  startMockNairaLine(port).then(() => console.log(`mock NairaLine → http://127.0.0.1:${port}`));
}
