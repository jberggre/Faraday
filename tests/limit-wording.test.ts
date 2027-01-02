// Current limit wording from agent apps: recognised only when the run failed. Pinned clock.
import test from "node:test";
import assert from "node:assert/strict";
import { classifyReply } from "../packages/kernel/src/refusalDetector.ts";
import { parseLimitError } from "../packages/kernel/src/limitErrors.ts";

const now = "2026-12-31T18:00:00.000Z";
const nowMs = Date.parse(now);
const failed = (text: string) => classifyReply({ text, exitCode: 1, nowMs });
const resetOf = (text: string) => {
  const verdict = failed(text);
  return verdict.kind === "limit" ? verdict.resetAt : undefined;
};

test("a session or plain 'hit your limit' message from a failed run is a limit with its reset", () => {
  assert.equal(failed("You've hit your session limit · resets 3pm (America/Phoenix)").kind, "limit");
  assert.equal(resetOf("You've hit your limit · resets 3pm (America/Phoenix)"), Date.parse("2026-12-31T22:00:00Z"));
});

test("running out of AI credits is a limit", () => {
  assert.equal(failed("You are out of AI credits").kind, "limit");
});

test("compound durations are read whole", () => {
  assert.equal(parseLimitError("Resets in 3h 12m", now).resetAt, "2026-12-31T21:12:00.000Z");
  assert.equal(parseLimitError("Resets in 3h12m", now).resetAt, "2026-12-31T21:12:00.000Z");
  assert.equal(parseLimitError("Resets in 1d 2h", now).resetAt, "2027-01-01T20:00:00.000Z");
});

test("a successful reply that quotes the new wording is not a limit", () => {
  assert.equal(classifyReply({ text: "The code prints 'You've hit your limit'.", exitCode: 0, nowMs }).kind, "ok");
  assert.equal(classifyReply({ text: "The code prints 'out of AI credits'.", nowMs }).kind, "ok");
});
