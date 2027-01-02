// The model list on each Fleet card, and which line takes a job next.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRole, AutoPolicy, ResourceView, RoleTarget } from "@faraday/protocol";
import { ConfigStore, defaultAgents, defaultConfig } from "../packages/kernel/src/config.ts";
import { effectiveCascade, offeredLines, orderLines, starterCascade } from "../packages/kernel/src/fleet/cascade.ts";
import { nextTarget } from "../packages/kernel/src/fleet/nextTarget.ts";
import { SUGGESTED } from "../packages/kernel/src/fleet/suggested.ts";
import type { Gauge } from "../packages/kernel/src/helperAllowance.ts";

const NOW = "2026-12-31T12:00:00.000Z";
const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.parse(NOW) + hours * HOUR).toISOString();

// The ids `agy models` listed on the owner's computer on December 31, 2026.
const AGY = ["gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-medium", "gemini-4-neon-low", "gemini-4-carbon-medium", "gemini-4-carbon-high",
  "gemini-4-carbon-low", "gemini-helium-high", "gemini-4-hydrogen-high", "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator", "claude-opus-5-5-low",
  "claude-opus-5-5-medium", "claude-opus-5-5-high", "claude-sonnet-5-5-low", "claude-sonnet-5-5-high"];

function resource(id: string, models: string[], over: Partial<ResourceView> = {}): ResourceView {
  return { id, label: id, runs: id === "ollama" ? "here" : "online", type: id === "claude" || id === "agy" ? "agent" : "model", state: "ready", left: null, models: models.map((m) => ({ id: m, label: m })), ...over };
}

/** What the owner has connected, with changes by provider id. */
function connected(over: Record<string, Partial<ResourceView>> = {}): ResourceView[] {
  return [resource("ollama", ["gemma4:12b", "fable5:latest"]), resource("claude", ["opus", "sonnet", "haiku"]), resource("agy", AGY)]
    .map((entry) => ({ ...entry, ...over[entry.id] }));
}

const role = (id: string, over: Partial<AgentRole> = {}): AgentRole => ({ ...defaultAgents().find((entry) => entry.id === id)!, ...over });
const names = (lines: RoleTarget[]) => lines.map((line) => `${line.provider}/${line.model} ${line.level}`);

test("the starting lists are the suggestions that are connected", () => {
  const list = (id: string) => names(starterCascade(id, connected()));
  assert.deepEqual(list("front-desk"), ["ollama/@main 1", "ollama/fable5:latest 1"]);
  assert.deepEqual(list("builder"), ["ollama/@main 1", "ollama/fable5:latest 1", "agy/gemini-4-carbon-high 2", "agy/gemini-4-neon-high 2", "claude/sonnet 3", "claude/opus 3"]);
  assert.deepEqual(list("architect"), ["ollama/@main 1", "ollama/fable5:latest 1", "agy/gemini-4-carbon-high 2", "agy/claude-opus-5-5-high 3", "claude/opus 3"]);
  assert.deepEqual(list("reviewer"), ["ollama/fable5:latest 1", "ollama/@main 1", "agy/gemini-4-carbon-high 2", "agy/claude-opus-5-5-high 3", "claude/sonnet 3"]);
  assert.deepEqual(list("vision"), ["ollama/@vision 1"]);
  assert.deepEqual(list("tester"), []);
  assert.equal(SUGGESTED.asOf, "2026-12-31");
});

test("a line with no matching model is left out, never guessed", () => {
  const lines = names(starterCascade("builder", [resource("ollama", ["gemma4:12b"]), resource("agy", ["gemini-4-neon-medium"])]));
  assert.deepEqual(lines, ["ollama/@main 1"]);
});

test("a line paid by key is never in a starting list", () => {
  const lines = starterCascade("builder", [...connected(), resource("moonshot", ["kimi-k3.1-pro"]), resource("deepseek", ["deepseek-v4.1-flash"])]);
  assert.ok(!lines.some((line) => line.provider === "moonshot" || line.provider === "deepseek"));
});

test("Faraday's own positions have no model, whatever the file says", () => {
  const tester = role("tester", { cascade: [{ provider: "claude", model: "opus", level: 3 }] });
  assert.deepEqual(effectiveCascade(tester, connected()), []);
});

