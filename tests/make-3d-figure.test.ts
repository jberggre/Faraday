// make_3d_model for characters: a stand-in ComfyUI and Blender, so nothing here uses the graphics card.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { probeSandbox } from "@faraday/sys";
import { approvedConcept, approvedPictureHint, isFigureRequest, isProtected, runBlender, subjectOf, withoutPixal3d, type FigureComfy, type FigureDeps } from "../packages/kernel/src/make3dFigure.ts";
import { make3dModel } from "../packages/kernel/src/make3dModel.ts";
import { makeEntry, partText, readZip, writeZip } from "../packages/kernel/src/office/zip.ts";
import { createFakeServer } from "./helpers/fakeServer.ts";
import { scriptedRun, type Sent } from "./helpers/scriptedRun.ts";
import { tempDir } from "./helpers.ts";

const PNG = Buffer.from("89504e470d0a1a0a00", "hex");
const SETTINGS = { enabled: true, confirmed: true, url: "http://127.0.0.1:1", workflow: "default", checkpoint: "", timeLimitMinutes: 10 };

function fakeTools(dir: string): string {
  mkdirSync(join(dir, "workflows"), { recursive: true });
  mkdirSync(join(dir, "src/ai"), { recursive: true });
  writeFileSync(join(dir, "src/ai/cleanup.py"), "");
  writeFileSync(join(dir, "workflows/photo-clean-edit.json"), JSON.stringify({ "1": { class_type: "Draw", inputs: { image: "{{IMAGE_0}}", prompt: "{{PROMPT}}", seed: "{{SEED}}" } } }));
  writeFileSync(join(dir, "workflows/trellis2-single.json"), JSON.stringify({ "1": { class_type: "Mesh", inputs: { image: "{{IMAGE_0}}", size: "{{RESOLUTION}}" } } }));
  return dir;
}

function setup(over: Partial<FigureDeps> = {}, report: object | null = { ok: true, bboxMm: { x: 50, y: 60, z: 80 }, filaments: ["#ffffff", "#ff0000"] }, ran = { exitCode: 0 as number | null, timedOut: false }) {
  const tmp = tempDir();
  const project = join(tmp.dir, "project");
  mkdirSync(project);
  const envs: Array<Record<string, string>> = [];
  const graphs: Array<Record<string, { inputs: Record<string, unknown> }>> = [];
  const comfy: FigureComfy = {
    url: "fake",
    upload: async (name) => name,
    stats: async () => ({}),
    objectInfo: async () => ({ Draw: { python_module: "nodes" }, Mesh: { python_module: "nodes" } }),
    queue: async () => ({ queue_running: [], queue_pending: [] }),
    submit: async (graph) => String(graphs.push(graph as (typeof graphs)[number])),
    history: async (id) => ({ outputs: { "9": { images: [{ filename: Number(id) === 1 ? "a.png" : "a.glb", subfolder: "", type: "output" }] } } }),
    view: async () => PNG,
    interrupt: async () => {},
    deleteQueued: async () => {},
    forget: async () => {},
    tempDir: async () => null,
  };
  const blender: FigureDeps["blender"] = async (dir, _file, _args, env) => {
    envs.push(env);
    if (!report) return ran;
    writeFileSync(join(dir, "report.json"), JSON.stringify(report));
    writeFileSync(join(dir, "figure.stl"), "solid");
    writeFileSync(join(dir, "figure-color.3mf"), writeZip([makeEntry("Metadata/project_settings.config", JSON.stringify({ layer_height: "0.12", keep: "1" }))]));
    return ran;
  };
  const figure: FigureDeps = { comfy, settings: SETTINGS, privateChat: false, toolsDir: fakeTools(join(tmp.dir, "tools")), blenderPath: "/bin/true", blender, ...over };
  const model = { reply: "" };
  const call = (request: string, picture?: string) => make3dModel({ figure, chat: async () => { if (!model.reply) throw new Error("the code route"); return model.reply; }, search: async () => "", look: async () => "" }, project, request, picture);
  return { tmp, project, graphs, envs, model, comfy, call };
}

