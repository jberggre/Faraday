// The picture-to-3D half of make_3d_model, for characters and animals. Step 1 draws a concept picture with ComfyUI and
// stops so the owner can look. Step 2, in a later run, turns that picture into a mesh (TRELLIS.2), and Blender cleans it,
// splits the colors and checks that it prints. Workflows and cleanup script come from a separate figure-tools folder.
import { randomBytes, randomInt } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { clampText } from "@faraday/protocol";
import { helperSandboxArgs, probeSandbox, runExec } from "@faraday/sys";
import { partText, readZip, setPart, writeZip } from "./office/zip.ts";
import { canAimInterrupt, checkNodes, createComfyClient, MAX_TIME_LIMIT_MIN, type ApiWorkflow, type ComfyClient, type HistoryEntry, type PictureSettings } from "./pictureComfy.ts";
import { runComfyJob } from "./pictureRender.ts";
import type { ToolResult } from "./tools.ts";

export const MODELS_FOLDER = "3d-models";
const CONCEPT_MARK = "I drew a concept picture:";
const PICTURE_PATH = /3d-models\/[a-z0-9-]+\/concept\.png/;
const PNG = "89504e470d0a1a0a";
const BLENDER_TIMEOUT_MS = 15 * 60_000;

const EXPLICIT = /\b(?:figurines?|figures?(?! out)|characters?|mascots?|statues?)\b/i;
const OBJECT = /\b(?:box(?:es)?|case|plaque|ornament|sign|holder|coaster|key ?chain|key ?ring|tag|stand(?! (?:up|ing))|tray|planter|pot|vase|bookmark|magnet|bowl|dish(?:es)?|frame|hook|organi[sz]er|clip|cutter|stamp|topper|lamp|lid|bank|bracket|mount)s?\b/i;
const CREATURE = /\b(?:animals?|creatures?|pets?|bunny|bunnies|rabbits?|goats?|bears?|teddy|gnomes?|dragons?|cats?|kittens?|kitty|dogs?|puppy|puppies|fox(?:es)?|owls?|frogs?|ducks?|chicks?|pigs?|cows?|horses?|pony|sheep|lambs?|elephants?|lions?|tigers?|monkeys?|pandas?|penguins?|turtles?|dinosaurs?|unicorns?|octopus|whales?|sharks?|snakes?|bees?|mouse(?! (?:dock|rest|pad|wrist|trap))|mice|hamsters?|deer|reindeer|snowman|santa|elf|leprechaun|fairy|robots?|monsters?|ghosts?|dolls?)\b/i;
const PROTECTED = /\b(?:disney|pixar|pok[eé]mon|pikachu|mickey|minnie|mario|luigi|sonic|hello kitty|sanrio|kuromi|star wars|yoda|grogu|marvel|spider-?man|batman|superman|paw patrol|bluey|peppa|snoopy|winnie|pooh|elsa|olaf|stitch|minions?|shrek|totoro|kirby|zelda|nintendo|naruto|barbie|lego|squishmallows?|harry potter|paddington|garfield|spongebob|simpsons)\b/i;

/** The words naming what is made come first; later details ("a hedgehog figurine, on a stable display stand") must not decide. */
const namedThing = (request: string): string => {
  const head = request.split(/[.:;,]|\b(?:with|holding|on|for|that|and|which|in|of|suitable)\b/i)[0].replace(/figure[- ]?8/gi, "");
  return EXPLICIT.test(head) || CREATURE.test(head) || OBJECT.test(head) ? head : request;
};

/** True when the request is for a character, animal or figure, not a box-like object OpenSCAD draws well. */
export const isFigureRequest = (request: string): boolean => {
  const thing = namedThing(request);
  return (EXPLICIT.test(thing) || CREATURE.test(thing)) && !OBJECT.test(thing);
};
export const isProtected = (request: string): boolean => PROTECTED.test(request) && !OBJECT.test(namedThing(request));

