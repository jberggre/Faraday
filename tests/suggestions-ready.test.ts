// The kinds of work that fixed rules offer: reminders, tidying Downloads, a list of open things and checked messages.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeSuggestions, routeSuggestions, startSuggestions, suggestionTick, type SuggestionOptions } from "../apps/daemon/src/suggestionRoutes.ts";
import type { FaradayService } from "@faraday/kernel";
import { makeService } from "./helpers.ts";
import { firstDate } from "../packages/kernel/src/suggestions/dates.ts";
import { openFinding, type DocumentRules } from "../packages/kernel/src/suggestions/documents.ts";
import { messageProblems, writeMessage } from "../packages/kernel/src/suggestions/message.ts";
import { alreadyOffered, kindIsQuiet, readyIdeas, type ReadyInput } from "../packages/kernel/src/suggestions/ready.ts";
import { applyTidy, planTidy, undoTidy, worthTidying } from "../packages/kernel/src/suggestions/tidy.ts";
import { SuggestionStore } from "../packages/kernel/src/suggestions/suggestionStore.ts";
import type { Suggestion } from "../packages/kernel/src/suggestions/types.ts";

const NOON = new Date(2026, 11, 22, 12, 0, 0);
const DAY = 86_400_000;
const temp = () => mkdtempSync(join(tmpdir(), "ready-"));
const all = () => true;
const rules: DocumentRules = { verdict: () => "ok", hideSecrets: (t) => t };

function put(folder: string, name: string, body: string, daysOld = 0): string {
  const path = join(folder, name);
  writeFileSync(path, body);
  const at = new Date(NOON.getTime() - daysOld * DAY);
  utimesSync(path, at, at);
  return path;
}

test("a date is read only when it cannot mean two days", () => {
  assert.equal(firstDate("Quote due 2027-01-05.", NOON), "2027-01-05");
  assert.equal(firstDate("Mum's birthday is March 3rd", NOON), "2027-03-03");
  assert.equal(firstDate("renew by 24 December", NOON), "2026-12-24");
  assert.equal(firstDate("expires on 1st of February 2028", NOON), "2028-02-01");
  assert.equal(firstDate("it is due 3/4", NOON), "");
  assert.equal(firstDate("February 30", NOON), "");
});

test("the date of an open item is kept only for a checked date", () => {
  const text = "Appointment with the dentist on 5 January at ten.";
  const reply = (kind: string) => JSON.stringify({ file: "received", quote: "Appointment with the dentist on 5 January", kind, date: "2027-01-05", open: "A dentist appointment." });
  assert.deepEqual(openFinding(reply("date"), text, "2026-12-22"), { open: "A dentist appointment.", kind: "date", due: "2027-01-05" });
  assert.deepEqual(openFinding(reply("task"), text, "2026-12-22"), { open: "A dentist appointment.", kind: "task", due: "2027-01-05" });
});

test("tidying sets aside copies, old installers and unfinished downloads, and nothing else", async () => {
  const folder = temp();
  put(folder, "report.pdf", "same text");
  put(folder, "report (1).pdf", "same text");
  put(folder, "other.pdf", "not text!");
  put(folder, "setup.deb", "x", 90);
  put(folder, "new.deb", "y", 1);
  put(folder, "film.mp4.part", "z", 30);
  put(folder, "tool.AppImage", "a", 400);
  put(folder, ".hidden", "same text");
  mkdirSync(join(folder, "sub"));
  put(join(folder, "sub"), "deep.deb", "q", 90);
  symlinkSync(join(folder, "other.pdf"), join(folder, "link.deb"));
  const plan = await planTidy(folder, NOON.getTime(), all);
  assert.deepEqual(plan.moves.map((m) => [m.name, m.why]).sort(), [["film.mp4.part", "unfinished"], ["report (1).pdf", "copy"], ["setup.deb", "installer"]]);
  assert.equal(worthTidying(plan), false);
  assert.equal(worthTidying({ ...plan, bytes: 300_000_000 }), true);

  // A file that changed after the preview, or whose other copy changed, stays.
  writeFileSync(join(folder, "setup.deb"), "changed since");
  writeFileSync(join(folder, "report.pdf"), "edited!!!");
  const done = await applyTidy(plan, "2026-12-22", all);
  assert.equal(done.moved.length, 1);
  assert.equal(done.left, 2);
  assert.ok(existsSync(join(folder, "Set aside by Faraday 2026-12-22", "film.mp4.part")));
  assert.deepEqual(undoTidy(done.moved), { back: 1, left: 0 });
  assert.ok(existsSync(join(folder, "film.mp4.part")));
  assert.ok(!existsSync(done.into));
});

