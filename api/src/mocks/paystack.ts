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
 *   POST /transaction/initialize → 200 {status:true,data:{reference,
 *                                 access_code,authorization_url}} (the
 *                                 checkout session — one per reference,
 *                                 status "pending" until simulated)
 *   GET  /transaction?reference=… → 200 {status:true,data:[tx…]} (empty
 *                                 array when the payer has not opened
 *                                 the session yet — exactly like real
 *                                 Paystack)
 *
 * Test-support control (no auth): POST /__simulate {reference,status}
 * flips a session's status (success → gateway_response "Approved",
 * paid_at set), which is how the poll endpoint sees a real payment.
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
  /** Every checkout initialize received (for assertions on amount/reference/channel). */
  txRequests: unknown[];
}

export function startMockPaystack(port: number): Promise<MockPaystack> {
  let seq = 0;
  const accountRequests: unknown[] = [];
  const customerRequests: unknown[] = [];
  const txRequests: unknown[] = [];
  const customers = new Map<string, string>(); // email → customer_code
  const accounts = new Map<string, string>(); // customer_code → account_number
  const txs = new Map<string, any>(); // reference → checkout session

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const send = (code: number, body: unknown) => {
      const payload = JSON.stringify(body);
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(payload);
    };

    // Test-support introspection (no auth — the test process reads it).
    if (req.method === "GET" && url.pathname === "/__requests") {
      return send(200, { accountRequests, customerRequests, txRequests });
    }

    // Test-support control (no auth — the test process drives it):
    // flip a checkout session's status, exactly like a payer settling.
    if (req.method === "POST" && url.pathname === "/__simulate") {
      let ctrl = "";
      req.on("data", (c) => (ctrl += c));
      req.on("end", () => {
        let body: Record<string, any>;
        try {
          body = JSON.parse(ctrl || "{}");
        } catch {
          return send(400, { status: false, message: "Invalid request body" });
        }
        const tx = txs.get(String(body.reference ?? ""));
        if (!tx) return send(404, { status: false, message: "No transaction for that reference" });
        tx.status = String(body.status ?? "success");
        tx.gateway_response = tx.status === "success" ? "Approved" : "Declined";
        if (tx.status === "success") tx.paid_at = new Date().toISOString();
        if (body.amount !== undefined) tx.amount = Number(body.amount); // over-pay / under-pay cases
        send(200, { status: true, data: tx });
      });
      return;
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

      if (req.method === "GET" && url.pathname === "/transaction") {
        const reference = url.searchParams.get("reference") ?? "";
        const rows = [...txs.values()].filter((t) => t.reference === reference);
        return send(200, { status: true, data: rows });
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

      if (req.method === "POST" && url.pathname === "/transaction/initialize") {
        const reference = String(body.reference ?? "");
        const amount = Number(body.amount);
        if (!reference) return send(400, { status: false, message: "reference is required" });
        if (!Number.isFinite(amount) || amount <= 0) {
          return send(400, { status: false, message: "amount is required" });
        }
        txRequests.push(body);
        // One session per reference — a retried /fund re-issues the same
        // session instead of resetting a payment that already settled.
        let tx = txs.get(reference);
        if (!tx) {
          seq += 1;
          tx = {
            id: 9000000000 + seq,
            reference,
            amount,
            currency: "NGN",
            channel: String(body.channel ?? "bank_transfer"),
            status: "pending",
            gateway_response: "Waiting for payment",
            paid_at: null,
          };
          txs.set(reference, tx);
        }
        return send(200, {
          status: true,
          data: {
            reference,
            access_code: `ACC_MOCK_${tx.id}`,
            authorization_url: `https://checkout.paystack.com/mock${tx.id}`,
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
        txRequests,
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
