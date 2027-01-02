// Faults in the Today page's suggestion cards that the owner hit in real use. No model or network is used.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FaradayService } from "../packages/kernel/src/index.ts";
import { readsLikeJob, TEST_COPY_MARK } from "../packages/protocol/src/index.ts";
import { closeSuggestions, routeSuggestions, startSuggestions, suggestionTick, type SuggestionOptions } from "../apps/daemon/src/suggestionRoutes.ts";
import { findDocuments, fileKey, type DocumentRules } from "../packages/kernel/src/suggestions/documents.ts";
import { SuggestionStore } from "../packages/kernel/src/suggestions/suggestionStore.ts";
import type { Suggestion } from "../packages/kernel/src/suggestions/types.ts";
import { PERSONAL_MARK } from "../packages/kernel/src/reach.ts";
import { cardList, jobWords, saveLabel } from "../apps/web/src/suggestionCardModel.ts";
import { makeService, tempDir } from "./helpers.ts";

const NOON = new Date(2026, 11, 22, 12, 0, 0);
const rules: DocumentRules = { verdict: () => "ok", hideSecrets: (t) => t };
const FILE = "From Dana: can you tell me the price of the blue planter? I need 3 of them.";

function folder(t: test.TestContext): string {
  const tmp = tempDir("faraday-fix-");
  t.after(tmp.cleanup);
  return tmp.dir;
}
function put(dir: string, name: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), body);
  return join(dir, name);
}
function card(over: Partial<Suggestion> = {}): Suggestion {
  return {
    id: "c1", topic: "t1", area: "Site", title: "Fill the new year page", why: "The page is empty.", offer: "Which prints should it hold?", maker: "design", project: null,
    factKeys: ["history:none"], facts: ["The new year page is empty and hidden."], score: 4, autoDraft: false, status: "proposed", note: "", draftDir: null, sessionId: null,
    createdAt: NOON.getTime(), snoozedUntil: null, updatedAt: NOON.getTime(), ...over,
  };
}

type Call = (method: string, path: string, body?: Record<string, unknown>) => Promise<{ status: number; body: Record<string, any> }>;
async function app(t: test.TestContext, options: SuggestionOptions = {}): Promise<{ service: FaradayService; store: SuggestionStore; call: Call; work: string }> {
  const { service, cleanup } = await makeService();
  const store = new SuggestionStore(join(service.dataDir, "suggestions.db"));
  const work = folder(t);
  startSuggestions(service, { now: () => NOON, timerMs: 1_000_000_000, exec: async () => "", roots: [], rules, outDir: join(service.dataDir, "out"), chat: async () => "[]", ...options });
  t.after(async () => {
    for (const run of service.store.listRuns(50)) service.runControl.cancelRun(run.id);
    await new Promise((done) => setTimeout(done, 50));
    store.close();
    closeSuggestions(service);
    await cleanup();
  });
  const call: Call = async (method, path, body = {}) => {
    const out = await routeSuggestions(service, method, ["api", "suggestions", ...path.split("/").filter(Boolean)], body);
    assert.ok(out);
    return out as { status: number; body: Record<string, any> };
  };
  return { service, store, call, work };
}
const settle = async (store: SuggestionStore, id: string): Promise<Suggestion> => {
  for (let i = 0; i < 400 && store.get(id)!.status === "drafting"; i += 1) await new Promise((done) => setTimeout(done, 5));
  return store.get(id)!;
};

test("the file scan skips Faraday's own test copies, and no other folder", async (t) => {
  const home = folder(t);
  put(join(home, "faraday-next2-test"), "a.txt", "one");
  put(join(home, "copy", "inner"), "b.txt", "two");
  put(join(home, "copy"), TEST_COPY_MARK, "");
  put(join(home, "work", "faraday-x-test"), "c.txt", "three");
  put(join(home, "faraday-notes"), "d.txt", "four");
  put(join(home, "my-test"), "e.txt", "five!");
  const found = await findDocuments({ roots: [home], skip: [], rules, home });
  assert.deepEqual(found.map((f) => f.path.slice(home.length + 1)).sort(), ["faraday-notes/d.txt", "my-test/e.txt", "work/faraday-x-test/c.txt"]);
});

