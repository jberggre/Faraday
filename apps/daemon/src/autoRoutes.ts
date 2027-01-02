// What may be used without asking: the switch for each provider, how much is held back, and each allowance with what
// is left of it. The caller checks who is asking.

import { FREE_PROVIDERS, type FaradayService } from "@faraday/kernel";
import type { AutoView } from "@faraday/protocol";
// Relative imports: these are not in the package index.
import { gaugesFor } from "../../../packages/kernel/src/fleet/autoPick.ts";
import { paceOf } from "../../../packages/kernel/src/ledger/pace.ts";

const AGENTS = [{ id: "claude", label: "Claude Code", groups: ["sonnet"] }, { id: "agy", label: "Antigravity", groups: ["gemini", "claude"] }, { id: "codex", label: "Codex", groups: [] }, { id: "copilot", label: "Copilot", groups: [] }, { id: "opencode", label: "OpenCode", groups: [] }];

/** The providers that can be allowed: the agent apps, and free tiers with a key. A paid key always asks. */
function providers(service: FaradayService): typeof AGENTS {
  const keyed = service.config.config.models.providers.filter((provider) => FREE_PROVIDERS.some((free) => free.id === provider.id));
  return [...AGENTS, ...keyed.map((provider) => ({ id: provider.id, label: provider.label, groups: [] as string[] }))];
}

function view(service: FaradayService): AutoView {
  const policy = service.config.config.auto;
  const now = new Date().toISOString();
  const installed = new Set(service.connections.connections().filter((tool) => tool.installed).map((tool) => tool.id));
  return {
    policy,
    // An agent app that is not installed has no switch, unless it is on and has to be turnable off.
    providers: providers(service).filter(({ id }) => !AGENTS.some((agent) => agent.id === id) || policy.allowed.includes(id) || installed.has(id)).map(({ id, label, groups }) => ({
      id,
      label,
      allowed: policy.allowed.includes(id),
      allowances: groups.flatMap((group) => {
        let gauges;
        try {
          gauges = gaugesFor(service.dataDir, id, group, now);
        } catch {
          return [];
        }
        return gauges.map((gauge) => {
          const read = paceOf([gauge], now, policy.reserve);
          return { pace: read.pace, words: read.reason, left: read.binding?.remaining ?? null };
        });
      }),
    })),
    projects: service.store.listWorkspaces().map(({ id, name, handsOff, private: held }) => ({ id, name, handsOff: handsOff ?? policy.handsOffAll === true, private: held })),
  };
}

export async function routeAuto(service: FaradayService, method: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  if (method === "GET") return { status: 200, body: view(service) };
  const refuse = (error: string) => ({ status: 400, body: { ok: false, error } });
  const known = new Set(providers(service).map((provider) => provider.id));
  const { allowed, reserve, runsPer5h, handsOffAll } = body;
  if (handsOffAll !== undefined && typeof handsOffAll !== "boolean") return refuse("Hands-off is on or off.");
  if (allowed !== undefined && !(Array.isArray(allowed) && allowed.every((id) => typeof id === "string" && known.has(id)))) return refuse("Choose providers from the list.");
  if (reserve !== undefined && !(typeof reserve === "number" && reserve >= 0 && reserve <= 1)) return refuse("The share held back is between 0 and 1.");
  if (runsPer5h !== undefined && !(typeof runsPer5h === "number" && Number.isInteger(runsPer5h) && runsPer5h >= 0 && runsPer5h <= 100)) return refuse("Runs per 5 hours is a whole number up to 100.");
  service.config.updateAuto({ ...(handsOffAll !== undefined ? { handsOffAll: handsOffAll as boolean } : {}), ...(allowed !== undefined ? { allowed: allowed as string[] } : {}), ...(reserve !== undefined ? { reserve } : {}), ...(runsPer5h !== undefined ? { runsPer5h } : {}) });
  service.audit("auto.update", "Changed what may be used without asking", { data: { allowed: service.config.config.auto.allowed, handsOffAll: service.config.config.auto.handsOffAll } });
  return { status: 200, body: view(service) };
}
