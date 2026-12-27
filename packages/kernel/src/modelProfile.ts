// Settings per local model: which tools it gets, how long the fixed instructions are, its context, temperature, and
// its step and time limits. Thinking is per model too, in thinking.ts. Anything the owner has not set comes from what
// is known about the model, and for most models that is "leave it as it was".

import type { ModelProfile } from "@faraday/protocol";

type Profiles = Record<string, ModelProfile>;
export interface ModelFacts {
  /** Size of the model on disk, in bytes. */
  sizeBytes?: number;
  /** The longest context the model itself supports. */
  contextLength?: number;
}

/** Below this the tool list written out twice takes too much of the room, so the instructions name the tools only. */
export const SMALL_CONTEXT = 16_384;
/** A model this large does not fit a 16 GB card, so one reply takes much longer. */
export const LARGE_MODEL_BYTES = 15e9;
export const LARGE_MODEL_REPLY_MS = 420_000;

/** Speed changes of review findings 19 to 23, each off until a model's settings name it. */
export const SPEED_SWITCHES = ["tools-once", "library-last", "trim-less", "helper-model", "helper-settings", "subagent-trim"] as const;
export type SpeedSwitch = (typeof SPEED_SWITCHES)[number];

const facts = new Map<string, ModelFacts>();
const key = (name: string): string => {
  const trimmed = name.trim();
  return trimmed.endsWith(":latest") ? trimmed.slice(0, -7) : trimmed;
};

export function noteModelFacts(name: string, found: ModelFacts): void {
  facts.set(key(name), found);
}

const within = (value: unknown, least: number, most: number): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= least ? Math.min(most, value) : undefined;
const whole = (value: unknown, least: number, most: number): number | undefined => {
  const kept = within(value, least, most);
  return kept === undefined ? undefined : Math.floor(kept);
};

/** Only the fields that are there and make sense. */
function clean(input: Record<string, unknown>): ModelProfile {
  const out: ModelProfile = {
    toolsOff: Array.isArray(input.toolsOff) ? input.toolsOff.filter((name): name is string => typeof name === "string").slice(0, 100) : undefined,
    prompt: input.prompt === "full" || input.prompt === "short" ? input.prompt : undefined,
    contextWindow: whole(input.contextWindow, 2048, 1_048_576),
    temperature: within(input.temperature, 0, 2),
    maxSteps: whole(input.maxSteps, 1, 60),
    turnMinutes: within(input.turnMinutes, 1, 24 * 60),
    replyTimeoutMs: whole(input.replyTimeoutMs, 5000, 1_800_000),
    speed: Array.isArray(input.speed) ? SPEED_SWITCHES.filter((name) => (input.speed as unknown[]).includes(name)) : undefined,
  };
  return Object.fromEntries(Object.entries(out).filter(([, value]) => value !== undefined));
}

/** Puts `patch` over `current`, model by model. A model given as null, or with nothing set, goes from the list. */
export function mergeProfiles(current: Profiles | undefined, patch: unknown): Profiles {
  const next = new Map(Object.entries(current ?? {}));
  if (patch && typeof patch === "object" && !Array.isArray(patch)) {
    for (const [name, value] of Object.entries(patch)) {
      const model = key(name);
      if (!model) continue;
      const set = value && typeof value === "object" && !Array.isArray(value) ? clean(value as Record<string, unknown>) : {};
      if (Object.keys(set).length > 0) next.set(model, set);
      else next.delete(model);
    }
  }
  return Object.fromEntries(next);
}

/** What the owner set for this model, over the defaults for what is known about it. */
export function profileFor(models: { profiles?: Profiles; localContextWindow: number; localTimeoutMs: number }, model: string): ModelProfile {
  const name = key(model);
  const set = models.profiles && Object.hasOwn(models.profiles, name) ? models.profiles[name]! : {};
  const known = facts.get(name) ?? {};
  const base: ModelProfile = {};
  if (known.contextLength && known.contextLength >= 2048 && known.contextLength < models.localContextWindow) base.contextWindow = known.contextLength;
  // Only for a model that is itself short of room. A small window the owner picked keeps the instructions as they are.
  if (base.contextWindow && base.contextWindow < SMALL_CONTEXT) base.prompt = "short";
  if ((known.sizeBytes ?? 0) > LARGE_MODEL_BYTES) base.replyTimeoutMs = Math.max(models.localTimeoutMs, LARGE_MODEL_REPLY_MS);
  return { ...base, ...set };
}

export const speedOn = (models: Parameters<typeof profileFor>[0], model: string, name: SpeedSwitch): boolean => profileFor(models, model).speed?.includes(name) === true;
