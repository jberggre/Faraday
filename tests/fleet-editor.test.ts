// Editing a Fleet card: what is saved, what is refused, who may do it, and what the page shows.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { AgentRole, FleetView, ResourceView, RoleTarget } from "@faraday/protocol";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { cascadeRows, paceWords } from "../apps/web/src/fleetCardModel.ts";
import { ConfigStore } from "../packages/kernel/src/config.ts";
import { parseFetchUrl } from "../packages/kernel/src/tools.ts";
import { tempDir } from "./helpers.ts";
import { fakeOllama } from "./helpers/fakeOllama.ts";

const TOKEN = "fleet-editor-token";
const MAIN = "main-model:7b";
const OTHER = "other-model:7b";

async function daemon(t: TestContext) {
  const fake = await fakeOllama([{ name: MAIN }, { name: OTHER }], { hosted: [{ id: "far-model" }] });
  const tmp = tempDir();
  const dataDir = join(tmp.dir, "data");
  const running = await createFaradayServer({ dataDir, port: 0, token: TOKEN, seedSample: false, startScheduler: false, webDist: join(tmp.dir, "web") });
  process.env.FARADAY_TEST_KEY = "test-key-not-real";
  running.service.config.updateModels({
    ollamaUrl: fake.url,
    localModel: MAIN,
    providers: [{ id: "far", label: "Far", kind: "openai", baseUrl: `${fake.url}/v1`, model: "far-model", apiKeyEnv: "FARADAY_TEST_KEY", private: false }],
  });
  t.after(async () => {
    const closed = running.close();
    running.server.closeAllConnections?.();
    await closed;
    await fake.close();
    tmp.cleanup();
    delete process.env.FARADAY_TEST_KEY;
  });
  const base = running.url.replace(/\/$/, "");
  const call = async (method: string, path: string, body?: unknown, token: string | null = TOKEN) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: JSON.parse(await res.text()) as Record<string, any> };
  };
  return { call, running, dataDir, base };
}

const line = (provider: string, model: string, level: 1 | 2 | 3 = 1): RoleTarget => ({ provider, model, level });
const edit = (cascade: RoleTarget[] | null, over: Record<string, unknown> = {}) => ({ cascade, localTries: 2, whenUsedUp: "pass-up", ...over });
const roleIn = (agents: AgentRole[], id: string) => agents.find((agent) => agent.id === id)!;

test("a saved list survives a restart and changes nothing else about the role", async (t) => {
  const { call, running, dataDir } = await daemon(t);
  const before = structuredClone(roleIn(running.service.config.agents, "builder"));
  const cascade = [line("ollama", OTHER, 2), line("ollama", "@main")];
  const saved = await call("PUT", "/api/fleet/builder", edit(cascade, { localTries: 3, whenUsedUp: "ask" }));
  assert.equal(saved.status, 200, saved.json.error);
  const after = roleIn(new ConfigStore(dataDir).agents, "builder");
  assert.deepEqual(after, { ...before, cascade, localTries: 3, whenUsedUp: "ask" });

  const view = (await call("GET", "/api/fleet")).json as unknown as FleetView;
  const card = view.cards.find((entry) => entry.id === "builder")!;
  assert.equal(card.edited, true);
  assert.deepEqual(card.lines, cascade);

  // Back to the starting list: the saved one is gone from the file.
  assert.equal((await call("PUT", "/api/fleet/builder", edit(null))).status, 200);
  assert.equal("cascade" in roleIn(new ConfigStore(dataDir).agents, "builder"), false);
});

