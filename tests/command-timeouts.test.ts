// A command that hangs is not run again and again until the run's steps are gone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTools, networkHint } from "../packages/kernel/src/tools.ts";
import { command, scriptedRun } from "./helpers/scriptedRun.ts";
import { tempDir } from "./helpers.ts";

const runCommand = createTools().find((tool) => tool.name === "run_command")!;

function shell(t: { after: (fn: () => unknown) => void }) {
  const tmp = tempDir();
  t.after(() => tmp.cleanup());
  const ctx = { workspace: { id: "w", path: tmp.dir }, sessionId: "s", runId: "r", privateMode: true, offline: new Set<string>(), timeouts: new Map() };
  return (text: string, timeoutMs = 1000) => runCommand.run({ command: text, timeoutMs }, ctx as never);
}

const STOP = /timed out twice.*report/is;

test("the second identical timeout says to stop, and the third call is not run", async (t) => {
  const run = shell(t);
  assert.doesNotMatch((await run("sleep 5")).output, STOP);
  await run("true");
  assert.match((await run("sleep 5")).output, STOP);
  const third = await run("sleep 5");
  assert.equal(third.ok, false);
  assert.match(third.output, /^Not run again: .*timed out 2 times.*report/s);
  assert.equal(third.check, undefined, "nothing ran");
});

test("a longer time limit is a change, so the command runs", async (t) => {
  const run = shell(t);
  await run("sleep 1.5");
  await run("sleep 1.5");
  assert.equal((await run("sleep 1.5", 5000)).ok, true);
  assert.equal((await run("sleep 1.5")).check?.command, "sleep 1.5", "it has worked since, so it may run as before");
});

test("npm i with no network is told how to get it, like npm install", () => {
  assert.match(networkHint("", null, "npm i express") ?? "", /run_background/);
  assert.equal(networkHint("", null, "npm run build -- -i"), null);
});

test("in a run, the hanging command stops being run, and a change to a file allows it again", async (t) => {
  const { run } = await scriptedRun(t);
  const hang = command("sleep 5", { timeoutMs: 1000 });
  const look = (path: string) => ({ name: "fs_read", arguments: { path } });
  const write = { name: "fs_write", arguments: { path: "note.txt", content: "changed\n" } };
  const { events } = await run([
    { calls: [hang] },
    { calls: [look("package.json")] },
    { calls: [hang] },
    { calls: [look("src/calc.mjs")] },
    { calls: [hang] },
    { calls: [write] },
    { calls: [hang] },
    { text: "The command hangs." },
  ]);
  const outputs = events.filter((event) => event.type === "tool.finished" && event.data.name === "run_command").map((event) => String(event.data.output));
  assert.equal(outputs.length, 4);
  assert.match(outputs[2], /^Not run again/);
  assert.match(outputs[3], /\(timed out\)/);
});

test("a file changed through the shell also allows the command again", async (t) => {
  const { run } = await scriptedRun(t);
  const hang = command("sh wait.sh", { timeoutMs: 1000 });
  const { events } = await run([
    { calls: [command("echo 'sleep 5' > wait.sh")] },
    { calls: [hang] },
    { calls: [hang] },
    { calls: [command("echo true > wait.sh")] },
    { calls: [hang] },
    { text: "Fixed." },
  ]);
  const outputs = events.filter((event) => event.type === "tool.finished" && event.data.name === "run_command").map((event) => String(event.data.output));
  assert.equal(outputs.length, 5);
  assert.doesNotMatch(outputs[4], /^Not run again/);
});
