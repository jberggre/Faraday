// A command that fails for want of network gets Faraday's own offer to run it with network, on the run_background
// card. Nothing goes online without a yes. The command only prints the error; it reaches nowhere.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedRun } from "./helpers/scriptedRun.ts";
import type { Reply, Sent } from "./helpers/scriptedRun.ts";

const COMMAND = "echo 'curl: (6) Could not resolve host: example.invalid'; exit 6";
const failing: Reply = { calls: [{ name: "run_command", arguments: { command: COMMAND } }] };
const END: Reply = { text: "Done." };
const toolTexts = (requests: Sent[]): string[] => (requests.at(-1)?.messages ?? []).filter((m) => m.role === "tool").map((m) => m.content ?? "");

async function setup(t: { after: (fn: () => unknown) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "faraday-offer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return scriptedRun(t, dir);
}

const online = (events: Array<{ type: string; data: Record<string, unknown> }>) =>
  events.filter((e) => e.type === "tool.started" && (e.data.arguments as { network?: boolean }).network === true);

for (const access of ["auto", "full"] as const) {
  test(`${access}: the offer is the background-with-network card, and a no keeps it offline`, async (t) => {
    const { run, service } = await setup(t);
    const { asked, requests, sessionId } = await run([failing, failing, END], { access, route: "auto", decide: "deny" });
    assert.equal(asked.length, 1, "one card, and none for the repeat");
    const { action } = asked[0]!;
    assert.equal(action.tool, "run_background");
    assert.deepEqual(action.args, { command: COMMAND, network: true });
    assert.equal(online(service.store.listEvents(sessionId)).length, 0);
    assert.match(toolTexts(requests)[0]!, /did not approve/);
  });
}

test("a yes runs it with network, and the model is told where to read it", async (t) => {
  const { run, service } = await setup(t);
  const { asked, requests, sessionId } = await run([failing, END], { access: "auto", route: "auto", decide: "once" });
  assert.equal(asked.length, 1);
  assert.equal(online(service.store.listEvents(sessionId)).length, 1);
  assert.match(toolTexts(requests)[0]!, /Started background process/);
});

test("hands-off does not approve it", async (t) => {
  const { run, service, workspace } = await setup(t);
  service.store.setWorkspaceHandsOff(workspace.id, true);
  const { asked, sessionId } = await run([failing, END], { access: "auto", route: "auto", decide: "deny" });
  assert.equal(asked.at(-1)?.action.tool, "run_background");
  assert.equal(online(service.store.listEvents(sessionId)).length, 0);
});

test("an unattended run is not offered it", async (t) => {
  const { service, workspace, script } = await setup(t);
  script([failing, END]);
  const sessionId = service.sessions.createSession(workspace.id).id;
  const handle = service.runControl.startTurn(sessionId, { text: "Do the work.", mode: "build", access: "auto", route: "auto" }, { autonomous: true });
  await service.runControl.waitForRun(handle.runId);
  assert.equal(service.store.listEvents(sessionId).filter((e) => e.type === "approval.requested").length, 0);
  assert.equal(online(service.store.listEvents(sessionId)).length, 0);
});

test("a run kept on this computer is not offered it", async (t) => {
  const { run } = await setup(t);
  const { asked } = await run([failing, END], { access: "auto", route: "private", decide: "once" });
  assert.equal(asked.length, 0);
});

test("a plan part, which runs alone but can ask the owner, is offered it", async (t) => {
  const { service, workspace, script } = await setup(t);
  script([failing, END]);
  const sessionId = service.sessions.createSession(workspace.id).id;
  const asked: string[] = [];
  const handle = service.runControl.startTurn(sessionId, { text: "Do the work.", mode: "build", access: "auto", route: "auto" }, { autonomous: true, approve: async (action) => { asked.push(action.tool); return "deny"; } });
  await service.runControl.waitForRun(handle.runId);
  assert.deepEqual(asked, ["run_background"]);
  assert.equal(online(service.store.listEvents(sessionId)).length, 0);
});
