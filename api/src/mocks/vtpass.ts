/**
 * Mock VTpass — TEST SUPPORT ONLY (never used in production).
 *
 * Emulates the two endpoints the real NGN airtime leg calls:
 *
 *   POST /api/pay      { request_id, serviceID, amount, phone }
 *   POST /api/requery  { request_id }
 *
 * Auth mirrors VTpass: `api-key` + `secret-key` headers on every POST.
 * Outcomes are keyed by the last seven digits of the destination number so a
 * test can pick a path without a stateful fixture:
 *
 *   …1111111  → delivered (the documented sandbox success number)
 *   …2222222  → pending, then delivered on requery
 *   …4444444  → IN FLIGHT: code 099 "TRANSACTION PROCESSING - PENDING",
 *               then delivered on requery — the shape that must never be
 *               read as a refusal and refunded
 *   anything else → failed (code 016), the terminal-refusal shape
 *
 * Run standalone: node src/mocks/vtpass.ts <port>
 */
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export interface MockVtpass {
  close: () => Promise<void>;
  /** Every /pay body received (for assertions on the wire shape). */
  payRequests: Array<Record<string, any>>;
  /** Every /requery body received. */
  requeryRequests: Array<Record<string, any>>;
  /** request_ids that came back pending. */
  pendingIds: Set<string>;
}

const SERVICES = new Set(["mtn", "glo", "airtel", "etisalat"]);

export function startMockVtpass(port: number): Promise<MockVtpass> {
  const payRequests: Array<Record<string, any>> = [];
  const requeryRequests: Array<Record<string, any>> = [];
  const pendingIds = new Set<string>();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.method !== "POST") return send(404, { code: "404", response_description: "not found" });

    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (!req.headers["api-key"] || !req.headers["secret-key"]) {
        return send(401, { code: "001", response_description: "INVALID CREDENTIALS" });
      }
      let body: Record<string, any> = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        return send(400, { code: "400", response_description: "BAD JSON" });
      }

      if (url.pathname === "/api/pay") {
        payRequests.push(body);
        const requestId = String(body.request_id ?? "");
        const phone = String(body.phone ?? "").replace(/\D/g, "");
        const amount = Number(body.amount);

        if (requestId.length < 12) {
          return send(200, { code: "013", response_description: "INVALID REQUEST ID" });
        }
        if (!SERVICES.has(String(body.serviceID))) {
          return send(200, { code: "014", response_description: "INVALID SERVICE" });
        }
        if (!Number.isFinite(amount) || amount < 50) {
          return send(200, { code: "016", response_description: "AMOUNT BELOW MINIMUM" });
        }
        if (!/^0[789]\d{9}$/.test(phone)) {
          return send(200, { code: "015", response_description: "INVALID PHONE NUMBER" });
        }

        const tail = phone.slice(-7);
        if (tail === "1111111") {
          return send(200, {
            code: "000",
            response_description: "TRANSACTION SUCCESSFUL",
            content: {
              transactions: {
                status: "delivered",
                amount: String(amount),
                unit_price: String(amount),
                transactionId: `VTP-${Date.now()}-${phone.slice(-4)}`,
                product_name: `${String(body.serviceID).toUpperCase()} Airtime VTU`,
              },
            },
          });
        }
        if (tail === "2222222") {
          pendingIds.add(requestId);
          return send(200, {
            code: "000",
            response_description: "TRANSACTION PROCESSING",
            content: { transactions: { status: "pending", amount: String(amount) } },
          });
        }
        // VTpass's real in-flight answer: a NON-000 code that is a status
        // report, not a verdict. Anything that reads this as a refusal would
        // refund the principal while the top-up can still be delivered.
        if (tail === "4444444") {
          pendingIds.add(requestId);
          return send(200, {
            code: "099",
            response_description: "TRANSACTION PROCESSING - PENDING",
            content: { transactions: { status: "pending", amount: String(amount) } },
          });
        }
        return send(200, { code: "016", response_description: "TRANSACTION FAILED" });
      }

      if (url.pathname === "/api/requery") {
        requeryRequests.push(body);
        const requestId = String(body.request_id ?? "");
        if (pendingIds.has(requestId)) {
          return send(200, {
            code: "000",
            response_description: "TRANSACTION SUCCESSFUL",
            content: {
              transactions: {
                status: "delivered",
                amount: "500",
                transactionId: `VTP-REQUERY-${requestId.slice(-4)}`,
              },
            },
          });
        }
        return send(200, {
          code: "000",
          response_description: "TRANSACTION FAILED",
          content: { transactions: { status: "failed" } },
        });
      }

      send(404, { code: "404", response_description: "not found" });
    });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({
        payRequests,
        requeryRequests,
        pendingIds,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

// Standalone mode: node src/mocks/vtpass.ts <port>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 3146);
  startMockVtpass(port).then(() => console.log(`mock VTpass → http://127.0.0.1:${port}/api`));
}
