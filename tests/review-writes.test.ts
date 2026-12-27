// Finding 4 of the build 6 review: a save that fails part way must not leave the file cut off.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, linkSync, lstatSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeWhole } from "../packages/kernel/src/writeWhole.ts";
import { tempDir } from "./helpers.ts";

test("fs_write that is cut off part way leaves the old file whole", () => {
  const dir = tempDir();
  try {
    const file = join(dir.dir, "notes.txt");
    writeFileSync(file, "keep me\n");
    const tools = new URL("../packages/kernel/src/tools.ts", import.meta.url).href;
    const script = join(dir.dir, "write.mjs");
    writeFileSync(script, `const { createTools } = await import(${JSON.stringify(tools)});
await createTools().find((t) => t.name === "fs_write").run({ path: "notes.txt", content: "x".repeat(400000), allowShrink: true }, { workspace: { path: ${JSON.stringify(dir.dir)} } });`);
    // A file size limit stops the write in the middle, as a full disk or a crash would.
    const ran = spawnSync("sh", ["-c", `ulimit -f 64 && exec "${process.execPath}" --disable-warning=ExperimentalWarning "${script}"`], { encoding: "utf8" });
    assert.match(ran.stderr + ran.signal, /EFBIG|SIGXFSZ/, "the write should have been cut off");
    assert.equal(readFileSync(file, "utf8"), "keep me\n");
  } finally {
    dir.cleanup();
  }
});

test("a whole-file save keeps permissions, links and the refusal to overwrite", async () => {
  const dir = tempDir();
  try {
    const at = (name: string) => join(dir.dir, name);
    writeFileSync(at("run.sh"), "old");
    chmodSync(at("run.sh"), 0o750);
    await writeWhole(at("run.sh"), "new");
    assert.equal(statSync(at("run.sh")).mode & 0o777, 0o750);
    symlinkSync("run.sh", at("soft"));
    await writeWhole(at("soft"), "through");
    assert.ok(lstatSync(at("soft")).isSymbolicLink());
    assert.equal(readFileSync(at("run.sh"), "utf8"), "through");
    linkSync(at("run.sh"), at("hard"));
    await writeWhole(at("run.sh"), "both");
    assert.equal(readFileSync(at("hard"), "utf8"), "both");
    await assert.rejects(writeWhole(at("run.sh"), "x", true), { code: "EEXIST" });
    await writeWhole(at("fresh.txt"), "made", true);
    assert.equal(readFileSync(at("fresh.txt"), "utf8"), "made");
    assert.deepEqual(readdirSync(dir.dir).sort(), ["fresh.txt", "hard", "run.sh", "soft"]);
  } finally {
    dir.cleanup();
  }
});