test("a file already noted in a test copy is forgotten, and its card goes", async (t) => {
  const home = folder(t);
  const path = put(join(home, "faraday-next2-test"), "mail.txt", FILE);
  const { store, call, service } = await app(t, { roots: [home], home });
  await call("POST", "sources", { id: "documents", on: true });
  store.files.save({ path, mtime: NOON.getTime(), size: FILE.length, open: "Dana asks for a price.", readAt: NOON.getTime(), kind: "reply", due: "" });
  store.setMeta("open_test", "3");
  store.add(card({ id: "old", topic: `message:reply:${fileKey(path)}`, maker: "message", factKeys: [fileKey(path)] }));
  assert.deepEqual((await call("GET", "")).body.suggestions, []);
  service.sessions.addWorkspace({ path: folder(t), name: "p" });
  await suggestionTick(service);
  assert.deepEqual(store.files.list(), []);
  assert.equal(store.get("old")?.status, "expired");
});

test("text that reads like a job is told apart from a reply", () => {
  for (const job of ["Research the most popular new year prints and make our own", "please build a price list", "Can you find me the best filament?", "Add a page.\nBuild a button."]) assert.equal(readsLikeJob(job), true, job);
  for (const reply of ["yes, one table please", "Tell them I can do Tuesday", "I will check the price", "No thanks, maybe next month"]) assert.equal(readsLikeJob(reply), false, reply);
});

async function replyCard(t: test.TestContext, reply: string) {
  const home = folder(t);
  const path = put(home, "mail.txt", FILE);
  const made = await app(t, { chat: async (m) => (m.some((x) => x.content.includes("short message")) ? reply : "[]") });
  await made.call("POST", "sources", { id: "documents", on: true });
  made.service.sessions.addWorkspace({ path: made.work, name: "p" });
  made.store.add(card({ id: "r", topic: `message:reply:${fileKey(path)}`, maker: "message", factKeys: [fileKey(path)], title: "Write the reply for mail.txt", why: "Dana asks for a price.", offer: "Say what you want to answer." }));
  return { ...made, path };
}

test("a reply that reads like a job is asked about, never guessed", async (t) => {
  const { call, store } = await replyCard(t, "Hi Dana,\n\nI will make a price list and send it to you.\n\nThanks");
  const asked = await call("POST", "r/accept", { text: "make a price list" });
  assert.equal(asked.status, 409);
  assert.equal(asked.body.ask, "which");
  assert.equal(store.get("r")?.status, "proposed");
  assert.equal((await call("POST", "r/accept", { text: "make a price list", as: "reply" })).status, 202);
  await settle(store, "r");
});

test("only the file may support the claim that a message was checked against it", async (t) => {
  const { call, store } = await replyCard(t, "Hi Dana,\n\nThe blue planter is 9 dollars each for the 3 you need.\n\nThanks");
  await call("POST", "r/accept", { text: "9 dollars each", as: "reply" });
  const done = await settle(store, "r");
  assert.equal(done.status, "ready", done.note);
  assert.doesNotMatch(done.note, /Checked against your file/);
  assert.match(done.note, /your answer/);
  const readme = readFileSync(join(done.draftDir!, "README.md"), "utf8");
  assert.doesNotMatch(readme, /found in mail\.txt/);
  assert.match(readme, /9/);
});

test("a message that rests on the file alone still says it was checked", async (t) => {
  const { call, store } = await replyCard(t, "Hi Dana,\n\nThanks for asking about the blue planter. I will look into the 3 you need.\n\nThanks");
  await call("POST", "r/accept", { text: "I will look into it", as: "reply" });
  const done = await settle(store, "r");
  assert.match(done.note, /Checked against your file/, done.note);
});

