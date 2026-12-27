import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Store } from "../packages/kernel/src/store.ts";
import { tempDir } from "./helpers.ts";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const run = (home: string, file: string, ...args: string[]) =>
  spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(root, file), ...args], { env: { ...process.env, FARADAY_HOME: home, FARADAY_NO_OPEN: "1" }, encoding: "utf8", timeout: 30_000 });

test("usage mistakes are said plainly and leave nothing behind", () => {
  const tmp = tempDir();
  try {
    for (const args of [["app", "--port", "abc"], ["app", "--port", "70000"], ["--frobnicate"]]) {
      const out = run(tmp.dir, "bin/faraday.mjs", ...args);
      assert.equal(out.status, 2, `${args.join(" ")}: ${out.stdout}${out.stderr}`);
      assert.match(out.stderr, /--port needs|Unknown option/);
    }
    const job = run(tmp.dir, "apps/cli/src/main.ts", "automate", "jobs", "create");
    assert.match(job.stderr, /A job needs a title and a prompt/);
    const bad = run(tmp.dir, "apps/cli/src/main.ts", "work", "run", "x", "--mode", "bogus", "--workspace", tmp.dir);
    assert.equal(bad.status, 2, bad.stderr);
    const store = new Store(join(tmp.dir, "faraday.db"));
    assert.equal(store.listSessions().length, 0);
    store.close();
  } finally {
    run(tmp.dir, "bin/faraday.mjs", "stop");
    tmp.cleanup();
  }
});