test("step 1 draws the concept picture and ends the run", async () => {
  const s = setup();
  const result = await s.call("make me a cute bunny to 3D print");
  assert.equal(result.ok, true, result.output);
  assert.equal(result.final, result.output);
  assert.match(result.output, /3d-models\/cute-bunny\/concept\.png/);
  assert.ok(existsSync(join(s.project, "3d-models/cute-bunny/concept.png")));
  assert.equal(s.graphs.length, 1);
  assert.match(String(s.graphs[0]?.["1"]?.inputs.prompt), /^Product photo of a cute bunny figurine in exactly four/);
  assert.equal(typeof s.graphs[0]?.["1"]?.inputs.seed, "number");
  s.tmp.cleanup();
});

test("step 2 builds, tunes the print file and says made", async () => {
  const s = setup();
  await s.call("a cute bunny");
  const result = await s.call("build the 3D model", "3d-models/cute-bunny/concept.png");
  assert.equal(result.ok, true, result.output);
  assert.match(result.final ?? "", /^Made "Cute bunny", 50 x 60 x 80 mm/);
  assert.equal(s.graphs[1]?.["1"]?.inputs.size, 1536);
  const dir = join(s.project, "3d-models/cute-bunny");
  const config = JSON.parse(partText(readZip(readFileSync(join(dir, "figure-color.3mf"))), "Metadata/project_settings.config") ?? "{}");
  assert.deepEqual(config, { layer_height: "0.2", keep: "1", flush_into_infill: "1", flush_into_support: "1", flush_multiplier: "0.6" });
  assert.match(readFileSync(join(dir, "listing.md"), "utf8"), /A 3D printed figurine: a cute bunny/);
  s.tmp.cleanup();
});

test("the four colors asked for in step 1 are the ones the color split is given", async () => {
  const chosen = [["tan", "#b9834f"], ["bright red", "#d32f2f"], ["pink", "#f48fb1"], ["black", "#111111"]].map(([name, hex]) => ({ name, hex }));
  for (const [reply, names, palette] of [
    [`Here: ${JSON.stringify(chosen)}`, "tan, bright red, pink, black", "#b9834f,#d32f2f,#f48fb1,#111111"],
    ['[{"name":"red","hex":"nonsense"}]', "cream white, warm tan, bright red, black", "#f2e8d5,#b9834f,#d32f2f,#1a1a1a"],
  ] as const) {
    const s = setup();
    s.model.reply = reply;
    await s.call("a bear with a heart");
    assert.ok(String(s.graphs[0]?.["1"]?.inputs.prompt).includes(`flat colors: ${names}.`));
    await s.call("build it", "3d-models/bear-with-a-heart/concept.png");
    assert.equal(s.envs[0]?.PALETTE, palette);
    assert.match(s.envs[0]?.FIGURE_AI ?? "", /tools\/src\/ai$/);
    s.tmp.cleanup();
  }
});

test("step 2 refuses pictures outside 3d-models and links", async () => {
  const s = setup();
  await s.call("a cute bunny");
  const models = join(s.project, "3d-models");
  writeFileSync(join(s.tmp.dir, "concept.png"), PNG);
  mkdirSync(join(models, "linked-file"));
  symlinkSync(join(s.tmp.dir, "concept.png"), join(models, "linked-file/concept.png"));
  cpSync(join(models, "cute-bunny"), join(s.tmp.dir, "outside"), { recursive: true });
  symlinkSync(join(s.tmp.dir, "outside"), join(models, "linked-folder"));
  for (const picture of ["../concept.png", join(s.tmp.dir, "concept.png"), "3d-models/../../concept.png", "3d-models/linked-file/concept.png", "3d-models/linked-folder/concept.png", "3d-models/none/concept.png"]) {
    const result = await s.call("build it", picture);
    assert.equal(result.ok, false, picture);
    assert.match(result.output, /must be a concept\.png/, picture);
  }
  assert.equal(s.graphs.length, 1);
  assert.deepEqual(readdirSync(join(s.tmp.dir, "outside")).sort(), ["concept.json", "concept.png"]);
  s.tmp.cleanup();
});

