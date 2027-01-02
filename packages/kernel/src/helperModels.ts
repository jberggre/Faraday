// The models OpenCode and Codex say they have. Read from their own list commands, which send no prompt.

import { asObject, type Json } from "./helperOutput.ts";

export interface HelperModel {
  id: string;
  label: string;
}

/** Every number of a price, however it is nested, is nothing. A model with no price listed is not free. */
const costsNothing = (cost: unknown): boolean => {
  if (typeof cost === "number") return cost === 0;
  const parts = Object.values(asObject(cost));
  return parts.length > 0 && parts.every(costsNothing);
};

/** From `opencode models --verbose`: an id line, then that model as JSON. Only OpenCode's own models that cost nothing. */
export function opencodeModels(output: string): HelperModel[] {
  const parts = output.split(/^([\w.-]+\/\S+)[ \t]*\r?$/m);
  const models: HelperModel[] = [];
  for (let at = 1; at < parts.length; at += 2) {
    const id = parts[at]!;
    let model: Json;
    try {
      model = asObject(JSON.parse(parts[at + 1]!));
    } catch {
      continue;
    }
    if (id.startsWith("opencode/") && costsNothing(model.cost)) models.push({ id, label: typeof model.name === "string" ? model.name : id });
  }
  return models;
}

/** The model a run names: the one asked for if it is free, its usual free one when none was. Anything else throws. */
export async function freeOpencodeModel(wanted: string | undefined, list: () => Promise<string>): Promise<string> {
  const free = opencodeModels(await list().catch(() => "")).map((model) => model.id);
  const model = wanted && wanted !== "auto" ? wanted : free.includes("opencode/big-pickle") ? "opencode/big-pickle" : free[0];
  if (!model || !free.includes(model)) throw new Error(`OpenCode does not list ${model ?? "any model"} as free, and Faraday only uses its free models. Nothing was sent.`);
  return model;
}

/** From `codex debug models`: the catalog's listed models, lowest priority number first. */
export function codexModels(output: string): HelperModel[] {
  let catalog: unknown;
  try {
    catalog = JSON.parse(output);
  } catch {
    return [];
  }
  const entries = Array.isArray(catalog) ? catalog : asObject(catalog).models;
  return (Array.isArray(entries) ? entries.map(asObject) : [])
    .filter((entry) => typeof entry.slug === "string" && entry.visibility !== "hide")
    .sort((a, b) => Number(a.priority ?? 99) - Number(b.priority ?? 99))
    .map((entry) => ({ id: String(entry.slug), label: String(entry.display_name ?? entry.slug) }));
}