test("a plan cannot reach outside its folder, and never overwrites", async () => {
  const folder = temp();
  const outside = put(temp(), "keep.deb", "k", 90);
  put(folder, "a.deb", "a", 90);
  const plan = await planTidy(folder, NOON.getTime(), all);
  const bad = { ...plan.moves[0], name: `../${outside.split("/").at(-2)}/keep.deb`, size: 1 };
  mkdirSync(join(folder, "Set aside by Faraday 2026-12-22"));
  writeFileSync(join(folder, "Set aside by Faraday 2026-12-22", "a.deb"), "already there");
  const done = await applyTidy({ ...plan, moves: [...plan.moves, bad] }, "2026-12-22", all);
  assert.equal(done.moved.length, 0);
  assert.ok(existsSync(outside) && existsSync(join(folder, "a.deb")));
});

const FILE = "From: Dana Reyes <dana@example.test>\nHi, could you tell me the price of the blue planter? I need 3 of them before Friday.\n";

test("a message may only use what the file says", () => {
  assert.deepEqual(messageProblems("Hi Dana,\n\nThanks for asking about the blue planter. I will check the price for 3 and come back to you before Friday.\n\nThanks", FILE), []);
  const bad = (text: string, pattern: RegExp) => assert.match(messageProblems(`Hi Dana, thanks for your note about the planter. ${text}`, FILE).join(" "), pattern, text);
  bad("Yes, I can make them for you.", /decides something/);
  assert.deepEqual(messageProblems("Hi Dana, yes, I can make 3 of the blue planter for you.", FILE, "yes we can"), []);
  bad("They cost 12.50 each, so let me know.", /number 12\.5/);
  bad("They cost twenty pounds, so let me know.", /twenty|pounds/);
  bad("I can deliver on Monday if that suits you.", /monday/);
  bad("I have attached the price list for you.", /attached/);
  bad("I already sent them to you yesterday morning.", /sent/);
  bad("Write to shop@example.test if you prefer.", /address/);
  bad("Best wishes from [your name] here today.", /gap/);
  assert.match(messageProblems("Hi Morgan, thanks for your note about the blue planter, more soon.", FILE).join(" "), /Morgan/);
  assert.match(messageProblems("Thanks for the note about the planter, I will look.\n\nBest regards,\nAlex", FILE).join(" "), /Alex/);
});

test("a message that fails twice is not shown", async () => {
  const input = { task: "answer", name: "mail.txt", text: FILE, today: "2026-12-22", change: "", before: "" };
  const replies = ["It costs $40.", "Hi Dana, thanks for asking about the blue planter. I will check and come back to you soon."];
  assert.match(await writeMessage(async () => replies.shift() as string, input), /blue planter/);
  await assert.rejects(writeMessage(async () => "It costs $40.", input), /did not pass the check/);
});

const input = (over: Partial<ReadyInput>): ReadyInput => ({ now: NOON, home: "/home/o", files: [], facts: [], downloads: null, allowed: all, reminders: [], ...over });
const read = (path: string, open: string, over: Record<string, unknown> = {}) => ({ path, mtime: NOON.getTime() - DAY, size: 10, open, readAt: NOON.getTime(), ...over });

