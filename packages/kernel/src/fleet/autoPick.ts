// What nextTarget needs to know, read from the running service: what is connected, what the owner allows, what is
// left of each allowance and which models on this computer keep failing.

import type { AgentRole, AutoPolicy, ResourceView, RoleTarget, StepKind } from "@faraday/protocol";
import type { Gauge } from "../helperAllowance.ts";
import { currentGauges, WINDOW_MS } from "../ledger/estimate.ts";
import { LedgerStore, modelGroup } from "../ledger/ledgerStore.ts";
import { openLedger } from "../ledger/openLedger.ts";
import { paceOf } from "../ledger/pace.ts";
import { isLocalModel } from "../reach.ts";
import { listResources } from "../resources.ts";
import type { FaradayService } from "../service.ts";
import { effectiveCascade } from "./cascade.ts";
import { nextTarget, type NextInput, type NextTarget } from "./nextTarget.ts";

const AUTO_WINDOW_S = 5 * 60 * 60;
const AUTO_KIND = "fleet.auto";

/**
 * Whether Faraday chooses from the cards at all. Until the owner allows a provider, or saves a list of their own on
 * a card, everything stays as it was.
 */
export function fleetOn(service: FaradayService, role: AgentRole): boolean {
  return service.config.config.auto.allowed.length > 0 || Array.isArray(role.cascade);
}

function withLedger<T>(dataDir: string, now: string, read: (ledger: LedgerStore) => T): T {
  const db = openLedger(dataDir, now);
  try {
    return read(new LedgerStore(db));
  } finally {
    db.close();
  }
}

/** The gauges of the model group a line draws on. A group at its limit reads as empty until its reset. */
export function gaugesFor(dataDir: string, provider: string, model: string, now: string): Gauge[] {
  return withLedger(dataDir, now, (ledger) => {
    const group = modelGroup(provider, model);
    const gauges = currentGauges(ledger, provider, group, now);
    const until = ledger.blockedUntil(provider, now, model);
    if (until) gauges.push({ provider, group, window: "5h", remaining: 0, resetAt: until, lengthMs: WINDOW_MS["5h"], readAt: now, source: "reported", overage: "off" });
    return gauges;
  });
}

/** Runs started without asking in the last 5 hours, by provider. */
export function autoRuns(service: FaradayService): Record<string, number> {
  const from = Math.floor(Date.now() / 1000) - AUTO_WINDOW_S;
  const counts: Record<string, number> = {};
  for (const entry of service.store.listAudit(2000)) {
    if (entry.kind !== AUTO_KIND || entry.at < from) continue;
    const provider = String(entry.data.provider);
    counts[provider] = (counts[provider] ?? 0) + 1;
  }
  return counts;
}

export function noteAutoRun(service: FaradayService, target: RoleTarget, sessionId: string, runId?: string): void {
  if (target.provider === "ollama") return;
  service.audit(AUTO_KIND, `${target.provider} ${target.model} was used without asking`, { sessionId, ...(runId ? { runId } : {}), data: { provider: target.provider, model: target.model } });
}

/** Allowed, and with allowance that may be spent without asking. For work whose difficulty nobody has judged. */
export function mayUseNow(service: FaradayService, provider: string): boolean {
  const policy = service.config.config.auto;
  if (!policy.allowed.includes(provider)) return false;
  const now = new Date().toISOString();
  try {
    const pace = paceOf(gaugesFor(service.dataDir, provider, provider === "claude" ? "claude" : "*", now), now, policy.reserve).pace;
    return pace !== "save" && pace !== "unknown";
  } catch {
    return false;
  }
}

export function noteOutcome(service: FaradayService, kind: StepKind, target: RoleTarget, ok: boolean): void {
  if (target.provider !== "ollama") return;
  const model = target.model === "@main" ? service.config.config.models.localModel : target.model;
  const now = new Date().toISOString();
  try {
    withLedger(service.dataDir, now, (ledger) => ledger.noteOutcome(kind, "ollama", model.replace(/:latest$/, ""), ok, now));
  } catch (error) {
    console.warn(`outcome not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface PickView {
  resources: ResourceView[];
  policy: AutoPolicy;
  mainModel: string;
}

export async function pickView(service: FaradayService): Promise<PickView> {
  const url = service.config.config.models.ollamaUrl;
  // A model behind the local server that runs online is never chosen by itself.
  const resources = (await listResources(service, new Date().toISOString())).map((resource) =>
    resource.id === "ollama" ? { ...resource, models: resource.models.filter((model) => isLocalModel({ kind: "local", model: model.id, baseUrl: url })) } : resource,
  );
  return { resources, policy: service.config.config.auto, mainModel: service.config.config.models.localModel };
}

export type PickInput = Pick<NextInput, "role" | "kind" | "difficulty" | "localOnly" | "tried" | "builtBy" | "passedUp" | "queued">;

export function pickTarget(service: FaradayService, view: PickView, input: PickInput): NextTarget {
  const now = new Date().toISOString();
  // A model here that keeps failing this kind of work is passed over, as if it had already failed this job.
  const failing = withLedger(service.dataDir, now, (ledger) =>
    effectiveCascade(input.role, view.resources).filter((line) => line.provider === "ollama"
      && ledger.keepsFailing(input.kind, "ollama", (line.model === "@main" ? view.mainModel : line.model).replace(/:latest$/, ""), now)),
  );
  return nextTarget({
    ...input,
    tried: [...input.tried, ...failing.map((target) => ({ target, why: "offline" as const }))],
    resources: view.resources,
    policy: view.policy,
    autoRuns: autoRuns(service),
    gauges: (target) => gaugesFor(service.dataDir, target.provider, target.model, now),
    now,
    mainModel: view.mainModel,
  });
}
