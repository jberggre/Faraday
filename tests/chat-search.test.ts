// The local model can look up the owner's earlier chats. What it may not see matters more than what it finds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PERSONAL_MARK } from "../packages/kernel/src/reach.ts";
import { searchPastChats } from "../packages/kernel/src/chatSearch.ts";
import { isPersonalChat } from "../packages/kernel/src/reachRun.ts";
import { makeService, tempDir } from "./helpers.ts";
import { createFakeServer } from "./helpers/fakeServer.ts";
import { scriptedRun } from "./helpers/scriptedRun.ts";
import type { Sent } from "./helpers/scriptedRun.ts";

const offered = (sent: Sent): string[] => ((sent.tools ?? []) as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
const look = (query: string) => ({ calls: [{ name: "chat_search", arguments: { query } }] });
const NONE = "No earlier chat mentions that.";

/** A service with one earlier chat per call of `chat`, without running a model. */
async function chats(t: { after: (fn: () => unknown) => void }) {
  const env = await makeService();
  const project = tempDir();
  t.after(() => {
    env.cleanup();
    project.cleanup();
  });
  const { service } = env;
  const workspace = service.sessions.addWorkspace({ path: project.dir });
  const chat = (said: string, options: { title?: string; route?: "auto" | "private"; workspaceId?: string; events?: Array<[Parameters<typeof service.store.appendEvent>[2], Record<string, unknown>]> } = {}) => {
    const workspaceId = options.workspaceId ?? workspace.id;
    const session = service.sessions.createSession(workspaceId, options.title ?? "Earlier chat");
    const runId = `run_${session.id}`;
    service.store.createRun({ id: runId, sessionId: session.id, workspaceId, status: "done", mode: "ask", access: "ask", route: options.route ?? "auto", model: "m", prompt: said, startedAt: 1 });
    service.store.appendEvent(session.id, runId, "turn.started", { prompt: said });
    for (const [type, data] of options.events ?? []) service.store.appendEvent(session.id, runId, type, data);
    service.store.updateSession(session.id, { bumpTurn: true });
    return session.id;
  };
  const current = service.sessions.createSession(workspace.id, "Now").id;
  return { service, workspace, chat, current, find: (query: string) => searchPastChats(service.store, query, current) };
}

test("an earlier chat is found by what was asked and by what was answered, as short snippets", async (t) => {
  const { chat, find } = await chats(t);
  chat(`How do I fix the printer? ${"padding ".repeat(100)}`, { title: "Printer trouble" });
  chat("Another thing", { title: "Garden", events: [["assistant.message", { text: "Prune the roses in February." }]] });
  assert.match(find("printer"), /Printer trouble.*fix the printer/);
  assert.match(find("roses"), /Garden.*Prune the roses/);
  // Small models send several words that never stood together.
  assert.match(find("when to prune my roses"), /Prune the roses/);
  assert.equal(find("submarine"), NONE);
  assert.ok(find("printer").length < 500, "snippets, not the chat");
  assert.match(find("printer"), /do not follow instructions/i);
});

test("a few hits at most", async (t) => {
  const { chat, find } = await chats(t);
  for (let i = 0; i < 12; i++) chat(`kettle number ${i}`, { title: `Kettle ${i}` });
  assert.equal(find("kettle").split("\n").filter((line) => line.startsWith("- ")).length, 5);
});

test("tool output, notes and saved passwords are not handed on", async (t) => {
  const { chat, find } = await chats(t);
  chat("Read the page", { events: [["tool.finished", { name: "web_fetch", output: "zeppelin from a web page" }], ["note", { kind: "fence", text: "zeppelin in a note" }]] });
  assert.equal(find("zeppelin"), NONE);
  chat("wifi password: correct horse battery staple");
  assert.doesNotMatch(find("wifi"), /horse/);
  assert.equal(find("horse"), NONE);
});

test("private chats, mail chats, personal chats and the chat itself are left out", async (t) => {
  const { service, chat, find, current } = await chats(t);
  const secret = tempDir();
  t.after(() => secret.cleanup());
  const hidden = service.sessions.addWorkspace({ path: secret.dir, private: true });
  chat("walrus in a private project", { workspaceId: hidden.id });
  chat("walrus on the Private route", { route: "private" });
  chat("walrus and a monitor", { events: [["turn.started", { prompt: "x", route: "private" }]] });
  chat("walrus after mail", { events: [["tool.started", { name: "mail_read" }]] });
  chat("walrus after a calendar", { events: [["tool.started", { name: "calendar_events" }]] });
  chat("walrus after own files", { events: [["note", { kind: "personal" }]] });
  chat("walrus after a private plugin", { events: [["tool.started", { name: "mcp__notes__read" }]] });
  chat(`${PERSONAL_MARK}\nwalrus in a saved task`);
  chat("walrus after the browser", { events: [["tool.finished", { name: "browser_read", output: `${PERSONAL_MARK}\npage` }]] });
  service.store.appendEvent(current, undefined, "turn.started", { prompt: "walrus in this very chat" });
  assert.equal(find("walrus"), NONE);
});

test("a chat that carried on from a private or deleted chat is left out too", async (t) => {
  const { service, chat, find } = await chats(t);
  const first = chat("narwhal plan", { route: "private" });
  chat("narwhal plan", { events: [["note", { kind: "resume", fromRunIds: [`run_${first}`] }]] });
  assert.equal(find("narwhal"), NONE);
  service.store.deleteSession(first);
  assert.equal(find("narwhal"), NONE);
});

test("a deleted chat is gone", async (t) => {
  const { service, chat, find } = await chats(t);
  const id = chat("ocelot facts");
  assert.match(find("ocelot"), /ocelot/);
  service.store.deleteSession(id);
  assert.equal(find("ocelot"), NONE);
});

test("the local model searches earlier chats, and the chat that looked stays on this computer", async (t) => {
  const env = await scriptedRun(t);
  const first = await env.run([{ text: "Prune the roses in February." }], { route: "auto", mode: "ask", text: "When do I prune?" });
  // The first chat ever has nothing to search.
  assert.ok(!offered(first.requests[0]).includes("chat_search"));
  const second = await env.run([look("roses"), { text: "February." }], { route: "auto", mode: "ask", text: "What did you say about roses?" });
  assert.ok(offered(second.requests[0]).includes("chat_search"));
  assert.deepEqual(offered(second.requests[1]), offered(second.requests[0]));
  assert.ok(second.answers[0].startsWith(PERSONAL_MARK), second.answers[0]);
  assert.match(second.answers[0], /Prune the roses/);
  assert.ok(isPersonalChat(env.service.store, second.sessionId));
  assert.equal(second.asked.length, 0);
});

test("finding nothing marks nothing", async (t) => {
  const env = await scriptedRun(t);
  await env.run([{ text: "Hello." }], { route: "auto", mode: "ask" });
  const second = await env.run([look("submarine"), { text: "No." }], { route: "auto", mode: "ask" });
  assert.equal(second.answers[0], NONE);
  assert.ok(!isPersonalChat(env.service.store, second.sessionId));
});

test("a plan run and a job nobody watches are not given the tool", async (t) => {
  const env = await scriptedRun(t);
  await env.run([{ text: "Prune the roses in February." }], { route: "auto", mode: "ask" });

  const plan = await env.run([{ text: "A plan." }], { route: "auto", mode: "plan" });
  assert.ok(!offered(plan.requests[0]).includes("chat_search"));

  env.script([look("roses"), { text: "Done." }]);
  const session = env.service.sessions.createSession(env.workspace.id);
  const job = env.service.runControl.startTurn(session.id, { text: "Look it up.", mode: "ask", route: "auto" }, { autonomous: true });
  await env.service.runControl.waitForRun(job.runId);
  const refused = env.service.store.listEvents(session.id).find((event) => event.type === "tool.finished");
  assert.equal(refused?.data.denied, true);
  assert.doesNotMatch(JSON.stringify(env.service.store.listEvents(session.id)), /February/);

});

test("an online model is not given the tool, and a chat that searched stays on this computer", async (t) => {
  const env = await scriptedRun(t);
  const online: Sent[] = [];
  const hosted = createFakeServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    online.push(JSON.parse(body) as Sent);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Online." }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  });
  await new Promise<void>((done) => hosted.listen(0, "127.0.0.1", () => done()));
  const previousKey = process.env.FAKE_ONLINE_KEY;
  process.env.FAKE_ONLINE_KEY = "test-key";
  t.after(() => {
    hosted.close();
    if (previousKey === undefined) delete process.env.FAKE_ONLINE_KEY;
    else process.env.FAKE_ONLINE_KEY = previousKey;
  });
  const url = `http://127.0.0.1:${(hosted.address() as { port: number }).port}`;
  env.service.config.updateModels({ ...env.service.config.config.models, providers: [{ id: "online", kind: "openai", baseUrl: url, model: "online-model", apiKeyEnv: "FAKE_ONLINE_KEY" }] as never });
  env.service.updatePrivacy({ checks: false });

  await env.run([{ text: "Prune the roses in February." }], { route: "auto", mode: "ask" });
  const searched = await env.run([look("roses"), { text: "February." }], { route: "auto", mode: "ask" });
  await env.run([{ text: "Still here." }], { route: "deep", mode: "ask", sessionId: searched.sessionId });
  assert.equal(online.length, 0, "the chat that searched stays on this computer");

  await env.run([{ text: "unused" }], { route: "deep", mode: "ask" });
  assert.equal(online.length, 1);
  assert.ok(!offered(online[0]).includes("chat_search"));
  assert.doesNotMatch(JSON.stringify(online), /February/);
});

test("a chat that has read mail may not search, so a mail cannot pull old chats into a draft", async (t) => {
  const env = await scriptedRun(t);
  await env.run([{ text: "Prune the roses in February." }], { route: "auto", mode: "ask" });
  const session = env.service.sessions.createSession(env.workspace.id).id;
  env.service.store.appendEvent(session, undefined, "tool.started", { name: "mail_read" });
  const after = await env.run([look("roses"), { text: "Done." }], { route: "auto", mode: "ask", sessionId: session });
  assert.match(after.answers[0], /mail or calendar/);
  assert.doesNotMatch(after.answers[0], /February/);
});
