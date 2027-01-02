// A GitHub token for Copilot: saved on this computer, given to Copilot's own run only, never shown again.
// Stand-in program and made-up token only.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { getHelperAdapter, HELPER_ADAPTERS } from "../packages/kernel/src/helperRegistry.ts";
import { proveHelper, runHelperTask, safeHelperEnv } from "../packages/kernel/src/orchestrator.ts";
import { SecretStore } from "../packages/kernel/src/secrets/secretStore.ts";

const TOKEN = "github_pat_FAKE_TEST_ONLY";
const ID = "copilot-github-token";
const home = mkdtempSync("/var/tmp/copilot-token-");
const before = { ...process.env };
process.env.HOME = home;
process.env.FARADAY_HOME = join(home, ".local/share/faraday/v2");
process.env.FARADAY_NO_HELPER_SANDBOX = "1";
process.env.FARADAY_FORCE_DEMO = "1";
process.env.COPILOT_GITHUB_TOKEN = "github_pat_FROM_THE_SHELL";
delete process.env.FARADAY_NO_HELPER_PROBE;
test.after(() => {
  process.env = before;
  rmSync(home, { recursive: true, force: true });
});

const data = join(home, "data");
const copilot = getHelperAdapter("copilot")!;

test("only Copilot's own run gets the saved token, and never one from Faraday's environment", () => {
  new SecretStore(data).set(ID, TOKEN);
  assert.equal(safeHelperEnv(copilot, data).COPILOT_GITHUB_TOKEN, TOKEN);
  assert.equal(safeHelperEnv(copilot).COPILOT_GITHUB_TOKEN, undefined);
  for (const other of HELPER_ADAPTERS.filter((a) => a.id !== "copilot")) assert.equal(safeHelperEnv(other, data).COPILOT_GITHUB_TOKEN, undefined, other.id);
  new SecretStore(data).delete(ID);
  assert.equal(safeHelperEnv(copilot, data).COPILOT_GITHUB_TOKEN, undefined);
  for (const args of [copilot.reviewArgs("p"), copilot.buildArgs("p")]) assert.ok(args.includes("--secret-env-vars=COPILOT_GITHUB_TOKEN"));
});

test("a run that repeats the token has it hidden everywhere, and no file holding it is written back", async () => {
  new SecretStore(data).set(ID, TOKEN);
  const bin = join(home, "standin");
  // Says what it was given, on both streams, and writes it to a file when asked to build.
  writeFileSync(bin, `#!/bin/sh
printf '{"type":"assistant.message","data":{"content":"got %s"}}\\n{"type":"result","exitCode":0}\\n' "$COPILOT_GITHUB_TOKEN"
echo "err $COPILOT_GITHUB_TOKEN" >&2
case "$2" in *"Make the requested change"*) echo "$COPILOT_GITHUB_TOKEN" > leak.txt; echo fine > ok.txt;; esac
`);
  chmodSync(bin, 0o755);
  const job = join(home, "job");
  mkdirSync(job, { recursive: true });
  const adapter = { ...copilot, command: bin };
  for (const mode of ["review", "build"] as const) {
    let heard = "";
    const done = await runHelperTask(adapter, { prompt: "look", mode, workspacePath: job, dataDir: data, onDelta: (text) => (heard += text) });
    assert.equal(done.ok, true, done.detail);
    assert.equal(heard, "got [hidden]");
    assert.match(done.output, /got \[hidden\][\s\S]*err \[hidden\]/);
    assert.ok(!JSON.stringify(done).includes(TOKEN), mode);
  }
  assert.equal(readFileSync(join(job, "ok.txt"), "utf8"), "fine\n");
  assert.throws(() => readFileSync(join(job, "leak.txt")));
  const proof = await proveHelper(adapter, { sentinelRoot: data, dataDir: data });
  assert.match(JSON.stringify(proof), /\[hidden\]/);
  assert.ok(!JSON.stringify(proof).includes(TOKEN));
});

test("saved and removed from this computer only, and never sent back", async (t) => {
  new SecretStore(data).delete(ID);
  const running = await createFaradayServer({ dataDir: join(home, "server"), port: 0, seedSample: false, startScheduler: false, token: "owner-key" });
  t.after(async () => {
    const closed = running.close();
    running.server.closeAllConnections?.();
    await closed;
  });
  const { service } = running;
  const url = `${running.url}api/helpers/copilot/token`;
  const call = async (method: string, body?: unknown, key = "owner-key") => {
    const res = await fetch(url, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, text: await res.text() };
  };
  assert.match((await call("GET")).text, /"saved":false/);
  for (const bad of ["ghp_abcdefghij", "gho_abc", "", "github_pat_", "github_pat_a b"]) {
    const refused = await call("PUT", { token: bad });
    assert.equal(refused.status, 400, bad);
    assert.match(refused.text, /fine-grained token \(starts with github_pat_\)/);
  }
  assert.match((await call("GET")).text, /"saved":false/);

  const phone = service.registry.createPairing("My phone").token;
  for (const method of ["GET", "PUT", "DELETE"]) assert.ok((await call(method, method === "PUT" ? { token: TOKEN } : undefined, phone)).status >= 400, method);
  assert.match((await call("GET")).text, /"saved":false/);

  // An old failed check does not stay, so Test can be pressed again.
  const stale = () => {
    service.passports.upsert({ subjectType: "helper", subjectId: "copilot", version: "1", environment: "x", proofCommand: "", evidenceHash: "x", status: "experimental", reason: "Needs sign-in." });
    service.store.saveConnectionCheck("copilot", { ok: false, at: 1, note: "Needs sign-in." });
  };
  for (const [method, body] of [["PUT", { token: `  ${TOKEN}\n` }], ["DELETE", undefined]] as const) {
    stale();
    const done = await call(method, body);
    assert.equal(done.status, 200, done.text);
    assert.match(done.text, method === "PUT" ? /"saved":true/ : /"saved":false/);
    assert.equal(service.passports.get("helper", "copilot")?.status, "lapsed");
    assert.equal(service.store.loadConnectionChecks().copilot, undefined);
    assert.ok(!(done.text + (await call("GET")).text + JSON.stringify(service.store.listAudit(50))).includes(TOKEN));
  }
});
