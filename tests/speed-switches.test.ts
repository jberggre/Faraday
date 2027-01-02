// The five speed switches of review findings 19 to 23. Each is off unless a model's settings name it.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { createFakeServer } from "./helpers/fakeServer.ts";
import { makeService, tempDir } from "./helpers.ts";
import { turn } from "./helpers/leakRig.ts";
import { mergeProfiles, SPEED_SWITCHES, speedOn } from "../packages/kernel/src/modelProfile.ts";
import { createPace, trimLimits } from "../packages/kernel/src/runPace.ts";
import { helperAdapter } from "../apps/daemon/src/suggestionRoutes.ts";

type Body = { model: string; messages: Array<{ role: string; content: string }>; tools?: unknown[]; options: { num_ctx: number; temperature: number } };
type Call = { name: string; arguments: Record<string, unknown> };

async function fakeOllama() {
  const sent: Body[] = [];
  const calls: Call[] = [];
  const server = createFakeServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/api/tags") return void res.end(JSON.stringify({ models: ["fake:latest", "gemma4:12b"].map((name) => ({ name, capabilities: ["tools"] })) }));
    if (req.url !== "/api/chat") return void res.end(JSON.stringify({ capabilities: ["tools"] }));
    sent.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Body);
    const next = calls.shift();
    res.end(`${JSON.stringify({ message: { content: next ? "" : "Done.", ...(next ? { tool_calls: [{ function: next }] } : {}) }, done: true, prompt_eval_count: 10, eval_count: 3 })}\n`);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const { port } = server.address() as { port: number };
  return { sent, calls, url: `http://127.0.0.1:${port}`, close: () => { server.closeAllConnections?.(); server.close(); } };
}

/** One turn with the given switches, and what the model was sent. */
async function run(speed: string[], script: Call[] = [], files: Record<string, string> = {}, prompt = "look at the notes about tides") {
  const demo = process.env.FARADAY_FORCE_DEMO;
  delete process.env.FARADAY_FORCE_DEMO;
  const fake = await fakeOllama();
  const made = await makeService();
  const project = tempDir("faraday-speed-");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(project.dir, name), text);
  try {
    made.service.config.updateModels({ ollamaUrl: fake.url, localModel: "fake:latest", profiles: { fake: { speed, temperature: 0.7, contextWindow: 8192 } } });
    made.service.gateway.invalidateLocalProbe();
    made.service.memory.addKnowledge({ title: "Tides notes", body: "Tides notes: the tides follow the moon." });
    const workspace = made.service.sessions.addWorkspace({ path: project.dir });
    const session = made.service.sessions.createSession(workspace.id);
    fake.calls.push(...script);
    await turn(made.service, session.id, prompt, { mode: "build" });
    return fake.sent;
  } finally {
    made.cleanup();
    project.cleanup();
    fake.close();
    if (demo !== undefined) process.env.FARADAY_FORCE_DEMO = demo;
  }
}

test("the switches are kept per model, unknown ones are dropped, and all are off by default", () => {
  const profiles = mergeProfiles({}, { fake: { speed: ["tools-once", "nonsense"] } });
  assert.deepEqual(profiles.fake?.speed, ["tools-once"]);
  const models = { profiles, localContextWindow: 32768, localTimeoutMs: 1000 };
  assert.equal(speedOn(models, "fake:latest", "tools-once"), true);
  for (const name of SPEED_SWITCHES) assert.equal(speedOn(models, "other", name), false, name);
});

test("19: tools-once names the tools in the instructions without describing them again", async () => {
  const described = /\n- fs_read: /;
  assert.match((await run([]))[0]!.messages[0]!.content, described);
  const on = (await run(["tools-once"]))[0]!;
  assert.doesNotMatch(on.messages[0]!.content, described);
  assert.match(on.messages[0]!.content, /fs_list, fs_read/);
});

test("20: library-last puts Library text with the newest message, not at the start", async () => {
  const off = (await run([]))[0]!.messages;
  assert.match(off[0]!.content, /follow the moon/);
  const on = (await run(["library-last"]))[0]!.messages;
  assert.doesNotMatch(on[0]!.content, /follow the moon/);
  assert.match(on.at(-1)!.content, /follow the moon[\s\S]*look at the notes/);
});

test("21: trim-less trims further down, so that it trims less often", () => {
  const pace = createPace("m");
  assert.equal(trimLimits(32768, "m", pace).target, Math.floor(32768 * 0.4));
  assert.equal(trimLimits(32768, "m", pace, true).target, Math.floor(32768 * 0.3));
  assert.equal(trimLimits(32768, "m", pace, true).budget, trimLimits(32768, "m", pace).budget);
});

test("22: helper-model lets Faraday's helper use the main model, so nothing is swapped", async () => {
  const demo = process.env.FARADAY_FORCE_DEMO;
  delete process.env.FARADAY_FORCE_DEMO;
  const fake = await fakeOllama();
  const made = await makeService();
  try {
    made.service.config.updateModels({ ollamaUrl: fake.url, localModel: "fake:latest" });
    made.service.gateway.invalidateLocalProbe();
    assert.equal((await helperAdapter(made.service)).model, "gemma4:12b");
    made.service.config.updateModels({ profiles: { fake: { speed: ["helper-model"] } } });
    assert.equal((await helperAdapter(made.service)).model, "fake:latest");
  } finally {
    made.cleanup();
    fake.close();
    if (demo !== undefined) process.env.FARADAY_FORCE_DEMO = demo;
  }
});

const SUB: Call = { name: "subagent", arguments: { prompt: "read the big files and report" } };
const big = Object.fromEntries(["a", "b", "c", "d"].map((name) => [`${name}.txt`, `${name} start\n${"a line of plain words here\n".repeat(400)}`]));
const readAll: Call[] = Object.keys(big).map((path) => ({ name: "fs_read", arguments: { path } }));
/** The subagent's last request. */
const subLast = (sent: Body[]) => sent.filter((body) => body.messages[1]?.content.includes("read the big files")).at(-1)!;

test("22: helper-settings gives subagents the model's own settings", async () => {
  const off = subLast(await run([], [SUB], {}, "go"));
  assert.notEqual(off.options.temperature, 0.7);
  const on = subLast(await run(["helper-settings"], [SUB], {}, "go"));
  assert.equal(on.options.temperature, 0.7);
});

test("23: a subagent shortens what it has already read, with or without subagent-trim", async () => {
  const total = Object.values(big).join("").length;
  for (const switches of [[], ["subagent-trim"]]) {
    const last = subLast(await run(switches, [SUB, ...readAll], big, "go"));
    const size = last.messages.reduce((sum, message) => sum + message.content.length, 0);
    assert.ok(size < total * 0.8, `${size} against ${total} read`);
    assert.match(last.messages.at(-1)!.content, /\bd start/);
  }
});
