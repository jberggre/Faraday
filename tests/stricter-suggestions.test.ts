// The stricter suggestions and goal ideas: off until the owner turns them on, and a sample that offers nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { closeSuggestions, routeSuggestions, startSuggestions } from "../apps/daemon/src/suggestionRoutes.ts";
import { findGoalIdeas, sameGoal } from "../packages/kernel/src/suggestions/goalIdeas.ts";
import { findIdeas } from "../packages/kernel/src/suggestions/ideas.ts";
import type { Chat, Observation } from "../packages/kernel/src/suggestions/types.ts";
import { scriptedRun } from "./helpers/scriptedRun.ts";

const facts: Observation[] = [
  { key: "history:1", source: "history", text: "Asked for a product page for the shop." },
  { key: "projects:shop", source: "projects", text: "The shop website has no checkout yet." },
];

const judged = (useful: number): Chat => async (messages) =>
  messages[1].content.includes("Judge them strictly")
    ? JSON.stringify([{ n: 1, useful, certain: 5, timely: 4, clear: 5 }])
    : JSON.stringify([{ facts: [2], area: "Shop", title: "Add a checkout", why: "People cannot buy.", offer: "A checkout page.", maker: "files" }]);

test("the stricter bar drops an idea the usual one lets through", async () => {
  const input = { facts, profile: [], past: [], today: "2027-01-01" };
  assert.equal((await findIdeas(judged(3), input, 0)).length, 1);
  assert.equal((await findIdeas(judged(3), { ...input, strict: true }, 0)).length, 0);
  assert.equal((await findIdeas(judged(4), { ...input, strict: true }, 0)).length, 1);
});

test("a goal needs two facts and is not one already known", async () => {
  const chat: Chat = async () => JSON.stringify([
    { facts: [1], title: "Learn to paint", why: "w" },
    { facts: [1, 2], title: "Open the online shop", why: "Two requests about it." },
  ]);
  assert.deepEqual((await findGoalIdeas(chat, facts, [])).map((g) => g.title), ["Open the online shop"]);
  assert.deepEqual(await findGoalIdeas(chat, facts, ["Open an online shop this spring"]), []);
  assert.equal(sameGoal("Buy a new car", "Buy a new car"), true);
  assert.equal(sameGoal("Paint the house", "Sell the house"), false);
  assert.equal(sameGoal("Fix the car", "Sell the car"), false);
  assert.deepEqual(await findGoalIdeas(async () => JSON.stringify([{ facts: [1, 1], title: "Sell things", why: "w" }]), facts, []), []);
  assert.equal(sameGoal("Open the online shop", "Fix the printer"), false);
});

test("off until turned on, a sample offers nothing, and a suggested goal needs a yes", async (t) => {
  const { service } = await scriptedRun(t);
  const chat: Chat = async (messages) => (messages[1].content.includes("Name at most 2 goals") ? "[]" : "[]");
  startSuggestions(service, { timerMs: 1_000_000_000, exec: async () => "", roots: [], chat });
  t.after(() => closeSuggestions(service));
  const get = async (...rest: string[]) => (await routeSuggestions(service, "GET", ["api", "suggestions", ...rest], {}))!.body;
  const post = async (path: string, body: Record<string, unknown> = {}) => (await routeSuggestions(service, "POST", ["api", "suggestions", ...path.split("/")], body))!;

  assert.equal((await get()).strict, false);
  assert.equal((await post("sample")).status, 202);
  for (let i = 0; i < 200 && !(await get("sample")).sample; i++) await new Promise((done) => setTimeout(done, 25));
  const after = await get();
  assert.ok((await get("sample")).sample);
  assert.deepEqual(after.suggestions, []);
  assert.equal(after.strict, false);

  assert.deepEqual((await get("goal-ideas")).goals, []);
  await post("strict", { on: true });
  assert.equal((await get()).strict, true);
  assert.equal((await post("goal-ideas", { id: "nope", add: true })).status, 409);
});
