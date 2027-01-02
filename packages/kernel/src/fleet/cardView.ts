// What the Fleet page shows for each card, and what an edit to a card may hold.
import type { AgentRole, FleetCardView, FleetSuggestion, PaceView, ResourceView, RoleTarget } from "@faraday/protocol";
import type { Gauge } from "../helperAllowance.ts";
import { canDo, knownProvider } from "../ledger/abilities.ts";
import { paceOf } from "../ledger/pace.ts";
import { RequestError } from "../setup/controller.ts";
import { effectiveCascade, ROLE_KIND, starterCascade } from "./cascade.ts";
import { SUGGESTED, type SuggestedLine } from "./suggested.ts";

export interface CardPatch {
  /** Null returns the card to the starting list. */
  cascade: RoleTarget[] | null;
  localTries: 1 | 2 | 3;
  whenUsedUp: "pass-up" | "ask";
}

const MAX_LINES = 8;
const PROVIDER_NAMES: Record<string, string> = { agy: "Antigravity", claude: "Claude Code", codex: "Codex", copilot: "Copilot", opencode: "OpenCode" };
/** The same as a chat's pick: a model name can end up as an argument to a helper program. */
const MODEL = /^[A-Za-z0-9][\w.:/@[\]+-]{0,199}$/;
const FOLLOWS = new Set(["@main", "@vision"]);

const connected = (resource: ResourceView): boolean => resource.state === "ready" || resource.state === "limited";
const key = (target: RoleTarget): string => `${target.provider}/${target.model}`;
const kindOf = (role: AgentRole) => ROLE_KIND[role.id] ?? "chat";

/** The models that can be added to this card, by provider. */
function addableFor(role: AgentRole, resources: ResourceView[]): FleetCardView["addable"] {
  return resources.filter((resource) => connected(resource) && canDo(resource.id, kindOf(role))).map((resource) => {
    const follows = resource.id !== "ollama" ? []
      : role.id === "vision" ? [{ id: "@vision", label: "First model here that reads pictures" }]
      : [{ id: "@main", label: "Main model (follows your settings)" }];
    return { provider: resource.id, label: resource.label, models: [...follows, ...resource.models] };
  }).filter((entry) => entry.models.length > 0);
}

/**
 * Reads an edit from outside. A line already on the card may stay even when its provider or model has gone, so that the
 * rest can still be saved. A new one must be connected and able to do the position's work.
 */
export function readCardPatch(body: unknown, role: AgentRole, resources: ResourceView[]): CardPatch {
  const given = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const refuse = (why: string): never => { throw new RequestError(400, why); };
  if (role.runBy === "faraday") refuse(`Faraday does the ${role.name}'s work itself, so it has no list of models.`);
  const localTries = given.localTries;
  if (localTries !== 1 && localTries !== 2 && localTries !== 3) refuse("Tries on this computer must be 1, 2 or 3.");
  const whenUsedUp = given.whenUsedUp;
  if (whenUsedUp !== "pass-up" && whenUsedUp !== "ask") refuse('Choose "pass it up" or "ask me".');
  const rest = { localTries: localTries as 1 | 2 | 3, whenUsedUp: whenUsedUp as "pass-up" | "ask" };
  if (given.cascade === null) return { cascade: null, ...rest };
  if (!Array.isArray(given.cascade)) refuse("The list of models is missing.");
  const list = given.cascade as unknown[];
  if (list.length > MAX_LINES) refuse(`A card holds up to ${MAX_LINES} models.`);
  if (list.length === 0) refuse("Keep at least one model, or go back to the starting list.");

  const had = new Set(effectiveCascade(role, resources).map(key));
  const addable = addableFor(role, resources);
  const seen = new Set<string>();
  const cascade = list.map((entry): RoleTarget => {
    const line = (entry && typeof entry === "object" ? entry : {}) as Partial<RoleTarget>;
    const { provider, model, level } = line;
    if (typeof provider !== "string" || typeof model !== "string" || !(MODEL.test(model) || (provider === "ollama" && FOLLOWS.has(model)))) return refuse("Choose a provider and a model for every row.");
    if (level !== 1 && level !== 2 && level !== 3) return refuse("Each row is everyday, strong or best.");
    const target: RoleTarget = { provider, model, level };
    const resource = resources.find((each) => each.id === provider);
    const name = resource?.label ?? provider;
    if (seen.has(key(target))) return refuse(`${name} ${model} is on the list twice.`);
    seen.add(key(target));
    if (had.has(key(target))) return target;
    if (!resource) return refuse(knownProvider(provider) ? `${provider} is not connected. Set it up on the Connect page first.` : `Faraday does not know a provider called ${provider}.`);
    if (!connected(resource)) return refuse(`${name} is not connected. ${resource.why ?? "Set it up on the Connect page first."}`);
    if (!canDo(provider, kindOf(role))) return refuse(`${name} can't do the ${role.name}'s work: it only answers questions.`);
    if (!addable.find((each) => each.provider === provider)?.models.some((each) => each.id === model)) {
      return refuse(provider === "ollama" ? `${model} is not installed on this computer.` : `${name} does not list a model called ${model}.`);
    }
    return target;
  });
  return { cascade, ...rest };
}

