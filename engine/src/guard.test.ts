import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { failClosed, assertProceed } from "./guard.ts";

describe("failClosed guard", () => {
  it("passes through a successful value", async () => {
    const r = await failClosed("check", () => ({ verdict: "PASS" }));
    assert.equal(r.ok, true);
    assert.deepEqual(r.value, { verdict: "PASS" });
  });

  it("refuses when the check throws", async () => {
    const r = await failClosed("rpc", () => {
      throw new Error("connection refused");
    });
    assert.equal(r.ok, false);
    assert.match(r.reason!, /connection refused/);
    assert.match(r.reason!, /failing closed/);
  });

  it("refuses on null (no result)", async () => {
    const r = await failClosed("check", () => null);
    assert.equal(r.ok, false);
    assert.match(r.reason!, /no result/);
  });

  it("refuses on undefined (no result)", async () => {
    const r = await failClosed("check", async () => undefined);
    assert.equal(r.ok, false);
  });

  it("refuses when a promise rejects", async () => {
    const r = await failClosed("async", () => Promise.reject(new Error("boom")));
    assert.equal(r.ok, false);
    assert.match(r.reason!, /boom/);
  });

  it("refuses on timeout instead of hanging forever", async () => {
    const r = await failClosed(
      "slow",
      () => new Promise((resolve) => setTimeout(() => resolve("late"), 50)),
      10, // 10ms timeout, work takes 50ms
    );
    assert.equal(r.ok, false);
    assert.match(r.reason!, /timed out/);
  });

  it("never returns ok=true for a refusal", async () => {
    // property-ish: every failure path carries a reason
    const failures = [
      await failClosed("a", () => { throw new Error("x"); }),
      await failClosed("b", () => null),
      await failClosed("c", () => Promise.reject(new Error("y"))),
    ];
    for (const f of failures) {
      assert.equal(f.ok, false);
      assert.ok(f.reason && f.reason.length > 0, "every refusal must explain itself");
    }
  });
});

describe("assertProceed", () => {
  it("allows PASS", () => {
    assert.equal(assertProceed("PASS").ok, true);
  });

  it("blocks BLOCK", () => {
    const r = assertProceed("BLOCK");
    assert.equal(r.ok, false);
    assert.match(r.reason!, /BLOCK/);
  });

  it("blocks REVIEW unless explicitly allowed", () => {
    assert.equal(assertProceed("REVIEW").ok, false);
    assert.equal(assertProceed("REVIEW", true).ok, true);
  });

  it("blocks unknown verdicts (fail closed on surprises)", () => {
    assert.equal(assertProceed("SOMETHING_NEW").ok, false);
    assert.equal(assertProceed("").ok, false);
  });
});
