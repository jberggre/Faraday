// A chat whose target is an agent app. Stand-in programs, a stand-in Ollama and temporary folders.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Action, ModelTarget, RunRequest } from "@faraday/protocol";
import { TargetUnavailableError, buildChatBrief } from "../packages/kernel/src/index.ts";
import { copyFixture, makeService, tempDir } from "./helpers.ts";
import { fakeOllama } from "./helpers/fakeOllama.ts";

const stream = readFileSync(join(process.cwd(), "tests", "fixtures", "helper-output", "claude-stream.jsonl"), "utf8").replace('"result":"ok"', '"result":"helper says blue"');
const SONNET: ModelTarget = { provider: "claude", model: "sonnet" };

async function setup(t: TestContext) {
  const tmp = tempDir();
  const fixture = copyFixture();
  const log = join(tmp.dir, "asked");
  writeFileSync(join(tmp.dir, "reply.jsonl"), stream);
  writeFileSync(join(tmp.dir, "claude"), `#!/bin/sh\n[ "$1" = "--version" ] && { echo fake 1.0; exit 0; }\nprintf '%s\\n' "$@" >> '${log}'\n[ -e '${tmp.dir}/slow' ] && exec sleep 30\ncat '${tmp.dir}/reply.jsonl'\n`);
  chmodSync(join(tmp.dir, "claude"), 0o755);
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, FARADAY_NO_HELPER_SANDBOX: process.env.FARADAY_NO_HELPER_SANDBOX };
  Object.assign(process.env, { PATH: `${tmp.dir}:/usr/bin:/bin`, HOME: tmp.dir, FARADAY_NO_HELPER_SANDBOX: "1" });
  const fake = await fakeOllama([{ name: "main:7b" }]);
  const env = await makeService();
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    env.cleanup();
    fixture.cleanup();
    tmp.cleanup();
    await fake.close();
  });
  env.service.config.updateModels({ ollamaUrl: fake.url, localModel: "main:7b" });
  const workspace = env.service.sessions.addWorkspace({ path: fixture.dir });
  const proof = await env.service.connections.proveHelperReview("claude");
  assert.equal(proof.ok, true, proof.message);
  rmSync(log, { force: true });
  const cards: Action[] = [];
  let answer: "once" | "deny" = "once";
  const chat = (target?: ModelTarget) => {
    const id = env.service.sessions.createSession(workspace.id, "Chat").id;
    if (target) env.service.sessions.setTarget(id, target);
    return id;
  };
  const start = (sessionId: string, request: Partial<RunRequest> = {}) =>
    env.service.runControl.startTurn(sessionId, { text: "what colour is it?", mode: "ask", ...request }, { approve: async (action) => (cards.push(action), answer) });
  const say = async (sessionId: string, request: Partial<RunRequest> = {}) => {
    const { runId } = start(sessionId, request);
    const result = await env.service.runControl.waitForRun(runId);
    return { ...result, run: env.service.store.getRun(runId)! };
  };
  const asked = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  const reply = (sessionId: string) => env.service.store.listEvents(sessionId).filter((e) => e.type === "assistant.message").at(-1)!.data;
  return { tmp, env, workspace, fake, cards, chat, start, say, asked, reply, deny: () => (answer = "deny") };
}

test("the picked model is passed on, and the reply records provider, model and usage", async (t) => {
  const s = await setup(t);
  const a = s.chat(SONNET);
  const done = await s.say(a);
  assert.equal(done.status, "done", done.error);
  assert.match(s.asked(), /--model\nsonnet\n/);
  assert.equal(done.run.model, "helper:claude");
  const data = s.reply(a);
  assert.equal(data.provider, "claude");
  assert.equal(data.model, "claude-haiku-5-5"); // what Claude said it used
  assert.deepEqual(data.usage, { model: "claude-haiku-5-5", tokensIn: 2 + 27510 + 24353, tokensOut: 4 });
  assert.equal(s.fake.chats.length, 0);
});

test("the first send to a provider asks, once per chat, and again before it may change files", async (t) => {
  const s = await setup(t);
  const a = s.chat(SONNET);
  await s.say(a);
  await s.say(a);
  assert.equal(s.cards.length, 1);
  assert.equal(s.cards[0]?.tool, "handoff");
  await s.say(a, { mode: "build" });
  await s.say(a, { mode: "build" });
  assert.equal(s.cards.length, 2);
  s.deny();
  const b = s.chat(SONNET);
  const refused = await s.say(b);
  assert.equal(refused.status, "failed");
  assert.match(refused.error ?? "", /Nothing was sent/);
  assert.equal(s.asked().split("--model").length - 1, 4);
});

