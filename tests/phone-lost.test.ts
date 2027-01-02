// A phone that is removed, or shut out, leaves nothing running and nothing new behind.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { setup, until, toolOnce } from "./helpers/phoneLab.ts";

async function ask(s: any, key: string, tool: string, args: Record<string, unknown>) {
  const chat = s.chat(tool);
  toolOnce(s.fake, tool, args);
  const sent = await s.far("POST", `/api/phone/chats/${chat}/messages`, { key, body: { text: "go" } });
  assert.equal(sent.status, 202, sent.text);
  await until("card", () => s.app.service.store.listApprovals("pending", 50).some((a: any) => a.runId === sent.body.runId));
  const card = s.app.service.store.listApprovals("pending", 50).find((a: any) => a.runId === sent.body.runId);
  return { chat, runId: sent.body.runId as string, card: card.id as string };
}
const allow = (s: any, key: string, card: string) => s.far("POST", `/api/phone/approvals/${card}`, { key, body: { decision: "once" } });
const status = (s: any, runId: string) => s.app.service.store.getRun(runId).status;

for (const how of ["ui", "cli", "access-off"] as const) {
  test(`removing a phone (${how}) cancels its jobs, however many came after`, { timeout: 120_000 }, async (t) => {
    const s = await setup(t);
    const p = await s.pairPhone();
    const old = await ask(s, p.key, "run_command", { command: "echo old > 1" });
    s.fake.reply = null;
    await new Promise((r) => setTimeout(r, 1100));
    for (let i = 0; i < 51; i++) await s.done(s.app.service.runControl.startTurn(s.chat("n" + i), { text: "hi", mode: "ask" }).runId);
    if (how === "ui") await s.owner("POST", `/api/devices/${p.id}/revoke`, {});
    else if (how === "access-off") await s.owner("PUT", "/api/phone-access", { enabled: false });
    else await new Promise<void>((ok, no) => execFile(process.execPath, ["apps/cli/src/main.ts", "connect", "devices", "revoke", p.id], { env: { ...process.env, FARADAY_HOME: s.data } }, (e, _o, err) => (e ? no(new Error(err || e.message)) : ok())));
    await until("cancelled", () => status(s, old.runId) === "cancelled");
    assert.equal(s.app.service.store.listApprovals("pending", 50).length, 0);
  });
}

test("a background program the phone allowed ends when the phone is removed", { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  const p = await s.pairPhone();
  const job = await ask(s, p.key, "run_background", { command: "while true; do date +%s%N > beat.txt; sleep 0.2; done" });
  assert.equal((await allow(s, p.key, job.card)).status, 200);
  await s.done(job.runId);
  const beat = () => readFileSync(`${s.work}/beat.txt`, "utf8");
  await until("beat", () => existsSync(`${s.work}/beat.txt`));
  // Removed as the command line does it: this program is not told.
  s.app.service.registry.revokeDevice(p.id);
  await new Promise((r) => setTimeout(r, 2500));
  const one = beat();
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(beat(), one);
});

test("a phone cannot allow something kept for later, or a project's notes file", { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  const p = await s.pairPhone();
  for (const [tool, args] of [["memory_add", { text: "kept" }], ["remind", { text: "later", in_minutes: 60 }]] as const) {
    const job = await ask(s, p.key, tool, args);
    assert.equal((await allow(s, p.key, job.card)).status, 403, tool);
    s.app.service.runControl.cancelRun(job.runId);
  }
  s.fake.reply = null;
  const { writeFileSync } = await import("node:fs");
  writeFileSync(`${s.work}/AGENTS.md`, "notes");
  const sent = await s.far("POST", `/api/phone/chats/${s.chat("rules")}/messages`, { key: p.key, body: { text: "hello" } });
  await until("question", () => s.app.service.store.listQuestions(5).some((q: any) => q.status === "pending"));
  const q = s.app.service.store.listQuestions(5).find((x: any) => x.status === "pending")!;
  assert.equal((await s.far("POST", `/api/phone/questions/${q.id}/answer`, { key: p.key, body: { answer: "Use this file" } })).status, 403);
  assert.equal((await s.far("POST", `/api/phone/questions/${q.id}/answer`, { key: p.key, body: { answer: `Use this file${" ".repeat(4000)}x` } })).status, 403);
  assert.equal((await s.far("POST", `/api/phone/questions/${q.id}/answer`, { key: p.key, body: { answer: "Not for this project" } })).status, 403);
  assert.equal((await s.far("POST", `/api/phone/questions/${q.id}/answer`, { key: p.key, body: { answer: "Not for this run" } })).status, 200);
  await s.done(sent.body.runId);
});

test("removing a phone while its message is still being taken starts no job", async (t) => {
  const s = await setup(t);
  const p = await s.pairPhone();
  const chat = s.chat("race");
  const g = s.app.service.gateway;
  const real = g.resolve.bind(g);
  let entered = false;
  (g as any).resolve = async (...a: any[]) => { entered = true; await new Promise((r) => setTimeout(r, 600)); return (real as any)(...a); };
  const sending = s.far("POST", `/api/phone/chats/${chat}/messages`, { key: p.key, body: { text: "late" } });
  await until("resolve", () => entered);
  await s.owner("POST", `/api/devices/${p.id}/revoke`, {});
  const r = await sending;
  await new Promise((x) => setTimeout(x, 1000));
  assert.equal(s.app.service.store.listSessionRuns(chat).length, 0);
});


test("turning access off while a message is still being taken starts no job", async (t) => {
  const s = await setup(t);
  const p = await s.pairPhone();
  const chat = s.chat("off");
  const gateway = s.app.service.gateway;
  const real = gateway.resolve.bind(gateway);
  let entered = false;
  (gateway as any).resolve = async (...a: any[]) => { entered = true; await new Promise((r) => setTimeout(r, 600)); return (real as any)(...a); };
  const sending = s.far("POST", `/api/phone/chats/${chat}/messages`, { key: p.key, body: { text: "late" } });
  await until("resolve", () => entered);
  await s.owner("PUT", "/api/phone-access", { enabled: false });
  assert.equal((await sending).status, 401);
  assert.equal(s.app.service.store.listSessionRuns(chat).length, 0);
});
