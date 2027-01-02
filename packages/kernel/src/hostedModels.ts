// The list of models a provider reached by address offers, with how much each can read when the provider says.

export interface HostedModel {
  id: string;
  label: string;
  contextWindow?: number;
}

/** The names the servers in use give that figure. A model's training length is not one of them. */
const WINDOW_FIELDS = ["context_length", "context_window", "max_model_len", "max_context_length", "context_size", "max_input_tokens"];

function windowOf(entry: Record<string, unknown>): number | undefined {
  const meta = (entry.meta ?? {}) as Record<string, unknown>;
  for (const value of [...WINDOW_FIELDS.map((name) => entry[name]), meta.n_ctx]) {
    if (typeof value === "number" && Number.isInteger(value) && value >= 2048) return value;
  }
  return undefined;
}

/** Null when the list could not be read. The key goes to the provider's own address only. */
export async function listHostedModels(provider: { kind: "openai" | "anthropic"; baseUrl: string }, key: string, timeoutMs = 2500): Promise<HostedModel[] | null> {
  if (!key) return null;
  try {
    const res = await fetch(`${provider.baseUrl.replace(/\/$/, "")}/models`, {
      headers: provider.kind === "anthropic" ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : { authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { data?: unknown };
    if (!Array.isArray(data.data)) return null;
    return data.data.flatMap((raw) => {
      const entry = (raw ?? {}) as Record<string, unknown>;
      if (typeof entry.id !== "string" || !entry.id) return [];
      const contextWindow = windowOf(entry);
      return [{ id: entry.id, label: typeof entry.display_name === "string" ? entry.display_name : entry.id, ...(contextWindow ? { contextWindow } : {}) }];
    });
  } catch {
    return null;
  }
}
