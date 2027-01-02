// The Fleet page: what each card holds, and saving an edit to one. The caller checks who is asking.

import { FREE_PROVIDERS, listResources, type FaradayService } from "@faraday/kernel";
import type { FleetView } from "@faraday/protocol";
// Relative imports: these are not in the package index.
import { projectTestCommand } from "../../../packages/kernel/src/autoCheck.ts";
import { fleetCardView, readCardPatch } from "../../../packages/kernel/src/fleet/cardView.ts";
import { SUGGESTED } from "../../../packages/kernel/src/fleet/suggested.ts";
import type { Gauge } from "../../../packages/kernel/src/helperAllowance.ts";
import { LedgerStore } from "../../../packages/kernel/src/ledger/ledgerStore.ts";
import { openLedger } from "../../../packages/kernel/src/ledger/openLedger.ts";

/** Reads what is left of each allowance. A ledger that can't be read says nothing. */
function gaugeReader(dataDir: string, now: string): { read: (provider: string, group: string) => Gauge[]; close: () => void } {
  try {
    const db = openLedger(dataDir, now);
    const ledger = new LedgerStore(db);
    return { read: (provider, group) => ledger.gauges(provider, group), close: () => db.close() };
  } catch {
    return { read: () => [], close: () => {} };
  }
}

async function view(service: FaradayService): Promise<FleetView> {
  const now = new Date().toISOString();
  const resources = await listResources(service, now);
  const gauges = gaugeReader(service.dataDir, now);
  try {
    return {
      cards: service.config.agents.filter((role) => role.runBy !== "faraday").map((role) => fleetCardView(role, resources, gauges.read, now)),
      resources,
      mainModel: service.config.config.models.localModel,
      paid: service.config.config.models.providers.map((provider) => provider.id).filter((id) => !FREE_PROVIDERS.some((free) => free.id === id)),
      suggestedAsOf: SUGGESTED.asOf,
      checks: service.store.listWorkspaces().map((workspace) => ({ project: workspace.name, command: projectTestCommand(workspace.path) })),
    };
  } finally {
    gauges.close();
  }
}

export async function routeFleet(service: FaradayService, method: string, roleId: string | undefined, body: unknown): Promise<{ status: number; body: unknown } | null> {
  if (method === "GET" && !roleId) return { status: 200, body: await view(service) };
  if (method !== "PUT" || !roleId) return null;
  const role = service.config.agents.find((agent) => agent.id === roleId);
  if (!role) return { status: 404, body: { ok: false, error: "There is no position by that name." } };
  const patch = readCardPatch(body, role, await listResources(service, new Date().toISOString()));
  service.config.saveRole(roleId, patch);
  service.audit("fleet.card", `Changed the models on the ${role.name} card`, { data: { roleId } });
  return { status: 200, body: { ok: true } };
}
