// What the first test of the next version on a real computer turned up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isLocalModel } from "../packages/kernel/src/reach.ts";
import { createPace, startCall } from "../packages/kernel/src/runPace.ts";
import { scriptedRun } from "./helpers/scriptedRun.ts";

test("the next message in a chat counts only what the model has not read", () => {
  const long = { role: "system" as const, content: "rules ".repeat(4000) };
  const first = [long, { role: "user" as const, content: "one" }];
  startCall(createPace("m", "chat-a"), "m", first, "[]");
  const next = [...first, { role: "assistant" as const, content: "two" }, { role: "user" as const, content: "three" }];
  assert.ok(startCall(createPace("m", "chat-a"), "m", next, "[]").tokens < 100);
  assert.ok(startCall(createPace("m", "chat-b"), "m", next, "[]").tokens > 1000, "another chat starts afresh");
});

test("a chat that must stay here, with the main model now elsewhere, says so instead of asking for Ollama", async (t) => {
  const { service, run } = await scriptedRun(t);
  const first = await run([{ text: "Noted." }], { route: "private", text: "Keep this here." });
  await service.connections.setLocalModel({ ollamaUrl: "http://192.0.2.1:11434" });
  assert.equal(isLocalModel({ kind: "local", model: "fake:latest", baseUrl: "http://192.0.2.1:11434" }), false);
  const handle = service.runControl.startTurn(first.sessionId, { text: "And now?", route: "auto" });
  const result = await service.runControl.waitForRun(handle.runId);
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /does not run on this computer|only uses models on this computer/);
});

test("later messages in a chat do not report the whole chat as to be read", async (t) => {
  const { service, run } = await scriptedRun(t);
  const read = (sessionId: string, runId: string) => Number(service.store.listEvents(sessionId).find((event) => event.runId === runId && event.type === "note" && event.data.kind === "model")?.data.tokens);
  const first = await run([{ text: "Noted." }], { text: "words ".repeat(2000) });
  const say = async (text: string) => {
    const handle = service.runControl.startTurn(first.sessionId, { text });
    await service.runControl.waitForRun(handle.runId);
    return read(first.sessionId, handle.runId);
  };
  await say("And now?");
  const third = await say("And then?");
  const before = read(first.sessionId, first.result.runId);
  assert.ok(before > 2000, `first ${before}`);
  // Only the last exchange is read again, because today's date moves to the newest message.
  assert.ok(third < 500, `third ${third} of ${before}`);
});
