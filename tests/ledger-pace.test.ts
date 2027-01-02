// How fast an allowance is being used, how hard a job is, and what that means for a window about to reset.
import test from "node:test";
import assert from "node:assert/strict";
import type { Gauge } from "../packages/kernel/src/helperAllowance.ts";
import { difficultyOf, paceOf } from "../packages/kernel/src/ledger/pace.ts";
import { route, type Candidate } from "../packages/kernel/src/ledger/route.ts";
import { DEFAULT_SCORE_CONFIG } from "../packages/kernel/src/ledger/score.ts";

const NOW = "2026-12-20T12:00:00.000Z";
const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.parse(NOW) + hours * HOUR).toISOString();

/** A window with `left` of its allowance and `time` of its length still to come, read `age` hours ago. */
function gauge(window: "5h" | "week", left: number | null, time: number, over: Partial<Gauge> & { age?: number } = {}): Gauge {
  const { age = 0, ...rest } = over;
  const lengthMs = window === "5h" ? 5 * HOUR : 7 * 24 * HOUR;
  return {
    provider: "claude", group: "claude", window, remaining: left, lengthMs, readAt: at(-age),
    resetAt: new Date(Date.parse(NOW) + time * lengthMs).toISOString(), source: left === null ? "unknown" : "reported", overage: "off", ...rest,
  };
}

const pace = (...gauges: Gauge[]) => paceOf(gauges, NOW).pace;

test("the share left is compared with the share of the window still to come", () => {
  assert.equal(pace(gauge("5h", 1, 1)), "steady");
  assert.equal(pace(gauge("5h", 0.4, 0.6)), "fast");
  assert.equal(pace(gauge("5h", 0.25, 1)), "save");
  assert.equal(pace(gauge("5h", 0.25, 0.1)), "spare");
});

test("a healthy week is not spare while its reset is far off", () => {
  assert.equal(pace(gauge("week", 0.9, 0.5)), "steady");
});

test("the window with the lowest ratio decides", () => {
  const read = paceOf([gauge("5h", 1, 0.05), gauge("week", 0.4, 0.6)], NOW);
  assert.equal(read.pace, "fast");
  assert.equal(read.binding?.window, "week");
});

test("the floor keeps a job from sliding into paid use", () => {
  assert.equal(pace(gauge("5h", 0.05, 0.003, { overage: "unknown" })), "save");
  assert.equal(pace(gauge("5h", 0.05, 0.003, { overage: "off" })), "spare");
  assert.equal(pace(gauge("5h", 0.03, 0.003)), "save");
});

test("no reading and no estimate is unknown", () => {
  assert.equal(pace(), "unknown");
  assert.equal(pace(gauge("5h", null, 0.5)), "unknown");
  assert.equal(paceOf([], NOW).ratio, null);
});

test("a window that has reset counts as a full new one, as an estimate", () => {
  const old = gauge("5h", 0.02, -0.1);
  const read = paceOf([old], NOW);
  assert.equal(read.pace, "steady");
  assert.equal(read.binding?.remaining, 1);
  assert.equal(read.binding?.source, "estimated");
});

test("an old reading has Faraday's own use taken off and is never spare", () => {
  assert.equal(pace(gauge("5h", 0.25, 0.1, { age: 0.6 })), "steady");
  assert.equal(pace(gauge("5h", 0.25, 0.1, { age: 0.4 })), "spare");
  assert.equal(pace(gauge("week", 0.25, 0.1, { age: 13 })), "steady");
  assert.equal(pace(gauge("week", 0.25, 0.1, { age: 11 })), "spare");
  assert.equal(pace(gauge("5h", 0.5, 0.5, { age: 1, usedSince: 0.3 })), "fast");
  assert.equal(pace(gauge("5h", 0.5, 0.5, { usedSince: 0.3 })), "steady", "a fresh reading already counts it");
});

test("an estimate is never spare", () => {
  assert.equal(pace(gauge("5h", 0.25, 0.1, { source: "estimated" })), "steady");
});

test("a new reading is asked for only when age alone keeps a provider from being spare", () => {
  const stale = paceOf([gauge("5h", 0.25, 0.1, { age: 1 })], NOW);
  assert.deepEqual([stale.pace, stale.refresh], ["steady", true]);
  assert.equal(paceOf([gauge("5h", 0.25, 0.1)], NOW).refresh, false);
  assert.equal(paceOf([gauge("5h", 0.5, 0.5, { age: 1 })], NOW).refresh, false);
  assert.equal(paceOf([gauge("5h", 0.25, 0.1, { source: "estimated", age: 1 })], NOW).refresh, false);
});

test("the reason is said in plain words", () => {
  const week = gauge("week", 0.41, 9 / 168);
  assert.equal(paceOf([week], NOW).reason, "Claude's week resets in 9 hours with 41% left");
  assert.match(paceOf([{ ...week, source: "estimated" }], NOW).reason, /with about 41% left$/);
  assert.match(paceOf([{ ...gauge("5h", 0.5, 0.4), provider: "agy", group: "gemini" }], NOW).reason, /^Antigravity's Gemini 5-hour allowance resets in 2 hours/);
});

const job = (over: Partial<Parameters<typeof difficultyOf>[0]> = {}) =>
  difficultyOf({ kind: "build", task: "Format the date", parts: 2, filesChanged: 2, touches: ["src/date.ts", "src/list.ts"], failedTargets: 0, ...over });

test("what makes a job hard", () => {
  assert.equal(job({ kind: "plan" }), "hard");
  assert.equal(job({ kind: "split" }), "hard");
  assert.equal(job({ touches: ["src/auth.ts"] }), "hard");
  assert.equal(job({ task: "Change how people sign in" }), "hard");
  assert.equal(job({ parts: 3 }), "hard");
  assert.equal(job({ filesChanged: 6 }), "hard");
  assert.equal(job({ failedTargets: 2 }), "hard");
});

test("what makes a job easy, and everything else is normal", () => {
  assert.equal(job({ kind: "chat", task: "How do I delete a file?" }), "easy");
  assert.equal(job({ kind: "email" }), "easy");
  assert.equal(job({ parts: 1, filesChanged: 1, touches: ["src/date.ts"] }), "easy");
  assert.equal(job(), "normal");
  assert.equal(job({ parts: 1 }), "normal");
  assert.equal(job({ failedTargets: 1 }), "normal");
});

function resetting(kind: "subscription" | "free"): Candidate {
  return {
    providerId: "a", model: "m", automatable: true,
    pools: [{ kind, windows: [{ name: "5h", limit: 100, used: 50, ownerReserve: 0, anchor: { kind: "fixed", start: at(-4), resetAt: at(1 / 3) } }] }],
  };
}

test("a subscription window that resets in 20 minutes still takes a 40 minute job", () => {
  const step = { kind: "research" as const, private: false, estUnits: { requests: 1, tokensIn: 0, tokensOut: 0, usd: 0 }, estDurationMs: 40 * 60_000 };
  const cfg = { fit: () => 0.9, floor: () => 0.2, score: DEFAULT_SCORE_CONFIG };
  assert.equal(route(step, [resetting("subscription")], cfg, NOW).choice, "a");
  assert.equal(route(step, [resetting("free")], cfg, NOW).choice, "local");
});
