// What is left when a provider never says: worked out from what was used when it ran out before.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { currentGauges, estimateGauge } from "../packages/kernel/src/ledger/estimate.ts";
import { LedgerStore } from "../packages/kernel/src/ledger/ledgerStore.ts";
import { blockAfterLimit } from "../packages/kernel/src/ledger/usageProbes.ts";

const NOW = "2026-12-20T12:00:00.000Z";
const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.parse(NOW) + hours * HOUR).toISOString();

const estimate = (tokensAtPastLimits: number[]) =>
  estimateGauge({ provider: "claude", group: "claude", window: "5h", usedTokens: 450_000, tokensAtPastLimits, windowStart: at(-1), lengthMs: 5 * HOUR, now: NOW });

test("the lowest recent limit is what a window holds", () => {
  const gauge = estimate([1_200_000, 900_000, 1_000_000]);
  assert.equal(gauge.remaining, 0.5);
  assert.equal(gauge.source, "estimated");
  assert.equal(gauge.resetAt, at(4));
});

test("with no past limit nothing is known", () => {
  const gauge = estimate([]);
  assert.equal(gauge.remaining, null);
  assert.equal(gauge.source, "unknown");
});

test("only the last three limits count", () => {
  assert.equal(estimate([500_000, 900_000, 1_000_000, 1_200_000]).remaining, 0.5);
});

function ledger() {
  return new LedgerStore(new DatabaseSync(":memory:"));
}

function use(store: LedgerStore, hours: number, tokens: number, key = `${hours}:${tokens}`) {
  store.recordUsage({ idemKey: key, at: at(hours), provider: "claude", model: "sonnet", stepKind: "build", source: "faraday", requests: 1, tokensIn: tokens, tokensOut: 0, usd: 0 });
}

test("the tokens used when a limit was hit are kept, once per block", () => {
  const store = ledger();
  use(store, -2, 600_000);
  use(store, -1, 300_000);
  blockAfterLimit(store, "claude", at(2), NOW);
  blockAfterLimit(store, "claude", at(2), NOW);
  assert.deepEqual(store.tokensAtPastLimits("claude", "5h"), [900_000]);
  assert.deepEqual(store.tokensAtPastLimits("claude", "week"), []);
});

test("a limit further off than five hours is the week's", () => {
  const store = ledger();
  use(store, -30, 2_000_000);
  store.noteLimit("claude", at(40), NOW);
  assert.deepEqual(store.tokensAtPastLimits("claude", "week"), [2_000_000]);
});

test("a limit with nothing recorded before it teaches nothing, and neither does a failed sign-in", () => {
  const store = ledger();
  blockAfterLimit(store, "claude", at(1), NOW);
  use(store, -1, 5);
  store.block("agy", at(1), "sign-in");
  assert.deepEqual(store.tokensAtPastLimits("claude", "5h"), []);
  assert.deepEqual(store.tokensAtPastLimits("agy", "5h"), []);
});

test("a reading carries Faraday's own use since it was taken", () => {
  const store = ledger();
  use(store, -10, 1_000_000);
  store.noteLimit("claude", at(-9), at(-10));
  store.saveGauges([{ provider: "claude", group: "claude", window: "5h", remaining: 0.8, resetAt: at(3), lengthMs: 5 * HOUR, readAt: at(-1), source: "reported", overage: "off" }]);
  use(store, -0.5, 100_000);
  const [gauge] = currentGauges(store, "claude", "claude", NOW);
  assert.equal(gauge!.usedSince, 0.1);
});

test("with no reading the estimate stands in, and with no past limit there is nothing", () => {
  const store = ledger();
  assert.deepEqual(currentGauges(store, "claude", "claude", NOW), []);
  use(store, -10, 1_000_000);
  store.noteLimit("claude", at(-9), at(-10));
  use(store, -1, 250_000);
  const gauges = currentGauges(store, "claude", "claude", NOW);
  assert.deepEqual(gauges.map((g) => [g.window, g.remaining, g.source]), [["5h", 0.75, "estimated"]]);
});
