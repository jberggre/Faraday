// Each chat has its own provider and model. A picked model is never swapped for another, and the room a chat is
// trimmed to is the picked model's own. Stand-in servers and temporary folders.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { ModelTarget, RunRequest } from "@faraday/protocol";
import { FaradayService, TargetUnavailableError } from "../packages/kernel/src/index.ts";
import { copyFixture, makeService } from "./helpers.ts";
import { fakeOllama } from "./helpers/fakeOllama.ts";

const MAIN = "main-model:7b";
const OTHER = "other-model:7b";
const SMALL = "small-model:7b";

async function setup(t: TestContext) {
  const fake = await fakeOllama([{ name: MAIN }, { name: OTHER, contextLength: 200_000 }, { name: SMALL, contextLength: 8192 }], {
    hosted: [{ id: "far-model", context_length: 90_000 }],
  });
  const fixture = copyFixture();
  const env = await makeService();
  t.after(async () => {
    env.cleanup();
    fixture.cleanup();
    await fake.close();
  });
  process.env.FARADAY_TEST_KEY = "test-key-not-real";
  env.service.config.updateModels({
    ollamaUrl: fake.url,
    localModel: MAIN,
    localContextWindow: 48_000,
    providers: [{ id: "far", label: "Far", kind: "openai", baseUrl: `${fake.url}/v1`, model: "far-model", apiKeyEnv: "FARADAY_TEST_KEY", private: false }],
  });
  const workspace = env.service.sessions.addWorkspace({ path: fixture.dir });
  const chat = () => env.service.sessions.createSession(workspace.id, "Chat").id;
  const say = async (sessionId: string, request: Partial<RunRequest> = {}) => {
    const { runId } = env.service.runControl.startTurn(sessionId, { text: "hello there", mode: "ask", ...request });
    const result = await env.service.runControl.waitForRun(runId);
    return { ...result, run: env.service.store.getRun(runId)! };
  };
  const pick = (sessionId: string, target: ModelTarget) => env.service.sessions.setTarget(sessionId, target);
  return { fake, env, workspace, chat, say, pick };
}

test("two chats keep different targets after a restart", async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat(), s.chat()];
  s.pick(a, { provider: "ollama", model: OTHER });
  s.pick(b, { provider: "far", model: "far-model" });
  const again = new FaradayService({ dataDir: s.env.dataDir, seedSample: false, startScheduler: false });
  t.after(() => again.close());
  await again.init();
  assert.deepEqual(again.sessions.getSession(a)?.target, { provider: "ollama", model: OTHER });
  assert.deepEqual(again.sessions.getSession(b)?.target, { provider: "far", model: "far-model" });
  s.pick(a, { provider: "auto" });
  assert.equal(s.env.service.sessions.getSession(a)?.target, undefined);
});

test("a picked local model answers and the main model setting is unchanged", async (t) => {
  const s = await setup(t);
  const a = s.chat();
  s.pick(a, { provider: "ollama", model: OTHER });
  const done = await s.say(a);
  assert.equal(done.status, "done", done.error);
  assert.equal(done.run.model, OTHER);
  assert.deepEqual(s.fake.chats.map((c) => c.model), [OTHER]);
  assert.equal(s.env.service.config.config.models.localModel, MAIN);
});

test("a request with only a route behaves as before", async (t) => {
  const s = await setup(t);
  const done = await s.say(s.chat(), { route: "fast" });
  assert.equal(done.run.model, MAIN);
});

test("a target changed during a run applies to the next message only", async (t) => {
  const s = await setup(t);
  const a = s.chat();
  s.pick(a, { provider: "ollama", model: OTHER });
  let release = () => {};
  s.fake.hold = new Promise((resolve) => (release = resolve));
  const first = s.say(a);
  s.pick(a, { provider: "ollama", model: SMALL });
  release();
  s.fake.hold = null;
  assert.equal((await first).run.model, OTHER);
  assert.equal((await s.say(a)).run.model, SMALL);
});

test("an unavailable target is reported and nothing else is asked", async (t) => {
  const s = await setup(t);
  for (const target of [{ provider: "ollama", model: "gone:1b" }, { provider: "nobody", model: "x" }]) {
    await assert.rejects(s.env.service.gateway.resolveTarget(target, false), TargetUnavailableError);
    const a = s.chat();
    s.env.service.store.setSessionTarget(a, target);
    const done = await s.say(a);
    assert.equal(done.status, "failed");
    assert.match(done.error ?? "", new RegExp(target.model));
  }
  delete process.env.FARADAY_TEST_KEY;
  await assert.rejects(s.env.service.gateway.resolveTarget({ provider: "far", model: "far-model" }, false), TargetUnavailableError);
  assert.equal(s.fake.chats.length, 0);
});