const FILLER = "ok|okay|please|now|and|then";
// Said outright: these ask for the build itself.
const COMMAND = "go ahead|do it|go for it|(?:build|make)(?: it| that| this| the (?:3[ -]?d )?(?:model|figure|figurine))";
const PRAISE = "yes|yep|yeah|sure|great|perfect|awesome|i love it|i like it|love it|looks (?:good|great|perfect)|that(?:'s| is) (?:good|great|perfect)";
/** Nothing but these words, and at least one that is not filler. */
const only = (words: string): RegExp => new RegExp(`^(?:(?:${words}|${FILLER})\\b[\\s,.!()-]*)+$`, "i");
const GO_AHEAD = only(`${PRAISE}|${COMMAND}`);
const FILLER_ONLY = only(FILLER);
const HAS_COMMAND = new RegExp(`\\b(?:${COMMAND})\\b`, "i");
interface PastEvent { type: string; runId?: string; data: Record<string, unknown> }

const withoutPath = (words: string): string => words.replace(new RegExp(`(?:\\b(?:from|with|for|using) )?[\`"(]*${PICTURE_PATH.source}[\`")]*`, "i"), "").trim();
const isGoAhead = (words: string): boolean => GO_AHEAD.test(withoutPath(words)) && !FILLER_ONLY.test(withoutPath(words));
/** Neither a yes nor a change of mind, so the picture keeps waiting. */
const isHarmless = (words: string): boolean => GO_AHEAD.test(withoutPath(words));
const typedIn = (event: PastEvent): string => String(event.data.typed ?? event.data.prompt ?? "");
const isAdded = (event: PastEvent): boolean => event.type === "note" && event.data.kind === "added";
const noted = (event: PastEvent): boolean => isAdded(event) && !isHarmless(String(event.data.text ?? ""));
const isBuild = (event: PastEvent): boolean => event.data.name === "make_3d_model" && ((event.type === "tool.finished" && event.data.ok !== true) || (event.type === "tool.started" && Boolean((event.data.arguments as { picture?: unknown } | undefined)?.picture)));

/** The latest concept picture from an earlier run, as recorded in the session. `stale`: something else has been said since. `tried`: a build of it did not succeed. */
function waitingConcept(events: ReadonlyArray<PastEvent>, runId: string): { picture: string; stale: boolean; tried: boolean } | null {
  const at = events.findLastIndex((event) => event.type === "tool.finished" && event.data.name === "make_3d_model" && event.data.ok === true && String(event.data.output).startsWith(CONCEPT_MARK));
  const drawn = events[at];
  const picture = drawn && drawn.runId !== runId ? PICTURE_PATH.exec(String(drawn.data.output))?.[0] : undefined;
  if (!drawn || !picture) return null;
  const after = events.slice(at + 1);
  // A call that was turned down built nothing.
  const refused = new Set(after.filter((event) => event.type === "tool.finished" && String(event.data.output).startsWith("Not built.")).map((event) => event.runId));
  // A no counts from anywhere, the phone included; a model built since also ends the wait, or "looks great" afterward would rebuild over it.
  const stale = after.some((event) => (event.type === "tool.finished" && event.data.name === "make_3d_model" && event.data.ok === true) || (event.type === "turn.started" && event.runId !== runId && event.runId !== drawn.runId && !isHarmless(typedIn(event))))
    // Added while it was being drawn, or at any time since.
    || events.some((event, i) => (i > at || event.runId === drawn.runId) && noted(event));
  return { picture, stale, tried: after.some((event) => event.runId !== runId && !refused.has(event.runId) && isBuild(event)) };
}

