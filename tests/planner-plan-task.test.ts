import test from "node:test";
import assert from "node:assert/strict";
import { planTask } from "../packages/kernel/src/planner/planTask.ts";
import type { PlannerModel } from "../packages/kernel/src/planner/planTask.ts";

const input = { task: "Find the release notes and summarise them", chatPrivate: false, origin: "owner" as const };

const goodReply = JSON.stringify({
  steps: [
    { id: "s1", title: "Find the notes", kind: "research", dependsOn: [] },
    { id: "s2", title: "Summarise them", kind: "plan", dependsOn: ["s1"] },
  ],
});

// A fake model that returns the given replies in order and records every prompt it was sent.
function fakeModel(replies: Array<string | Error>): { model: PlannerModel; prompts: string[] } {
  const prompts: string[] = [];
  const model: PlannerModel = async (prompt: string) => {
    prompts.push(prompt);
    const next = replies[prompts.length - 1];
    if (next === undefined) throw new Error("no reply left");
    if (next instanceof Error) throw next;
    return next;
  };
  return { model, prompts };
}

test("valid JSON from the model gives that plan", async () => {
  const { model, prompts } = fakeModel([goodReply]);
  const plan = await planTask(input, model);
  assert.equal(prompts.length, 1);
  assert.equal(plan.task, input.task);
  assert.equal(plan.origin, "owner");
  assert.equal(plan.private, false);
  assert.deepEqual(
    plan.steps.map((s) => [s.id, s.kind, s.dependsOn]),
    [
      ["s1", "research", []],
      ["s2", "plan", ["s1"]],
    ],
  );
});

test("the prompt lists the allowed kinds and wraps the task as data", async () => {
  const { model, prompts } = fakeModel([goodReply]);
  await planTask(input, model);
  assert.match(prompts[0], /gui/);
  assert.match(prompts[0], /<task_data>\nFind the release notes and summarise them\n<\/task_data>/);
});

test("a malformed first reply is retried once and the second reply is used", async () => {
  const { model, prompts } = fakeModel(["here is my plan: not json", goodReply]);
  const plan = await planTask(input, model);
  assert.equal(prompts.length, 2);
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps[0].kind, "research");
});

test("two bad replies are refused and say why, with nothing put in their place", async () => {
  const { model, prompts } = fakeModel(["{", JSON.stringify({ steps: [{ id: "a", title: "x", kind: "shopping" }] })]);
  await assert.rejects(planTask(input, model), /did not give a usable plan \(step 1 has unknown kind\)/);
  assert.equal(prompts.length, 2);
});

test("a private chat stays private when the model claims false", async () => {
  const { model } = fakeModel([JSON.stringify({ private: false, steps: JSON.parse(goodReply).steps })]);
  const plan = await planTask({ ...input, chatPrivate: true }, model);
  assert.equal(plan.private, true);
  assert.equal(plan.steps.length, 2);
});

test("a model that throws is reported, not replaced with a one-step plan", async () => {
  const { model, prompts } = fakeModel([new Error("ollama down"), new Error("ollama down")]);
  await assert.rejects(planTask(input, model), /ollama down/);
  assert.equal(prompts.length, 2);
});

test("the origin passes through to the plan", async () => {
  const { model } = fakeModel([goodReply]);
  const plan = await planTask({ ...input, origin: "untrusted" }, model);
  assert.equal(plan.origin, "untrusted");
});

test("markdown fenced JSON from the model is stripped and parsed", async () => {
  const fenced = "```json\n" + goodReply + "\n```";
  const { model, prompts } = fakeModel([fenced]);
  const plan = await planTask(input, model);
  assert.equal(prompts.length, 1);
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps[0].kind, "research");
  assert.equal(plan.steps[1].kind, "plan");
});

test("prose-wrapped JSON from the model is stripped and parsed", async () => {
  const wrapped = `Sure! Here is your plan:\n${goodReply}\nHope that helps.`;
  const { model, prompts } = fakeModel([wrapped]);
  const plan = await planTask(input, model);
  assert.equal(prompts.length, 1);
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps[0].kind, "research");
  assert.equal(plan.steps[1].kind, "plan");
});

