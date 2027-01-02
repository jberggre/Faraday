// OpenCode, Copilot and Codex run like Claude Code and Antigravity: shut in, read from their own output, never paid.
// Stand-in programs only; no real helper is ever started.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deltaReader, parseHelperOutput } from "../packages/kernel/src/helperOutput.ts";
import { codexModels, freeOpencodeModel, opencodeModels } from "../packages/kernel/src/helperModels.ts";
import { getHelperAdapter } from "../packages/kernel/src/helperRegistry.ts";
import { helperProgram, helperSandbox, isShutIn, runHelperTask } from "../packages/kernel/src/orchestrator.ts";
import { HANDOFF_HELPERS } from "../packages/kernel/src/handoff.ts";
import { recordHelperAllowance, heldRefusal } from "../packages/kernel/src/helperAllowance.ts";
import { canDo } from "../packages/kernel/src/ledger/abilities.ts";

const home = mkdtempSync("/var/tmp/trio-home-");
const realHome = process.env.HOME;
process.env.HOME = home;
process.env.FARADAY_HOME = join(home, ".local/share/faraday/v2");
test.after(() => {
  process.env.HOME = realHome;
  rmSync(home, { recursive: true, force: true });
});
function put(path: string, text = "x", mode?: number): string {
  const full = join(home, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, text);
  if (mode) chmodSync(full, mode);
  return full;
}
const lines = (...events: unknown[]): string => events.map((event) => JSON.stringify(event)).join("\n");
const TRIO = ["opencode", "copilot", "codex"];

const CODEX_OK = lines(
  { type: "thread.started", thread_id: "x" },
  { type: "turn.started" },
  { type: "item.completed", item: { id: "w", type: "error", message: "Model metadata not found", severity: "warning" } },
  { type: "item.completed", item: { id: "x", type: "agent_message", text: "OK", phase: "final_answer" } },
  { type: "turn.completed", usage: { input_tokens: 11135, cached_input_tokens: 9088, output_tokens: 5 } },
);
const COPILOT_OK = lines(
  { type: "session.start", data: {} },
  { type: "assistant.message", data: { messageId: "x", model: "mai-code-2-flash", content: "OK", outputTokens: 5 } },
  { type: "result", exitCode: 0, usage: { premiumRequests: 1 } },
);
const OPENCODE_OK = lines(
  { type: "step_start", part: { type: "step-start" } },
  { type: "text", part: { type: "text", text: "OK" } },
  { type: "step_finish", part: { reason: "stop", type: "step-finish", tokens: { input: 5502, output: 12, reasoning: 69, cache: { write: 0, read: 6144 } }, cost: 0 } },
);

test("each one's reply and tokens are read from its output", () => {
  assert.deepEqual(parseHelperOutput("codex", CODEX_OK), { text: "OK", tokensIn: 11135, tokensOut: 5, isError: false });
  assert.deepEqual(parseHelperOutput("copilot", COPILOT_OK), { text: "OK", model: "mai-code-2-flash", tokensOut: 5, isError: false });
  assert.deepEqual(parseHelperOutput("opencode", OPENCODE_OK), { text: "OK", tokensIn: 11646, tokensOut: 81, isError: false });
  for (const [id, out] of [["codex", CODEX_OK], ["copilot", COPILOT_OK], ["opencode", OPENCODE_OK]] as const) {
    let heard = "";
    deltaReader(id, (text) => (heard += text))(`${out}\n`);
    assert.equal(heard, "OK", id);
  }
});

test("each one's errors are marked and kept apart, for spotting a limit", () => {
  const codex = parseHelperOutput("codex", lines({ type: "thread.started" }, { type: "error", message: "You've hit your usage limit." }, { type: "turn.failed", error: { message: "You've hit your usage limit." } }));
  const copilot = parseHelperOutput("copilot", lines({ type: "session.error", data: { errorType: "query", message: "Model \"no\" is not available." } }, { type: "result", exitCode: 1, usage: { premiumRequests: 0 } }));
  const opencode = parseHelperOutput("opencode", lines({ type: "error", error: { name: "UnknownError", data: { message: "Unexpected server error." } } }));
  assert.match(codex.error!, /usage limit/);
  assert.match(copilot.error!, /not available/);
  assert.match(opencode.error!, /UnknownError: Unexpected server error/);
  for (const reply of [codex, copilot, opencode]) assert.equal(reply.isError, true);
  // A stream that stopped before its end.
  assert.equal(parseHelperOutput("codex", lines({ type: "thread.started" }, { type: "turn.started" })).isError, true);
});

