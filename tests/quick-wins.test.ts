import assert from "node:assert/strict";
import { test } from "node:test";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { isNoModelError, isStepLimit } from "../apps/web/src/sendError.ts";
import { todayLine } from "../packages/kernel/src/context.ts";
import { NO_MODEL_MESSAGE, noModelMessage } from "../packages/kernel/src/models.ts";
import { stepLimitError } from "../packages/kernel/src/stepLimit.ts";
import { tempDir } from "./helpers.ts";
import { scriptedRun } from "./helpers/scriptedRun.ts";

test("the date goes with the message, not into the start of the request", async (t) => {
  const { run } = await scriptedRun(t);
  const { requests } = await run([{ text: "Done." }], { text: "What day is it?" });
  const messages = requests[0]!.messages;
  const line = todayLine(new Date());
  assert.ok(messages.at(-1)!.content!.includes(line), line);
  assert.equal(messages[0]!.content!.includes(line), false);
  assert.equal(todayLine(new Date(2026, 11, 25, 12)), "[Today is Friday, December 25, 2026.]");
});

test("a paired device cannot move Ollama", async (t) => {
  const tmp = tempDir("quick-wins-");
  const server = await createFaradayServer({ dataDir: tmp.dir, port: 0, seedSample: false, startScheduler: false });
  t.after(async () => { await server.close(); tmp.cleanup(); });
  const device = server.service.registry.createPairing("laptop").token;
  const before = server.service.config.config.models.ollamaUrl;
  const res = await fetch(`http://127.0.0.1:${server.port}/api/models/local`, { method: "PUT", headers: { Authorization: `Bearer ${device}`, "Content-Type": "application/json" }, body: JSON.stringify({ ollamaUrl: "http://192.0.2.1:11434" }) });
  assert.ok(res.status === 403 || res.status === 404, String(res.status));
  assert.equal(server.service.config.config.models.ollamaUrl, before);
});

test("a chat that must stay here is told why a model elsewhere cannot answer", async (t) => {
  const { service } = await scriptedRun(t);
  const models = { ...service.config.config.models, localModel: "qwen3:8b", ollamaUrl: "http://192.0.2.1:11434" };
  const said = noModelMessage(models, true);
  assert.match(said, /qwen3:8b does not run on this computer/);
  assert.ok(isNoModelError(said), "the page still offers to choose a model");
  assert.equal(noModelMessage(models, false), NO_MODEL_MESSAGE);
  assert.equal(noModelMessage({ ...models, ollamaUrl: "http://127.0.0.1:11434" }, true), NO_MODEL_MESSAGE);
});

test("the page knows a run that used all its steps", () => {
  assert.ok(isStepLimit(stepLimitError(20)));
  assert.equal(isStepLimit("Turn timeout reached (1 ms)."), false);
});
