// The providers a plan step can be given to, each with only its own models, for the plan card's two lists.
import type { ResourceView, StepChoice } from "@faraday/protocol";

const AGENTS_OWN = { id: "*", label: "Its own default" };

export function stepChoices(providers: readonly string[], resources: readonly ResourceView[]): StepChoice[] {
  return providers.flatMap((id): StepChoice[] => {
    if (id === "local") return [{ id, label: "This computer (local)", models: [{ id: "local", label: "The model this chat uses" }] }];
    const found = resources.find((r) => r.id === id);
    if (!found) return [];
    // OpenRouter sells models too; a plan step is only offered its free ones and the one set up.
    const own = id === "openrouter" ? found.models.filter((m, i) => i === 0 || /(:|\/)free$/.test(m.id)) : found.models;
    const models = found.type === "agent" ? [AGENTS_OWN, ...own] : own;
    return models.length ? [{ id, label: found.label, models }] : [];
  });
}

/** The model to save with this provider: the one asked for if it is theirs, else a refusal. None asked: their first. */
export function modelFor(choices: readonly StepChoice[], provider: string, model: string | undefined): string {
  const choice = choices.find((c) => c.id === provider);
  if (!choice) throw new Error(`${provider} can't take this step`);
  if (model === undefined) return choice.models[0]!.id;
  if (!choice.models.some((m) => m.id === model)) throw new Error(`${choice.label} has no model called ${model}`);
  return model;
}
