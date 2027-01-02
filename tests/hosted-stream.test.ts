// Replies arrive as they are written: the two kinds of online provider, and the two agent apps. A stand-in server and
// stand-in programs; nothing leaves this computer.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AnthropicAdapter, OpenAiCompatibleAdapter, type ModelRequest } from "../packages/kernel/src/models.ts";
import { deltaReader, parseHelperOutput } from "../packages/kernel/src/helperOutput.ts";
import { getHelperAdapter } from "../packages/kernel/src/helperRegistry.ts";
import { copyFixture, makeService, tempDir } from "./helpers.ts";

const request: ModelRequest = { messages: [{ role: "user", content: "hi" }], tools: [], workspace: { path: "/tmp" } as never, mode: "ask", privateMode: false };
const sse = (events: unknown[]): string => events.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("");

/** Answers every request with what `reply` says, and keeps the request bodies. */
async function server(t: TestContext, reply: (body: Record<string, any>) => { status?: number; type: string; body: string }) {
  const bodies: Record<string, any>[] = [];
  const made = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw));
    const out = reply(bodies.at(-1)!);
    res.writeHead(out.status ?? 200, { "content-type": out.type });
    // In two pieces, so that a line is split.
    res.write(out.body.slice(0, 25));
    setTimeout(() => res.end(out.body.slice(25)), 5);
  });
  await new Promise<void>((done) => made.listen(0, "127.0.0.1", done));
  t.after(() => void made.close());
  return { url: `http://127.0.0.1:${(made.address() as AddressInfo).port}`, bodies };
}
const events = (body: string) => () => ({ type: "text/event-stream", body });
const openai = (url: string, id = "custom", model = "m") => new OpenAiCompatibleAdapter(id, url, model, "K", undefined, () => "key");
const anthropic = (url: string) => new AnthropicAdapter("claude-api", url, "m", "K", undefined, () => "key");