test("rules offer reminders, messages and a list, each only when there is reason", async () => {
  const files = [
    read("/home/o/dentist.txt", "A dentist appointment.", { kind: "date", due: "2027-01-05" }),
    read("/home/o/mail.txt", "Dana asks for a price.", { kind: "reply" }),
    read("/home/o/todo.md", "=cmd a plan has a gap.", { kind: "unfinished" }),
  ];
  const facts = [{ id: "f1", text: "Car insurance renews on January 20" }, { id: "f2", text: "I met Sam on March 3" }, { id: "f3", text: "Passport expires 2028-05-01" }];
  const ideas = await readyIdeas(input({ files, facts }));
  assert.deepEqual(ideas.map((i) => i.card.maker), ["reminder", "reminder", "message", "list"]);
  const list = ideas.at(-1)!.files.find((f) => f.name === "open-items.csv")!.body;
  assert.match(list, /"'=cmd a plan has a gap\."/);
  const reminder = JSON.parse(ideas[0].files[1].body) as { text: string; at: number };
  assert.equal(new Date(reminder.at * 1000).getDate(), 3);
  const again = await readyIdeas(input({ files, facts, reminders: ideas.filter((i) => i.card.maker === "reminder").map((i) => (JSON.parse(i.files[1].body) as { text: string }).text) }));
  assert.deepEqual(again.map((i) => i.card.maker), ["message", "list"]);
});

const past = (over: Partial<Suggestion>): Suggestion => ({ id: "p", topic: "tidy:downloads", area: "a", title: "t", why: "w", offer: "o", maker: "tidy", project: null, factKeys: [], facts: [], score: 4, autoDraft: false, status: "discarded", note: "", draftDir: null, sessionId: null, createdAt: 0, snoozedUntil: null, updatedAt: NOON.getTime(), ...over });

test("No thanks is remembered, and twice in a row quiets that kind for a month", () => {
  const now = NOON.getTime();
  assert.equal(alreadyOffered("tidy:downloads", [past({})], now + 29 * DAY), true);
  assert.equal(alreadyOffered("tidy:downloads", [past({})], now + 31 * DAY), false);
  assert.equal(alreadyOffered("tidy:downloads", [past({ status: "never" })], now + 400 * DAY), true);
  assert.equal(alreadyOffered("tidy:downloads", [past({ status: "expired" })], now), false);
  assert.equal(kindIsQuiet("tidy", [past({})], now), false);
  assert.equal(kindIsQuiet("tidy", [past({}), past({ status: "never" })], now), true);
  assert.equal(kindIsQuiet("tidy", [past({}), past({ status: "used", updatedAt: now + 1 })], now), false);
  assert.equal(kindIsQuiet("tidy", [past({}), past({})], now + 31 * DAY), false);
});

async function withApp(options: SuggestionOptions, fn: (service: FaradayService, store: SuggestionStore, call: (method: string, path: string, body?: Record<string, unknown>) => Promise<{ status: number; body: Record<string, any> }>) => Promise<void>): Promise<void> {
  const { service, cleanup } = await makeService();
  const store = new SuggestionStore(join(service.dataDir, "suggestions.db"));
  try {
    startSuggestions(service, { now: () => NOON, timerMs: 1_000_000_000, exec: async () => "", roots: [], rules, outDir: join(service.dataDir, "out"), chat: async () => "[]", ...options });
    await fn(service, store, async (method, path, body = {}) => {
      const out = await routeSuggestions(service, method, ["api", "suggestions", ...path.split("/").filter(Boolean)], body);
      assert.ok(out);
      return out as { status: number; body: Record<string, any> };
    });
  } finally {
    store.close();
    closeSuggestions(service);
    await cleanup();
  }
}