/** The picture the owner's own message in this run approves for building, or null. */
export function approvedConcept(events: ReadonlyArray<PastEvent>, runId: string): string | null {
  const turn = events.find((event) => event.type === "turn.started" && event.runId === runId);
  if (!turn || turn.data.unattended || !isGoAhead(typedIn(turn))) return null;
  // Taken back while this run was working.
  if (events.some((event) => event.runId === runId && noted(event))) return null;
  const concept = waitingConcept(events, runId);
  if (!concept || (concept.tried && !HAS_COMMAND.test(withoutPath(typedIn(turn))))) return null;
  // Naming the picture is clear enough even after other talk.
  const named = PICTURE_PATH.exec(typedIn(turn))?.[0];
  return (named ? named === concept.picture : !concept.stale) ? concept.picture : null;
}

/** What to tell the model while a concept picture waits for an answer; else null. `wants`: the words ask for a printable model. */
export function approvedPictureHint(events: ReadonlyArray<PastEvent>, runId: string, wants: boolean): string | null {
  const approved = approvedConcept(events, runId);
  if (approved) return `The owner approved the concept picture. Call make_3d_model now with { "request": "build the 3D model", "picture": "${approved}" }. Do not draw a new picture.`;
  const concept = waitingConcept(events, runId);
  if (!wants || !concept || concept.stale) return null;
  return `A concept picture is waiting at ${concept.picture}. If the owner wants it changed, call make_3d_model without picture and repeat the whole description plus the change. If this is something new, call it with their request only. It is built only after the owner says "build the 3D model".`;
}

export type FigureComfy = ComfyClient & { upload: (name: string, png: Buffer) => Promise<string> };