const OPENAI = sse([
  { id: "r1", choices: [{ delta: { content: "Hel" } }] },
  { choices: [{ delta: { content: "lo" } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "fs_read", arguments: '{"pa' } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] }, finish_reason: "tool_calls" }] },
  { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } },
  "[DONE]",
]);
const ANTHROPIC = sse([
  { type: "message_start", message: { id: "r2", usage: { input_tokens: 7 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "c2", name: "fs_read", input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"pa' } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: 'th":"a"}' } },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
  { type: "message_stop" },
]);

for (const [name, make, stream, tokens] of [["OpenAI-style", openai, OPENAI, [1000, 100]], ["Anthropic", anthropic, ANTHROPIC, [7, 9]]] as const) {
  test(`${name}: the reply arrives in pieces and split tool calls are joined`, async (t) => {
    const s = await server(t, events(stream));
    const heard: string[] = [];
    const reply = await make(s.url).chat(request, (delta) => heard.push(delta));
    assert.deepEqual(heard, ["Hel", "lo"]);
    assert.equal(reply.text, "Hello");
    assert.deepEqual(reply.toolCalls.map((call) => [call.name, call.arguments]), [["fs_read", { path: "a" }]]);
    assert.deepEqual([reply.tokensIn, reply.tokensOut], [...tokens]);
    assert.equal(s.bodies[0]!.stream, true);
  });

  test(`${name}: a reply that stops part way is an error, not a short answer`, async (t) => {
    const s = await server(t, events(stream.slice(0, stream.indexOf('"lo"'))));
    await assert.rejects(make(s.url).chat(request, () => {}), /stopped part way/);
  });
}

test("without anyone listening the request is as before", async (t) => {
  const s = await server(t, () => ({ type: "application/json", body: JSON.stringify({ choices: [{ message: { content: "Hello" } }] }) }));
  assert.equal((await openai(s.url).chat(request)).text, "Hello");
  assert.equal("stream" in s.bodies[0]!, false);
  assert.equal("stream_options" in s.bodies[0]!, false);
});

test("a server that refuses to stream is asked again the plain way", async (t) => {
  const s = await server(t, (body) => (body.stream ? { status: 400, type: "application/json", body: "{}" } : { type: "application/json", body: JSON.stringify({ choices: [{ message: { content: "Hello" } }] }) }));
  const heard: string[] = [];
  assert.equal((await openai(s.url).chat(request, (delta) => heard.push(delta))).text, "Hello");
  assert.equal(s.bodies.length, 2);
  assert.deepEqual(heard, []);
});

test("the Anthropic adapter uses the asked-for length, or 8192", async (t) => {
  const s = await server(t, () => ({ type: "application/json", body: "{}" }));
  await anthropic(s.url).chat(request);
  await anthropic(s.url).chat({ ...request, maxTokens: 500 });
  assert.deepEqual(s.bodies.map((body) => body.max_tokens), [8192, 500]);
});

test("a free provider records no cost, and a paid model on OpenRouter still does", async (t) => {
  const s = await server(t, events(OPENAI));
  assert.equal((await openai(s.url, "groq").chat(request, () => {})).costUsd, 0);
  assert.equal((await openai(s.url, "openrouter", "maker/model:free").chat(request, () => {})).costUsd, 0);
  assert.ok((await openai(s.url, "openrouter", "maker/model").chat(request, () => {})).costUsd > 0);
  assert.ok((await openai(s.url, "custom").chat(request, () => {})).costUsd > 0);
});

const claudeLines = (): string => {
  const partial = (event: unknown, parent: string | null = null) => JSON.stringify({ type: "stream_event", parent_tool_use_id: parent, event });
  const text = (piece: string) => ({ type: "content_block_delta", delta: { type: "text_delta", text: piece } });
  return [partial(text("o")), partial(text("secret of a side job"), "toolu_1"), partial(text("k"))].join("\n") + "\n" + readFileSync(join(process.cwd(), "tests", "fixtures", "helper-output", "claude-stream.jsonl"), "utf8");
};

test("what an agent app writes is read piece by piece, and the whole reply is still read at the end", () => {
  const claude: string[] = [];
  const read = deltaReader("claude", (delta) => claude.push(delta));
  const lines = claudeLines();
  read(lines.slice(0, 40));
  read(lines.slice(40));
  assert.deepEqual(claude, ["o", "k"]);
  assert.equal(parseHelperOutput("claude", lines).text, "ok");

  // Antigravity's events as its headless documentation gives them; no stream was recorded from the program itself.
  const agy = [
    { event: "init", conversation_id: "x", init: {} },
    { event: "step_update", step_update: { step_index: 0, state: "ACTIVE", text_delta: "o" } },
    { event: "step_update", step_update: { step_index: 0, state: "DONE", text_delta: "k" } },
    { event: "result", result: { status: "SUCCESS", response: "ok", usage: { input_tokens: 3, output_tokens: 1 } } },
  ].map((line) => JSON.stringify(line)).join("\n");
  const heard: string[] = [];
  deltaReader("agy", (delta) => heard.push(delta))(`${agy}\n`);
  assert.deepEqual(heard, ["o", "k"]);
  assert.deepEqual(parseHelperOutput("agy", agy), { text: "ok", tokensIn: 3, tokensOut: 1, isError: false });
  assert.equal(parseHelperOutput("agy", agy.split("\n").slice(0, 2).join("\n")).isError, true);
});

test("an agent turn shows the reply while the app is still writing it", async (t) => {
  const tmp = tempDir();
  const fixture = copyFixture();
  writeFileSync(join(tmp.dir, "reply.jsonl"), claudeLines());
  writeFileSync(join(tmp.dir, "claude"), `#!/bin/sh\n[ "$1" = "--version" ] && { echo fake 1.0; exit 0; }\nhead -n 3 '${tmp.dir}/reply.jsonl'\nsleep 0.5\ntail -n +4 '${tmp.dir}/reply.jsonl'\n`);
  chmodSync(join(tmp.dir, "claude"), 0o755);
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, FARADAY_NO_HELPER_SANDBOX: process.env.FARADAY_NO_HELPER_SANDBOX };
  Object.assign(process.env, { PATH: `${tmp.dir}:/usr/bin:/bin`, HOME: tmp.dir, FARADAY_NO_HELPER_SANDBOX: "1" });
  const env = await makeService();
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    env.cleanup();
    fixture.cleanup();
    tmp.cleanup();
  });
  const workspace = env.service.sessions.addWorkspace({ path: fixture.dir });
  assert.equal((await env.service.connections.proveHelperReview("claude")).ok, true);
  const sessionId = env.service.sessions.createSession(workspace.id, "Chat").id;
  env.service.sessions.setTarget(sessionId, { provider: "claude", model: "sonnet" });
  const seen: string[] = [];
  env.service.subscribe((event) => (event.type === "assistant.delta" || event.type === "assistant.message") && seen.push(`${event.type}:${event.type === "assistant.delta" ? event.data.text : ""}`));
  const { runId } = env.service.runControl.startTurn(sessionId, { text: "say ok", mode: "ask" }, { approve: async () => "once" });
  assert.equal((await env.service.runControl.waitForRun(runId)).status, "done");
  assert.deepEqual(seen, ["assistant.delta:ok", "assistant.message:"]);
});

test("both helpers are asked to write as they go", () => {
  const claude = getHelperAdapter("claude")!;
  assert.ok(claude.reviewArgs("x").includes("--include-partial-messages") && claude.buildArgs("x").includes("--include-partial-messages"));
});
