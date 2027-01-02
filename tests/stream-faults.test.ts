// Things that can go wrong while a reply is being streamed. A stand-in server and a small program; nothing leaves.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { runExec } from "../apps/sys/src/index.ts";
import { AnthropicAdapter, ModelUnavailableError, OpenAiCompatibleAdapter, type ModelRequest, type ProviderCallInfo } from "../packages/kernel/src/models.ts";

const request: ModelRequest = { messages: [{ role: "user", content: "hi" }], tools: [], workspace: { path: "/tmp" } as never, mode: "ask", privateMode: false };

async function stream(t: { after(done: () => void): void }, events: unknown[]): Promise<string> {
  const made = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise<void>((done) => made.listen(0, "127.0.0.1", done));
  t.after(() => void made.close());
  return `http://127.0.0.1:${(made.address() as AddressInfo).port}`;
}

test("tool calls streamed without an index stay apart", async (t) => {
  const call = (id: string, name: string, args: string) => ({ choices: [{ delta: { tool_calls: [{ id, function: { name, arguments: args } }] } }] });
  const url = await stream(t, [call("a", "fs_read", '{"path":"a"}'), call("b", "fs_list", '{"path":'), { choices: [{ delta: { tool_calls: [{ function: { arguments: '"b"}' } }] } }] }, "[DONE]"]);
  const reply = await new OpenAiCompatibleAdapter("custom", url, "m", "K", undefined, () => "key").chat(request, () => {});
  assert.deepEqual(reply.toolCalls.map((each) => [each.name, each.arguments]), [["fs_read", { path: "a" }], ["fs_list", { path: "b" }]]);
});

test("a reply that fails part way still says what it used, and a limit is reported", async (t) => {
  const url = await stream(t, [
    { type: "message_start", message: { id: "r", usage: { input_tokens: 1000, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello there" } },
    { type: "error", error: { type: "rate_limit_error", message: "Rate limit reached" } },
  ]);
  const seen: ProviderCallInfo[] = [];
  const adapter = new AnthropicAdapter("claude-api", url, "m", "K", undefined, () => "key", (info) => void seen.push(info));
  const error = await adapter.chat(request, () => {}).then(() => assert.fail("it should fail"), (caught: ModelUnavailableError) => caught);
  assert.equal(error.spent?.tokensIn, 1000);
  assert.ok((error.spent?.tokensOut ?? 0) > 0 && (error.spent?.costUsd ?? 0) > 0);
  assert.deepEqual(seen.map((info) => [info.status, info.tokensIn]), [[200, 1000], [429, undefined]]);
});

test("a program's error output and a split letter do not spoil what it streams", async () => {
  // The é is written one byte at a time, with error output between.
  const script = `const out = (b) => process.stdout.write(b); out(Buffer.from([0xc3])); setTimeout(() => { process.stderr.write("warn\\n"); setTimeout(() => out(Buffer.from([0xa9, 10])), 40); }, 40);`;
  const heard: string[] = [];
  const result = await runExec({ file: process.execPath, args: ["-e", script], cwd: "/tmp", timeoutMs: 10_000, onOutput: (chunk, errors) => void (errors || heard.push(chunk)) });
  assert.equal(result.stdout, "é\n");
  assert.equal(heard.join(""), "é\n");
});
