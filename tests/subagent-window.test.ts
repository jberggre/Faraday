import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { scriptedRun } from "./helpers/scriptedRun.ts";
import { estimateTokens, messagesTokens } from "../packages/kernel/src/context.ts";
import type { ModelAdapter, ModelRequest, ModelResponse } from "../packages/kernel/src/models.ts";

for (const together of [1, 3]) test(`a helper run stays inside a local model's small window (${together} reads a step)`, async (t) => {
  const env = await scriptedRun(t);
  const session = env.service.sessions.createSession(env.workspace.id);
  for (let i = 1; i <= 5 * together; i++) writeFileSync(join(env.workspace.path, `n${i}.txt`), `file ${i} ${"plain words to read ".repeat(300)}`);
  const sizes: number[] = [];
  let calls = 0;
  const adapter = {
    kind: "local",
    model: "small",
    contextWindow: 8192,
    chat: async (request: ModelRequest) => {
      sizes.push(messagesTokens(request.messages) + estimateTokens(JSON.stringify(request.tools)));
      calls++;
      return { text: calls > 5 ? "done" : "", toolCalls: calls > 5 ? [] : Array.from({ length: together }, (_, i) => ({ id: `${calls}-${i}`, name: "fs_read", arguments: { path: `n${(calls - 1) * together + i + 1}.txt` } })), tokensIn: 1, tokensOut: 1, costUsd: 0, model: "small", kind: "local" } as ModelResponse;
    },
  } as unknown as ModelAdapter;

  assert.equal(await env.service.subagents.runSubagent(env.workspace, session.id, "run_w", true, adapter, "Read the notes.", "explore"), "done");
  assert.equal(sizes.length, 6);
  assert.ok(Math.max(...sizes) < 8192, `largest request was about ${Math.max(...sizes)} tokens`);
});