test("they are asked for JSON, never given keys, and never told to skip permission or to pay", () => {
  const codex = getHelperAdapter("codex")!;
  assert.equal(codex.envAllow, undefined);
  assert.deepEqual(codex.reviewArgs("p", "gpt-6-luna"), ["exec", "--json", "--sandbox", "read-only", "--skip-git-repo-check", "--config", 'approval_policy="never"', "--model", "gpt-6-luna", "p"]);
  assert.ok(!codex.buildArgs("p", "auto").includes("--model"));
  const copilot = getHelperAdapter("copilot")!;
  assert.deepEqual(copilot.reviewArgs("p").slice(0, 5), ["-p", "p", "--output-format", "json", "--no-ask-user"]);
  assert.ok(!copilot.reviewArgs("p", "auto").includes("--model"));
  const opencode = getHelperAdapter("opencode")!;
  // Its own default is a local model, so a model is always named, and only one of its own free kind.
  for (const model of [undefined, "ollama/qwen"]) assert.deepEqual(opencode.reviewArgs("p", model), ["run", "--pure", "--format", "json", "--model", "opencode/big-pickle", "--agent", "plan", "p"]);
  for (const id of TRIO) assert.ok(!`${getHelperAdapter(id)!.buildArgs("p")}`.match(/--auto|yolo|allow-all|dangerously/), id);
  for (const id of TRIO) for (const kind of ["build", "review", "research"] as const) assert.ok(canDo(id, kind), `${id} ${kind}`);
  assert.deepEqual(TRIO.map((id) => HANDOFF_HELPERS.some((h) => h.id === id)), [true, true, true]);
});

const verbose = (id: string, cost: unknown): string => `${id}\n${JSON.stringify({ id: id.split("/")[1], name: id, cost }, null, 2)}\n`;
const LIST = verbose("opencode/big-pickle", { input: 0, output: 0, cache: { read: 0, write: 0 } }) + verbose("opencode/dear", { input: 3, output: 15 }) + verbose("ollama/qwen", { input: 0, output: 0 }) + verbose("opencode/unpriced", undefined);

test("only OpenCode's own models that cost nothing are ever used", async () => {
  assert.deepEqual(opencodeModels(LIST).map((m) => m.id), ["opencode/big-pickle"]);
  assert.equal(await freeOpencodeModel(undefined, async () => LIST), "opencode/big-pickle");
  for (const model of ["opencode/dear", "ollama/qwen", "opencode/unpriced"]) await assert.rejects(freeOpencodeModel(model, async () => LIST), /Nothing was sent/, model);
  await assert.rejects(freeOpencodeModel(undefined, async () => "not a list"), /Nothing was sent/);
});

test("Codex lists the models its catalog shows, best first", () => {
  const catalog = { models: [{ slug: "gpt-5.6-luna", display_name: "GPT-5.6-Luna", visibility: "list", priority: 5 }, { slug: "secret", visibility: "hide" }, { slug: "gpt-6-luna", display_name: "GPT-6-Luna", visibility: "list", priority: 2 }] };
  assert.deepEqual(codexModels(JSON.stringify(catalog)), [{ id: "gpt-6-luna", label: "GPT-6-Luna" }, { id: "gpt-5.6-luna", label: "GPT-5.6-Luna" }]);
  assert.deepEqual(codexModels("nope"), []);
});

test("each is shut in with only its sign-in, so no past chat and no written setting stays", () => {
  for (const file of [".codex/auth.json", ".codex/config.toml", ".codex/state_5.sqlite", ".codex/sessions/a.jsonl", ".copilot/config.json", ".copilot/session-store.db", ".copilot/mcp-config.json", ".config/opencode/opencode.json", ".local/share/opencode/opencode.db"]) put(file);
  const at = (path: string) => join(home, path);
  const spec = (id: string) => helperSandbox(join(home, "w"), "/bin/true", process.env.FARADAY_HOME, id)!;
  for (const id of TRIO) assert.ok(isShutIn(id) && spec(id).closed, id);
  assert.deepEqual(spec("codex").rwBinds, [at(".codex/auth.json")]);
  assert.deepEqual(spec("codex").roBinds!.filter((path) => path.startsWith(home)), [at(".codex/config.toml")]);
  assert.deepEqual(spec("copilot").rwBinds, []);
  assert.deepEqual(spec("copilot").roBinds!.filter((path) => path.startsWith(home)), [at(".copilot/config.json")]);
  assert.deepEqual(spec("opencode").rwBinds, []);
  assert.deepEqual(spec("opencode").roBinds!.filter((path) => path.startsWith(home)), []);
});

