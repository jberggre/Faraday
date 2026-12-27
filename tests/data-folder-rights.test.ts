import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { makeService, tempDir } from "./helpers.ts";

const launcher = resolve(fileURLToPath(new URL("..", import.meta.url)), "bin/faraday.mjs");
const unix = { skip: process.platform === "win32" };

test("the data folder and the database are for this account only", unix, async () => {
  const env = await makeService();
  try {
    assert.equal(statSync(env.dataDir).mode & 0o777, 0o700);
    assert.equal(statSync(join(env.dataDir, "faraday.db")).mode & 0o777, 0o600);
  } finally {
    env.cleanup();
  }
});

test("a data folder that cannot be written is said in plain words", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const tmp = tempDir();
  try {
    chmodSync(tmp.dir, 0o555);
    const out = spawnSync(process.execPath, [launcher, "app", "--no-open", "--port", "47391"], { env: { ...process.env, FARADAY_HOME: tmp.dir }, encoding: "utf8", timeout: 30_000 });
    assert.equal(out.status, 1);
    assert.match(out.stderr, /cannot write to .*Check the folder's permissions/);
  } finally {
    chmodSync(tmp.dir, 0o755);
    tmp.cleanup();
  }
});
