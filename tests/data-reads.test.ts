// How a data file is shown to the model. A small model took the line numbers of fs_read for part of the file
// and wrote scripts that split on them.
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { probeSandbox } from "@faraday/sys";
import { capRead } from "../packages/kernel/src/runPace.ts";
import { makeService, tempDir } from "./helpers.ts";

async function read(t: { after: (fn: () => void) => void }, name: string, text: string, tool = "fs_read", args: Record<string, unknown> = {}): Promise<string> {
  const env = await makeService();
  const tmp = tempDir();
  t.after(() => {
    env.cleanup();
    tmp.cleanup();
  });
  writeFileSync(join(tmp.dir, name), text);
  const found = env.service.tools.get(tool);
  assert.ok(found);
  return (await found.run({ path: name, ...args }, { workspace: { path: tmp.dir } } as never)).output;
}

test("a data file's footer says the numbers are not in the file, and shows its real first line", async (t) => {
  const output = await read(t, "stock.csv", "item,qty\namber,2\n");
  assert.equal(output, '1\titem,qty\n2\tamber,2\n[stock.csv: lines 1-2 of 2. The number and tab before each line are added by this tool. They are not in the file: its first line is exactly "item,qty"]');
});

test("a range of a data file says so too, and a long first line is cut", async (t) => {
  const output = await read(t, "events.log", `${"x".repeat(300)}\nsecond\n`, "fs_read_range", { startLine: 2, endLine: 2 });
  assert.match(output, /^2\tsecond\n\[events\.log: lines 2-2 of 2\. .*its first line starts with exactly "x{120}"\]\nRange hash: /);
});

test("source files are shown as before", async (t) => {
  assert.equal(await read(t, "a.py", "x = 1"), "1\tx = 1\n[a.py: lines 1-1 of 1]");
});

test("the note stays when a long read is cut", () => {
  const body = Array.from({ length: 200 }, (_, i) => `${i + 1}\trow,${i}`).join("\n");
  const cut = capRead(`${body}\n[big.csv: lines 1-200 of 200. The number and tab before each line are added by this tool. They are not in the file: its first line is exactly "row,0"]`, 1000);
  assert.match(cut, /\[Cut here: line \d+ is next, of 200\..*They are not in the file: its first line is exactly "row,0"\.\]$/);
});

test("a command that succeeds without any output says that it printed nothing", async (t) => {
  if (!(await probeSandbox()).proven) return t.skip("no working sandbox here");
  const env = await makeService();
  const tmp = tempDir();
  t.after(() => {
    env.cleanup();
    tmp.cleanup();
  });
  const found = env.service.tools.get("run_command");
  assert.ok(found);
  const output = (await found.run({ command: "true" }, { workspace: { path: tmp.dir } } as never)).output;
  assert.match(output, /^\$ true\nexit 0 · \d+ ms · sandboxed\nThe command printed nothing\.$/);
});