test("a held provider is not asked", async (t) => {
  const s = await setup(t);
  const { openLedger } = await import("../packages/kernel/src/ledger/openLedger.ts");
  const { LedgerStore } = await import("../packages/kernel/src/ledger/ledgerStore.ts");
  const db = openLedger(s.env.dataDir, new Date().toISOString());
  new LedgerStore(db).block("far", new Date(Date.now() + 3_600_000).toISOString(), "limit");
  db.close();
  const a = s.chat();
  s.pick(a, { provider: "far", model: "far-model" });
  const done = await s.say(a);
  assert.match(done.error ?? "", /held until/);
  assert.equal(s.fake.chats.length, 0);
});

test("the private route overrides an online target but keeps a picked local one", async (t) => {
  const s = await setup(t);
  const a = s.chat();
  s.pick(a, { provider: "far", model: "far-model" });
  assert.equal((await s.say(a, { route: "private" })).run.model, MAIN);
  const b = s.chat();
  s.pick(b, { provider: "ollama", model: OTHER });
  assert.equal((await s.say(b, { route: "private" })).run.model, OTHER);
  assert.equal(s.fake.chats.filter((c) => c.model === "far-model").length, 0);
});

test("a chat that stays on this computer, or a private project, never reaches an online target", async (t) => {
  const s = await setup(t);
  const a = s.chat();
  await s.say(a, { route: "private" });
  s.pick(a, { provider: "far", model: "far-model" });
  const kept = await s.say(a);
  assert.equal(kept.status, "failed");
  assert.match(kept.error ?? "", /this computer/);
  s.env.service.sessions.setWorkspacePrivate(s.workspace.id, true);
  const b = s.chat();
  s.pick(b, { provider: "far", model: "far-model" });
  assert.equal((await s.say(b)).status, "failed");
  assert.equal(s.fake.chats.filter((c) => c.model === "far-model").length, 0);
});

test("a target that makes no sense is refused", async (t) => {
  const s = await setup(t);
  const a = s.chat();
  for (const bad of [{ provider: "nobody", model: "x" }, { provider: "ollama", model: "" }, { provider: "ollama", model: "--flag" }, { provider: "ollama" }, "ollama", null]) {
    assert.throws(() => s.env.service.sessions.setTarget(a, bad), JSON.stringify(bad));
  }
});

test("the room a chat is trimmed to is the picked model's: its profile, else the engine's figure, else the setting", async (t) => {
  const s = await setup(t);
  s.env.service.config.updateModels({ profiles: { [MAIN]: { contextWindow: 20_000 }, [OTHER]: { contextWindow: 65_536 } } });
  const threshold = s.env.service.config.config.harness.compactionThreshold ?? 0.6;
  const cases: Array<[string, string, number]> = [
    ["ollama", MAIN, 20_000],
    ["ollama", OTHER, 65_536], // the owner's profile
    ["ollama", SMALL, 8192], // the engine's figure
    ["far", "far-model", 90_000], // the engine's figure, for a provider
  ];
  for (const [provider, model, window] of cases) {
    const a = s.chat();
    s.pick(a, { provider, model });
    const resolved = await s.env.service.gateway.resolveTarget({ provider, model }, false);
    assert.equal(resolved.modelWindow, window, model);
    assert.equal(resolved.adapter.contextWindow, window, model);
    const done = await s.say(a);
    assert.equal(done.status, "done", done.error);
    const context = s.env.service.store.listEvents(a).find((e) => e.type === "note" && e.data.kind === "context");
    assert.equal(context?.data.budgetTokens, Math.floor(window * threshold), model);
    if (provider === "ollama") assert.equal(s.fake.chats.at(-1)?.options.num_ctx, window, model);
  }
  // Nothing known about the model: the existing setting, not a fixed 32K.
  s.env.service.config.updateModels({ profiles: { [OTHER]: null } as never });
  const plain = await fakeOllama([{ name: "plain:7b" }]);
  t.after(() => plain.close());
  s.env.service.config.updateModels({ ollamaUrl: plain.url });
  const resolved = await s.env.service.gateway.resolveTarget({ provider: "ollama", model: "plain:7b" }, false);
  assert.equal(resolved.adapter.contextWindow, 48_000);
});