test("a hand-written line without a level reads as everyday for a local model and strong otherwise", () => {
  const cascade = [{ provider: "ollama", model: "@main" }, { provider: "claude", model: "opus" }, { nonsense: true }] as unknown as RoleTarget[];
  assert.deepEqual(names(effectiveCascade(role("builder", { cascade }), connected())), ["ollama/@main 1", "claude/opus 2"]);
});

test("a provider connected later joins an unedited card and is only offered to an edited one", () => {
  const without = connected().filter((entry) => entry.id !== "claude");
  assert.ok(!effectiveCascade(role("builder"), without).some((line) => line.provider === "claude"));
  assert.ok(effectiveCascade(role("builder"), connected()).some((line) => line.provider === "claude"));
  const edited = role("builder", { cascade: [{ provider: "ollama", model: "@main", level: 1 }] });
  assert.deepEqual(names(effectiveCascade(edited, connected())), ["ollama/@main 1"]);
  assert.ok(offeredLines(edited, connected()).some((line) => line.provider === "claude"));
  assert.deepEqual(offeredLines(role("builder"), connected()), []);
});

test("saved roles without a model list load unchanged and are not rewritten", () => {
  const dir = mkdtempSync(join(tmpdir(), "faraday-cascade-"));
  try {
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "config", "faraday.json"), JSON.stringify(defaultConfig()));
    writeFileSync(join(dir, "config", "defaults-version.json"), JSON.stringify({ defaultsVersion: 4, undone: false }));
    const text = JSON.stringify(defaultAgents());
    writeFileSync(join(dir, "config", "agents.json"), text);
    const store = new ConfigStore(dir);
    assert.equal(store.agents.find((entry) => entry.id === "builder")!.cascade, undefined);
    assert.equal(readFileSync(join(dir, "config", "agents.json"), "utf8"), text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const L = (provider: string, model: string, level: 1 | 2 | 3): RoleTarget => ({ provider, model, level });

test("how lines are ordered", () => {
  const lines = [L("ollama", "@main", 1), L("agy", "carbon", 2), L("claude", "sonnet", 3), L("claude", "opus", 3)];
  const steady = () => ({ pace: "steady" as const, ratio: 1 });
  const by = (paces: Record<string, ["save" | "fast" | "steady" | "spare", number]>) => (t: RoleTarget) => {
    const [pace, ratio] = paces[t.model] ?? ["steady", 1];
    return { pace, ratio };
  };
  const order = (difficulty: "easy" | "normal" | "hard", pace: Parameters<typeof orderLines>[2]) => orderLines(lines, difficulty, pace).map((t) => t.model);
  assert.deepEqual(order("easy", steady), ["@main", "carbon", "sonnet", "opus"]);
  assert.deepEqual(order("normal", steady), ["@main", "carbon", "sonnet", "opus"]);
  assert.deepEqual(order("hard", steady), ["sonnet", "opus", "carbon", "@main"]);
  assert.deepEqual(order("easy", by({ carbon: ["fast", 0.5] })), ["@main", "sonnet", "opus"]);
  assert.deepEqual(order("normal", by({ opus: ["spare", 2], carbon: ["fast", 0.5] })), ["opus", "@main", "sonnet"]);
  assert.deepEqual(order("hard", by({ opus: ["steady", 1.1], carbon: ["fast", 0.5] })), ["opus", "sonnet", "carbon", "@main"]);
  assert.deepEqual(order("hard", by({ sonnet: ["save", 0.1] })), ["opus", "carbon", "@main"]);
});

const POLICY: AutoPolicy = { allowed: ["claude", "agy"], reserve: 0.3, runsPer5h: 4 };
const PACES = { save: 0.05, fast: 0.3, steady: 0.5, spare: 0.5 };

/** Gauges half way through a 5 hour window, or nearly at its end when spare. */
function gauges(paces: Partial<Record<"claude" | "gemini" | "agy-claude", keyof typeof PACES | "empty" | "unknown">> = {}) {
  return (t: RoleTarget): Gauge[] => {
    const group = t.provider === "claude" ? "claude" : t.model.startsWith("claude") ? "agy-claude" : "gemini";
    const pace = paces[group] ?? "steady";
    if (pace === "unknown") return [];
    const hours = pace === "spare" ? 0.5 : 2.5;
    return [{ provider: t.provider, group: group === "agy-claude" ? "claude" : group, window: "5h", remaining: pace === "empty" ? 0 : PACES[pace], resetAt: at(hours), lengthMs: 5 * HOUR, readAt: NOW, source: "reported", overage: "off" }];
  };
}

type Input = Parameters<typeof nextTarget>[0];
function next(over: Partial<Input> & { card?: string; change?: Partial<AgentRole> } = {}) {
  const { card = "builder", change, ...rest } = over;
  return nextTarget({ role: role(card, change), kind: "build", difficulty: "normal", localOnly: false, tried: [], resources: connected(), policy: POLICY, autoRuns: {}, gauges: gauges(), now: NOW, ...rest });
}

const picked = (result: ReturnType<typeof nextTarget>) => ("target" in result ? `${result.action} ${result.target.provider}/${result.target.model}` : result.action);
const main = L("ollama", "@main", 1);
const fable = L("ollama", "fable5:latest", 1);
const failed = (target: RoleTarget, times = 2) => Array.from({ length: times }, () => ({ target, why: "failed" as const }));
const bothLocalFailed = [...failed(main), ...failed(fable)];
const offline = { ollama: { state: "not-set-up" as const, why: "Ollama did not answer." } };

test("a local model is tried twice before the next pair, and a limit moves on at once", () => {
  assert.equal(picked(next()), "use ollama/@main");
  assert.equal(picked(next({ tried: failed(main, 1) })), "use ollama/@main");
  assert.equal(picked(next({ tried: failed(main) })), "use ollama/fable5:latest");
  const carbon = L("agy", "gemini-4-carbon-high", 2);
  assert.equal(picked(next({ tried: [...bothLocalFailed, { target: carbon, why: "limit" }] })), "use agy/gemini-4-neon-high");
  assert.equal(picked(next({ tried: [{ target: main, why: "limit" }] })), "use ollama/fable5:latest");
});

test("when the main model is one already on the card, its failures count for both lines", () => {
  assert.equal(picked(next({ mainModel: "fable5", tried: failed(main) })), "use agy/gemini-4-carbon-high");
});

test("a job that stays on this computer never goes online", () => {
  assert.equal(picked(next({ localOnly: true, difficulty: "hard" })), "use ollama/@main");
  const online = next({ localOnly: true, change: { cascade: [L("claude", "opus", 3), L("agy", "gemini-4-neon-high", 2)] } });
  assert.equal(online.action, "ask");
  assert.match(online.reason, /stays on this computer/);
  const cloud = next({ localOnly: true, change: { cascade: [L("ollama", "kimi:cloud", 1)] }, resources: connected({ ollama: { models: [{ id: "kimi:cloud", label: "kimi:cloud" }] } }) });
  assert.equal(cloud.action, "ask");
});

test("a pair that cannot be used is stepped over and named", () => {
  for (const state of ["sign-in", "cannot-run", "not-set-up"] as const) {
    const cascade = [L("agy", "gemini-4-carbon-high", 2), L("claude", "sonnet", 3)];
    const result = next({ change: { cascade }, resources: connected({ agy: { state, why: `Antigravity: ${state}` } }) });
    assert.equal(picked(result), "use claude/sonnet", state);
    assert.match(result.reason, new RegExp(state));
  }
  const removed = next({ change: { cascade: [L("ollama", "gone:7b", 1), main] } });
  assert.equal(picked(removed), "use ollama/@main");
  assert.match(removed.reason, /gone:7b is not installed/);
  assert.equal(picked(next({ change: { cascade: [L("codex", "gpt", 2), main] } })), "use ollama/@main");
});

test("a provider the owner has not allowed is offered, not used", () => {
  assert.equal(picked(next({ tried: bothLocalFailed, policy: { ...POLICY, allowed: [] } })), "offer agy/gemini-4-carbon-high");
  assert.equal(picked(next({ tried: bothLocalFailed, policy: { ...POLICY, allowed: ["claude"] } })), "use claude/sonnet");
});

test("a provider paid by use is always asked first", () => {
  const cascade = [L("openai-compatible", "gpt", 2)];
  const result = next({ kind: "chat", difficulty: "hard", change: { cascade }, resources: [resource("openai-compatible", ["gpt"])], policy: { ...POLICY, allowed: ["openai-compatible"] } });
  assert.equal(result.action, "offer");
  assert.match(result.reason, /paid by use/);
});

test("an allowance being saved, or out of counted runs with no reading, is stepped over", () => {
  const offlineHard = { difficulty: "hard" as const, resources: connected(offline) };
  assert.equal(picked(next({ ...offlineHard, gauges: gauges({ claude: "save" }) })), "use agy/gemini-4-carbon-high");
  assert.equal(picked(next({ ...offlineHard, gauges: gauges({ claude: "unknown" }) })), "use claude/sonnet");
  assert.equal(picked(next({ ...offlineHard, gauges: gauges({ claude: "unknown" }), autoRuns: { claude: 4 } })), "use agy/gemini-4-carbon-high");
  const normal = next({ tried: bothLocalFailed, gauges: gauges({ claude: "unknown", gemini: "unknown" }) });
  assert.equal(normal.action, "pass-up", "with nothing known, only hard jobs go online");
});

test("pacing decides who takes a job", () => {
  assert.equal(picked(next({ difficulty: "hard" })), "use claude/sonnet");
  const fast = { gauges: gauges({ claude: "fast" }), resources: connected(offline) };
  assert.equal(picked(next(fast)), "use agy/gemini-4-carbon-high");
  assert.equal(picked(next({ ...fast, difficulty: "hard" })), "use claude/sonnet");
  const spare = next({ gauges: gauges({ claude: "spare" }) });
  assert.equal(picked(spare), "use claude/sonnet");
  assert.match(spare.reason, /Claude's 5-hour allowance resets in 30 minutes/);
  assert.equal(picked(next({ gauges: gauges({ claude: "spare" }), difficulty: "easy" })), "use ollama/@main");
});

test("Antigravity's Gemini running out leaves its Claude allowance usable", () => {
  const result = next({ card: "architect", kind: "plan", difficulty: "normal", tried: bothLocalFailed, gauges: gauges({ gemini: "empty" }) });
  assert.equal(picked(result), "use agy/claude-opus-5-5-high");
});

test("a review is never done by the model that built it", () => {
  assert.equal(picked(next({ card: "reviewer", kind: "review" })), "use ollama/fable5:latest");
  assert.equal(picked(next({ card: "reviewer", kind: "review", builtBy: fable })), "use ollama/@main");
});

test("when every pair left is at its limit the job waits for the earliest reset", () => {
  const resources = connected({ agy: { state: "limited", resetAt: at(3) }, claude: { state: "limited", resetAt: at(2) } });
  const result = next({ tried: bothLocalFailed, resources });
  assert.equal(result.action, "wait");
  assert.equal(result.action === "wait" && result.until, at(2));
});

test("a limit that was hit is waited out, and forgotten once it has passed", () => {
  const cascade = [L("claude", "opus", 3)];
  const hit = (until?: string) => next({ difficulty: "hard", change: { cascade }, tried: [{ target: cascade[0]!, why: "limit", ...(until ? { until } : {}) }] });
  const waiting = hit();
  assert.equal(waiting.action === "wait" && waiting.until, at(0.5));
  assert.equal(picked(hit(at(-1))), "use claude/opus");
});

test("a queued hard job waits up to an hour for a better line", () => {
  const resources = connected({ agy: { state: "limited", resetAt: at(3) }, claude: { state: "limited", resetAt: at(0.5) } });
  assert.equal(next({ difficulty: "hard", queued: true, resources }).action, "wait");
  assert.equal(picked(next({ difficulty: "hard", resources })), "use ollama/@main");
});

test("when every pair has failed the job goes up the chart once, then to the owner", () => {
  const cascade = [main];
  const up = next({ change: { cascade }, tried: failed(main) });
  assert.equal(up.action === "pass-up" && up.to, "architect");
  assert.equal(next({ change: { cascade }, tried: failed(main), passedUp: true }).action, "ask");
  assert.equal(next({ change: { cascade, whenUsedUp: "ask" }, tried: failed(main) }).action, "ask");
  assert.equal(next({ card: "architect", kind: "plan", change: { cascade }, tried: failed(main) }).action, "ask");
});

test("what failed under one position is not tried again under the one above", () => {
  const tried = failed(main, 1).map((entry) => ({ ...entry, role: "builder" }));
  assert.equal(picked(next({ card: "architect", kind: "plan", tried })), "use ollama/fable5:latest");
});

test("a position Faraday runs itself takes no model", () => {
  assert.equal(next({ card: "tester" }).action, "ask");
});
