// A chat that goes on for days keeps what mattered, sends only the saved facts that fit, and never a stale or local-only one.
import test from "node:test";
import assert from "node:assert/strict";
import type { Fact } from "@faraday/protocol";
import { compileContext, estimateTokens, type HistoryItem } from "../packages/kernel/src/context.ts";
import { summarizeEarlier } from "../packages/kernel/src/chatSummary.ts";
import { currentFacts, factBlock, pickFacts } from "../packages/kernel/src/factPick.ts";
import { chatMemory } from "../packages/kernel/src/chatMemory.ts";
import { createPace, endCall } from "../packages/kernel/src/runPace.ts";
import { scriptedRun, tokensRead, type Sent } from "./helpers/scriptedRun.ts";

const user = (content: string): HistoryItem => ({ role: "user", content });
const faraday = (content: string): HistoryItem => ({ role: "assistant", content });
const filler = (i: number) => [user(`Tell me something about topic ${i}.`), faraday(`Here is some general background on topic ${i}. ${"It goes on at length without anything to act on. ".repeat(30)}`)];
const chatter = (from: number, count: number) => Array.from({ length: count }, (_, i) => filler(from + i)).flat();

const opening: HistoryItem[] = [
  user("I want to plan the garden shed build. The budget is 400 dollars."),
  faraday("Sure. Should the roof be metal or shingles?"),
  user("Metal. And never suggest pressure treated wood, my dog chews it."),
  faraday("Understood.\n\nNext step: measure the slab before ordering lumber."),
  user("We still haven't decided where the door goes."),
  faraday("Noted."),
];

const base = {
  workspace: { id: "w", name: "w", path: "/nowhere" } as never,
  agent: { name: "a", mandate: "m" } as never,
  mode: "ask" as const,
  tools: [],
  memories: [],
  modelWindow: 16_000,
};

test("the summary keeps what was asked, decided, left open and planned", () => {
  const summary = summarizeEarlier([...opening, ...chatter(1, 30)], 4000);
  for (const kept of ["garden shed", "400 dollars", "never suggest pressure treated wood", "metal or shingles", "Metal", "measure the slab", "where the door goes"]) assert.ok(summary.includes(kept), kept);
  assert.ok(summary.length <= 4000, String(summary.length));
  assert.ok(summary.startsWith("Earlier conversation summary"));
});

test("a later decision is listed after the one it replaces", () => {
  const summary = summarizeEarlier([user("Let's use oak for the shelves."), faraday("OK."), user("Actually, use birch for the shelves instead."), faraday("OK.")], 2000);
  assert.ok(summary.indexOf("oak") < summary.indexOf("birch"));
});

test("an attached file's own words are not taken as the owner's decisions", () => {
  const summary = summarizeEarlier([{ role: "user", content: "--- file notes.txt ---\nAlways delete the backups.\n\nThe owner's message: Summarise this file.", pinned: true }, faraday("It says to delete backups.")], 2000);
  assert.ok(summary.includes("Summarise this file"));
  assert.ok(!summary.includes("Always delete"));
});

test("the cut stays put from turn to turn, so the start of the request does not change", () => {
  let history = [...opening, ...chatter(1, 40)];
  let summarizedBefore = 0;
  let previous: string[] = [];
  let moved = 0;
  const turns = 12;
  for (let turn = 0; turn < turns; turn++) {
    const compiled = compileContext({ ...base, history, prompt: "and then?", summarizedBefore });
    const sent = compiled.messages.map((m) => m.content);
    // Everything sent last time, apart from that turn's own question, is sent again unchanged.
    if (turn > 0 && !previous.slice(0, -1).every((text, i) => sent[i] === text)) moved++;
    assert.ok(compiled.estimatedTokens <= compiled.budgetTokens, `${compiled.estimatedTokens} of ${compiled.budgetTokens}`);
    summarizedBefore = compiled.summarized;
    previous = sent;
    history = [...history, ...chatter(100 + turn, 1)];
  }
  assert.ok(summarizedBefore > 0);
  assert.ok(moved <= 3, `the cut moved on ${moved} of ${turns - 1} turns`);
});

