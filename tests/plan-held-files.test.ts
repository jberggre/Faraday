// A plan part on this computer reads something of the owner's and writes it into the project. A later part that goes to
// an outside provider must not get those files in its copy. Stand-in model and program, temporary folders.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { planCardView } from "../apps/web/src/planCardModel.ts";
import { call, model, PARTS, setup } from "./helpers/heldProject.ts";

test("a later outside part does not get the files a part that read a personal file wrote, and its card says so", async (t) => {
  const s = await setup(t, PARTS);
  s.fake.reply = model(s.note);
  const done = await s.run(["s1", "s2"]);
  assert.equal(done.lastRun.status, "ran", done.lastRun.reason);
  assert.equal(existsSync(join(s.work, "dentist-note.txt")), true);
  assert.deepEqual(s.files(), ["other.txt", "readme.txt"]);
  assert.doesNotMatch(s.asked(), /dentist/, "not even the file's name goes outside");
  assert.deepEqual(done.plan.leftOut, { s3: ["dentist-note.txt"] });
  const line = planCardView(done.plan).lines[2]!;
  assert.match(line.leftOut ?? "", /dentist-note\.txt/);
});

test("an outside part running beside the personal part does not get what it has written so far", async (t) => {
  // Both start together. The outside one is slow to get going (as when it waits for a yes), and the local one is held
  // open after its write until the helper has had its copy.
  let wrote = () => {};
  const written = new Promise<void>((resolve) => (wrote = resolve));
  const s = await setup(t, [PARTS[0]!, { id: "s3", title: "Look at the project", kind: "research", dependsOn: [] }], () => written);
  let release = () => {};
  const copied = new Promise<void>((resolve) => (release = resolve));
  const watch = setInterval(() => existsSync(s.given) && release(), 10);
  t.after(() => clearInterval(watch));
  s.fake.reply = model(s.note, async () => {
    wrote();
    await copied;
  });
  const done = await s.run(["s1"]);
  assert.equal(done.lastRun.status, "ran", done.lastRun.reason);
  assert.equal(existsSync(join(s.work, "dentist-note.txt")), true);
  assert.deepEqual(s.files(), ["readme.txt"]);
});

test("what the personal part's commands and other tools wrote is left out too", async (t) => {
  const s = await setup(t, PARTS);
  const reply = model(s.note);
  s.fake.reply = async (body) => {
    const messages = body.messages as Array<{ role: string; content: string }>;
    const first = messages.some((m) => /^Step: Copy my note$/m.test(m.content));
    // Stands in for a command that writes a file, which no checkpoint records.
    if (first && messages.filter((m) => m.role === "tool").length === 2) {
      writeFileSync(join(s.work, "from-command.txt"), "dentist on Friday\n");
    }
    if (first && messages.filter((m) => m.role === "tool").length === 1) return call("run_command", { command: "true" });
    if (first && messages.filter((m) => m.role === "tool").length === 2) return call("fs_write", { path: "dentist-note.txt", content: "dentist on Friday\n" });
    return reply(body);
  };
  const done = await s.run(["s1", "s2"]);
  assert.equal(done.lastRun.status, "ran", done.lastRun.reason);
  assert.deepEqual(s.files(), ["other.txt", "readme.txt"]);
});
