import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSchedule } from "../packages/kernel/src/serviceTypes.ts";

test("a bad schedule is refused instead of being given a made-up time", () => {
  for (const bad of [
    "daily", { kind: "daily", time: "banana" }, { kind: "daily", time: "99:99" }, { kind: "once", at: "tomorrow" }, { kind: "once", at: Number.NaN },
    { kind: "bogus" }, { kind: "every", minutes: "abc" }, { kind: "every", minutes: -5 }, { kind: "every", minutes: Number.NaN },
    { kind: "weekly", days: [9], time: "09:00" }, { kind: "weekly", days: [1], time: "25:00" },
  ]) assert.throws(() => parseSchedule(bad), Error, JSON.stringify(bad));
  assert.deepEqual(parseSchedule(undefined), { kind: "hourly" });
  assert.deepEqual(parseSchedule({ kind: "daily", time: "7:05" }), { kind: "daily", time: "7:05" });
  assert.deepEqual(parseSchedule({ kind: "every", minutes: 30 }), { kind: "every", minutes: 30 });
});
