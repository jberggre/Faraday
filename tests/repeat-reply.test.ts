import test from "node:test";
import assert from "node:assert/strict";
import { scriptedRun } from "./helpers/scriptedRun.ts";

const REPORT = `## What was done\n\n${"Looked through the made-up garden notes and listed the plants. ".repeat(8)}`;
const NOTE = /started repeating/;

test("a reply that copies an earlier one is asked for again, with the earlier chat as reference", async (t) => {
  const { run } = await scriptedRun(t);
  const first = await run([{ text: REPORT }], { mode: "plan" });
  const { result, requests, events } = await run([{ text: REPORT }, { text: "Which plants should I water?" }], { mode: "plan", text: "Now water them.", sessionId: first.sessionId });
  assert.equal(result.status, "done");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1]!.messages.map((m) => m.role), ["system", "user"]);
  assert.match(requests[1]!.messages[1]!.content!, /You replied: ## What was done.*Now water them\./s);
  assert.equal(events.filter((e) => e.type === "assistant.message").at(-1)!.data.text, "Which plants should I water?");
  assert.ok(events.some((e) => e.type === "note" && NOTE.test(String(e.data.text))));

  // Asked twice and still the same: that is the answer. The repeated report is quoted once.
  const third = await run([{ text: REPORT }], { mode: "plan", text: "Say that again.", sessionId: first.sessionId });
  assert.equal(third.result.status, "done");
  assert.equal(third.requests.length, 2);
  assert.equal(third.requests[1]!.messages[1]!.content!.split("You replied: ## What was done").length, 2);
});

test("a short reply or a new one is not asked for again", async (t) => {
  const { run } = await scriptedRun(t);
  const first = await run([{ text: "Done." }], { mode: "ask" });
  const short = await run([{ text: "Done." }], { mode: "ask", sessionId: first.sessionId });
  assert.equal(short.requests.length, 1);
  const long = await run([{ text: REPORT }], { mode: "ask", sessionId: first.sessionId });
  assert.equal(long.requests.length, 1);
});
