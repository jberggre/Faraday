// What the Context panel says: sizes, the current plan step and who has it, files and facts in use, routes.
import test from "node:test";
import assert from "node:assert/strict";
import type { FaradayEvent, RoutedPlan, RoutedStep } from "@faraday/protocol";
import { contextSize, currentSteps, filesInUse, isPlanActive, routesThatDiffer, shortTokens } from "../apps/web/src/panel/contextModel.ts";

const UNIT = { requests: 1, tokensIn: 0, tokensOut: 0, usd: 0 };
const step = (id: string, provider: string, model: string, dependsOn: string[] = []): RoutedStep =>
  ({ id, title: `Title ${id}`, kind: "build", dependsOn, provider, model, reason: "", estimate: "", reservedUnits: UNIT });
const plan = (state: RoutedPlan["state"], done: Record<string, unknown> = {}): RoutedPlan =>
  ({ id: "p", task: "t", private: false, origin: "owner", state, done: done as RoutedPlan["done"], steps: [step("s1", "local", "qwen3:8b"), step("s2", "claude", "*", ["s1"])] });
const event = (seq: number, type: string, data: Record<string, unknown>): FaradayEvent => ({ seq, type, data }) as unknown as FaradayEvent;

test("sizes read as 18K of 64K", () => {
  assert.equal(shortTokens(850), "850");
  assert.equal(shortTokens(18_240), "18K");
  assert.equal(contextSize({ estimatedTokens: 18_240, budgetTokens: 64_000 }), "18K of 64K");
  assert.equal(contextSize({}), null);
});

test("the panel follows the step being worked on and says who has it", () => {
  assert.deepEqual(currentSteps(plan("running")), [{ id: "s1", number: 1, total: 2, title: "Title s1", who: "This computer (qwen3:8b)", local: true }]);
  assert.deepEqual(currentSteps(plan("running", { s1: {} })), [{ id: "s2", number: 2, total: 2, title: "Title s2", who: "Claude Code", local: false }]);
  assert.equal(currentSteps({ ...plan("running"), steps: [step("s1", "local", "local")] })[0]!.who, "This computer");
  assert.deepEqual(currentSteps(plan("proposed")), []);
  assert.equal(isPlanActive("proposed"), true);
  assert.equal(isPlanActive("done"), false);
});

test("files in use are the attached, read and changed ones, each once, newest first", () => {
  const events = [
    event(1, "turn.started", { attachments: [{ name: "notes.pdf" }] }),
    event(2, "tool.requested", { name: "fs_read", arguments: { path: "src/a.ts" } }),
    event(3, "tool.requested", { name: "run_command", arguments: { command: "ls" } }),
    event(4, "tool.requested", { name: "fs_patch", arguments: { path: "src/b.ts" } }),
    event(5, "tool.requested", { name: "fs_read_range", arguments: { path: "src/a.ts" } }),
  ];
  assert.deepEqual(filesInUse(events), ["src/a.ts", "src/b.ts", "notes.pdf"]);
});

test("routes are listed only when they do not all give the same answer", () => {
  const route = (name: string, chosen: string) => ({ route: name, chosen });
  assert.equal(routesThatDiffer([route("auto", "qwen"), route("fast", "qwen")]), null);
  assert.equal(routesThatDiffer([route("auto", "qwen"), route("code", "claude")])?.length, 2);
});
