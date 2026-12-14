/**
 * Terminal-transfer affordance.
 *
 * A payout refusal (`PAYOUT_FAILED`) is a closed transfer: the API pays out
 * only from `QUEUED`, and the prepaid principal + toll have already been
 * refunded on-chain. This test once caught the UI offering "retry payout" on
 * exactly such a transfer — a button whose only possible answer was
 * `409 Only QUEUED transfers can be paid out`.
 *
 * The honest next move is a fresh send with the same recipient.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const repo = join(HERE, "..", "..");
const indexHtml = readFileSync(join(repo, "web", "index.html"), "utf8");
const serverTs = readFileSync(join(repo, "api", "src", "server.ts"), "utf8");

/** The rendering context immediately around the failed-payout action. */
function failedBranch(): string {
  const i = indexHtml.indexOf('id="actNewTransfer"');
  assert.ok(i > 0, "web/index.html must render an action for PAYOUT_FAILED");
  return indexHtml.slice(Math.max(0, i - 400), i + 200);
}

describe("PAYOUT_FAILED affordance", () => {
  it("the API pays out only from QUEUED — the contract the UI must respect", () => {
    assert.match(serverTs, /Only QUEUED transfers can be paid out/);
  });

  it("offers start-a-new-transfer, never a retry that can only 409", () => {
    const branch = failedBranch();
    assert.match(branch, /t\.status === "PAYOUT_FAILED"/, "the action must be gated on the failed status");
    assert.match(branch, /id="actNewTransfer"/);
    assert.ok(!branch.includes("actPayout"), "a closed transfer must not offer payout");
    assert.ok(!indexHtml.includes("retry payout"), "no retry affordance anywhere in the UI");
  });

  it("wires the button and prefills a fresh send with the same recipient", () => {
    assert.match(indexHtml, /on\("actNewTransfer", \(\) => startNewTransfer\(t\)\)/);
    assert.match(indexHtml, /function startNewTransfer\(t\)/);
    const fn = indexHtml.match(/function startNewTransfer\(t\) \{[\s\S]*?\n\}/);
    assert.ok(fn, "startNewTransfer must be defined");
    assert.match(fn[0], /setTab\(/, "it must select the right payout tab");
    assert.match(fn[0], /\$\("recipient"\)/, "it must prefill the recipient");
    assert.match(fn[0], /\$\("amount"\)/, "it must prefill the amount");
    assert.match(fn[0], /\$\("sendForm"\)\.scrollIntoView/, "it must bring the form into view");
  });
});