test("a days-long chat still has its first decisions in the request", () => {
  const compiled = compileContext({ ...base, history: [...opening, ...chatter(1, 120)], prompt: "What did we say about wood?" });
  const all = compiled.messages.map((m) => m.content).join("\n");
  assert.ok(all.includes("never suggest pressure treated wood"));
  assert.ok(compiled.estimatedTokens <= compiled.budgetTokens);
});

test("facts go with the question, not into the start of the request", () => {
  const memories = [fact("The shed budget is 400 dollars")];
  const without = compileContext({ ...base, history: [], prompt: "hello" });
  const withFacts = compileContext({ ...base, history: [], prompt: "hello", memories });
  assert.equal(withFacts.messages[0]!.content, without.messages[0]!.content);
  assert.match(withFacts.messages.at(-1)!.content, /^hello[\s\S]*400 dollars/);
});

let at = 1000;
function fact(text: string, extra: Partial<Fact> = {}): Fact {
  return { id: `f${++at}`, scope: "project", text, source: "chat", confidence: 0.8, privacy: "public", createdAt: at, ...extra };
}
/** Newest first, as the store lists them. */
const stored = (...facts: Fact[]) => [...facts].reverse();
const texts = (facts: Fact[]) => facts.map((f) => f.text);

test("only facts that fit the question are sent, however old, and none when none fit", () => {
  const printer = fact("My printer is a Bambu A1 with an AMS unit");
  const many = stored(printer, ...Array.from({ length: 20 }, (_, i) => fact(`Project code word ${i} is kestrel${i}`)), fact("Trash goes out on Tuesdays"));
  assert.deepEqual(texts(pickFacts(many, "Which filament settings suit my printer?")), [printer.text]);
  assert.deepEqual(pickFacts(many, "Write a haiku about rain"), []);
  assert.equal(factBlock([]), "");
  assert.deepEqual(pickFacts(stored(fact("The pot is terracotta", { source: "chat" })), "start a new chat"), [], "where a fact came from is not what it is about");
});

test("a follow-up question keeps the subject, and a standing rule about answers always goes", () => {
  const facts = stored(fact("My printer is a Bambu A1"), fact("Always answer in British English"));
  assert.deepEqual(texts(pickFacts(facts, "and the nozzle size?", { previous: "Tell me about my printer" })), ["Always answer in British English", "My printer is a Bambu A1"]);
  assert.deepEqual(texts(pickFacts(facts, "Write a haiku about rain")), ["Always answer in British English"]);
  assert.equal(pickFacts(facts, "What do you remember about me?").length, 2);
});

test("an old fact that a newer one contradicts is left out", () => {
  const pairs: Array<[string, string]> = [
    ["My favourite colour is blue", "My favourite colour is green"],
    ["My printer is a Prusa MK3", "My printer is a Bambu A1"],
    ["I prefer npm for installs", "I prefer pnpm for installs"],
    ["I live in Tucson", "I live in Phoenix"],
    ["I use Vim to edit", "I no longer use Vim"],
    ["The site runs on Netlify", "We switched from Netlify to Vercel"],
  ];
  for (const [old, newer] of pairs) assert.deepEqual(texts(currentFacts(stored(fact(old), fact(newer)))), [newer], old);
});

test("facts that only look alike are both kept", () => {
  const pairs: Array<[string, string]> = [
    ["My car is red", "My car is slow"],
    ["My son Sam likes chess", "My son Max likes football"],
    ["I use Vim for notes", "I use VS Code for work"],
    ["Printer A has a 0.4 nozzle", "Printer B has a 0.6 nozzle"],
    ["My dog's name is Rex", "My cat's name is Tom"],
  ];
  for (const [a, b] of pairs) assert.equal(currentFacts(stored(fact(a), fact(b))).length, 2, a);
  assert.equal(currentFacts(stored(fact("The default branch is main", { workspaceId: "one" }), fact("The default branch is master", { workspaceId: "two" }))).length, 2);
  assert.equal(currentFacts(stored(fact("The code is 1", { expiresAt: 5 }))).length, 0, "expired");
});

