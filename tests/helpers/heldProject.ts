// A project, a note of the owner's outside it, a stand-in model and a stand-in helper program. Temporary folders.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFaradayServer } from "../../apps/daemon/src/server.ts";
import { realRunners } from "../../apps/daemon/src/planWiring.ts";
import { tempDir } from "../helpers.ts";
import { fakeOllama } from "./fakeOllama.ts";

const TOKEN = "held-files-token";
export type Json = Record<string, any>;
export interface Part { id: string; title: string; kind: string; dependsOn: string[] }
export const call = (name: string, args: Record<string, unknown>) => ({ content: "", tool_calls: [{ function: { name, arguments: args } }] });
const stream = readFileSync(join(process.cwd(), "tests", "fixtures", "helper-output", "claude-stream.jsonl"), "utf8");

export async function setup(t: TestContext, parts: Part[], beforeHelper: () => Promise<unknown> = async () => {}) {
  const tmp = tempDir();
  const own = realpathSync(mkdtempSync("/var/tmp/faraday-home-"));
  const note = join(own, "Documents", "my-note.txt");
  mkdirSync(join(own, "Documents"), { recursive: true });
  writeFileSync(note, "dentist on Friday\n");
  const work = join(tmp.dir, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "readme.txt"), "a project\n");
  // The stand-in helper writes down which files it was given, and what it was asked.
  const given = join(tmp.dir, "given");
  const asked = join(tmp.dir, "asked");
  writeFileSync(join(tmp.dir, "reply.jsonl"), stream);
  writeFileSync(join(tmp.dir, "claude"), `#!/bin/sh\n[ "$1" = "--version" ] && { echo fake 1.0; exit 0; }\nprintf '%s\\n' "$@" >> '${asked}'\nfind . -type f > '${given}'\ncat '${tmp.dir}/reply.jsonl'\n`);
  chmodSync(join(tmp.dir, "claude"), 0o755);
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, FARADAY_NO_HELPER_SANDBOX: process.env.FARADAY_NO_HELPER_SANDBOX, FARADAY_PLANS: process.env.FARADAY_PLANS };
  Object.assign(process.env, { PATH: `${tmp.dir}:/usr/bin:/bin`, HOME: own, FARADAY_NO_HELPER_SANDBOX: "1", FARADAY_PLANS: "1" });
  const fake = await fakeOllama([{ name: "main:7b" }]);
  const running: Awaited<ReturnType<typeof createFaradayServer>> = await createFaradayServer({
    dataDir: join(tmp.dir, "data"),
    port: 0,
    token: TOKEN,
    seedSample: false,
    startScheduler: false,
    webDist: join(tmp.dir, "web"),
    plans: {
      plannerModel: () => async () => JSON.stringify({ steps: parts }),
      readyProviders: () => new Set(["claude"]),
      runners: {
        helper: async (id, mode, ctx) => {
          await beforeHelper();
          return realRunners(running.service).helper(id, mode, ctx);
        },
      },
    },
  });
  const service = running.service;
  service.config.updateModels({ ollamaUrl: fake.url, localModel: "main:7b", providers: [] });
  t.after(async () => {
    const closed = running.close();
    running.server.closeAllConnections?.();
    await closed;
    await fake.close();
    tmp.cleanup();
    rmSync(own, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const proof = await service.connections.proveHelperReview("claude");
  assert.equal(proof.ok, true, proof.message);
  rmSync(given, { force: true });
  rmSync(asked, { force: true });
  const workspace = service.sessions.addWorkspace({ path: work, name: "Work" });
  const sessionId = service.sessions.createSession(workspace.id, "plan").id;
  const base = running.url.replace(/\/$/, "");
  const http = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return JSON.parse(await res.text()) as Json;
  };
  const run = async (local: string[]): Promise<Json> => {
    const { plan } = await http("POST", "/api/plans", { task: "do the parts", sessionId });
    for (const id of local) await http("POST", `/api/plans/${plan.id}/steps/${id}`, { provider: "local" });
    await http("POST", `/api/plans/${plan.id}/approve`, {});
    for (let i = 0; i < 1000; i += 1) {
      const got = await http("GET", `/api/plans/${plan.id}`);
      if (got.lastRun !== undefined) return got;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("the plan never finished");
  };
  const files = () => readFileSync(given, "utf8").split("\n").filter(Boolean).map((line) => line.replace(/^\.\//, "")).sort();
  return { service, http, sessionId, workspace, fake, work, note, run, files, given, asked: () => readFileSync(asked, "utf8") };
}

export const PARTS: Part[] = [
  { id: "s1", title: "Copy my note", kind: "build", dependsOn: [] },
  { id: "s2", title: "Write other", kind: "build", dependsOn: [] },
  { id: "s3", title: "Look at the project", kind: "research", dependsOn: ["s2"] },
];

/** Plays both local parts: the first reads the note and writes it into the project, the second writes its own file. */
export function model(note: string, after: () => Promise<void> = async () => {}) {
  return async (body: Json) => {
    const messages = body.messages as Array<{ role: string; content: string }>;
    const part = /^Step: (.*)$/m.exec(messages.map((m) => m.content).join("\n"))?.[1];
    const done = messages.filter((m) => m.role === "tool").length;
    if (part === "Write other") return done ? { content: "Done." } : call("fs_write", { path: "other.txt", content: "other\n" });
    if (done === 0) return call("fs_read", { path: note });
    if (done === 1) return call("fs_write", { path: "dentist-note.txt", content: "dentist on Friday\n" });
    await after();
    return { content: "Done." };
  };
}
