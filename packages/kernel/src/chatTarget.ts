// The provider and model a chat was given. A pick is kept as it is: nothing else is ever used in its place.

import type { FarConfig, ModelTarget, PickedTarget } from "@faraday/protocol";
import { getHelperAdapter } from "./helperRegistry.ts";
import { isShutIn } from "./orchestrator.ts";
import { RequestError } from "./setup/controller.ts";

/** No spaces and no leading dash: a model name can end up as an argument to a helper program. */
const MODEL = /^[A-Za-z0-9][\w.:/@[\]+-]{0,199}$/;

export class TargetUnavailableError extends Error {
  readonly target: ModelTarget;
  constructor(target: ModelTarget, message: string) {
    super(message);
    this.name = "TargetUnavailableError";
    this.target = target;
  }
}

/** True for an agent app that Faraday can run, such as Claude Code. */
export const isAgentProvider = (provider: string): boolean => isShutIn(provider) && getHelperAdapter(provider) !== undefined;

/** The pick to follow, or undefined for "let Faraday choose". */
export const pickedTarget = (target: ModelTarget | undefined): PickedTarget | undefined => (target && target.provider !== "auto" ? (target as PickedTarget) : undefined);

/** Reads a target from outside. Throws when it names nothing Faraday knows. */
export function readTarget(value: unknown, models: FarConfig["models"]): ModelTarget {
  const given = (value && typeof value === "object" ? value : {}) as { provider?: unknown; model?: unknown };
  const { provider, model } = given;
  if (provider === "auto") return { provider: "auto" };
  if (typeof provider !== "string" || !(provider === "ollama" || isAgentProvider(provider) || models.providers.some((p) => p.id === provider))) {
    throw new RequestError(400, "Choose a provider that Faraday knows.");
  }
  if (typeof model !== "string" || !MODEL.test(model)) throw new RequestError(400, "Choose a model.");
  return { provider, model };
}
