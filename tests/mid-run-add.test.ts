// A message added while a run is working reaches the model before its next step, and nothing already read changes.
import test from "node:test";
import assert from "node:assert/strict";
import { createFakeServer } from "./helpers/fakeServer.ts";
import { asksForNotes, notesOn } from "./helpers/scriptedRun.ts";
import { copyFixture, makeService } from "./helpers.ts";
import { historyFromEvents } from "../packages/kernel/src/context.ts";
import type { FaradayService } from "../packages/kernel/src/index.ts";

type Msg = { role: string; content?: string };
const text = (content: string) => [{ message: { content }, done: false }, { done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 }];
const call = (name: string, args: Record<string, unknown>) => [{ message: { content: "", tool_calls: [{ function: { name, arguments: args } }] }, done: false }, { done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 }];

/** A fake model. `during` runs while a reply is being made, which is when a person would type. */
async function fake(replies: object[][], during: (index: number) => void) {
  const requests: Msg[][] = [];
  const server = createFakeServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "fake:latest", size: 1_000_000, capabilities: ["tools"], details: { parameter_size: "1B" } }] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: Msg[] };
    let reply: object[];
    if (asksForNotes(body)) reply = text(notesOn(body));
    else {
      requests.push(body.messages);
      during(requests.length - 1);
      reply = replies[Math.min(requests.length - 1, replies.length - 1)];
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.end(reply.map((line) => JSON.stringify(line)).join("\n") + "\n");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address() as { port: number };
  return { url: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise<void>((done) => server.close(() => done())) };
}

async function run(replies: object[][], during: (service: FaradayService, runId: string, index: number) => void, maxSteps = 12) {
  let service!: FaradayService;
  let runId = "";
  const model = await fake(replies, (index) => during(service, runId, index));
  const made = await makeService();
  service = made.service;
  await service.connections.setLocalModel({ localModel: "fake:latest", ollamaUrl: model.url, localContextWindow: 32768, localTimeoutMs: 30_000 });
  service.config.config.harness.maxSteps = maxSteps;
  const workspace = service.sessions.addWorkspace({ path: copyFixture().dir, name: "tiny" });
  const session = service.sessions.createSession(workspace.id);
  runId = service.runControl.startTurn(session.id, { text: "Say what is in this folder.", mode: "ask" }).runId;
  const result = await service.runControl.waitForRun(runId);
  const events = service.store.listEvents(session.id);
  const done = async () => {
    made.cleanup();
    await model.close();
  };
  return { service, sessionId: session.id, runId, result, events, requests: model.requests, done };
}

const notes = (events: Array<{ type: string; data: Record<string, unknown> }>, kind: string) => events.filter((event) => event.type === "note" && event.data.kind === kind);

test("an addition made while the model works is read before the next step, after everything already read", async () => {
  const out = await run([call("fs_list", { path: "." }), text("There are files.")], (service, runId, index) => {
    if (index === 0) service.runControl.addToRun(runId, "Only count the markdown files.");
  });
  try {
    assert.equal(out.result.status, "done");
    const [first, second] = out.requests;
    assert.ok(second.at(-1)?.content?.includes("Only count the markdown files."), "it is the last message of the next request");
    assert.deepEqual(second.slice(0, first.length), first, "the start of the request did not change");
    assert.equal(notes(out.events, "added").length, 1);
    assert.equal(notes(out.events, "added-read").length, 1);
    assert.ok(historyFromEvents(out.events).some((item) => item.role === "user" && item.content === "Only count the markdown files."), "later turns remember it");
  } finally {
    await out.done();
  }
});

test("an addition made while the answer is being written is not lost: the answer shows, then the run goes on", async () => {
  const out = await run([text("First answer."), text("Second answer, with the change.")], (service, runId, index) => {
    if (index === 0) service.runControl.addToRun(runId, "Also say how many there are.");
  });
  try {
    assert.equal(out.result.text, "Second answer, with the change.");
    assert.equal(out.requests.length, 2);
    assert.deepEqual(out.events.filter((event) => event.type === "assistant.message").map((event) => event.data.text), ["First answer.", "Second answer, with the change."]);
    assert.deepEqual(historyFromEvents(out.events).map((item) => item.role), ["user", "assistant", "user", "assistant"]);
  } finally {
    await out.done();
  }
});

test("with no step left, the addition stays unread and is not handed to anything later", async () => {
  const out = await run([text("Only answer.")], (service, runId, index) => {
    if (index === 0) service.runControl.addToRun(runId, "Too late.");
  }, 2);
  try {
    assert.equal(out.result.status, "done");
    assert.equal(notes(out.events, "added").length, 1);
    assert.equal(notes(out.events, "added-read").length, 0);
    assert.ok(!historyFromEvents(out.events).some((item) => item.content === "Too late."));
  } finally {
    await out.done();
  }
});

test("a finished job takes nothing, and empty, oversized and piled-up additions are refused", async () => {
  const refused: string[] = [];
  const attempt = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      refused.push((error as Error).message);
    }
  };
  const out = await run([text("Done."), text("Done.")], (service, runId, index) => {
    if (index !== 0) return;
    attempt(() => service.runControl.addToRun(runId, "   "));
    attempt(() => service.runControl.addToRun(runId, "x".repeat(4001)));
    for (let i = 0; i < 6; i++) attempt(() => service.runControl.addToRun(runId, `more ${i}`));
  });
  try {
    assert.equal(refused.length, 3);
    assert.throws(() => out.service.runControl.addToRun(out.runId, "after"), /already finished/);
  } finally {
    await out.done();
  }
});
