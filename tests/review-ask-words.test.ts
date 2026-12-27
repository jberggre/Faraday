// Build 8 left out src/login.js over a comment and blocked "fix the password hint". Faraday no longer guesses what a
// sentence means: code is looked at for values only, and typed text with a password word is asked about.
process.env.FARADAY_PLANS = "1";
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { maySendTyped, screenPerson } from "../packages/kernel/src/askWords.ts";
import { checkOutbound } from "../packages/kernel/src/fenceFloor.ts";
import { holdsSecret } from "../packages/kernel/src/secretValues.ts";
import { makeService, tempDir } from "./helpers.ts";
import { leakServer, turn } from "./helpers/leakRig.ts";

const SHIPPED = ["private", "confidential", "secret", "password", "passphrase", "api_key"];
const ON = { checks: true, keywords: SHIPPED };
const TOKEN = "ask-token";
const TASK = "fix the password hint in src/login.js";
const HINT = "Forgot your password, ${name}?";
const LOGIN = `// Shown when someone forgets their password.\nexport function hint(name) {\n  const passwordHint = \`Password?\`;\n  return passwordHint;\n}\n`;

test("code, diffs and replies are kept back for a real-looking value only, never for the word", () => {
  for (const text of [LOGIN, `+  return \`${HINT}\`;`, "// the admin password is checked here", "Changed the password hint. The secret stays private and confidential.", "function f(password: string) {}", "- // forgot password\n+ // forgot passphrase"]) {
    assert.equal(checkOutbound(ON, { text, work: true }).blocked, false, text);
    assert.equal(holdsSecret("src/login.js", text, SHIPPED), false, text);
  }
  assert.equal(checkOutbound(ON, { text: "PASSWORD=correcthorse", work: true }).blocked, true);
  assert.equal(holdsSecret(".env.example", "PASSWORD=correcthorse", SHIPPED), true);
  for (const text of ['const password = "sunflower";', "// my password is sunflower", `k = "sk-${"a1".repeat(16)}"`]) {
    assert.equal(checkOutbound(ON, { text, work: true }).blocked, true, text);
    assert.equal(holdsSecret("src/a.js", text, SHIPPED), true, text);
  }
  assert.equal(holdsSecret("src/a.js", "// for the zebra account", [...SHIPPED, "zebra"]), true);
  assert.equal(holdsSecret("notes.md", "The password for the router is sunflower", SHIPPED), true);
});

test("typed text: a value that follows is kept, a word alone is asked about", () => {
  for (const text of ["my password is sunflower", "password: sunflower", "The PIN's 4821", "my pin is 9034", "the password for the router is sunflower", "sunflower is my password", "The API key is abcdefgh", "set the secret word = rosebud"]) assert.equal(screenPerson(ON, text).kind, "block", text);
  for (const text of [TASK, "Fix the password field", "Use sunflower as the password", "type sunflower when it asks for the password", "password sunflower", "Log in with sunflower", "Keep this confidential", "The password is wrong", "the password is not masked", "Rename the private method"]) assert.equal(screenPerson(ON, text).kind, "ask", text);
  assert.equal(screenPerson(ON, "fix the login page").kind, "send");
});

// Stand-ins for claude and agy. The build edits the file; the check reads the change it is handed.
const STAND = (name: string) => `#!/bin/sh
if [ "$1" = "--version" ]; then echo "stand-in 1.0.0"; exit 0; fi
case "$2" in *proof.txt*) echo READY; exit 0 ;; esac
case "$*" in *"VERDICT: NOT DONE"*)
  if grep -q "Forgot your password" src/login.js; then echo "Read the change: \\"Forgot your password, \\\${name}?\\". "; echo "VERDICT: DONE"; else echo "VERDICT: NOT DONE: not changed"; fi
  exit 0 ;;
esac
[ -f src/login.js ] || { echo "src/login.js is not here" >&2; exit 1; }
sed -i 's/\`Password?\`/\`${HINT.replaceAll("$", "\\$")}\`/' src/login.js
echo "Changed the hint to \\"Forgot your password, \\\${name}?\\""
`;

