import test from "node:test";
import assert from "node:assert/strict";
import { scriptedRun } from "./helpers/scriptedRun.ts";
import type { ModelAdapter, ModelResponse } from "../packages/kernel/src/models.ts";

const reply = (costUsd: number): ModelResponse => ({ text: "", toolCalls: [{ id: "1", name: "fs_list", arguments: { path: "." } }], tokensIn: 1, tokensOut: 1, costUsd, model: "stand-in", kind: "local" }) as ModelResponse;

test("a subagent stops with the run that started it", async (t) => {
  const env = await scriptedRun(t);
  const session = env.service.sessions.createSession(env.workspace.id);
  let calls = 0;
  const adapter = { kind: "local", model: "stand-in", chat: async () => { calls++; return reply(1); } } as unknown as ModelAdapter;
  const go = (limits: { signal?: AbortSignal; deadline?: () => number; addCost: (usd: number) => boolean }) =>
    env.service.subagents.runSubagent(env.workspace, session.id, "run_x", true, adapter, "Look around.", "explore", false, limits);

  assert.match(await go({ signal: AbortSignal.abort(), addCost: () => true }), /cancelled/);
  assert.match(await go({ deadline: () => Date.now() - 1, addCost: () => true }), /time limit/);
  assert.equal(calls, 0);
  assert.match(await go({ addCost: () => false }), /spending limit/);
  assert.equal(calls, 1);
});

test("stop ends a request that is already on its way", async (t) => {
  const env = await scriptedRun(t);
  const session = env.service.sessions.createSession(env.workspace.id);
  const stop = new AbortController();
  const adapter = { kind: "local", model: "stand-in", chat: (request: { signal?: AbortSignal }) => new Promise((_, fail) => { request.signal!.addEventListener("abort", () => fail(new Error("aborted"))); setTimeout(() => stop.abort(), 20); }) } as unknown as ModelAdapter;
  const text = await env.service.subagents.runSubagent(env.workspace, session.id, "run_y", true, adapter, "Look around.", "explore", false, { signal: stop.signal, addCost: () => true });
  assert.match(text, /cancelled/);
});