test("what cannot be used is refused with a plain reason, and nothing is saved", async (t) => {
  const { call, running } = await daemon(t);
  const refused = async (roleId: string, body: unknown, status: number, why: RegExp) => {
    const out = await call("PUT", `/api/fleet/${roleId}`, body);
    assert.equal(out.status, status, `${roleId}: ${out.json.error}`);
    assert.match(out.json.error, why);
  };
  await refused("nobody", edit([]), 404, /no position/i);
  await refused("builder", edit([line("evil-cloud", "x")]), 400, /does not know/);
  await refused("builder", edit([line("ollama", MAIN), line("ollama", MAIN, 2)]), 400, /twice/);
  await refused("builder", edit(Array.from({ length: 9 }, (_, i) => line("ollama", `m${i}`))), 400, /8/);
  await refused("tester", edit([line("ollama", MAIN)]), 400, /Faraday does/);
  await refused("release", edit([]), 400, /Faraday does/);
  // A plan that is not connected, and a key provider on a card whose work it can't do.
  await refused("builder", edit([line("codex", "gpt-6.3-astra", 3)]), 400, /not connected|does not know/);
  await refused("builder", edit([line("moonshot", "kimi-k3.1-pro", 2)]), 400, /does not know/);
  await refused("builder", edit([line("far", "far-model", 2)]), 400, /can't do/);
  await refused("builder", edit([line("ollama", "gone:7b")]), 400, /not installed/);
  await refused("builder", edit([line("ollama", "--flag")]), 400, /model/i);
  await refused("builder", edit([line("ollama", MAIN)], { localTries: 9 }), 400, /1, 2 or 3/);
  await refused("builder", edit([line("ollama", MAIN)], { whenUsedUp: "loop" }), 400, /pass/i);
  await refused("builder", edit([{ provider: "ollama", model: MAIN, level: 7 as 1 }]), 400, /everyday, strong or best/i);
  assert.equal(roleIn(running.service.config.agents, "builder").cascade, undefined);
});

test("a model that has since gone can stay on the card it is already on", async (t) => {
  const { call, running } = await daemon(t);
  running.service.config.saveRole("builder", { cascade: [line("ollama", "gone:7b")], localTries: 2, whenUsedUp: "pass-up" });
  const out = await call("PUT", "/api/fleet/builder", edit([line("ollama", "gone:7b"), line("ollama", MAIN)]));
  assert.equal(out.status, 200, out.json.error);
});

test("only this computer's own key may change a card, and no tool hands a model the way in", async (t) => {
  const { call, running, base } = await daemon(t);
  assert.equal((await call("PUT", "/api/fleet/builder", edit(null), null)).status, 401);
  assert.equal((await call("PUT", "/api/fleet/builder", edit(null), "wrong")).status, 401);
  const phone = running.service.registry.createPairing("Phone");
  const out = await call("PUT", "/api/fleet/builder", edit([line("ollama", MAIN)]), phone.token);
  assert.ok(out.status >= 400, `a paired device got ${out.status}`);
  assert.equal(roleIn(running.service.config.agents, "builder").cascade, undefined);
  assert.throws(() => parseFetchUrl(`${base}/api/fleet/builder`), /./);
});

const resource = (over: Partial<ResourceView> & Pick<ResourceView, "id">): ResourceView => ({ label: over.id, runs: "online", type: "agent", state: "ready", left: null, models: [], ...over });

test("each row says where it runs and why it can't be used", () => {
  const resources = [
    resource({ id: "ollama", label: "This computer", type: "model", runs: "here", models: [{ id: "a:latest", label: "a:latest" }, { id: "b:cloud", label: "b:cloud (runs online)" }] }),
    resource({ id: "claude", label: "Claude Code", state: "limited", resetAt: "2026-12-31T15:00:00.000Z", models: [{ id: "opus", label: "Opus" }] }),
    resource({ id: "far", label: "Far", type: "model", models: [{ id: "m", label: "m" }] }),
  ];
  const cascade = [line("ollama", "@main"), line("ollama", "a"), line("ollama", "gone"), line("ollama", "b:cloud"), line("claude", "opus", 3), line("agy", "x", 2), line("far", "m", 2)];
  const rows = cascadeRows({ cascade }, resources, "a:latest", ["far"]);
  assert.deepEqual(rows.map((row) => row.usable), [true, true, false, true, false, false, true]);
  assert.deepEqual(rows.map((row) => row.where), ["here", "here", "here", "online", "online", "online", "online"]);
  assert.match(rows[0].label, /main model \(a:latest\)/);
  assert.equal(rows[2].note, "not installed any more");
  assert.match(rows[4].note, /^at its limit until /);
  assert.equal(rows[5].note, "not connected");
  assert.match(rows[6].note, /paid by use/);
});

test("a subscription's pace is said in words", () => {
  const reset = "2027-01-01T15:00:00.000Z";
  assert.equal(paceWords({ pace: "steady", resetAt: reset }), "on pace");
  assert.equal(paceWords({ pace: "fast", resetAt: reset }), "going fast, saved for hard jobs");
  assert.match(paceWords({ pace: "spare", resetAt: reset }), /^spare before \w+day's reset$/);
  assert.match(paceWords({ pace: "save", resetAt: null }), /being saved/);
  assert.match(paceWords({ pace: "unknown", resetAt: null }), /no reading/);
});