export interface FigureDeps {
  comfy: FigureComfy;
  settings: PictureSettings;
  /** A private chat, or one that has seen the owner's own files. */
  privateChat: boolean;
  /** Frees the card before a job is queued. */
  letGo?: (signal: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  toolsDir?: string;
  blenderPath?: string;
  blender?: typeof runBlender;
  /** Faraday's data folder, whose keys Blender must not see. */
  dataDir?: string;
  /** Where the chat's pictures are served from. A copy goes there so the owner sees it. */
  pictureDir?: string;
  /** The local model, asked which four colors suit the subject. */
  ask?: (messages: Array<{ role: "user"; content: string }>) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

export function createFigureComfy(url: string): FigureComfy {
  const comfy = createComfyClient(url, fetch, 60_000);
  return {
    ...comfy,
    async upload(name, png) {
      const form = new FormData();
      form.set("image", new Blob([new Uint8Array(png)], { type: "image/png" }), name);
      const res = await fetch(`${comfy.url}/upload/image`, { method: "POST", body: form, redirect: "error", signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`ComfyUI answered ${res.status} for the upload.`);
      return ((await res.json()) as { name: string }).name;
    },
  };
}

// The snap's own launcher does not start inside the sandbox; the program inside it does.
const findBlender = (): string | undefined => [process.env.FARADAY_BLENDER, "/snap/blender/current/blender", "/usr/bin/blender"].find((path) => path && existsSync(path));

/** No network, and an empty view: only the system, this figure's folder and what is listed in `roBinds` exist. */
export async function runBlender(dir: string, file: string, args: string[], env: Record<string, string>, view: { dataDir: string; roBinds: string[] }, signal?: AbortSignal): Promise<{ exitCode: number | null; timedOut: boolean }> {
  if (!(await probeSandbox()).proven) throw new Error("The safe sandbox is not working on this computer, so Blender was not run.");
  // Built here, not through runExec's `sandbox`, which would give a closed sandbox a way out through the proxy.
  return runExec({ file: "/usr/bin/bwrap", args: helperSandboxArgs(file, args, { workspaceDir: dir, closed: { dataDir: view.dataDir }, roBinds: view.roBinds }), cwd: dir, timeoutMs: BLENDER_TIMEOUT_MS, env: { PATH: "/usr/bin:/bin", HOME: "/tmp", LANG: "C.UTF-8", ...env }, signal });
}

/** The switch in the TRELLIS workflow can also pick Pixal3D, whose depth model (MoGe) is licensed non-commercial. */
export function withoutPixal3d(graph: ApiWorkflow): ApiWorkflow {
  const pixal = (id: unknown): boolean => {
    const node = graph[String(id)];
    return Boolean(node) && (/^(?:LoadMoGeModel|MoGe|Pixal3D)/.test(node!.class_type) || /pixal3d/i.test(String(node!.inputs.unet_name ?? "")));
  };
  const out: ApiWorkflow = {};
  // A switch with a Pixal3D side is replaced by its other side.
  const instead = new Map<string, unknown>();
  for (const [id, node] of Object.entries(graph)) {
    if (node.class_type !== "ComfySwitchNode") continue;
    const { on_false, on_true } = node.inputs as { on_false?: unknown[]; on_true?: unknown[] };
    if (pixal(on_false?.[0])) instead.set(id, on_true);
    else if (pixal(on_true?.[0])) instead.set(id, on_false);
  }
  for (const [id, node] of Object.entries(graph)) {
    if (pixal(id) || instead.has(id)) continue;
    out[id] = { ...node, inputs: Object.fromEntries(Object.entries(node.inputs).map(([key, value]) => [key, Array.isArray(value) ? instead.get(String(value[0])) ?? value : value])) };
  }
  return out;
}

const failed = (reason: string): ToolResult => {
  const text = `No 3D model was made. ${reason}`;
  return { ok: false, output: text, final: text };
};

function whitePng(size = 1024): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2], 8);
  const rows = Buffer.alloc((size * 3 + 1) * size, 0xff);
  for (let y = 0; y < size; y++) rows[y * (size * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from(PNG, "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** Puts the values where the workflow file has {{NAMES}}. A whole-string name keeps the value's type. */
function fill(node: unknown, values: Record<string, string | number>): unknown {
  if (Array.isArray(node)) return node.map((part) => fill(part, values));
  if (node && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([key, part]) => [key, fill(part, values)]));
  if (typeof node !== "string") return node;
  return values[node] ?? Object.entries(values).reduce((text, [key, value]) => text.replaceAll(key, String(value)), node);
}

class OutOfMemory extends Error {}

/** Runs one of the figure-tool workflows and fetches the file it saved. */
async function render(deps: FigureDeps, toolsDir: string, name: string, values: Record<string, string | number>, suffix: string, minutes: number): Promise<Buffer> {
  const signal = deps.signal ?? new AbortController().signal;
  const stats = await deps.comfy.stats().catch(() => { throw new Error(`ComfyUI is not answering at ${deps.comfy.url}. Start ComfyUI on this computer, then try again.`); });
  const graph = withoutPixal3d(fill(JSON.parse(readFileSync(join(toolsDir, "workflows", `${name}.json`), "utf8")), { ...values, "{{SEED}}": randomInt(2 ** 31), "{{ENGINE}}": "faraday" }) as ApiWorkflow);
  const refused = checkNodes(graph, await deps.comfy.objectInfo(), false);
  if (refused) throw new Error(refused);
  await deps.letGo?.(signal).catch(() => undefined);
  signal.throwIfAborted();
  const job = await runComfyJob(graph, `faraday-figure-${randomBytes(6).toString("hex")}`, { comfy: deps.comfy, canAim: canAimInterrupt(stats), signal, sleep: deps.sleep, deadline: Date.now() + minutes * 60_000, limitMinutes: minutes });
  if ("stopped" in job) throw new Error(`Stopped. ${job.stopped}`.trim());
  if ("error" in job) throw job.outOfMemory ? new OutOfMemory("The graphics card ran out of memory. Close other programs that use it, then try again.") : new Error(job.error);
  const saved = Object.values((job.done.outputs ?? {}) as Record<string, Record<string, unknown>>)
    .flatMap((out) => Object.values(out).flatMap((list) => (Array.isArray(list) ? list : [])))
    .filter((file): file is NonNullable<NonNullable<HistoryEntry["outputs"]>[string]["images"]>[number] => file?.type === "output" && String(file.filename).toLowerCase().endsWith(suffix))
    .at(-1);
  if (!saved) throw new Error(`ComfyUI finished without a ${suffix} file.`);
  return deps.comfy.view(saved.filename, saved.subfolder, saved.type);
}

export function subjectOf(request: string): string {
  return request
    .replace(/^\s*(?:(?:hey|ok|okay|please)[, ]+)*(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:(?:make|design|create|model|build|generate|give)(?: me| us)?|i (?:want|need)|i'd like)\s+/i, "")
    // Why they want it is not what it looks like.
    .replace(/\s+(?:that |which )?(?:i|we|people) (?:can|could|would|will)\b[^,.]*\b(?:print|sell|buy)\b[^,.]*/gi, "")
    .replace(/\s+(?:suitable )?(?:to|for|and) (?:3[ -]?d[ -]?)?(?:print(?:ing)?|sell(?:ing)?)\b[^,.]*/gi, "")
    .replace(/\b3[ -]?d[ -]?print(?:able|ed|ing)?\b|\b3[ -]?d model(?: of)?\b|\bstl(?: file)?(?: of)?\b/gi, "")
    .replace(/\s+/g, " ")
    .replace(/^(?:a|an) (?=(?:a|an) )/i, "")
    .replace(/[\s.!?,]+$/, "")
    .trim();
}

interface Color { name: string; hex: string }
const DEFAULT_COLORS: Color[] = [{ name: "cream white", hex: "#f2e8d5" }, { name: "warm tan", hex: "#b9834f" }, { name: "bright red", hex: "#d32f2f" }, { name: "black", hex: "#1a1a1a" }];

/** Four named, different colors, or null. Also guards what is read back from concept.json. */
function fourColors(value: unknown): Color[] | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const ok = value.every((c: Partial<Color> | null) => /^#[0-9a-f]{6}$/i.test(String(c?.hex)) && /^[a-z][a-z -]{1,29}$/i.test(String(c?.name)));
  return ok && new Set(value.map((c: Color) => c.hex.toLowerCase())).size === 4 ? (value as Color[]) : null;
}

async function chooseColors(deps: FigureDeps, subject: string): Promise<Color[]> {
  try {
    const reply = await deps.ask?.([{ role: "user", content: `Choose the four printer filament colors for a figurine of: ${subject}. Keep every color that description names. One of the four is black, for the eyes. The other three must differ strongly in both brightness and hue (never two tans or two browns), and each part that should stand out (such as a held heart, horns or eyes) needs its own. Reply with JSON only: [{"name":"bright red","hex":"#d32f2f"}, ...] with exactly four entries.` }]);
    return fourColors(JSON.parse(/\[[\s\S]*\]/.exec(reply ?? "")?.[0] ?? "null")) ?? DEFAULT_COLORS;
  } catch {
    deps.signal?.throwIfAborted();
    return DEFAULT_COLORS;
  }
}

/** A new folder under 3d-models, named after the subject. */
function newFolder(root: string, subject: string): string {
  const name = subject.toLowerCase().replace(/^(?:a|an|the) /, "").replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "") || "figure";
  for (let n = 1; ; n++) {
    const dir = join(root, n === 1 ? name : `${name}-${n}`);
    try {
      mkdirSync(dir);
      return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || n > 200) throw error;
    }
  }
}

/** The folder of a concept picture made earlier, or null for any other path, including links. */
function conceptFolder(workspacePath: string, picture: string): string | null {
  const path = relative(workspacePath, resolve(workspacePath, picture));
  if (!new RegExp(`^${PICTURE_PATH.source}$`).test(path)) return null;
  try {
    const real = join(realpathSync(workspacePath), path);
    if (realpathSync(join(workspacePath, path)) !== real || readFileSync(real).subarray(0, 8).toString("hex") !== PNG) return null;
    return dirname(real);
  } catch {
    return null;
  }
}

/** Writes a new file, never through a link: one could be planted during a long render. `dir` is a real path. */
function writeFresh(file: string, data: Buffer | string): void {
  if (realpathSync(dirname(file)) !== dirname(file)) throw new Error("The figure's folder was replaced by a link, so nothing was written.");
  rmSync(file, { force: true });
  writeFileSync(file, data, { flag: "wx" });
}

/** The chat's picture card for one of this figure's pictures, or nothing when it cannot be shown. */
function shown(deps: FigureDeps, file: string, words: string): ToolResult["artifact"] {
  if (!deps.pictureDir) return undefined;
  try {
    if (!lstatSync(file).isFile()) return undefined;
    const bytes = readFileSync(file);
    if (bytes.subarray(0, 8).toString("hex") !== PNG) return undefined;
    const id = `pic-${randomBytes(6).toString("hex")}`;
    mkdirSync(deps.pictureDir, { recursive: true });
    writeFileSync(join(deps.pictureDir, `${id}.png`), bytes, { flag: "wx" });
    // `fixed`: the card's "Make another" would draw an ordinary picture, not a figure.
    const record = { id, prompt: words, workflow: "3d-model", width: 0, height: 0, seconds: 0, state: "done", file: `${id}.png`, fixed: true };
    return { kind: "picture", title: clampText(words, 80), body: JSON.stringify(record) };
  } catch {
    return undefined;
  }
}

/** The print settings measured to save filament and hours on a four-color figure. */
function tunePrint(file: string): void {
  const limits = { entries: 100, partBytes: 600_000_000, totalBytes: 700_000_000 };
  const entries = readZip(readFileSync(file), limits);
  const name = "Metadata/project_settings.config";
  const text = partText(entries, name);
  if (!text) throw new Error("no print settings in the file");
  setPart(entries, name, JSON.stringify({ ...JSON.parse(text), layer_height: "0.2", flush_into_infill: "1", flush_into_support: "1", flush_multiplier: "0.6" }, null, 1));
  writeFresh(file, writeZip(entries));
}

interface Report { ok?: boolean; reasons?: string[]; warnings?: string[]; bboxMm?: { x: number; y: number; z: number }; filaments?: string[] }

async function drawConcept(deps: FigureDeps, toolsDir: string, workspacePath: string, root: string, request: string): Promise<ToolResult> {
  const subject = clampText(subjectOf(request), 500);
  if (!subject) return failed("Say what the figure should be.");
  const colors = await chooseColors(deps, subject);
  const prompt = `Product photo of ${subject}${/figurine/i.test(subject) ? "" : " figurine"} in exactly four solid flat colors: ${colors.map((c) => c.name).join(", ")}. Smooth simple rounded shapes, chubby proportions, thick sturdy parts, nothing thin or sticking out, firmly on a plain round flat base, three-quarter front view, whole figure visible and centered, plain light gray background, even soft studio lighting, no shading gradients in the colors, no text, original character`;
  const blank = await deps.comfy.upload(`faraday-blank-${randomBytes(6).toString("hex")}.png`, whitePng()).catch(() => { throw new Error(`ComfyUI is not answering at ${deps.comfy.url}. Start ComfyUI on this computer, then try again.`); });
  const picture = await render(deps, toolsDir, "photo-clean-edit", { "{{IMAGE_0}}": blank, "{{PROMPT}}": prompt }, ".png", deps.settings.timeLimitMinutes);
  if (picture.subarray(0, 8).toString("hex") !== PNG) return failed("ComfyUI returned a file that is not a PNG.");
  const dir = newFolder(root, subject);
  writeFileSync(join(dir, "concept.png"), picture);
  writeFileSync(join(dir, "concept.json"), `${JSON.stringify({ subject, colors })}\n`);
  const path = `${MODELS_FOLDER}/${basename(dir)}/concept.png`;
  const output = `${CONCEPT_MARK} ${path}\nLook at it. If you like it, say "build the 3D model" (${path}). If not, tell me what to change. No 3D model has been made yet.`;
  const artifact = shown(deps, join(dir, "concept.png"), subject);
  return { ok: true, output, final: output, ...(artifact ? { artifact } : {}) };
}

async function buildFigure(deps: FigureDeps, toolsDir: string, blender: string, dir: string, folder: string): Promise<ToolResult> {
  let subject = basename(dir).replaceAll("-", " ");
  let colors: Color[] | null = null;
  try {
    const note = join(dir, "concept.json");
    if (lstatSync(note).isFile()) {
      const saved = JSON.parse(readFileSync(note, "utf8")) as { subject?: unknown; colors?: unknown };
      subject = clampText(String(saved.subject || subject), 500);
      colors = fourColors(saved.colors);
    }
  } catch {
    // The folder's name will do.
  }
  const image = await deps.comfy.upload(`faraday-concept-${randomBytes(6).toString("hex")}.png`, readFileSync(join(dir, "concept.png")));
  // Each try has its own folder, so an earlier good figure stays until this one has passed.
  const work = mkdtempSync(join(dir, "try-"));
  const tried = `${folder}${basename(work)}/`;
  const at = (file: string): string => join(work, file);
  const mesh = (resolution: number) => render(deps, toolsDir, "trellis2-single", { "{{IMAGE_0}}": image, "{{RESOLUTION}}": resolution }, ".glb", MAX_TIME_LIMIT_MIN);
  // The finer mesh does not always fit on the card.
  writeFresh(at("mesh.glb"), await mesh(1536).catch((error: unknown) => {
    if (error instanceof OutOfMemory) return mesh(1024);
    throw error;
  }));
  // The real places, since a link such as /snap/blender/current is not in the sandbox's view.
  const program = realpathSync(blender);
  const ai = realpathSync(join(toolsDir, "src/ai"));
  const script = realpathSync(fileURLToPath(new URL("./figurePalette.py", import.meta.url)));
  const surface = realpathSync(join(dirname(script), "figureSurface.py"));
  const ran = await (deps.blender ?? runBlender)(work, program,
    ["-b", "--factory-startup", "--python-exit-code", "1", "--python", script, "--", "--input", at("mesh.glb"), "--output", at("figure.stl"), "--preview", at("preview.png"), "--report", at("report.json"), "--max-mm", "80", "--min-wall-mm", "1.0", "--color-output", at("figure-color.3mf")],
    { FIGURE_AI: ai, ...(colors ? { PALETTE: colors.map((c) => c.hex).join(",") } : {}) },
    { dataDir: deps.dataDir ?? join(homedir(), ".local/share/faraday/v2"), roBinds: [dirname(program), ai, script, surface] }, deps.signal);
  deps.signal?.throwIfAborted();
  // A report written before a crash or a timeout does not count.
  if (ran.timedOut || ran.exitCode !== 0) return failed(`Blender ${ran.timedOut ? "ran out of time" : "stopped with an error"}, so the figure cannot be trusted. What there is stays in ${tried}. Do not print it.`);
  let report: Report;
  try {
    report = JSON.parse(readFileSync(at("report.json"), "utf8")) as Report;
  } catch {
    return failed(`Blender did not finish the cleanup, so nothing was checked. What there is stays in ${tried}.`);
  }
  if (report.ok !== true || !existsSync(at("figure.stl"))) return failed(`The figure did not pass the print checks:\n${(report.reasons?.length ? report.reasons : ["no printable file was written"]).map((reason) => `- ${reason}`).join("\n")}\nThe files are kept in ${tried} for study. Do not print them.`);

  const notes = [...(report.warnings ?? [])];
  const color = existsSync(at("figure-color.3mf"));
  if (color) {
    try {
      tunePrint(at("figure-color.3mf"));
    } catch (error) {
      notes.push(`the filament-saving settings could not be set: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else notes.push("no color print file was made, only the one-color STL");
  const size = report.bboxMm ? [report.bboxMm.x, report.bboxMm.y, report.bboxMm.z].map((n) => Math.round(n)).join(" x ") : "";
  const title = subject.replace(/^(?:a|an|the) /i, "").replace(/^./, (c) => c.toUpperCase());
  const listing = `# ${title}\n\nA 3D printed figurine: ${subject}.${size ? ` About ${size} mm.` : ""} Printed in PLA${report.filaments?.length ? ` in ${report.filaments.length} colors (${report.filaments.join(", ")})` : ""}.\n`;
  writeFresh(at("listing.md"), listing);
  rmSync(at("mesh.glb"), { force: true }); // tidy: a large in-between file, not needed once the checks pass
  // It passed: now it replaces the earlier one. A rename moves over a link, never through it.
  if (realpathSync(dir) !== dir) return failed(`The figure's folder was replaced by a link. The new files are in ${tried}.`);
  for (const file of ["mesh.glb", "figure.stl", "figure-color.3mf", "preview.png", "report.json", "listing.md"]) rmSync(join(dir, file), { force: true });
  for (const made of readdirSync(work, { withFileTypes: true })) if (made.isFile() && !made.name.startsWith("concept.")) renameSync(at(made.name), join(dir, made.name));
  rmSync(work, { recursive: true, force: true });
  const files = ["figure.stl", "figure-color.3mf", "preview.png", "report.json", "listing.md"].filter((file) => existsSync(join(dir, file))).map((file) => `- ${folder}${file}`);
  const output = [
    `Made "${title}"${size ? `, ${size} mm` : ""}. It passed the print checks.`,
    `Files:\n${files.join("\n")}`,
    notes.length ? `Notes:\n${notes.map((note) => `- ${note}`).join("\n")}` : "",
    "Look at preview.png before you print: nobody has compared it with the picture.",
    "Printing four on one plate is much cheaper per piece, because they share the color changes (in one bunny test: 8.5 h and 92 g for one, 2.8 h and 40 g each for four).",
    "Nothing has been test printed.",
  ].filter(Boolean).join("\n");
  const preview = shown(deps, join(dir, "preview.png"), `${title}, preview`);
  return { ok: true, output, final: output, artifact: { kind: "document", title: clampText(title, 80), body: `${output}\n\n${listing}` }, ...(preview ? { extraArtifact: preview } : {}) };
}

/** `root` is the checked 3d-models folder. Without `picture` this is step 1, with it step 2. */
export async function makeFigure(deps: FigureDeps, workspacePath: string, root: string, request: string, picture?: string): Promise<ToolResult> {
  if (!deps.settings.enabled) return failed("Figures start as a picture, and pictures are off. Turn them on in the picture card first.");
  if (deps.privateChat) return failed("This chat is private or set to this computer only, and figures need added ComfyUI parts that keep their own copies. Ask in an ordinary chat.");
  if (!picture && isProtected(request)) return failed("That is someone else's character or brand, so Faraday will not copy it. Ask for an original character instead.");
  const toolsDir = deps.toolsDir ?? process.env.FARADAY_FIGURE_TOOLS ?? join(homedir(), "figure-tools");
  if (!["workflows/photo-clean-edit.json", "workflows/trellis2-single.json", "src/ai/cleanup.py"].every((file) => existsSync(join(toolsDir, file)))) return failed(`The figure tools are not in ${toolsDir}.`);
  const blender = deps.blenderPath ?? findBlender();
  if (!blender) return failed("Blender is not installed, so no figure can be made.");
  if (!picture) return drawConcept(deps, toolsDir, workspacePath, root, request);
  const dir = conceptFolder(workspacePath, picture);
  if (!dir) return failed(`The picture must be a concept.png that Faraday made earlier under ${MODELS_FOLDER}/.`);
  return buildFigure(deps, toolsDir, blender, dir, `${MODELS_FOLDER}/${basename(dir)}/`);
}
