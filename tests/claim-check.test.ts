import test from "node:test";
import assert from "node:assert/strict";
import { claimCorrection, type ClaimEvent } from "../packages/kernel/src/claimCheck.ts";
import { scriptedRun } from "./helpers/scriptedRun.ts";

const call = (name: string, args: unknown, output: string, denied = false): ClaimEvent[] => [
  { type: "tool.requested", data: { toolCallId: name + output, name, arguments: args } },
  { type: "tool.finished", data: { toolCallId: name + output, name, output, denied } },
];
const chat = [
  ...call("web_fetch", { url: "https://garden.example.org/roses" }, "Roses"),
  ...call("web_search", { query: "tulips" }, "https://tulips.example.net"),
  ...call("browser_click", { ref: "3" }, "Now at https://seeds.example.com"),
  ...call("run_command", { command: "cat notes/beds.md" }, "bed one"),
];
const check = (reply: string, given = "") => claimCorrection(reply, chat, given, 0);

test("a claim with no step behind it is corrected", () => {
  assert.match(check("**Helpers:**\n- Opened **gemini.google.com** in the browser. The box would not click."), /opened gemini\.google\.com\.\nNo tools ran/);
  assert.match(check("I visited tulips.example.net."), /opened tulips/);
  assert.match(check("I ran `npm test` and all passed."), /ran npm test/);
  assert.match(check("I've created `site/index.html` with the layout."), /wrote site\/index\.html/);
});

test("honest replies, plans, offers and copy are left alone", () => {
  for (const reply of [
    "Earlier I opened garden.example.org and read about roses.",
    "Visited seeds.example.com through a link.",
    "I read notes/beds.md.",
    "I can open gemini.google.com if you like.",
    "Should I have opened gemini.google.com?",
    "I never opened gemini.google.com.",
    "I have not visited gemini.google.com.",
    "Open gemini.google.com and sign in.",
    "## What to do next\n\n- Opened example.com is the wording for the log.",
    "Created example.com to showcase my projects.",
    "> Opened gemini.google.com",
    "```\nI opened gemini.google.com\n```",
    "I checked how Node.js handles it.",
    "Searched Google and Bing for the name.",
    "Read about example.com later.",
  ]) assert.equal(check(reply), "", reply);
  assert.equal(check("I read plan.pdf.", "[Attached file: plan.pdf]"), "");
  assert.equal(claimCorrection("I opened a.example.com.", call("web_fetch", { url: "a.example.com" }, "x", true), "", 1), "Correction from Faraday: no step in this chat opened a.example.com.");
});

test("a run adds the correction under the reply", async (t) => {
  const { run } = await scriptedRun(t);
  const { events } = await run([{ text: "I opened gemini.google.com and asked." }], { mode: "ask" });
  assert.match(String(events.find((e) => e.type === "assistant.message")!.data.text), /asked\.\n\nCorrection from Faraday: no step in this chat opened gemini\.google\.com\./);
});

test("a class or function shown in the reply is not a claim that a file was saved", () => {
  assert.equal(claimCorrection("I created the image class in picture.py.\n```\n# Here is your picture\n```", [], "", 0), "");
  assert.match(claimCorrection("I saved the notes to report.md.\n```\nnotes\n```", [], "", 0), /wrote report\.md/);
  assert.match(claimCorrection("I created the image class in picture.py.", [], "", 0), /wrote picture\.py/);
});
