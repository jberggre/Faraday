import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { evaluateAction, isStartupFile } from "../packages/kernel/src/policy.ts";
import { tempDir } from "./helpers.ts";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { makeDailyCopy } from "../apps/daemon/src/safetyCopy.ts";
import { Store } from "@faraday/kernel";

test("writing a file that runs at sign-in is always asked, also with full access", (t) => {
  const tmp = tempDir();
  const before = process.env.HOME;
  t.after(() => {
    process.env.HOME = before;
    tmp.cleanup();
  });
  process.env.HOME = tmp.dir;
  const project = join(tmp.dir, "project");
  mkdirSync(project);
  symlinkSync(join(tmp.dir, ".bashrc"), join(project, "link"));
  mkdirSync(join(tmp.dir, ".bashrc"));
  for (const file of [".bashrc", ".profile", ".config/autostart/x.desktop", ".config/systemd/user/a.service"]) assert.equal(isStartupFile(tmp.dir, file), true, file);
  for (const file of ["notes.txt", "site/.bashrc", ".config/app/settings.json"]) assert.equal(isStartupFile(tmp.dir, file), false, file);
  assert.equal(isStartupFile(project, "link"), true, "through a link");
  assert.equal(isStartupFile(project, ".bashrc"), false);
  const action = { kind: "write", tool: "fs_write", summary: "", preview: { kind: "text", body: "" }, effects: { files: [".bashrc"] }, dataClasses: [], reversible: true, risk: "medium", ownerAct: false, args: {} };
  const verdict = evaluateAction(action as never, { workspace: { path: tmp.dir, private: false }, mode: "build", access: "full", grants: [], sandboxProven: true, autonomous: false } as never);
  assert.equal(verdict.code, "startup_file");
});

test("a deleted memory and a deleted library page leave the safety copies too", async (t) => {
  const tmp = tempDir();
  const app = await createFaradayServer({ dataDir: join(tmp.dir, "data"), port: 0, seedSample: false, startScheduler: false, token: "the-key" });
  t.after(async () => {
    const closed = app.close();
    app.server.closeAllConnections?.();
    await closed;
    tmp.cleanup();
  });
  app.service.store.addFact({ id: "f1", scope: "global", text: "the zebra fact", source: "user", confidence: 1, privacy: "local", createdAt: 1 } as never);
  app.service.store.addKnowledge({ id: "k1", title: "zebra page", body: "zebra", source: "owner", createdAt: 1 } as never);
  const copy = makeDailyCopy(app.service);
  assert.ok(copy);
  for (const path of ["api/facts/f1", "api/knowledge/k1"]) {
    const res = await fetch(`${app.url}${path}`, { method: "DELETE", headers: { authorization: "Bearer the-key" } });
    assert.deepEqual(await res.json(), { ok: true }, path);
  }
  const restored = new Store(join(copy, "faraday.db"));
  t.after(() => restored.close());
  assert.equal(restored.listFacts().length, 0);
  assert.equal(restored.listKnowledge().length, 0);
});