function paceFor(target: RoleTarget, gauges: (provider: string, group: string) => Gauge[], now: string): PaceView {
  // Antigravity has one allowance for its Claude models and one for the rest.
  const group = target.provider === "claude" || target.model.startsWith("claude") ? "claude" : "gemini";
  const read = paceOf(gauges(target.provider, group), now);
  return { pace: read.pace, resetAt: read.binding?.resetAt ?? null };
}

/** The model a suggestion stands for here, or the reason it can't be added yet. */
function suggestion(line: SuggestedLine, role: AgentRole, resources: ResourceView[]): FleetSuggestion {
  const resource = resources.find((entry) => entry.id === line.provider);
  // A line that only you can add explains why, so its name goes in front.
  const note = line.auto === false ? `${PROVIDER_NAMES[line.provider] ?? line.provider} ${line.model}. ${line.note}` : line.note;
  const base: FleetSuggestion = { provider: line.provider, model: line.model, level: line.level, cost: line.cost, note };
  if (!resource || !connected(resource)) return { ...base, why: "not connected" };
  if (!canDo(line.provider, kindOf(role))) return { ...base, why: "connected, but it can't do this work yet" };
  if (line.model.startsWith("@")) return base;
  const parts = (id: string): string[] => id.toLowerCase().split(/[-:/_ ]+/);
  const model = resource.models.find((entry) => line.match.every((word) => parts(entry.id).includes(word)))?.id;
  return model ? { ...base, model } : { ...base, why: "not in the list of models it offers" };
}

export function fleetCardView(role: AgentRole, resources: ResourceView[], gauges: (provider: string, group: string) => Gauge[], now: string): FleetCardView {
  const lines = effectiveCascade(role, resources);
  const starter = starterCascade(role.id, resources);
  const addable = addableFor(role, resources);
  const has = new Set(lines.map(key));
  const suggestions = (SUGGESTED.roles[role.id] ?? []).map((line) => suggestion(line, role, resources)).filter((entry) => !has.has(key(entry)));
  // Pace is for subscriptions: the lines on the card and everything that could join it.
  const agents = new Set(resources.filter((resource) => resource.type === "agent").map((resource) => resource.id));
  const every = [...lines, ...starter, ...addable.flatMap((entry) => entry.models.map((model): RoleTarget => ({ provider: entry.provider, model: model.id, level: 2 })))];
  const paces = Object.fromEntries(every.filter((target) => agents.has(target.provider)).map((target) => [key(target), paceFor(target, gauges, now)]));
  return {
    id: role.id,
    edited: Array.isArray(role.cascade),
    lines,
    starter,
    localTries: [1, 2, 3].includes(role.localTries!) ? role.localTries! : 2,
    whenUsedUp: role.whenUsedUp === "ask" ? "ask" : "pass-up",
    paces,
    addable,
    suggestions,
  };
}