test("the brief holds earlier questions, replies and changed file names, but no tool output", async (t) => {
  const s = await setup(t);
  const a = s.chat();
  await s.say(a, { text: "Where is the add function?" });
  const runId = s.env.service.store.listSessionRuns(a)[0]!.id;
  s.env.service.store.appendEvent(a, runId, "tool.finished", { name: "fs_read", ok: true, output: "TOOL-OUTPUT-ONLY" });
  s.env.service.store.addCheckpoint({ id: "ckpt_1", runId, sessionId: a, workspaceId: s.workspace.id, path: "src/calc.mjs", existed: true, before: "BEFORE-TEXT", after: "AFTER-TEXT", createdAt: 1 });
  const brief = buildChatBrief(s.env.service, a);
  assert.match(brief, /Where is the add function\?/);
  assert.match(brief, /reply from main:7b/);
  assert.match(brief, /src\/calc\.mjs/);
  assert.doesNotMatch(brief, /TOOL-OUTPUT-ONLY|BEFORE-TEXT|AFTER-TEXT/);
  assert.ok(buildChatBrief(s.env.service, a, 200).length <= 200);
  s.env.service.sessions.setTarget(a, SONNET);
  await s.say(a, { text: "Now rename it." });
  assert.match(s.asked(), /Where is the add function\?/);
  assert.match(s.asked(), /Now rename it\./);
});

test("a local model's next request includes the helper's reply", async (t) => {
  const s = await setup(t);
  const a = s.chat(SONNET);
  await s.say(a);
  s.env.service.sessions.setTarget(a, { provider: "auto" });
  await s.say(a, { text: "and now?" });
  assert.match(JSON.stringify(s.fake.chats.at(-1)?.messages), /helper says blue/);
});

test("private, personal and this-computer chats are refused before the helper starts", async (t) => {
  const s = await setup(t);
  const stays = s.chat();
  await s.say(stays, { route: "private" });
  const personal = s.chat();
  s.env.service.store.appendEvent(personal, undefined, "note", { kind: "personal", text: "read your own files" });
  for (const id of [stays, personal]) {
    s.env.service.sessions.setTarget(id, SONNET);
    const runs = s.env.service.store.listSessionRuns(id).length;
    assert.throws(() => s.start(id), /Nothing was sent/);
    assert.equal(s.env.service.store.listSessionRuns(id).length, runs);
  }
  s.env.service.sessions.setWorkspacePrivate(s.workspace.id, true);
  assert.throws(() => s.start(s.chat(SONNET)), /private/i);
  assert.equal(s.asked(), "");
  assert.equal(s.cards.length, 0);
});

test("a private keyword in an earlier reply keeps the brief here", async (t) => {
  const s = await setup(t);
  s.env.service.config.updatePrivacy({ checks: true, keywords: ["bluebird-project"] });
  const a = s.chat();
  s.env.service.store.appendEvent(a, "run_old", "assistant.message", { text: "That is part of bluebird-project." });
  s.env.service.sessions.setTarget(a, SONNET);
  const done = await s.say(a);
  assert.equal(done.status, "failed");
  assert.match(done.error ?? "", /Privacy checks/);
  assert.equal(s.asked(), "");
  assert.equal(s.cards.length, 0);
});

test("Stop ends the helper", async (t) => {
  const s = await setup(t);
  writeFileSync(join(s.tmp.dir, "slow"), "");
  const a = s.chat(SONNET);
  const began = Date.now();
  const { runId } = s.start(a);
  while (!s.asked()) {
    assert.ok(Date.now() - began < 15_000, "the helper never started");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.throws(() => s.start(a), /already working/);
  s.env.service.runControl.cancelRun(runId);
  const result = await s.env.service.runControl.waitForRun(runId);
  assert.ok(Date.now() - began < 15_000);
  assert.equal(result.status, "cancelled");
  assert.equal(s.env.service.store.getRun(runId)?.status, "cancelled");
});

test("an agent app that is not ready is reported and nothing is stored or started", async (t) => {
  const s = await setup(t);
  const a = s.chat({ provider: "agy", model: "gemini-4-carbon-high" });
  assert.throws(() => s.start(a), TargetUnavailableError);
  assert.equal(s.env.service.store.listSessionRuns(a).length, 0);
  assert.equal(s.fake.chats.length, 0);
});

test("a run nobody is watching does not start a helper", async (t) => {
  const s = await setup(t);
  const a = s.chat(SONNET);
  assert.throws(() => s.env.service.runControl.startTurn(a, { text: "go" }, { autonomous: true }), /Nothing was sent/);
  assert.throws(() => s.env.service.runControl.startTurn(a, { text: "go" }, { noGrants: true }), /Nothing was sent/);
  assert.equal(s.asked(), "");
});

test("a held agent app is not asked about or started", async (t) => {
  const s = await setup(t);
  const { openLedger } = await import("../packages/kernel/src/ledger/openLedger.ts");
  const { LedgerStore } = await import("../packages/kernel/src/ledger/ledgerStore.ts");
  const db = openLedger(s.env.dataDir, new Date().toISOString());
  new LedgerStore(db).block("claude", new Date(Date.now() + 3_600_000).toISOString(), "limit");
  db.close();
  const a = s.chat(SONNET);
  assert.throws(() => s.start(a), /held until/);
  assert.equal(s.cards.length, 0);
  assert.equal(s.asked(), "");
});
