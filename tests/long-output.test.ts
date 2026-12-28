import assert from "node:assert/strict";
import { test } from "node:test";
import { keepOutput, readOutput } from "../packages/kernel/src/commandOutput.ts";
import { runCommand } from "@faraday/sys";
import { tempDir } from "./helpers.ts";

test("a long command output keeps its true line count and says what was cut from its start", async () => {
  const tmp = tempDir();
  try {
    const result = await runCommand({ workspaceRoot: tmp.dir, command: "seq 1 200000", timeoutMs: 30_000, sandboxed: false, network: false });
    assert.match(result.stdout, /^\[first \d+ lines not kept\]\n\d+\n/);
    const outputs = new Map<string, string>();
    assert.match(keepOutput(outputs, `exit 0\n${result.stdout.trim()}`, null), /Long output, 200001 lines/);
    const shown = readOutput("cmd_1", outputs.get("cmd_1")!, { lines: 2 });
    assert.match(shown, /2 of 200001 lines\n200000\t199999\n200001\t200000$/);
  } finally {
    tmp.cleanup();
  }
});
