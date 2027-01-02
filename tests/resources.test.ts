// What can answer a chat, as the daemon reports it. Stand-in servers and programs, temporary folders.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { listResources } from "../packages/kernel/src/index.ts";
import { copyFixture, makeService, tempDir } from "./helpers.ts";
import { fakeOllama } from "./helpers/fakeOllama.ts";

const KEY = "sk-test-0123456789abcdefghijklmnopqrstuvwxyz";

/** Stand-in programs on PATH with a home folder of their own. */
function standIns(t: TestContext, scripts: Record<string, string>): void {
  const tmp = tempDir();
  for (const [name, body] of Object.entries(scripts)) {
    writeFileSync(join(tmp.dir, name), `#!/bin/sh\n[ "$1" = "--version" ] && { echo fake 1.0; exit 0; }\n${body}\n`);
    chmodSync(join(tmp.dir, name), 0o755);
  }
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, FARADAY_NO_HELPER_SANDBOX: process.env.FARADAY_NO_HELPER_SANDBOX };
  Object.assign(process.env, { PATH: `${tmp.dir}:/usr/bin:/bin`, HOME: tmp.dir, FARADAY_NO_HELPER_SANDBOX: "1", FARADAY_TEST_KEY: KEY });
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete process.env.FARADAY_TEST_KEY;
    tmp.cleanup();
  });
}

test("resources say where each runs, what it offers and whether it is ready, without any key", async (t) => {
  standIns(t, {
    agy: `[ "$1" = models ] && { printf 'gemini-4-carbon-high\\tGemini Carbon (High)\\nclaude-sonnet-5-5-low\\tClaude Sonnet 5.5 (Low)\\n'; exit 0; }\necho ok`,
    claude: "echo ok",
    copilot: "echo ok",
    hermes: "echo ok",
  });
  const fake = await fakeOllama([{ name: "main:7b" }], { hosted: [{ id: "here-model" }, { id: "here-other" }] });
  const env = await makeService();
  t.after(async () => {
    env.cleanup();
    await fake.close();
  });
  env.service.config.updateModels({
    ollamaUrl: fake.url,
    localModel: "main:7b",
    providers: [
      { id: "desk", label: "Desk server", kind: "openai", baseUrl: `${fake.url}/v1`, model: "here-model", apiKeyEnv: "FARADAY_TEST_KEY", private: false },
      { id: "cloud", label: "Cloud", kind: "openai", baseUrl: "https://example.invalid/v1", model: "big", apiKeyEnv: "FARADAY_NO_SUCH_KEY", private: false },
    ],
  });
  await env.service.connections.proveHelperReview("agy");
  const list = await listResources(env.service, new Date().toISOString());
  const by = (id: string) => list.find((r) => r.id === id)!;
  assert.equal(by("ollama").runs, "here");
  assert.equal(by("ollama").sharedWith, "graphics-card");
  assert.deepEqual(by("ollama").models.map((m) => m.id), ["main:7b"]);
  assert.equal(by("desk").runs, "here");
  assert.equal(by("desk").sharedWith, "graphics-card");
  assert.deepEqual(by("desk").models.map((m) => m.id), ["here-model", "here-other"]);
  assert.equal(by("cloud").runs, "online");
  assert.equal(by("cloud").state, "sign-in");
  assert.deepEqual(by("cloud").models.map((m) => m.id), ["big"]);
  assert.deepEqual(by("claude").models.map((m) => m.id), ["opus", "sonnet", "haiku"]);
  assert.equal(by("claude").state, "not-set-up");
  assert.equal(by("agy").state, "ready", by("agy").why);
  assert.deepEqual(by("agy").models, [{ id: "gemini-4-carbon-high", label: "Gemini Carbon (High)" }, { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)" }]);
  assert.equal(by("copilot").state, "not-set-up");
  assert.equal(by("hermes").state, "cannot-run");
  assert.equal(by("agy").left, null);
  assert.ok(!JSON.stringify(list).includes(KEY));
});

test("the daemon serves the list and keeps a chat's target, for the owner's key only", async (t) => {
  const fake = await fakeOllama([{ name: "main:7b" }]);
  const tmp = tempDir();
  const fixture = copyFixture();
  const running = await createFaradayServer({ dataDir: join(tmp.dir, "data"), port: 0, seedSample: false, startScheduler: false, token: "test-token-123" });
  t.after(async () => {
    const closed = running.close();
    running.server.closeAllConnections?.();
    await closed;
    await fake.close();
    fixture.cleanup();
    tmp.cleanup();
  });
  running.service.config.updateModels({ ollamaUrl: fake.url, localModel: "main:7b" });
  const workspace = running.service.sessions.addWorkspace({ path: fixture.dir });
  const session = running.service.sessions.createSession(workspace.id, "Chat");
  const call = (method: string, path: string, body?: unknown, token = "test-token-123") =>
    fetch(new URL(path, running.url), { method, headers: { "x-faraday-token": token, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  assert.equal((await call("GET", "/api/resources", undefined, "wrong")).status, 401);
  const list = (await (await call("GET", "/api/resources")).json()) as Array<{ id: string }>;
  assert.ok(list.some((r) => r.id === "ollama"));
  const path = `/api/sessions/${session.id}/target`;
  assert.equal((await call("PUT", path, { provider: "nobody", model: "x" })).status, 400);
  assert.equal((await call("PUT", "/api/sessions/nope/target", { provider: "auto" })).status, 404);
  const set = await call("PUT", path, { provider: "ollama", model: "main:7b" });
  assert.equal(set.status, 200);
  assert.deepEqual(((await set.json()) as { target: unknown }).target, { provider: "ollama", model: "main:7b" });
});
