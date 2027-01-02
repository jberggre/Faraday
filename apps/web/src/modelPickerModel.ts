// The one menu for who answers a chat, as data. The web page, the phone and the terminal all read it, so they say
// the same things. Pure: no React, no fetch.
import type { ModelTarget, ResourceView } from "@faraday/protocol";

export interface PickerItem {
  target: ModelTarget;
  label: string;
  note: string;
  disabled: boolean;
}

export interface PickerGroup {
  title: "This computer" | "Your plans" | "Online by key";
  items: PickerItem[];
}

export interface PickerChat {
  /** Nothing from this chat may go online. */
  staysLocal: boolean;
  /** Why this chat can't use an agent app, when it can't. */
  appsBarred?: string;
}

export const AUTO: ModelTarget = { provider: "auto" };
export const STAYS_HERE = "This chat stays on this computer";

/** One string for a target, to compare two and to use as a menu value. */
export const targetKey = (target: ModelTarget | undefined): string => (!target || target.provider === "auto" ? "auto" : JSON.stringify([target.provider, (target as { model: string }).model]));

const localTime = (iso: string): string => new Date(iso).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });

/** A model Ollama passes on to a server elsewhere, or an Ollama at another address. */
const runsElsewhere = (resource: ResourceView, label: string): boolean => resource.runs !== "here" || label.endsWith("(runs online)");

function itemsOf(resource: ResourceView, chat: PickerChat): PickerItem[] {
  const out = resource.state !== "ready";
  const why = resource.state === "limited"
    ? resource.resetAt ? `limit reached, back ${localTime(resource.resetAt)}` : "limit reached"
    : resource.why ?? "not ready";
  const left = resource.left === null ? "" : `${Math.round(resource.left * 100)}% left`;
  const shared = resource.id !== "ollama" && resource.sharedWith ? "uses this computer's graphics card" : "";
  // A resource that can't be used is still listed once, so that the reason can be read.
  const models = resource.models.length ? resource.models : [{ id: "", label: "" }];
  return models.map((model) => {
    const local = resource.id === "ollama" && !runsElsewhere(resource, model.label);
    const kept = !local && chat.staysLocal ? STAYS_HERE : !local && resource.type === "agent" ? chat.appsBarred ?? "" : "";
    return {
      target: { provider: resource.id, model: model.id },
      label: resource.id === "ollama" ? model.label || resource.label : [resource.label, model.label].filter(Boolean).join(" · "),
      note: kept || (out ? why : [left, shared].filter(Boolean).join(", ")),
      disabled: Boolean(kept) || out || !model.id,
    };
  });
}

/** The menu's groups. "Auto" is always the first item of all. */
export function pickerGroups(resources: ResourceView[], chat: PickerChat): PickerGroup[] {
  const here = resources.filter((resource) => resource.id === "ollama");
  const plans = resources.filter((resource) => resource.type === "agent");
  const keys = resources.filter((resource) => resource.id !== "ollama" && resource.type === "model");
  const groups: PickerGroup[] = [
    { title: "This computer", items: [{ target: AUTO, label: "Auto", note: "follows your Fleet cards", disabled: false }, ...here.flatMap((r) => itemsOf(r, chat))] },
    { title: "Your plans", items: plans.flatMap((r) => itemsOf(r, chat)) },
    { title: "Online by key", items: keys.flatMap((r) => itemsOf(r, chat)) },
  ];
  return groups.filter((group) => group.items.length > 0);
}

export const itemText = (item: PickerItem): string => (item.note ? `${item.label} (${item.note})` : item.label);

/** `/model claude sonnet` or `/model auto`. Null when the text is not the /model command with those parts. */
export function parseModelCommand(text: string): ModelTarget | null {
  const [command, provider, model, ...more] = text.trim().split(/\s+/);
  if (command?.toLowerCase() !== "/model" || !provider || more.length) return null;
  if (provider.toLowerCase() === "auto" && !model) return AUTO;
  return model ? { provider: provider.toLowerCase(), model } : null;
}

export const MODEL_HELP = "Type /model, then a provider and a model, such as /model claude sonnet. /model auto goes back to Auto.";

/** The pick for what was typed, or in plain words why it can't be picked. */
export function chooseModel(text: string, resources: ResourceView[], chat: PickerChat): { target: ModelTarget; label: string } | { error: string } {
  const target = parseModelCommand(text);
  if (!target) return { error: MODEL_HELP };
  const item = pickerGroups(resources, chat).flatMap((group) => group.items).find((each) => targetKey(each.target) === targetKey(target));
  if (!item) return { error: `There is no model like that here. ${MODEL_HELP}` };
  return item.disabled ? { error: `${item.label} can't be picked: ${item.note || "not ready"}.` } : { target, label: item.label };
}

/** Who wrote a reply, from what was recorded with it. */
export function whoAnswered(data: { model?: unknown; provider?: unknown; kind?: unknown }, resources: ResourceView[] = []): string {
  const model = typeof data.model === "string" ? data.model : "";
  const helper = /^helper:(.+)$/.exec(model)?.[1];
  const provider = helper ?? (typeof data.provider === "string" ? data.provider : data.kind === "local" ? "ollama" : "");
  if (!provider || provider === "demo") return model;
  const name = provider === "ollama" ? "This computer" : resources.find((resource) => resource.id === provider)?.label ?? provider;
  return model && !helper ? `${name} · ${model}` : name;
}
