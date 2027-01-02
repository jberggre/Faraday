// The model picker's words and rules, which the web page, the phone and the terminal share.
import test from "node:test";
import assert from "node:assert/strict";
import type { ResourceView } from "../packages/protocol/src/index.ts";
import { Console } from "../apps/cli/src/tui/console.ts";
import { chooseModel, parseModelCommand, pickerGroups, whoAnswered } from "../apps/web/src/modelPickerModel.ts";

const resource = (over: Partial<ResourceView> & { id: string }): ResourceView => ({ label: over.id, runs: "online", type: "model", state: "ready", left: null, models: [], ...over });
const RESOURCES = [
  resource({ id: "ollama", label: "This computer", runs: "here", models: [{ id: "main:7b", label: "main:7b" }, { id: "big:cloud", label: "big:cloud (runs online)" }] }),
  resource({ id: "openrouter", label: "OpenRouter", models: [{ id: "x/y", label: "Y" }] }),
  resource({ id: "claude", label: "Claude Code", type: "agent", models: [{ id: "sonnet", label: "Sonnet" }], left: 0.4 }),
  resource({ id: "agy", label: "Antigravity", type: "agent", state: "limited", resetAt: "2027-01-01T18:30:00.000Z", models: [{ id: "gemini-pro", label: "Gemini Pro" }] }),
];
const items = (staysLocal = false, appsBarred?: string) => pickerGroups(RESOURCES, { staysLocal, ...(appsBarred ? { appsBarred } : {}) }).flatMap((group) => group.items);
const item = (label: string, staysLocal = false, appsBarred?: string) => items(staysLocal, appsBarred).find((each) => each.label === label)!;

test("Auto comes first, and the groups are this computer, plans and keys", () => {
  const groups = pickerGroups(RESOURCES, { staysLocal: false });
  assert.deepEqual(groups.map((group) => group.title), ["This computer", "Your plans", "Online by key"]);
  assert.deepEqual(groups[0]!.items[0], { target: { provider: "auto" }, label: "Auto", note: "follows your Fleet cards", disabled: false });
});

test("a chat that stays local offers only what runs on this computer", () => {
  for (const label of ["big:cloud (runs online)", "OpenRouter · Y", "Claude Code · Sonnet", "Antigravity · Gemini Pro"]) {
    assert.deepEqual([item(label, true).disabled, item(label, true).note], [true, "This chat stays on this computer"], label);
  }
  assert.equal(item("main:7b", true).disabled, false);
  assert.equal(item("Auto", true).disabled, false);
});

test("a project that bars agent apps still allows a provider by key", () => {
  assert.equal(item("Claude Code · Sonnet", false, "This is a draft folder.").note, "This is a draft folder.");
  assert.equal(item("OpenRouter · Y", false, "This is a draft folder.").disabled, false);
});

test("a limited provider shows its reset time in local time", () => {
  const when = new Date("2027-01-01T18:30:00.000Z").toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
  assert.equal(item("Antigravity · Gemini Pro").note, `limit reached, back ${when}`);
  assert.equal(item("Antigravity · Gemini Pro").disabled, true);
});

test("an unknown allowance never shows a percentage", () => {
  assert.doesNotMatch(item("OpenRouter · Y").note, /%/);
  assert.equal(item("Claude Code · Sonnet").note, "40% left");
});

test("something that is not set up is listed once with the reason, and can't be picked", () => {
  const [only] = pickerGroups([resource({ id: "claude", label: "Claude Code", type: "agent", state: "not-set-up", why: "Claude Code is not installed." })], { staysLocal: false })[1]!.items;
  assert.deepEqual([only!.label, only!.note, only!.disabled], ["Claude Code", "Claude Code is not installed.", true]);
});

test("/model claude sonnet selects that model, and says why when it can't", () => {
  assert.deepEqual(parseModelCommand("/model claude sonnet"), { provider: "claude", model: "sonnet" });
  assert.deepEqual(parseModelCommand("/model auto"), { provider: "auto" });
  assert.equal(parseModelCommand("/model"), null);
  assert.deepEqual(chooseModel("/model claude sonnet", RESOURCES, { staysLocal: false }), { target: { provider: "claude", model: "sonnet" }, label: "Claude Code · Sonnet" });
  assert.match((chooseModel("/model claude sonnet", RESOURCES, { staysLocal: true }) as { error: string }).error, /stays on this computer/);
  assert.match((chooseModel("/model claude gpt", RESOURCES, { staysLocal: false }) as { error: string }).error, /no model like that/);
});

test("a reply says who answered", () => {
  assert.equal(whoAnswered({ kind: "local", model: "main:7b" }, RESOURCES), "This computer · main:7b");
  assert.equal(whoAnswered({ provider: "claude", model: "claude-sonnet-5-6" }, RESOURCES), "Claude Code · claude-sonnet-5-6");
  assert.equal(whoAnswered({ model: "helper:claude" }, RESOURCES), "Claude Code");
  assert.equal(whoAnswered({ model: "old-model" }, RESOURCES), "old-model");
});

test("the terminal picks with /model, lists with /model alone, and refuses what a local chat can't use", async () => {
  const picked: unknown[] = [];
  const backend = {
    resources: async () => RESOURCES,
    sessionDetail: async () => ({ staysLocal: false }),
    setTarget: async (_id: string, target: unknown) => void picked.push(target),
  };
  const console_ = new Console(backend as never, {} as never) as unknown as { route: string; message: string; overlay: { lines: string[] } | null; handleSlash(text: string): Promise<void> };
  await console_.handleSlash("/model claude sonnet");
  assert.deepEqual(picked, [{ provider: "claude", model: "sonnet" }]);
  assert.match(console_.message, /Claude Code · Sonnet answers/);
  await console_.handleSlash("/model");
  assert.match(console_.overlay!.lines.join("\n"), /\/model auto {2}\(follows your Fleet cards\)[\s\S]*Your plans[\s\S]*\/model claude sonnet/);
  console_.route = "private";
  await console_.handleSlash("/model claude sonnet");
  assert.match(console_.message, /stays on this computer/);
  assert.equal(picked.length, 1);
});
