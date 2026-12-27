// Full access lasts for one browser tab: it is held here with the typed phrase, never in the saved settings.
import type { UserPreferences } from "@faraday/protocol";

export function tabPreferences(saved: UserPreferences, fullPhrase: string | null): UserPreferences {
  return fullPhrase ? { ...saved, access: "full" } : saved;
}

/** False when a change of settings also ends Full in this tab. */
export function keptPhrase(patch: Record<string, unknown>): boolean {
  return patch.depth === undefined && (patch.access === undefined || patch.access === "full");
}
