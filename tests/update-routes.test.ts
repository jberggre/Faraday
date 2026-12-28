import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { routeUpdate } from "../apps/daemon/src/updateRoutes.ts";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { makeService, tempDir } from "./helpers.ts";
import { installed, standInRepo } from "./helpers/updateRepo.ts";

type Status = { newer: Array<{ version: string }>; underWay: boolean; refused: string | null; checkEnabled: boolean; last: { phase: string } | null };

async function setup(t: test.TestContext) {
  const repo = await standInRepo();
  repo.publish("1.0.0");
  repo.publish("1.1.0");
  const copy = installed("1.0.0");
  const made = await makeService();
  const launched: string[][] = [];
  const options = { root: copy.root, fetchImpl: repo.fetchImpl, launch: (_: string, args: string[]) => (launched.push(args), true) };
  t.after(async () => {
    made.cleanup();
    copy.remove();
    await repo.close();
  });
  const call = async (method: string, path: string, body: Record<string, unknown> = {}) => {
    const out = await routeUpdate(made.service, method, path, body, options);
    return { code: out.status, body: out.body as Status };
  };
  return { repo, made, launched, call };
}

test("the page asks, is told what is new, and starts only the version it showed", async (t) => {
  const { repo, made, launched, call } = await setup(t);
  assert.deepEqual((await call("GET", "/api/update")).body.newer, []);
  assert.equal(repo.asked.length, 0, "looking at the page asks GitHub nothing");
  assert.deepEqual((await call("POST", "/api/update/check")).body.newer.map((r) => r.version), ["1.1.0"]);
  assert.equal((await call("POST", "/api/update/install", { version: "9.0.0" })).code, 400);
  assert.equal((await call("POST", "/api/update/install", { version: "1.1.0; rm -rf ~" })).code, 400);
  assert.equal(launched.length, 0);
  const started = await call("POST", "/api/update/install", { version: "1.1.0" });
  assert.equal(started.code, 202);
  assert.deepEqual(launched[0].slice(1), ["update", "--yes", "--version", "1.1.0"]);
  assert.equal(started.body.underWay, true);
  assert.equal((await call("POST", "/api/update/install", { version: "1.1.0" })).code, 409, "one at a time");
  assert.equal((await call("POST", "/api/update/cancel")).code, 200);
  assert.ok(existsSync(join(made.dataDir, "update/cancel")));
  writeFileSync(join(made.dataDir, "update/state.json"), JSON.stringify({ phase: "installing", message: "x", at: Date.now(), pid: 999999999 }));
  assert.equal((await call("GET", "/api/update")).body.last?.phase, "failed", "an updater that died is not shown as working");
});

test("only this computer's own key reaches the update routes", async (t) => {
  const folder = tempDir();
  const server = await createFaradayServer({ dataDir: join(folder.dir, "data"), port: 0, seedSample: false, startScheduler: false, quiet: true });
  t.after(async () => {
    await server.close();
    folder.cleanup();
  });
  const device = server.service.registry.createPairing("phone").token;
  const ask = (path: string, method: string, key?: string) => fetch(new URL(path, server.url), { method, headers: key ? { authorization: `Bearer ${key}` } : {} });
  for (const [path, method] of [["api/update", "GET"], ["api/update/install", "POST"]]) {
    assert.equal((await ask(path, method)).status, 401);
    assert.equal((await ask(path, method, "wrong")).status, 401);
    assert.equal((await ask(path, method, device)).status, 403);
  }
  assert.equal((await ask("api/update", "GET", server.token)).status, 200);
});