async function job(t: import("node:test").TestContext, decision: "once" | "deny" | null, task = TASK, extra: Record<string, string> = {}) {
  const tmp = tempDir();
  const home = join(tmp.dir, "home");
  const bin = join(home, ".local", "bin");
  const work = join(tmp.dir, "work");
  for (const dir of [bin, join(work, "src"), join(tmp.dir, "web")]) mkdirSync(dir, { recursive: true });
  for (const name of ["claude", "agy"]) {
    writeFileSync(join(bin, name), STAND(name));
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(work, "src", "login.js"), LOGIN);
  writeFileSync(join(work, "package.json"), JSON.stringify({ private: true, type: "module", scripts: { test: "node --test" } }));
  writeFileSync(join(work, "login.test.js"), `import test from "node:test";\nimport assert from "node:assert";\nimport { hint } from "./src/login.js";\ntest("hint", () => assert.match(hint("Ann"), /password/i));\n`);
  for (const [name, text] of Object.entries(extra)) writeFileSync(join(work, name), text);
  const before = { HOME: process.env.HOME, PATH: process.env.PATH };
  process.env.HOME = home;
  process.env.PATH = `${bin}:/opt/nodeonly22/bin:${before.PATH}`;
  const running = await createFaradayServer({
    dataDir: join(tmp.dir, "data"), port: 0, seedSample: false, startScheduler: false, token: TOKEN, webDist: join(tmp.dir, "web"),
    plans: { plannerModel: () => async () => JSON.stringify({ steps: [{ id: "s1", title: task, kind: "build", dependsOn: [] }] }) },
  });
  t.after(async () => {
    const closed = running.close();
    running.server.closeAllConnections?.();
    await closed;
    tmp.cleanup();
    Object.assign(process.env, before);
  });
  const { service } = running;
  for (const name of ["claude", "agy"]) assert.equal((await service.connections.proveHelperReview(name)).ok, true);
  const workspace = service.sessions.addWorkspace({ path: work, name: "Work" });
  const sessionId = service.sessions.createSession(workspace.id, "job").id;
  const call = async (method: string, path: string, body?: unknown): Promise<any> => (await fetch(`${running.url.replace(/\/$/, "")}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })).json();
  const cards: { tool: string; summary: string; body: string }[] = [];
  const answering = setInterval(() => {
    for (const card of service.store.listApprovals("pending", 10)) {
      cards.push({ tool: card.action.tool, summary: card.action.summary, body: card.action.preview.body ?? "" });
      service.runControl.decideApproval(card.id, card.action.tool === "send_text" ? decision ?? "deny" : "once");
    }
  }, 50);
  t.after(() => clearInterval(answering));
  const made = await call("POST", "/api/plans", { task, sessionId });
  await call("POST", `/api/plans/${made.plan.id}/approve`);
  let got: any;
  for (let i = 0; i < 1200; i += 1) {
    got = await call("GET", `/api/plans/${made.plan.id}`);
    if (got.lastRun !== undefined && got.plan.state !== "running") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return { got, cards, asked: Object.keys(got.plan.done ?? {}).join(), file: readFileSync(join(work, "src", "login.js"), "utf8") };
}

test("the job build 8 failed finishes: asked once, edited, checked, tests run", { timeout: 120_000 }, async (t) => {
  const { got, cards, file } = await job(t, "once");
  assert.equal(got.lastRun.status, "ran", got.lastRun.reason);
  assert.match(file, /Forgot your password/);
  assert.match(got.plan.done["s1-verify"] ?? "", /Forgot your password, \$\{name\}\?[\s\S]*VERDICT: DONE/, JSON.stringify(got.plan.done));
  const sent = cards.filter((card) => card.tool === "send_text");
  assert.equal(sent.length, 1, JSON.stringify(cards));
  assert.equal(sent[0]!.body, TASK);
  assert.match(sent[0]!.summary, /^Send this to .+ and .+\? It says "password"\.$/);
  for (const name of ["Claude", "Antigravity"]) assert.match(sent[0]!.summary, new RegExp(name));
  assert.match(got.lastRun.reason, /Faraday ran `npm test` at the end, and it passed/);
});

test("Keep it here sends nothing", { timeout: 120_000 }, async (t) => {
  const { got, asked, file } = await job(t, "deny");
  assert.equal(got.lastRun.status, "stopped");
  assert.match(got.lastRun.reason, /keep the text that says "password".*the tests were not run/);
  assert.equal(asked, "");
  assert.doesNotMatch(file, /Forgot/);
});

test("a value typed after the word is never asked about or sent", { timeout: 120_000 }, async (t) => {
  const { got, cards, asked } = await job(t, "once", "my password is sunflower, update src/login.js");
  assert.equal(got.lastRun.status, "stopped");
  assert.equal(cards.length, 0, JSON.stringify(cards));
  assert.equal(asked, "");
});

test("the owner's words still block, an edited list blocks as before, and saved facts are unchanged", () => {
  const check = (text: string, keywords = SHIPPED, work = true): boolean => checkOutbound({ checks: true, keywords }, { text, work }).blocked;
  assert.equal(check("fix the zebra screen", [...SHIPPED, "zebra"]), true);
  assert.equal(check("fix the password screen", [...SHIPPED, "zebra"]), true);
  assert.equal(check("fix the password screen", SHIPPED, false), true);
  assert.equal(screenPerson({ checks: false, keywords: SHIPPED }, "my password is sunflower").kind, "send");
  assert.equal(checkOutbound(ON, { text: "hello", work: true, privateProject: true }).blocked, true);
});

test("in a chat with an online model, a typed value is blocked with no card", { timeout: 60_000 }, async () => {
  const online = await leakServer("done");
  const made = await makeService();
  const project = tempDir("faraday-ask-chat-");
  process.env.FAKE_ONLINE_KEY = "made-up-key-000000";
  made.service.config.updateModels({ ollamaUrl: "http://127.0.0.1:1", providers: [{ id: "online", label: "Online", kind: "openai", baseUrl: `http://127.0.0.1:${online.port}/v1`, model: "big-online", apiKeyEnv: "FAKE_ONLINE_KEY", private: false }] });
  try {
    const id = made.service.sessions.createSession(made.service.sessions.addWorkspace({ path: project.dir }).id).id;
    await turn(made.service, id, "my password is sunflower", { route: "deep" });
    assert.equal(made.service.store.listApprovals("pending", 10).length, 0);
    assert.equal(online.sent.some((body) => body.includes("sunflower")), false);
  } finally {
    made.cleanup();
    project.cleanup();
    online.close();
  }
});

test("loosely written passwords: with digits they are kept, a plain word is unclear, sentences pass", () => {
  for (const text of ["// password is hunter2", "// pw: hunter2", 'log("password is hunter2");', "The password for the router is hunter2"]) {
    assert.equal(holdsSecret("src/a.js", text, SHIPPED, false), true, text);
    assert.equal(checkOutbound(ON, { text, work: true }).blocked, true, text);
  }
  for (const text of ["# the admin password: sunflower", "const a = 1; // password is sunflower"]) {
    assert.equal(holdsSecret("src/a.js", text, SHIPPED), true, text);
    assert.equal(holdsSecret("src/a.js", text, SHIPPED, false), false, text);
  }
  for (const text of ["// forgets their password.", "// password is required", 'throw new Error("password is required");', "const password = readPassword();", "  password: userPassword,", "return `Forgot your password, ${name}?`;", '"password": "Password",']) {
    assert.equal(holdsSecret("src/a.js", text, SHIPPED), false, text);
  }
});

test("the block message names the word and never the value", () => {
  for (const [text, value] of [["my password is sunflower", "sunflower"], ["// pw: hunter2", "hunter2"]] as const) {
    const got = checkOutbound(ON, { text, work: true });
    assert.match(got.reason, /"(password|pw)"/, got.reason);
    assert.equal(got.reason.includes(value), false);
  }
});

test("one answer covers the helpers the card named, and another helper asks again", async () => {
  const cards: string[] = [];
  const asker = { proposeApproval: async (action: { summary: string }) => (cards.push(action.summary), true) };
  const send = (to: string[]) => maySendTyped(asker, { policy: ON, to, text: TASK, sessionId: "s", runId: "run_names", canAsk: true });
  await send(["Claude Code", "Antigravity CLI"]);
  await send(["Antigravity CLI"]);
  assert.equal(cards.length, 1);
  await send(["Claude Code", "Copilot"]);
  assert.deepEqual(cards, ['Send this to Claude Code and Antigravity CLI? It says "password".', 'Send this to Claude Code and Copilot? It says "password".']);
});

const UNCLEAR = { "setup.js": "// the admin password: sunflower\nexport const port = 1;\n" };

test("an unclear line in a file is shown on a card before the file is copied", { timeout: 120_000 }, async (t) => {
  const { got, cards } = await job(t, "once", "tidy up src/login.js", UNCLEAR);
  assert.equal(got.lastRun.status, "ran", got.lastRun.reason);
  const sent = cards.filter((card) => card.tool === "send_text");
  assert.equal(sent.length, 1, JSON.stringify(cards));
  assert.match(sent[0]!.body, /setup\.js:1: \/\/ the admin password: sunflower/);
});

test("kept here, that file stays out and is named, and the rest of the job goes on", { timeout: 120_000 }, async (t) => {
  const { got } = await job(t, "deny", "tidy up src/login.js", UNCLEAR);
  assert.equal(got.lastRun.status, "ran", got.lastRun.reason);
  assert.match(got.lastRun.reason, /left out of the helper's copy.*setup\.js/);
});