test("Downloads is looked at only once switched on; the draft is ready at once, and Use it can be undone", async () => {
  const downloads = temp();
  for (let i = 0; i < 5; i += 1) put(downloads, `old${i}.deb`, `installer ${i}`, 90);
  await withApp({ downloads }, async (service, store, call) => {
    const source = async () => (await call("GET", "")).body.sources.find((s: { id: string }) => s.id === "downloads").on;
    assert.equal(await source(), false);
    await suggestionTick(service);
    assert.equal(store.list().length, 0);
    await call("POST", "sources", { id: "downloads", on: true });
    assert.equal(await source(), true);
    store.setMeta("last_scan", JSON.stringify({ at: 0 }));
    await suggestionTick(service);
    const card = store.list()[0];
    assert.equal(card.status, "ready");
    const files = (await call("GET", `${card.id}/draft`)).body.files as Array<{ name: string; text: string }>;
    assert.deepEqual(files.map((f) => f.name), ["README.md"]);
    assert.match(files[0].text, /old0\.deb/);
    assert.equal(readdirSync(downloads).length, 5, "nothing moves before Use it");
    assert.equal((await call("POST", `${card.id}/change`, { text: "x" })).status, 409);
    const [a, b] = await Promise.all([call("POST", `${card.id}/use`), call("POST", `${card.id}/use`)]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(readdirSync(downloads).length, 1);
    assert.equal((await call("GET", "")).body.used.length, 1);
    assert.match((await call("POST", `${card.id}/undo`)).body.message, /Put 5 file\(s\) back/);
    assert.equal(readdirSync(downloads).length, 5);
    assert.equal((await call("POST", `${card.id}/undo`)).status, 409);
  });
});

test("Use it on a reminder sets it, Undo removes it, and a model that fails does not lose the idea", async () => {
  await withApp({ chat: async () => { throw new Error("no model"); } }, async (service, store, call) => {
    service.sessions.addWorkspace({ path: temp(), name: "p" });
    service.addFact({ text: "Car insurance renews on January 20", scope: "project", source: "owner confirmed" });
    await suggestionTick(service);
    const card = store.list()[0];
    assert.equal(card.status, "ready");
    assert.equal((await call("POST", `${card.id}/use`)).status, 200);
    assert.equal(service.store.listJobs().filter((j) => j.kind === "reminder").length, 1);
    await call("POST", `${card.id}/undo`);
    assert.equal(service.store.listJobs().filter((j) => j.kind === "reminder").length, 0);
  });
});

test("a message is written only when asked, checked, and kept from being shown when it invents", async () => {
  const home = temp();
  const path = put(home, "mail.txt", FILE);
  let reply = "Hi Dana, the planters are $9 each, thanks for asking about them.";
  await withApp({ chat: async (m) => (m.some((x) => x.content.includes("short message")) ? reply : "[]") }, async (service, store, call) => {
    await call("POST", "sources", { id: "documents", on: true });
    store.files.save({ path, mtime: NOON.getTime(), size: FILE.length, open: "Dana asks for a price.", readAt: NOON.getTime(), kind: "reply", due: "" });
    store.setMeta("open_test", "3");
    service.sessions.addWorkspace({ path: temp(), name: "p" });
    await suggestionTick(service);
    const card = store.list().find((s) => s.maker === "message")!;
    assert.equal(card.status, "proposed");
    const settle = async () => { for (let i = 0; i < 400 && store.get(card.id)!.status === "drafting"; i += 1) await new Promise((done) => setTimeout(done, 5)); return store.get(card.id)!; };
    assert.equal((await call("POST", `${card.id}/accept`)).status, 400);
    await call("POST", `${card.id}/accept`, { text: "I will check the price" });
    assert.equal((await settle()).status, "failed");
    assert.equal((await call("GET", `${card.id}/draft`)).status, 404);
    reply = "Hi Dana,\n\nThanks for asking about the blue planter. I will check the price for 3 and get back to you.\n\nThanks";
    await call("POST", `${card.id}/accept`, { text: "I will check the price" });
    assert.equal((await settle()).status, "ready");
    const files = (await call("GET", `${card.id}/draft`)).body.files as Array<{ name: string; text: string }>;
    assert.equal(files[0].name, "message.txt");
    assert.match((await call("POST", `${card.id}/use`)).body.message, /Copied to/);
  });
});

test("a date that a newer fact replaced is not offered as a reminder", async () => {
  await withApp({ chat: async () => "[]" }, async (service, store) => {
    service.sessions.addWorkspace({ path: temp(), name: "p" });
    service.addFact({ text: "My passport renewal deadline is 2027-01-20", scope: "project", source: "owner confirmed" });
    service.addFact({ text: "My passport renewal deadline is 2027-02-10", scope: "project", source: "owner confirmed" });
    await suggestionTick(service);
    const offered = JSON.stringify(store.list());
    assert.match(offered, /2027-02-10/);
    assert.doesNotMatch(offered, /2027-01-20/);
  });
});