test("answering a card's question starts a normal job with the card and the answer", async (t) => {
  const { call, store, service, work } = await app(t);
  service.sessions.addWorkspace({ path: work, name: "site" });
  store.add(card({ project: work }));
  const shown = (await call("GET", "")).body.suggestions[0];
  assert.equal(shown.asks, true);
  assert.equal((await call("POST", "c1/job", { text: " " })).status, 400);
  const started = await call("POST", "c1/job", { text: "Research popular new year prints and make our own" });
  assert.equal(started.status, 202);
  const run = service.store.listRuns(10)[0];
  assert.equal(started.body.sessionId, run.sessionId);
  assert.equal(run.mode, "build");
  assert.equal(run.route, service.config.config.harness.defaultRoute);
  assert.notEqual(run.access, "full");
  assert.match(run.prompt, /Research popular new year prints/);
  assert.match(run.prompt, /The new year page is empty and hidden/);
  assert.match(run.prompt, /Which prints should it hold\?/);
  const used = (await call("GET", "")).body.used[0];
  assert.equal(used.job.sessionId, run.sessionId);
  assert.equal((await call("POST", "c1/job", { text: "again" })).status, 409);
});

test("a job from a card made from the owner's files stays on this computer", async (t) => {
  const { call, service, path } = await replyCard(t, "x");
  assert.equal((await call("POST", "r/job", { text: "make a price list" })).status, 202);
  const run = service.store.listRuns(10)[0];
  assert.equal(run.route, "private");
  assert.ok(run.prompt.startsWith(PERSONAL_MARK));
  assert.ok(run.prompt.includes(path));
});

test("a used card stays in its place until dismissed, and an undo brings it back", async (t) => {
  const { call, store, service } = await app(t, { chat: async () => "=== FILE: README.md ===\nRead me.\n" });
  service.sessions.addWorkspace({ path: folder(t), name: "p" });
  store.add(card({ id: "a", topic: "a", offer: "o", maker: "files", score: 3 }));
  store.add(card({ id: "b", topic: "b", offer: "o", maker: "files", score: 5, createdAt: NOON.getTime() + 1 }));
  const order = async () => (await call("GET", "")).body.order;
  const before = await order();
  await call("POST", "a/accept");
  await settle(store, "a");
  assert.deepEqual(await order(), before, "a finished draft does not move");
  await call("POST", "a/use");
  assert.deepEqual(await order(), before);
  assert.match((await call("GET", "")).body.used[0].note, /Copied to/);
  await call("POST", "a/close");
  assert.deepEqual(await order(), ["b"]);
  assert.equal((await call("GET", "")).body.earlier[0].id, "a");
  assert.equal((await call("POST", "a/undo")).status, 200);
  assert.equal(store.get("a")?.status, "ready");
  assert.deepEqual(await order(), before);
  await call("POST", "a/discard");
  assert.equal((await call("GET", "")).body.used[0].status, "discarded");
  await call("POST", "a/undo");
  assert.equal(store.get("a")?.status, "ready");
  assert.equal(existsSync(store.get("a")!.draftDir!), true, "the draft comes back with it");
});

test("cards marked used or dismissed before this change can be brought back", async (t) => {
  const { call, store } = await app(t);
  store.add(card({ id: "u", topic: "u", status: "used", note: "Copied to /somewhere.", updatedAt: NOON.getTime() - 30 * 86_400_000 }));
  store.add(card({ id: "d", topic: "d", status: "never" }));
  const body = (await call("GET", "")).body;
  assert.deepEqual(body.earlier.map((c: { id: string }) => c.id), ["u"]);
  assert.deepEqual(body.used.map((c: { id: string }) => c.id), ["d"]);
  for (const id of ["u", "d"]) assert.equal((await call("POST", `${id}/undo`)).status, 200);
  assert.deepEqual(["u", "d"].map((id) => store.get(id)?.status), ["proposed", "proposed"]);
});

test("the card model keeps places, and buttons say what they do", () => {
  const merged = cardList({ order: ["a", "b"], suggestions: [{ id: "b" }], used: [{ id: "a" }] });
  assert.deepEqual(merged.map((c) => [c.id, c.answered]), [["a", true], ["b", false]]);
  assert.equal(saveLabel("files"), "Save a copy");
  assert.equal(saveLabel("message"), "Save a copy");
  assert.equal(saveLabel("tidy"), "Move the files");
  assert.equal(saveLabel("reminder"), "Set the reminder");
  assert.equal(jobWords("acting"), "Running");
  assert.equal(jobWords("awaiting_approval"), "Waiting for your approval");
  assert.equal(jobWords("done"), "Finished");
});