test("step 2 reports failure when the checks fail or never ran, even over an old good report", async () => {
  for (const report of [{ ok: false, reasons: ["wall thinner than minimum"] }, null]) {
    const s = setup({}, report);
    await s.call("a cute bunny");
    writeFileSync(join(s.project, "3d-models/cute-bunny/report.json"), '{"ok":true}');
    const result = await s.call("build it", "3d-models/cute-bunny/concept.png");
    assert.equal(result.ok, false);
    assert.match(result.final ?? "", report ? /No 3D model was made[\s\S]*wall thinner/ : /nothing was checked/);
    assert.doesNotMatch(result.output, /^Made/);
    s.tmp.cleanup();
  }
});

test("private chats, pictures off, known characters and missing tools are refused before anything is queued", async () => {
  for (const [over, request, said] of [
    [{ privateChat: true }, "a bunny", /private/],
    [{ settings: { ...SETTINGS, enabled: false } }, "a bunny", /pictures are off/],
    [{}, "a Pikachu figurine", /someone else's character/],
    [{ toolsDir: "/nowhere" }, "a bunny", /figure tools are not in/],
  ] as const) {
    const s = setup(over);
    const result = await s.call(request);
    assert.match(result.output, said);
    assert.equal(s.graphs.length, 0);
    s.tmp.cleanup();
  }
});

test("boxes and ornaments take the code route, characters the figure route", async () => {
  for (const figure of ["a bunny", "a goat for Lunar New Year", "a gnome holding a clover", "our mascot", "a dragon"]) assert.equal(isFigureRequest(figure), true, figure);
  for (const object of ["a box", "a bunny ornament", "a Valentine's gift", "a cat food holder", "a dog tag", "a coaster", "a phone stand"]) assert.equal(isFigureRequest(object), false, object);
  const s = setup();
  assert.match((await s.call("a small box")).output, /the code route/);
  assert.equal((await s.call("a bunny")).ok, true);
  s.tmp.cleanup();
});

test("only the owner's own go-ahead, after an earlier run's picture, approves the build", () => {
  const turn = (runId: string, prompt: string, over: object = {}) => ({ type: "turn.started", runId, data: { prompt, ...over } });
  const drawn = (runId: string, name = "bunny") => ({ type: "tool.finished", runId, data: { name: "make_3d_model", ok: true, output: `I drew a concept picture: 3d-models/${name}/concept.png\nOpen it.` } });
  const failedBuild = { type: "tool.finished", runId: "r2", data: { name: "make_3d_model", ok: false, output: "No 3D model was made." } };
  const first = [turn("r1", "make me a bunny"), drawn("r1")];
  const bunny = "3d-models/bunny/concept.png";
  for (const yes of ["go ahead", "build the 3D model", "Looks great, go ahead!", "yes", `build the 3D model (${bunny})`]) assert.equal(approvedConcept([...first, turn("now", yes)], "now"), bunny, yes);
  for (const no of ["don't build it", "looks good but make the ears bigger", "make me a goat", "build the 3D model (3d-models/other/concept.png)", ""]) assert.equal(approvedConcept([...first, turn("now", no)], "now"), null, no);
  // A retry after a failed build still counts; anything else said in between does not.
  assert.equal(approvedConcept([...first, turn("r2", "go ahead"), failedBuild, turn("now", "go ahead")], "now"), bunny);
  const built = { type: "tool.finished", runId: "r2", data: { name: "make_3d_model", ok: true, output: "Made \"Bunny\"." } };
  assert.equal(approvedConcept([...first, turn("r2", "go ahead"), built, turn("now", "looks great!")], "now"), null);
  const rejected = [...first, turn("r2", "no, I don't like it")];
  assert.equal(approvedConcept([...rejected, turn("now", "build the 3D model")], "now"), null);
  assert.equal(approvedPictureHint([...rejected, turn("now", "make me a 3D model of a box")], "now", true), null);
  assert.equal(approvedConcept([...rejected, turn("now", `build the 3D model (${bunny})`)], "now"), bunny);
  // Only the newest picture, never one from this run, never unattended, never one that is only on disk.
  assert.equal(approvedConcept([...first, turn("r2", "a goat"), drawn("r2", "goat"), turn("now", `build it (${bunny})`)], "now"), null);
  assert.equal(approvedConcept([turn("now", "go ahead"), drawn("now")], "now"), null);
  assert.equal(approvedConcept([...first, turn("now", "go ahead", { unattended: true })], "now"), null);
  assert.equal(approvedConcept([turn("now", `build the 3D model (${bunny})`)], "now"), null);
  assert.match(approvedPictureHint([...first, turn("now", "go ahead")], "now", false) ?? "", /"picture": "3d-models\/bunny\/concept\.png"/);
  assert.match(approvedPictureHint([...first, turn("now", "this one is fine, make the 3D model")], "now", true) ?? "", /built only after the owner says/);
});

test("what is named first decides, not later details", () => {
  for (const figure of ["A hedgehog figurine holding an acorn, suitable for printing. Desk ornament size, stable base or stand.", "a bear figurine with a sign", "a cute gnome on a round display stand"]) assert.equal(isFigureRequest(figure), true, figure);
  for (const object of ["a pen holder shaped like a cat", "a Chinese character sign", "a box for my dog"]) assert.equal(isFigureRequest(object), false, object);
});

test("boxes, signs, trays and dishes are never figures", () => {
  for (const object of ["a sign with Chinese characters", "a desk sign (10 characters)", "a box for action figures", "a display case for figurines", "a sign with our mascot", "a figure-8 tray", "a storage box for Lego figures", "cat food dishes", "a wireless mouse dock", "a mouse wrist rest"]) {
    assert.equal(isFigureRequest(object), false, object);
    assert.equal(isProtected(object), false, object);
  }
  assert.equal(isFigureRequest("a mouse holding cheese"), true);
});

test("a Blender crash or timeout is a failure even after a good report", async () => {
  for (const [ran, said] of [[{ exitCode: 1, timedOut: false }, /stopped with an error/], [{ exitCode: null, timedOut: true }, /ran out of time/]] as const) {
    const s = setup({}, { ok: true }, ran);
    await s.call("a cute bunny");
    const result = await s.call("build it", "3d-models/cute-bunny/concept.png");
    assert.equal(result.ok, false);
    assert.match(result.output, said);
    s.tmp.cleanup();
  }
});

const noSandbox = (await probeSandbox()).proven ? false : "the sandbox does not work here";

test("Blender's sandbox has no network and cannot read keys", { skip: noSandbox }, async () => {
  const tmp = tempDir();
  const [dir, data] = [join(tmp.dir, "figure"), join(tmp.dir, "data")];
  mkdirSync(dir);
  mkdirSync(data);
  writeFileSync(join(data, "secrets.json"), "KEY");
  const ran = await runBlender(dir, "/bin/sh", ["-c", `cat ${join(data, "secrets.json")} ${homedir()}/.bashrc > seen 2>/dev/null; cat /proc/net/dev > net`], {}, { dataDir: data, roBinds: [] });
  assert.equal(ran.timedOut, false);
  assert.equal(readFileSync(join(dir, "seen"), "utf8"), "");
  assert.deepEqual(readFileSync(join(dir, "net"), "utf8").split("\n").slice(2).filter(Boolean).map((line) => line.split(":")[0]?.trim()), ["lo"]);
  tmp.cleanup();
});

test("the queued mesh graph holds nothing from Pixal3D and no dangling link", () => {
  const node = (class_type: string, inputs: Record<string, unknown> = {}) => ({ class_type, inputs });
  const graph = withoutPixal3d({
    "40": node("UNETLoader", { unet_name: "trellis_2.safetensors" }), "319": node("UNETLoader", { unet_name: "pixal3d_int8.safetensors" }),
    "55": node("LoadMoGeModel"), "56": node("MoGeInference", { moge_model: ["55", 0] }), "242": node("MoGeGeometryToFOV", { moge_geometry: ["56", 0] }),
    "298": node("Pixal3DConditioning", { camera_angle_x: ["242", 0] }), "299": node("Trellis2Conditioning"), "316": node("PrimitiveBoolean", { value: true }),
    "314": node("ComfySwitchNode", { switch: ["316", 0], on_false: ["298", 0], on_true: ["299", 0] }),
    "315": node("ComfySwitchNode", { switch: ["316", 0], on_false: ["298", 1], on_true: ["299", 1] }),
    "318": node("ComfySwitchNode", { switch: ["316", 0], on_false: ["319", 0], on_true: ["40", 0] }),
    "3": node("KSampler", { positive: ["314", 0], negative: ["315", 0], model: ["318", 0], steps: 12 }),
  });
  assert.deepEqual(graph["3"]?.inputs, { positive: ["299", 0], negative: ["299", 1], model: ["40", 0], steps: 12 });
  assert.deepEqual(Object.values(graph).filter((n) => /MoGe|Pixal3D|Switch/.test(n.class_type) || /pixal3d/.test(String(n.inputs.unet_name))), []);
  for (const n of Object.values(graph)) for (const value of Object.values(n.inputs)) if (Array.isArray(value)) assert.ok(graph[String(value[0])], String(value[0]));
});

test("the picture is described without the reason it is wanted", () => {
  for (const request of ["Make me a bunny I can 3D print and sell in my shop.", "Make me a bunny that I can print and sell", "make me a bunny to 3D print and sell", "build me a 3d model of a bunny"]) assert.equal(subjectOf(request), "a bunny", request);
});

test("a mesh too big for the card is tried once more, smaller, and then said plainly", async () => {
  for (const failures of [1, 2]) {
    const s = setup();
    await s.call("a cute bunny");
    const history = s.comfy.history;
    s.comfy.history = async (id) => (Number(id) > 1 && Number(id) <= 1 + failures
      ? { status: { status_str: "error", messages: [["execution_error", { exception_type: "torch.OutOfMemoryError", exception_message: "Tried to allocate tensor" }]] } }
      : history(id));
    const result = await s.call("build it", "3d-models/cute-bunny/concept.png");
    assert.deepEqual(s.graphs.slice(1).map((graph) => graph["1"]?.inputs.size), [1536, 1024]);
    assert.equal(result.ok, failures === 1, result.output);
    if (failures === 2) assert.equal(result.final, "No 3D model was made. The graphics card ran out of memory. Close other programs that use it, then try again.");
    s.tmp.cleanup();
  }
});

const noOpenscad = existsSync("/usr/bin/openscad") ? false : "OpenSCAD is not installed, so the tool is not offered";

test("in a run, step 2 waits for the owner, and their go ahead reaches the model with the picture's path", { skip: noOpenscad }, async (t) => {
  const queued: string[] = [];
  const server = createFakeServer(async (req, res) => {
    const url = req.url ?? "";
    for await (const _ of req) { /* drained */ }
    const json = (body: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (url === "/object_info") return json({ Draw: { python_module: "nodes" }, Mesh: { python_module: "nodes" } });
    if (url === "/upload/image") return json({ name: "up.png" });
    if (url === "/prompt") return json({ prompt_id: String(queued.push(url)) });
    if (url.startsWith("/history/")) return json({ [url.slice(9)]: { outputs: { "9": { images: [{ filename: "a.png", subfolder: "", type: "output" }] } } } });
    if (url.startsWith("/view")) return void res.end(PNG);
    return json({});
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", () => ready()));
  const tools = tempDir();
  const before = { tools: process.env.FARADAY_FIGURE_TOOLS, blender: process.env.FARADAY_BLENDER };

  process.env.FARADAY_FIGURE_TOOLS = fakeTools(tools.dir);
  process.env.FARADAY_BLENDER = "/bin/true";
  t.after(async () => {
    for (const [key, value] of [["FARADAY_FIGURE_TOOLS", before.tools], ["FARADAY_BLENDER", before.blender]] as const) value === undefined ? delete process.env[key] : (process.env[key] = value);
    tools.cleanup();
    server.closeAllConnections?.();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const chat = await scriptedRun(t);
  const address = server.address();
  mkdirSync(chat.service.config.configDir, { recursive: true });
  // The card turns would read the real graphics card.
  writeFileSync(join(chat.service.config.configDir, "gpu-turns.json"), '{"enabled":false}');
  writeFileSync(join(chat.service.config.configDir, "pictures.json"), JSON.stringify({ ...SETTINGS, url: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}` }));

  const both = () => ({ calls: [{ name: "make_3d_model", arguments: { request: "a bunny" } }, { name: "make_3d_model", arguments: { request: "a bunny", picture: "3d-models/bunny/concept.png" } }] });
  const first = await chat.run(both, { route: "auto", text: "make me a bunny to 3D print" });
  assert.match(first.result.text, /^I drew a concept picture: 3d-models\/bunny\/concept\.png/, first.answers.join("\n"));
  assert.match(first.answers.join("\n"), /Not built/);
  assert.equal(queued.length, 1);

  const build = (sent: Sent) => (sent.messages.at(-1)?.role === "tool" ? { text: "ok" } : { calls: [{ name: "make_3d_model", arguments: { request: "build it", picture: "3d-models/bunny/concept.png" } }] });
  const say = (text: string) => chat.run(build, { route: "auto", text, sessionId: first.sessionId });
  const second = await say("go ahead");
  assert.ok(second.requests[0]?.messages.some((message) => message.content?.includes('"picture": "3d-models/bunny/concept.png"')));
  assert.doesNotMatch(second.answers.join("\n"), /Not built/);
  assert.equal(queued.length, 2, second.answers.join("\n"));
  // The model cannot build on its own say-so, nor on a yes that follows other talk.
  for (const text of ["what is the weather like", "yes"]) assert.match((await say(text)).answers.join("\n"), /Not built/, text);
  assert.equal(queued.length, 2);
});

const turn = (runId: string, prompt: string, over: object = {}) => ({ type: "turn.started", runId, data: { prompt, ...over } });
const note = (runId: string, text: string) => ({ type: "note", runId, data: { kind: "added", id: "a", text } });
const concept = (runId: string) => ({ type: "tool.finished", runId, data: { name: "make_3d_model", ok: true, output: "I drew a concept picture: 3d-models/bunny/concept.png" } });
const BUNNY = "3d-models/bunny/concept.png";

test("filler words alone never approve, and do not cancel the wait either", () => {
  const first = [turn("r1", "make me a bunny"), concept("r1")];
  for (const filler of ["ok", "Okay.", "please", "and", "now then", "ok, and now please"]) {
    assert.equal(approvedConcept([...first, turn("now", filler)], "now"), null, filler);
    assert.equal(approvedConcept([...first, turn("r2", filler), turn("now", "go ahead")], "now"), BUNNY, filler);
  }
  assert.equal(approvedConcept([...first, turn("now", "ok, go ahead please")], "now"), BUNNY);
});

test("a no from the phone or added during a run cancels", () => {
  const first = [turn("r1", "make me a bunny"), concept("r1")];
  const phoneNo = turn("r2", "no, don't build it", { unattended: true });
  assert.equal(approvedConcept([...first, phoneNo, turn("now", "go ahead")], "now"), null);
  assert.equal(approvedPictureHint([...first, phoneNo, turn("now", "a box")], "now", true), null);
  // While the picture was being drawn, in a later run, and in the approving run itself.
  assert.equal(approvedConcept([turn("r1", "a bunny"), note("r1", "wait, no"), concept("r1"), turn("now", "go ahead")], "now"), null);
  assert.equal(approvedConcept([...first, turn("r2", "what time is it"), note("r2", "wait, no"), turn("now", "go ahead")], "now"), null);
  for (const yes of ["go ahead", `build the 3D model (${BUNNY})`]) assert.equal(approvedConcept([...first, turn("now", yes), note("now", "wait, no")], "now"), null, yes);
  assert.equal(approvedConcept([...first, turn("now", "go ahead"), note("now", "please")], "now"), BUNNY);
  assert.equal(approvedConcept([...first, turn("now", "what next"), note("now", "go ahead")], "now"), null);
});

test("after a failed or stopped build only a plain build command approves again", () => {
  const first = [turn("r1", "a bunny"), concept("r1"), turn("r2", "go ahead")];
  const failedBuild = { type: "tool.finished", runId: "r2", data: { name: "make_3d_model", ok: false, output: "No 3D model was made." } };
  const stoppedBuild = { type: "tool.started", runId: "r2", data: { name: "make_3d_model", arguments: { request: "x", picture: BUNNY } } };
  for (const attempt of [failedBuild, stoppedBuild]) {
    for (const vague of ["ok", "yes", "great", "looks good", "sure, please"]) assert.equal(approvedConcept([...first, attempt, turn("now", vague)], "now"), null, vague);
    for (const clear of ["go ahead", "build it", "do it"]) assert.equal(approvedConcept([...first, attempt, turn("now", clear)], "now"), BUNNY, clear);
  }
});

test("a call that was turned down is not a failed build", () => {
  const events = [turn("r1", "a bunny"), concept("r1"), turn("r2", "ok"), { type: "tool.started", runId: "r2", data: { name: "make_3d_model", arguments: { picture: BUNNY } } }, { type: "tool.finished", runId: "r2", data: { name: "make_3d_model", ok: false, output: "Not built. The owner has to see it." } }, turn("now", "yes")];
  assert.equal(approvedConcept(events, "now"), BUNNY);
});

test("the concept picture and the preview are shown in the chat", async () => {
  const tmp = tempDir();
  const pictureDir = join(tmp.dir, "pictures");
  const base = setup({ pictureDir });
  const drawn = await base.call("a cute bunny");
  assert.equal(drawn.artifact?.kind, "picture");
  const record = JSON.parse(drawn.artifact?.body ?? "{}");
  assert.match(record.id, /^pic-[a-z0-9]{6,40}$/);
  assert.equal(record.state, "done");
  assert.equal(record.fixed, true);
  assert.deepEqual(readFileSync(join(pictureDir, `${record.id}.png`)), PNG);
  assert.ok(existsSync(join(base.project, "3d-models/cute-bunny/concept.png")));
  const s = setup({ pictureDir, blender: async (dir) => {
    for (const [file, data] of [["report.json", '{"ok":true}'], ["figure.stl", "solid"], ["preview.png", PNG]] as const) writeFileSync(join(dir, file), data);
    return { exitCode: 0, timedOut: false };
  } });
  await s.call("a cute bunny");
  const built = await s.call("build it", "3d-models/cute-bunny/concept.png");
  assert.equal(built.ok, true, built.output);
  assert.equal(built.artifact?.kind, "document");
  assert.equal(built.extraArtifact?.kind, "picture");
  assert.ok(existsSync(join(pictureDir, `${JSON.parse(built.extraArtifact?.body ?? "{}").id}.png`)));
  for (const t of [tmp, base.tmp, s.tmp]) t.cleanup();
});

test("a failed or stopped rebuild leaves the earlier good figure", async () => {
  const s = setup();
  await s.call("a cute bunny");
  const picture = "3d-models/cute-bunny/concept.png";
  assert.equal((await s.call("build it", picture)).ok, true);
  const dir = join(s.project, "3d-models/cute-bunny");
  const kept = () => ["figure.stl", "figure-color.3mf", "report.json", "listing.md"].map((f) => readFileSync(join(dir, f)).toString("base64"));
  assert.equal(existsSync(join(dir, "mesh.glb")), false);
  const before = kept();
  s.comfy.view = async () => { throw new Error("the card is gone"); };
  assert.equal((await s.call("build it", picture)).ok, false);
  assert.deepEqual(kept(), before);
  s.tmp.cleanup();
});

test("a link planted during a long render is not written through", async () => {
  const s = setup();
  await s.call("a cute bunny");
  const dir = join(s.project, "3d-models/cute-bunny");
  const victim = join(s.tmp.dir, "victim");
  writeFileSync(victim, "mine");
  const view = s.comfy.view;
  let work = "";
  s.comfy.view = async (...args) => {
    work = join(dir, readdirSync(dir).find((name) => name.startsWith("try-")) ?? ".");
    symlinkSync(victim, join(work, "mesh.glb"));
    symlinkSync(victim, join(dir, "mesh.glb"));
    return view(...args);
  };
  const blender: FigureDeps["blender"] = async (at) => {
    writeFileSync(join(at, "report.json"), '{"ok":true}');
    writeFileSync(join(at, "figure.stl"), "solid");
    symlinkSync(victim, join(at, "listing.md"));
    symlinkSync(victim, join(dir, "listing.md"));
    return { exitCode: 0, timedOut: false };
  };
  const result = await make3dModel({ figure: { comfy: s.comfy, settings: SETTINGS, privateChat: false, toolsDir: join(s.tmp.dir, "tools"), blenderPath: "/bin/true", blender }, chat: async () => "", search: async () => "", look: async () => "" }, s.project, "build it", "3d-models/cute-bunny/concept.png");
  assert.equal(result.ok, true, result.output);
  assert.equal(readFileSync(victim, "utf8"), "mine");
  assert.match(readFileSync(join(dir, "listing.md"), "utf8"), /figurine/);
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith("try-")), []);
  s.tmp.cleanup();
});
