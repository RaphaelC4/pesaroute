/**
 * Mock Paystack rail — TEST SUPPORT ONLY (never used in production).
 * Emulates exactly the calls the Paystack adapter makes, so the NGN
 * collection leg is fully testable with no live keys and no CAC:
 *
 *   GET  /customer?email=…  → 404 {status:false} (no customer yet)
 *                           → 200 {status:true,data:[{customer_code}]}
 *   POST /customer          → 200 {status:true,data:{customer_code}}
 *   POST /dedicated_account → 200 {status:true,data:{account_number,
 *                                 account_name,bank:{name}}}
 *
 * Auth: any `Authorization: Bearer sk_…` header passes; anything else →
 * 401 {status:false,message} (Paystack's refusal shape). Emails are
 * remembered, and one customer keeps one account number, so a retried
 * /fund gets the same correlation back — like the real find-or-create.
 *
 * The credit webhook (rail → POST /api/payin/ngn/callback) is simulated
 * by the test itself, signed with x-paystack-signature, exactly like the
 * other rail suites.
 *
 * Run standalone: node src/mocks/paystack.ts <port>
 */
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export interface MockPaystack {
  close: () => Promise<void>;
  /** Every dedicated-account request received (for assertions on body shape). */
  accountRequests: unknown[];
  /** Every customer create received (for assertions on the per-transfer email). */
  customerRequests: unknown[];
}

export function startMockPaystack(port: number): Promise<MockPaystack> {
  let seq = 0;
  const accountRequests: unknown[] = [];
  const customerRequests: unknown[] = [];
  const customers = new Map<string, string>(); // email → customer_code
  const accounts = new Map<string, string>(); // customer_code → account_number

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const send = (code: number, body: unknown) => {
      const payload = JSON.stringify(body);
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(payload);
    };

    // Test-support introspection (no auth — the test process reads it).
    if (req.method === "GET" && url.pathname === "/__requests") {
      return send(200, { accountRequests, customerRequests });
    }

    const auth = req.headers.authorization;
    if (typeof auth !== "string" || !auth.startsWith("Bearer sk_")) {
      return send(401, { status: false, message: "Invalid key provided" });
    }

    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.method === "GET" && url.pathname === "/customer") {
        const email = url.searchParams.get("email") ?? "";
        const code = customers.get(email);
        if (!code) return send(404, { status: false, message: "No customer exists" });
        return send(200, { status: true, data: [{ customer_code: code, email }] });
      }

      let body: Record<string, any> = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        return send(400, { status: false, message: "Invalid request body" });
      }

      if (req.method === "POST" && url.pathname === "/customer") {
        const email = String(body.email ?? "");
        if (!email) return send(400, { status: false, message: "Email is required" });
        customerRequests.push(body);
        let code = customers.get(email);
        if (!code) {
          seq += 1;
          code = `CUS_MOCK_${String(seq).padStart(4, "0")}`;
          customers.set(email, code);
        }
        return send(200, { status: true, data: { customer_code: code, email } });
      }

      if (req.method === "POST" && url.pathname === "/dedicated_account") {
        const code = String(body.customer ?? "");
        if (!code) return send(400, { status: false, message: "customer is required" });
        accountRequests.push(body);
        // One account per customer — a retried /fund returns the same
        // number, so the stored correlation never dangles.
        let accountNumber = accounts.get(code);
        if (!accountNumber) {
          seq += 1;
          accountNumber = String(9700000000 + seq);
          accounts.set(code, accountNumber);
        }
        return send(200, {
          status: true,
          data: {
            account_number: accountNumber,
            account_name: "PesaRoute sender",
            bank: { name: "Mock Test Bank", slug: String(body.preferred_bank ?? "default") },
          },
        });
      }

      send(404, { status: false, message: "Not found" });
    });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({
        accountRequests,
        customerRequests,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

// Standalone mode: node src/mocks/paystack.ts <port>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 3153);
  startMockPaystack(port).then(() => console.log(`mock paystack → http://127.0.0.1:${port}`));
}
