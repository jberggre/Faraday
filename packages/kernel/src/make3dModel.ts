// The make_3d_model tool: one printable object the owner asked for, made by the same pipeline as the
// suggestion cards (ready-made shapes, print checks, picture check). It only says "made" when the checks passed.
// Characters and animals go through make3dFigure.ts instead: a picture first, then a mesh.
import { mkdirSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { clampText } from "@faraday/protocol";
import { isFigureRequest, isProtected, makeFigure, MODELS_FOLDER, type FigureDeps } from "./make3dFigure.ts";
import { makeOneDesign, type PackDeps } from "./suggestions/designPack.ts";
import type { ToolDefinition, ToolResult } from "./tools.ts";

export { MODELS_FOLDER };

/** True when the owner asks for a new thing to 3D print, not for work on code that handles models. */
export function wantsPrintableModel(prompt: string): boolean {
  // Sentence by sentence, so a question or a "don't" elsewhere does not hide a real request.
  return prompt.split(/(?<=[.!?])\s+|\n+/).some((sentence) => {
    const polite = /^\s*(?:(?:hey|ok|okay)[, ]+)?(?:can|could|would|will) you\b/i.test(sentence);
    if (!polite && (sentence.trimEnd().endsWith("?") || /^\s*(?:what|why|how|which|is|are|do|does)\b/i.test(sentence))) return false;
    if (/\b(?:don't|do not|viewer|source code|the code|fix|parser|readme|database|file format|explain|explanation|settings|fail(?:ed|s)?|website|web ?page|site|app|game)\b/i.test(sentence)) return false;
    // The verb needs a thing to make after it: "add a 3d model" and "help opening this STL" are not requests to make one.
    if (!/\b(?:make|design|create|model|need|want|build|generate|give)(?: me| us)? (?:a|an|the|some|another|my|one|two|three|four|five|six|\d+|3[ -]?d)\b/i.test(sentence)) return false;
    return /\b3[ -]?d[ -]?(?:print(?:able|ed)?|model)\b|\bstl\b|\bprint(?:able)? (?:and|&) sell\b/i.test(sentence);
  });
}
export const MODEL_HINT = "This asks for something to 3D print. Call make_3d_model with the request now. Do not draw it by hand, delegate it, or answer with a web page or flat picture.";
export const NOT_LOOKED_AT = "NO PICTURE CHECK";
export const NO_PICTURE_CHECK_LINE = "Note from Faraday: nobody has checked how this model looks. Look at it before you print or sell it.";
export const NO_MODEL_LINE = "Note from Faraday: no 3D model file that passed the print checks was made in this job. Do not print anything from it without checking it.";

const failed = (reason: string): ToolResult => {
  const text = `No 3D model was made. ${reason}`;
  // `final` ends the run with this line, so the model cannot say one was made.
  return { ok: false, output: text, final: text };
};

export async function make3dModel(deps: Omit<PackDeps, "dir"> & { figure?: FigureDeps }, workspacePath: string, request: string, picture?: string): Promise<ToolResult> {
  try {
    const dir = join(workspacePath, MODELS_FOLDER);
    mkdirSync(dir, { recursive: true });
    // A link named 3d-models must not lead the files out of the project.
    if (realpathSync(dir) !== join(realpathSync(workspacePath), MODELS_FOLDER)) return failed(`The ${MODELS_FOLDER} folder leads outside the project.`);
    if (picture || isFigureRequest(request) || isProtected(request)) {
      return deps.figure ? await makeFigure({ ...deps.figure, ask: deps.chat }, workspacePath, dir, clampText(request, 1000), picture) : failed("3D figures cannot be made here.");
    }
    const made = await makeOneDesign({ ...deps, dir }, clampText(request, 1000));
    const where = `${relative(workspacePath, made.dir)}/`;
    if (!made.check.ok) return failed(`The design did not pass the checks:\n${made.check.problems.map((p) => `- ${p}`).join("\n")}\nThe unfinished tries are kept in ${where} for study. Do not print them.`);
    const files = [...made.check.files, ...(made.preview ? ["preview.png"] : []), "listing.md"].map((file) => `${where}${file}`);
    const output = [
      `Made "${made.name}", ${made.check.size?.join(" x ")} mm. It passed the print checks.`,
      made.compared ? "A local model compared the picture with the description and reported no problem. It can be wrong." : `${NOT_LOOKED_AT} could be made: nobody has compared how it looks with the description. Tell the owner that.`,
      `Files:\n${files.map((file) => `- ${file}`).join("\n")}`,
      made.preview ? "" : "There is no preview picture.",
      "Nothing has been test printed.",
    ].filter(Boolean).join("\n");
    return { ok: true, output, artifact: { kind: "document", title: clampText(made.name, 80), body: `${output}\n\n${made.listing}` } };
  } catch (error) {
    deps.signal?.throwIfAborted();
    return failed(error instanceof Error ? error.message : String(error));
  }
}

export const make3dModelTool: ToolDefinition = {
  name: "make_3d_model",
  description: "Make one thing to 3D print: an object (gift, ornament, holder, sign) or a character or animal figure. Arguments: { request: string, picture?: string }, request in the owner's words. A figure takes two turns: first call with request only, which draws a concept picture and stops. When the owner likes it (\"build the 3D model\", \"go ahead\"), call again with picture set to that concept.png path. To change the picture, call without picture and repeat the whole description plus the change. When asked for something to 3D print, call this yourself: do not delegate it or write OpenSCAD by hand.",
  parameters: { type: "object", required: ["request"], properties: { request: { type: "string" }, picture: { type: "string", description: "Path of a concept.png made earlier under 3d-models/. Only after the owner approved it." } } },
  sideEffect: "workspace",
  action(args) {
    const request = typeof args.request === "string" ? args.request : "";
    const picture = typeof args.picture === "string" ? args.picture : "";
    return {
      kind: "write",
      tool: "make_3d_model",
      summary: "Make a 3D model",
      preview: { kind: "text", body: picture ? `Build a 3D figure from the picture ${clampText(picture, 200)}\nComfyUI and Blender on this computer make it, in the same folder.` : `Make a 3D model: ${clampText(request, 300)}\nThe files go in a new folder under ${MODELS_FOLDER}/. A character or animal gets a concept picture first.` },
      effects: { files: [MODELS_FOLDER] },
      dataClasses: [],
      reversible: true,
      risk: "low",
      ownerAct: false,
    };
  },
  async run(args, ctx) {
    const request = typeof args.request === "string" ? args.request.trim() : "";
    const picture = typeof args.picture === "string" && args.picture.trim() ? args.picture.trim() : undefined;
    if (!request) return { ok: false, output: "Say what to make." };
    return ctx.callbacks.make3dModel ? ctx.callbacks.make3dModel(request, picture) : failed("3D models cannot be made here.");
  },
};
