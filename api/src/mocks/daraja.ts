/**
 * Mock Daraja sandbox — TEST SUPPORT ONLY (never used in production).
 *
 * Emulates exactly the endpoints the legs call:
 *   GET  /oauth/v1/generate?grant_type=client_credentials → Basic auth required
 *   POST /mpesa/b2c/v3/paymentrequest                      → Bearer auth required
 *   POST /mpesa/stkpush/v1/processrequest                  → Bearer auth required
 *                                                            (pay-in in-leg)
 *
 * Refusal paths mirror the real API so fail-closed behaviour is tested
 * against realistic shapes:
 *   Amount 666            → ResponseCode 1001 "Invalid Amount"
 *   bad MSISDN            → ResponseCode 1002 "Invalid MSISDN"
 *   missing auth          → 401 (exercises the token-refresh retry)
 *   bad STK password      → 400 (must decode to shortcode+passkey+timestamp)
 *
 * Run standalone: node src/mocks/daraja.ts <port>
 */
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export interface MockDaraja {
  close: () => Promise<void>;
  /** Every B2C request received (for assertions on body shape). */
  b2cRequests: unknown[];
  /** Every STK Push request received (for assertions on body shape). */
  stkRequests: unknown[];
}

export function startMockDaraja(port: number): Promise<MockDaraja> {
  let counter = 0;
  let stkCounter = 0;
  const b2cRequests: unknown[] = [];
  const stkRequests: unknown[] = [];

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const send = (code: number, body: unknown) => {
      const payload = JSON.stringify(body);
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(payload);
    };

    if (req.method === "GET" && url.pathname === "/oauth/v1/generate") {
      const auth = req.headers.authorization ?? "";
      if (!auth.startsWith("Basic ")) return send(401, { error: "unauthorized" });
      return send(200, { access_token: "mock-token", expires_in: 3599, token_type: "Bearer" });
    }

    if (req.method === "POST" && url.pathname === "/mpesa/b2c/v3/paymentrequest") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const auth = req.headers.authorization ?? "";
        if (!auth.startsWith("Bearer ")) return send(401, { error: "invalid_token" });
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(raw || "{}");
        } catch {
          return send(400, { error: "bad json" });
        }
        b2cRequests.push(body);
        // Mirror the real sandbox: a B2C without OriginatorConversationID is
        // refused with HTTP 400 / errorCode 400.002.02 (verified live
        // Dec 10, 2026) — so a client that drops the field fails here too.
        if (!String(body.OriginatorConversationID ?? "").trim()) {
          return send(400, {
            requestId: "mock-0001",
            errorCode: "400.002.02",
            errorMessage: "Bad Request - Invalid OriginatorConversationID",
          });
        }
        if (body.Amount === 666) {
          return send(200, { ResponseCode: "1001", ResponseDescription: "Invalid Amount" });
        }
        if (String(body.PartyB ?? "").endsWith("0066")) {
          return send(200, { ResponseCode: "1032", ResponseDescription: "Recipient not found" });
        }
        if (!/^254[17]\d{8}$/.test(String(body.PartyB ?? ""))) {
          return send(200, { ResponseCode: "1002", ResponseDescription: "Invalid MSISDN" });
        }
        counter += 1;
        return send(200, {
          ResponseCode: "0",
          ResponseDescription: "Success",
          ConversationID: `AG-MOCK-${counter}`,
          OriginatorConversationID: `ORIG-MOCK-${counter}`,
        });
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/mpesa/stkpush/v1/processrequest") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const auth = req.headers.authorization ?? "";
        if (!auth.startsWith("Bearer ")) return send(401, { error: "invalid_token" });
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(raw || "{}");
        } catch {
          return send(400, { error: "bad json" });
        }
        stkRequests.push(body);
        // The real sandbox rejects an STK Push whose Password/Timestamp are
        // absent (HTTP 400) — and the Password must decode to
        // shortcode+passkey+timestamp, so a client that skips the portal's
        // base64 rule fails here too.
        const password = String(body.Password ?? "");
        const timestamp = String(body.Timestamp ?? "");
        if (!password || !timestamp) {
          return send(400, {
            requestId: "mock-0002",
            errorCode: "400.002.19",
            errorMessage: "Bad Request - Invalid Password or Timestamp",
          });
        }
        let decoded = "";
        try {
          decoded = Buffer.from(password, "base64").toString("utf8");
        } catch {
          decoded = "";
        }
        const shortcode = String(body.BusinessShortCode ?? "");
        if (!decoded.startsWith(shortcode) || !decoded.endsWith(timestamp)) {
          return send(400, {
            requestId: "mock-0003",
            errorCode: "400.002.19",
            errorMessage: "Bad Request - Invalid Password",
          });
        }
        if (body.Amount === 666) {
          return send(200, { ResponseCode: "1001", ResponseDescription: "Invalid Amount" });
        }
        if (!/^254[17]\d{8}$/.test(String(body.PhoneNumber ?? ""))) {
          return send(200, { ResponseCode: "1002", ResponseDescription: "Invalid MSISDN" });
        }
        stkCounter += 1;
        return send(200, {
          ResponseCode: "0",
          ResponseDescription: "Success. Request accepted for processing",
          MerchantRequestID: `MCK-STK-${stkCounter}`,
          CheckoutRequestID: `ws_CO_STK_${Date.now()}_${stkCounter}`,
        });
      });
      return;
    }

    // Test-support introspection: every B2C/STK request received (used by
    // payin-rail.test.ts to assert the portal's STK password rule).
    if (req.method === "GET" && url.pathname === "/__requests") {
      return send(200, { b2cRequests, stkRequests });
    }

    send(404, { error: "not found" });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({
        b2cRequests,
        stkRequests,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

// Standalone mode: node src/mocks/daraja.ts <port>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 3125);
  startMockDaraja(port).then(() => console.log(`mock Daraja → http://127.0.0.1:${port}`));
}
