// Small local models write plans in slightly different shapes. This puts the harmless differences
// into the one shape validatePlan checks: other names for the same field, numbers as ids, a bare
// list, extra keys. Anything that changes what would be done, or who may see it, is kept or left
// for validatePlan to refuse.
import { STEP_KINDS } from "@faraday/protocol";
import { MAX_TITLE_LENGTH } from "./validatePlan.ts";

/** Other words models use for a kind. Only words that mean the same thing. */
const KIND_WORDS: Record<string, string> = {
  code: "build", coding: "build", implement: "build", implementation: "build", write: "build", create: "build", edit: "build", fix: "build", file: "build", building: "build",
  search: "research", read: "research", investigate: "research", analyze: "research", analysis: "research", analyse: "research",
  verify: "review", check: "review", test: "review", testing: "review",
  design: "plan", planning: "plan", summarize: "plan", summarise: "plan",
  web_search: "web", websearch: "web", browse: "web",
  send_email: "email", mail: "email",
  answer: "chat", reply: "chat", respond: "chat",
};

type Item = Record<string, unknown>;

const isRecord = (value: unknown): value is Item => typeof value === "object" && value !== null && !Array.isArray(value);

/** Keys compared without case, "_" or "-", so "depends_on" and "dependsOn" are one. */
function keyed(raw: Item): Item {
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key.toLowerCase().replace(/[_-]/g, ""), value]));
}

const first = (from: Item, ...keys: string[]): unknown => keys.map((key) => from[key]).find((value) => value !== undefined && value !== null && value !== "");

/** Anything but a clear "no" counts as private, so a mark is never lost. */
function marked(from: Item): boolean {
  const value = first(from, "private", "isprivate", "sensitive");
  return value !== undefined && ![false, 0, "false", "no", "0"].includes(typeof value === "string" ? value.trim().toLowerCase() : (value as boolean | number));
}

const idText = (value: unknown): unknown => (typeof value === "number" ? String(value) : value);

/** The files a step names beside its title. A helper is given the title, so they belong in it. */
function withFiles(title: string, from: Item): string {
  const named = [first(from, "file", "files", "path", "paths")].flat().filter((name): name is string => typeof name === "string" && name.trim() !== "" && !title.includes(name));
  return named.length > 0 ? `${title} (${named.join(", ")})` : title;
}

function step(raw: unknown, index: number): unknown {
  if (!isRecord(raw)) return raw;
  const from = keyed(raw);
  const out: Item = {};
  out.id = idText(first(from, "id", "step", "stepid")) ?? `s${index + 1}`;
  const title = first(from, "title", "name", "task", "description");
  if (typeof title === "string") out.title = withFiles(title.trim(), from).slice(0, MAX_TITLE_LENGTH);
  const kind = first(from, "kind", "type");
  if (typeof kind === "string") {
    const word = kind.trim().toLowerCase().replace(/[ -]/g, "_");
    out.kind = (STEP_KINDS as readonly string[]).includes(word) ? word : KIND_WORDS[word] ?? kind;
  }
  const needs = first(from, "dependson", "dependencies", "depends", "after", "requires");
  out.dependsOn = needs === undefined || needs === "none" ? [] : [needs].flat().map(idText);
  if (marked(from)) out.private = true;
  if (out.kind === "gui" && from.gui !== undefined) out.gui = from.gui;
  return out;
}

export function normalizePlan(raw: unknown): unknown {
  const top: Item | undefined = Array.isArray(raw) ? { steps: raw } : isRecord(raw) ? keyed(raw) : undefined;
  if (top === undefined) return raw;
  const inner = isRecord(top.plan) ? keyed(top.plan) : top;
  const list = first(inner, "steps", "plan", "tasks");
  const out: Item = { steps: Array.isArray(list) ? list.map(step) : list };
  if (marked(top) || marked(inner)) out.private = true;
  return out;
}