test("Copilot is found where npm put it in the home folder, and its whole package is in view", () => {
  const loader = put(".local/lib/node_modules/@github/copilot/npm-loader.js", "#!/usr/bin/env node\n", 0o755);
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  rmSync(join(home, ".local/bin/copilot"), { force: true });
  symlinkSync(loader, join(home, ".local/bin/copilot"));
  assert.equal(helperProgram("copilot"), join(home, ".local/bin/copilot"));
  const spec = helperSandbox(join(home, "w"), "copilot", process.env.FARADAY_HOME, "copilot")!;
  assert.ok(spec.roBinds!.includes(join(home, ".local/lib/node_modules/@github/copilot")), spec.roBinds!.join(" "));
});

test("OpenCode is refused a paid model before anything is sent, and is never given records", async () => {
  process.env.FARADAY_NO_HELPER_SANDBOX = "1";
  const bin = put("standin/opencode", `#!/bin/sh\nif [ "$1" = models ]; then cat <<'END'\n${LIST}END\nexit 0; fi\necho "$@" >> '${join(home, "ran")}'\ncat <<'END'\n${OPENCODE_OK}\nEND\n`, 0o755);
  mkdirSync(join(home, "job"), { recursive: true });
  const adapter = { ...getHelperAdapter("opencode")!, command: bin };
  const run = (extra: object) => runHelperTask(adapter, { prompt: "look", mode: "review", workspacePath: join(home, "job"), dataDir: join(home, "data"), ...extra });
  try {
    await assert.rejects(run({ model: "opencode/dear" }), /Nothing was sent/);
    await assert.rejects(run({ data: new Set(["a.csv"]) }), /Nothing was sent/);
    assert.equal(existsSync(join(home, "ran")), false);
    const done = await run({});
    assert.equal(done.ok, true, done.detail);
    assert.equal(done.usage?.model, "opencode/big-pickle");
    assert.match(readFileSync(join(home, "ran"), "utf8"), /--model opencode\/big-pickle/);
  } finally {
    delete process.env.FARADAY_NO_HELPER_SANDBOX;
  }
});

test("Codex is sent nothing unless its sign-in is a ChatGPT plan, so no API key is ever billed", async () => {
  process.env.FARADAY_NO_HELPER_SANDBOX = "1";
  mkdirSync(join(home, "job"), { recursive: true });
  const run = (says: string) => {
    const bin = put("standin/codex", `#!/bin/sh\nif [ "$1" = login ]; then echo '${says}' >&2; exit 0; fi\necho ran >> '${join(home, "codex-ran")}'\ncat <<'END'\n${CODEX_OK}\nEND\n`, 0o755);
    return runHelperTask({ ...getHelperAdapter("codex")!, command: bin }, { prompt: "look", mode: "review", workspacePath: join(home, "job"), dataDir: join(home, "data") });
  };
  try {
    for (const says of ["Logged in using an API key - sk-***", "Not logged in"]) await assert.rejects(run(says), /Nothing was sent/, says);
    assert.equal(existsSync(join(home, "codex-ran")), false);
    const done = await run("Logged in using ChatGPT");
    assert.equal(done.ok, true, done.detail);
  } finally {
    delete process.env.FARADAY_NO_HELPER_SANDBOX;
  }
});

test("a usage limit holds that helper until the time it named", async () => {
  const dir = join(home, "limits");
  mkdirSync(dir);
  const now = "2027-01-01T10:00:00.000Z";
  await recordHelperAllowance(dir, "codex", "", { now, failure: "You've hit your usage limit. Try again in 2 days 3 hours." });
  assert.match(heldRefusal(dir, "codex", "Codex", now) ?? "", /2027-01-03T13:00/);
  await recordHelperAllowance(dir, "copilot", "", { now, failure: "Model \"no\" is not available." });
  assert.equal(heldRefusal(dir, "copilot", "Copilot", now), null);
});
