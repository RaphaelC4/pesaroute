/**
 * StateStore unit tests — temp files only, zero network.
 *
 * Proves: round-trip fidelity, upsert (no duplicates), atomic payment-nonce
 * consumption (replay returns false), and — the point of the file — that a
 * fresh store instance on the same path sees everything (restart survival).
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore, type Transfer } from "./store.ts";

const dir = mkdtempSync(join(tmpdir(), "pesaroute-store-"));
const dbPath = join(dir, "state.db");

after(() => rmSync(dir, { recursive: true, force: true }));

function sampleTransfer(overrides: Partial<Transfer> = {}): Transfer {
  return {
    id: "t-1",
    status: "QUEUED",
    corridor: "NGN_KES",
    recipient: "254712345678",
    recipientType: "phone",
    amountUsdg: 5,
    amountOutKes: 516.62,
    createdAt: 1796864718734,
    ...overrides,
  };
}

describe("StateStore", () => {
  it("round-trips a full transfer (incl. nested mpesa trail)", () => {
    const store = new StateStore(dbPath);
    const t = sampleTransfer({
      status: "PAID",
      approvedBy: "ada@pesaroute",
      approvedAt: 1796864800000,
      mpesa: {
        conversationId: "AG_2026_1",
        originatorConversationId: "uuid-1",
        submittedAt: 1796864720675,
        transactionId: "ULA030GUTC",
        resultDesc: "Completed",
      },
    });
    store.saveTransfer(t);
    const loaded = store.allTransfers();
    assert.equal(loaded.length, 1);
    assert.deepEqual(loaded[0], t, "persisted JSON must equal the original");
    store.close();
  });

  it("upserts by id — re-saving never duplicates and updates status", () => {
    const store = new StateStore(dbPath);
    store.saveTransfer(sampleTransfer());
    store.saveTransfer(sampleTransfer({ status: "PAYOUT_SUBMITTED" }));
    const loaded = store.allTransfers();
    assert.equal(loaded.length, 1, "same id must not create a second row");
    assert.equal(loaded[0].status, "PAYOUT_SUBMITTED");
    store.close();
  });

  it("optional fields stay absent (no phantom keys in API responses)", () => {
    const store = new StateStore(dbPath);
    store.saveTransfer(sampleTransfer({ id: "t-min", amountOutKes: undefined, mpesa: undefined }));
    const t = store.allTransfers().find((x) => x.id === "t-min")!;
    assert.equal("amountOutKes" in t, false);
    assert.equal("mpesa" in t, false);
    assert.equal("approvedBy" in t, false);
    store.close();
  });

  it("consumePayment: first use true, replay false (atomic via PRIMARY KEY)", () => {
    const store = new StateStore(dbPath);
    assert.equal(store.consumePayment("0xdeadbeef"), true, "first use must pass");
    assert.equal(store.consumePayment("0xdeadbeef"), false, "replay must be rejected");
    assert.equal(store.consumePayment("0xanother"), true, "other nonces unaffected");
    store.close();
  });

  it("a new instance on the same path sees all state (restart survival)", () => {
    const before = new StateStore(dbPath);
    before.saveTransfer(sampleTransfer({ id: "t-restart", status: "PAYOUT_SUBMITTED" }));
    assert.equal(before.consumePayment("0xrestart"), true);
    before.close();

    const after = new StateStore(dbPath); // what the API does on boot
    const t = after.allTransfers().find((x) => x.id === "t-restart");
    assert.ok(t, "transfer must survive the restart");
    assert.equal(t.status, "PAYOUT_SUBMITTED");
    assert.equal(after.consumePayment("0xrestart"), false, "replay stays dead after restart");
    after.close();
  });

  it("fail-closed: non-UNIQUE errors rethrow instead of pretending", () => {
    const store = new StateStore(dbPath);
    // close the underlying db → any statement must throw, not return true
    store.close();
    assert.throws(() => store.saveTransfer(sampleTransfer({ id: "t-closed" })));
  });
});
