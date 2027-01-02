import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NO_REACH, probeSandbox, runCommand } from "@faraday/sys";

const live = (await probeSandbox()).proven ? {} : { skip: "no proven sandbox here" };

test("a command cannot read a file of the project that fs_read refuses", live, async (t) => {
  const dir = mkdtempSync("/var/tmp/faraday-env-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "app"));
  writeFileSync(join(dir, ".env"), "TOKEN=made-up-value-1\n");
  writeFileSync(join(dir, "app", ".env.local"), "TOKEN=made-up-value-2\n");
  writeFileSync(join(dir, "password.ts"), "ordinary code\n");
  const out = await runCommand({ workspaceRoot: dir, command: "cat .e* app/.e*; cat password.ts", reach: NO_REACH });
  assert.doesNotMatch(JSON.stringify(out), /made-up-value/);
  assert.match(JSON.stringify(out), /ordinary code/);
});

test("templates, tracked files and packages stay readable, and a link does not open a secret", live, async (t) => {
  const dir = mkdtempSync("/var/tmp/faraday-env-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(dir, ".env.example"), "TOKEN=fill-me-in\n");
  writeFileSync(join(dir, ".env.test"), "MODE=tracked-settings\n");
  git("add", "-A");
  git("commit", "-qm", "start");
  mkdirSync(join(dir, "venv"));
  writeFileSync(join(dir, "venv", "pyvenv.cfg"), "");
  writeFileSync(join(dir, "venv", "cacert.pem"), "public-roots\n");
  writeFileSync(join(dir, "local.settings"), "TOKEN=made-up-value-3\n");
  writeFileSync(join(dir, ".gitignore"), "local.settings\nvenv\n");
  symlinkSync("local.settings", join(dir, ".env"));
  const out = JSON.stringify(await runCommand({ workspaceRoot: dir, command: "cat .env .env.example .env.test local.settings venv/cacert.pem; git add -A && echo added", reach: NO_REACH }));
  assert.doesNotMatch(out, /made-up-value/);
  for (const kept of [/fill-me-in/, /tracked-settings/, /public-roots/, /added/]) assert.match(out, kept);
});
