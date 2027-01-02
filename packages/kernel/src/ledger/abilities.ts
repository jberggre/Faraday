// What a provider can do at all, whatever its fit or allowance. A provider reached by key is sent a prompt and
// nothing else: it can't open the project, so it only chats. A helper app does the jobs the registry names.
import type { StepKind } from "@faraday/protocol";
import { getHelperAdapter } from "../helperRegistry.ts";
import { FREE_PROVIDERS } from "../secrets/providerCatalog.ts";

/** Keyed providers that the catalog does not list: the two in the default settings and the seeded free tier. */
const KEYED = new Set([...FREE_PROVIDERS.map((entry) => entry.id), "openai-compatible", "anthropic", "sambanova"]);
const HERE = new Set(["ollama", "local"]);

/** Whether Faraday knows how this provider is reached. */
export const knownProvider = (providerId: string): boolean => HERE.has(providerId) || KEYED.has(providerId) || getHelperAdapter(providerId) !== undefined;

/** A provider Faraday does not know by name was added by the owner with a key, so it only chats. */
export function canDo(providerId: string, kind: StepKind): boolean {
  if (HERE.has(providerId)) return true;
  const helper = getHelperAdapter(providerId);
  // A plan is drafted the way a review is made, and a web step runs as research.
  if (helper) return helper.jobFit.includes(kind === "plan" ? "review" : kind === "web" ? "research" : kind);
  return kind === "chat";
}