// Shapes local models write. The first is what gemma4:12b sent on the Omen.
const shapes: Array<[string, string]> = [
  ["gemma's extra file and private keys", JSON.stringify({ steps: [
    { id: "s1", title: "Write it", kind: "build", dependsOn: [], file: "a.txt", private: false },
    { id: "s2", title: "Read it", kind: "review", dependsOn: ["s1"], file: "a.txt" }] })],
  ["qwen's thinking first, braces and all", `<think>Maybe {"steps": nothing} [yet]</think>\n\`\`\`json\n{"steps":[{"id":"s1","title":"Write it","kind":"build","dependsOn":[]},{"id":"s2","title":"Read it","kind":"review","dependsOn":["s1"]}]}\n\`\`\``],
  ["llama's numbers, other names and trailing commas", `{"plan":[{"id":1,"name":"Write it","type":"Code",},{"id":2,"name":"Read it","type":"verify","depends_on":1,},],}`],
  ["a bare list with no ids on the first words", `Here you go:\n[{"title":"Write it","kind":"implement"},{"title":"Read it","kind":"test","dependencies":["s1"]}]`],
];
for (const [name, reply] of shapes) {
  test(`a plan is read from ${name}`, async () => {
    const { model, prompts } = fakeModel([reply]);
    const plan = await planTask(input, model);
    assert.equal(prompts.length, 1);
    assert.deepEqual(plan.steps.map((s) => [s.kind, s.dependsOn.length, s.private ?? false]), [["build", 0, false], ["review", 1, false]]);
    assert.ok(plan.steps[0].title.startsWith("Write it"));
    assert.equal(plan.private, false);
  });
}

test("a file named beside the title is put into it", async () => {
  const { model } = fakeModel([shapes[0][1]]);
  assert.equal((await planTask(input, model)).steps[0].title, "Write it (a.txt)");
});

test("a step marked private keeps to this computer with everything that needs its result", async () => {
  for (const mark of [{ private: true }, { private: "yes" }, { Private: 1 }, { is_private: true }]) {
    const { model } = fakeModel([JSON.stringify({ steps: [
      { id: "s1", title: "Read my notes", kind: "research", dependsOn: [], ...mark },
      { id: "s2", title: "Sum them up", kind: "plan", dependsOn: ["s1"] },
      { id: "s3", title: "Write the page", kind: "build", dependsOn: [] }] })]);
    const plan = await planTask(input, model);
    assert.deepEqual(plan.steps.map((s) => s.private ?? false), [true, true, false], JSON.stringify(mark));
  }
});

const waits = async (list: Array<[string, string, string[]?]>) => {
  const reply = JSON.stringify({ steps: list.map(([title, kind, dependsOn], i) => ({ id: `s${i + 1}`, title, kind, dependsOn: dependsOn ?? [] })) });
  const plan = await planTask(input, fakeModel([reply]).model);
  return plan.steps.map((s) => s.dependsOn);
};
const fruit: Array<[string, string]> = [["Create apples.txt", "build"], ["Create pears.txt", "build"], ["Create plums.txt", "build"]];

test("a summary that names no file still waits for the files before it", async () => {
  for (const title of ["Write one summary file", "Write summary.txt that lists them", "List all three files in one place", "Combine the other files"]) {
    assert.deepEqual(await waits([...fruit, [title, "build"]]), [[], [], [], ["s1", "s2", "s3"]], title);
  }
});

test("a step that names a file waits for the step that makes it, wherever that is", async () => {
  assert.deepEqual(await waits([["Link style.css from page.html", "build"], ["Create style.css", "build"]]), [["s2"], []]);
  assert.deepEqual(await waits([...fruit, ["Check the spelling in pears.txt", "review"]]), [[], [], [], ["s2"]]);
});

test("steps that only edit one file, or share nothing, still run side by side", async () => {
  assert.deepEqual(await waits([["In notes.txt change the first line", "build"], ["In notes.txt change the last line", "build"]]), [[], []]);
  assert.deepEqual(await waits(fruit), [[], [], []]);
});

test("no wait is added that would make a loop or repeat one already there", async () => {
  assert.deepEqual(await waits([["Create a.txt from b.txt", "build"], ["Create b.txt from a.txt", "build"]]), [["s2"], []]);
  assert.deepEqual(await waits([["Create a.txt", "build"], ["Create b.txt from a.txt", "build", ["s1"]], ["Summarise them", "plan", ["s2"]]]), [[], ["s1"], ["s2"]]);
});
