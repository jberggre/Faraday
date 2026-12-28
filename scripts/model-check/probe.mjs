// What the jobs cannot show: a change of Library topic mid-chat, the helper taking its turn between two replies, and
// a subagent reading long files. speed.mjs runs these. Prints one line of JSON: passed, runs, firstWordMs, ms.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PROBED = ["library-last", "helper-model", "helper-settings", "subagent-trim"];
const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : fallback);

const filler = (word, lines) => Array.from({ length: lines }, (_, at) => `Line ${at + 1} of the ${word} log: nothing unusual happened that day.`).join("\n");

async function probe(kind, { model, on, root, ollama, comfy }) {
  const { FaradayService } = await import("../../packages/kernel/src/index.ts");
  const data = join(root, "data"), folder = join(root, "folder");
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(data, "config"), { recursive: true });
  mkdirSync(folder, { recursive: true });
  const service = new FaradayService({ dataDir: data, seedSample: false, startScheduler: false });
  try {
    await service.init();
    service.config.updateModels({ ollamaUrl: ollama, localModel: model, localContextWindow: 32768, localTimeoutMs: 420_000, profiles: on ? { [model]: { speed: [on] } } : {} });
    for (const at of [data, join(data, "config")]) writeFileSync(join(at, "gpu-turns.json"), JSON.stringify({ enabled: true, comfyUrl: comfy }));
    service.gateway.invalidateLocalProbe();
    const words = [];
    const resolveModel = service.gateway.resolve.bind(service.gateway);
    const wrapped = new WeakSet();
    service.gateway.resolve = async (...a) => {
      const found = await resolveModel(...a);
      if (found.adapter.kind !== "local") throw new Error("Only a local model may be used.");
      if (!wrapped.has(found.adapter)) {
        wrapped.add(found.adapter);
        const chat = found.adapter.chat.bind(found.adapter);
        found.adapter.chat = async (request, onDelta) => {
          const response = await chat(request, onDelta);
          words.push(response.ttftMs);
          return response;
        };
      }
      return found;
    };
    const workspace = service.sessions.addWorkspace({ path: folder, name: "Probe" });
    const session = service.sessions.createSession(workspace.id);
    const ask = async (text) => {
      const handle = service.runControl.startTurn(session.id, { text, mode: "ask" }, { approve: async () => "deny" });
      return service.runControl.waitForRun(handle.runId);
    };
    let passed, started, first;
    if (kind === "library") {
      service.memory.addKnowledge({ title: "Tides notes", body: `The harbour code word is MARLIN.\n${filler("tides", 50)}` });
      service.memory.addKnowledge({ title: "Bread notes", body: `The bakery code word is RYE.\n${filler("bread", 50)}` });
      await ask(`Keep this in mind.\n${filler("garden", 250)}\nWhat is the harbour code word in the tides notes?`);
      words.length = 0;
      started = Date.now();
      const second = await ask("And what is the bakery code word in the bread notes?");
      passed = /RYE/i.test(second.text ?? "");
      first = words[0];
    } else if (kind === "helper") {
      const { helperAdapter } = await import("../../apps/daemon/src/suggestionRoutes.ts");
      const say = async (adapter) => (await adapter.chat({ messages: [{ role: "user", content: "Say ready." }], tools: [], workspace, mode: "ask", privateMode: true, think: false })).text;
      const main = async () => (await service.gateway.resolve("private", true)).adapter;
      await say(await main());
      words.length = 0;
      started = Date.now();
      const helper = await say(await helperAdapter(service));
      const back = await say(await main());
      passed = helper.length > 0 && back.length > 0;
      first = words.at(-1);
    } else {
      const codes = ["OTTER", "HERON", "BADGER", "PLOVER"];
      codes.forEach((code, at) => writeFileSync(join(folder, `part${at + 1}.txt`), `The code word of this file is ${code}.\n${filler("work", 230)}`));
      started = Date.now();
      const result = await ask("Use the subagent tool once: have it read part1.txt, part2.txt, part3.txt and part4.txt and report the code word of each. Then tell me the four code words.");
      passed = codes.every((code) => (result.text ?? "").includes(code));
      first = words[0];
    }
    return { passed, ms: Date.now() - started, firstWordMs: first };
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1]?.endsWith("probe.mjs")) {
  for (const key of Object.keys(process.env)) if (/_API_KEY$|_TOKEN$/.test(key)) delete process.env[key];
  process.env.FARADAY_NO_HELPER_PROBE = "1";
  const name = opt("switch", "");
  const kind = name === "library-last" ? "library" : name === "helper-model" ? "helper" : "subagent";
  const rows = [];
  for (let rep = 0; rep < Number(opt("reps", 3)); rep++) rows.push(await probe(kind, { model: opt("model", ""), on: opt("arm", "off") === "off" ? "" : name, root: join(opt("work", "."), `probe-${process.pid}`), ollama: opt("ollama", "http://127.0.0.1:11434"), comfy: opt("comfy", "http://127.0.0.1:8188") }));
  const median = (key) => rows.map((row) => row[key]).filter((value) => typeof value === "number").sort((a, b) => a - b)[Math.floor((rows.length - 1) / 2)];
  console.log(JSON.stringify({ passed: rows.filter((row) => row.passed).length, runs: rows.length, firstWordMs: median("firstWordMs"), ms: median("ms") }));
  process.exit(0);
}