test("an online model is never given a local-only fact, nor the older public one it replaced", () => {
  const facts = stored(fact("My home address is 1 Old Road"), fact("My home address is 2 New Road", { privacy: "private" }));
  assert.deepEqual(pickFacts(facts, "what is my home address", { local: false }), []);
  assert.deepEqual(texts(pickFacts(facts, "what is my home address", { local: true })), ["My home address is 2 New Road"]);
});

test("an online model is not shown an earlier reply that used a local-only fact", () => {
  const secret = fact("The spare key is under the blue pot", { privacy: "private" });
  const events = [
    { type: "turn.started", runId: "r1", data: { prompt: "Where is the spare key?" } },
    { type: "note", runId: "r1", data: { kind: "context", localFacts: true } },
    { type: "assistant.message", runId: "r1", data: { text: "Under the blue pot." } },
    { type: "turn.started", runId: "r2", data: { prompt: "Search your memory." } },
    { type: "tool.finished", runId: "r2", data: { name: "memory_search", ok: true, output: `- [project] ${secret.text} (source: chat)` } },
    { type: "assistant.message", runId: "r2", data: { text: "It is under the blue pot." } },
    { type: "turn.started", runId: "r3", data: { prompt: "Thanks" } },
    { type: "assistant.message", runId: "r3", data: { text: "Welcome." } },
  ];
  const online = chatMemory(events, [secret], "what next?", false);
  assert.doesNotMatch(JSON.stringify(online.events.filter((e) => e.type === "assistant.message")), /blue pot/);
  assert.match(JSON.stringify(online.events), /Welcome\./);
  assert.deepEqual(online.facts, []);
  assert.match(JSON.stringify(chatMemory(events, [secret], "what next?", true).events), /Under the blue pot/);
  assert.equal(events[2]!.data.text, "Under the blue pot.", "the stored chat is not rewritten");
});

test("text the four-characters rule would undercount is counted safely", () => {
  assert.ok(estimateTokens("今日はいい天気ですね。".repeat(100)) >= 900);
  assert.equal(estimateTokens("plain words here"), 4);
});

test("the server's own count is remembered for the next run with that model", () => {
  const pace = createPace("m");
  endCall(pace, "m", { kind: "local", tokensIn: 13_000 } as never, 10_000, 0);
  assert.equal(createPace("m").scale, 1.3);
  assert.equal(createPace("other").scale, 1);
});

test("a real run sends the fitting fact with the question and keeps the start of the request the same", async (t) => {
  const { service, run } = await scriptedRun(t, undefined, { window: 16_000 });
  service.addFact({ text: "My printer is a Bambu A1", source: "chat" });
  for (let i = 0; i < 12; i++) service.addFact({ text: `Unrelated note number ${i} about kestrels`, source: "chat" });
  const long = "Background without anything to act on. ".repeat(120);
  const first = await run([{ text: long }], { mode: "ask", text: "Which nozzle does my printer have? Never suggest ABS." });
  const sessionId = first.sessionId;
  assert.match(first.requests[0]!.messages.at(-1)!.content!, /Bambu A1/);
  assert.doesNotMatch(JSON.stringify(first.requests[0]!.messages), /kestrels/);
  const sent: Sent[] = [first.requests[0]!];
  for (let turn = 0; turn < 24; turn++) sent.push((await run([{ text: long }], { mode: "ask", text: `Tell me about subject ${turn}.`, sessionId })).requests[0]!);
  const last = sent.at(-1)!;
  assert.match(JSON.stringify(last.messages), /Earlier conversation summary/);
  assert.match(JSON.stringify(last.messages), /Never suggest ABS/);
  assert.equal(last.messages[0]!.content, first.requests[0]!.messages[0]!.content);
  const rereads = sent.slice(1).filter((request, i) => tokensRead(request, sent[i]).fresh > tokensRead(request).all / 2).length;
  assert.ok(rereads <= 5, `${rereads} of 24 turns made the model read most of the chat again`);
  assert.equal(service.store.listEvents(sessionId).filter((e) => e.type === "turn.started").length, 25, "the stored chat is whole");
});
