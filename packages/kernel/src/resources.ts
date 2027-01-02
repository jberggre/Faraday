// What can answer a chat: this computer, the providers reached by key, and the agent apps. Nothing secret is in it.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { HelperInfo, ResourceView } from "@faraday/protocol";
import { handoffBarred } from "./handoff.ts";
import { heldRefusal } from "./helperAllowance.ts";
import { codexModels, opencodeModels } from "./helperModels.ts";
import { getHelperAdapter } from "./helperRegistry.ts";
import { listHostedModels } from "./hostedModels.ts";
import { LedgerStore } from "./ledger/ledgerStore.ts";
import { openLedger } from "./ledger/openLedger.ts";
import { envKeyLookup, listOllamaModels, providerNeedsSignIn } from "./models.ts";
import { askHelper, helperRefusal, isShutIn } from "./orchestrator.ts";
import { isLocalModel } from "./reach.ts";
import { staysLocal } from "./reachRun.ts";
import { scrubSecrets } from "./secretScrub.ts";
import type { FaradayService } from "./service.ts";

const CLAUDE_MODELS = ["opus", "sonnet", "haiku"].map((id) => ({ id, label: id[0]!.toUpperCase() + id.slice(1) }));
const LIST_KEPT_MS = 10 * 60_000;
const lists = new Map<string, { at: number; models: ResourceView["models"] }>();
const agyLists = new Map<string, { at: number; models: ResourceView["models"] }>();

/** A server at this computer's own address. It shares the graphics card, though the privacy rules still treat it as outside. */
const atThisAddress = (baseUrl: string): boolean => isLocalModel({ kind: "local", model: "", baseUrl });
const place = (here: boolean): Pick<ResourceView, "runs" | "sharedWith"> => (here ? { runs: "here", sharedWith: "graphics-card" } : { runs: "online" });

interface Allowance {
  left: number | null;
  resetAt?: string;
}

/** What is held, and what the provider last said is left. The ledger is only read when it exists. */
function allowance(dataDir: string, provider: string, now: string): Allowance {
  if (!existsSync(join(dataDir, "ledger.db"))) return { left: null };
  try {
    const db = openLedger(dataDir, now);
    try {
      const ledger = new LedgerStore(db);
      const read = ["claude", "gemini"].flatMap((group) => ledger.gauges(provider, group))
        // A figure from a window that has since reset says nothing about this one.
        .filter((gauge) => gauge.remaining !== null && !(gauge.resetAt && gauge.resetAt <= now))
        .map((gauge) => gauge.remaining!);
      const until = ledger.wholeBlockedUntil(provider, now);
      return { left: read.length ? Math.min(...read) : null, ...(until ? { resetAt: until } : {}) };
    } finally {
      db.close();
    }
  } catch {
    return { left: null };
  }
}

async function thisComputer(service: FaradayService): Promise<ResourceView> {
  const url = service.config.config.models.ollamaUrl;
  const base = { id: "ollama", label: "This computer", type: "model" as const, ...place(atThisAddress(url)), left: null };
  try {
    const models = (await listOllamaModels(url)).map((model) => ({
      id: model.name,
      label: isLocalModel({ kind: "local", model: model.name }) ? model.name : `${model.name} (runs online)`,
    }));
    return models.length
      ? { ...base, state: "ready", models }
      : { ...base, state: "not-set-up", why: "Ollama has no model installed.", models };
  } catch (error) {
    return { ...base, state: "not-set-up", why: scrubSecrets(error instanceof Error ? error.message : String(error)), models: [] };
  }
}

async function byKey(service: FaradayService, now: string): Promise<ResourceView[]> {
  const keyFor = service.gateway.deps.keyFor ?? envKeyLookup;
  return Promise.all(
    service.config.config.models.providers.map(async (provider): Promise<ResourceView> => {
      const key = keyFor(provider.secretId, provider.apiKeyEnv);
      const signIn = providerNeedsSignIn(provider.id) || !key;
      const held = heldRefusal(service.dataDir, provider.id, provider.label, now);
      const listed = signIn ? null : await listHostedModels(provider, key);
      const { left, resetAt } = allowance(service.dataDir, provider.id, now);
      return {
        id: provider.id,
        label: provider.label,
        type: "model",
        ...place(atThisAddress(provider.baseUrl)),
        ...(signIn ? { state: "sign-in" as const, why: "Save a working key on the Connect page." } : held ? { state: "limited" as const, why: held, ...(resetAt ? { resetAt } : {}) } : { state: "ready" as const }),
        left,
        // The model set up for it comes first, so that is what a list starts on.
        models: [
          { id: provider.model, label: listed?.find((model) => model.id === provider.model)?.label ?? provider.model },
          ...(listed ?? []).filter((model) => model.id !== provider.model).map(({ id, label }) => ({ id, label })),
        ],
      };
    }),
  );
}

async function agyModels(service: FaradayService): Promise<ResourceView["models"]> {
  const kept = agyLists.get(service.dataDir);
  if (kept && Date.now() - kept.at < LIST_KEPT_MS) return kept.models;
  try {
    const out = await askHelper(getHelperAdapter("agy")!, ["models"], service.dataDir);
    const models = out.split("\n").flatMap((line) => {
      const [id, label] = line.trim().split(/\t|\s{2,}/);
      return id && /^[a-z0-9][\w.-]*$/i.test(id) && label ? [{ id, label }] : [];
    });
    if (models.length) agyLists.set(service.dataDir, { at: Date.now(), models });
    return models;
  } catch {
    return [];
  }
}

/** The list commands of the other two, and a first entry that leaves the choice to the program. */
const LISTS: Record<string, { args: string[]; read: (output: string) => ResourceView["models"] }> = {
  codex: { args: ["debug", "models"], read: codexModels },
  opencode: { args: ["models", "--verbose"], read: opencodeModels },
};
const AUTO = [{ id: "auto", label: "Its own choice" }];

async function listedModels(service: FaradayService, id: string): Promise<ResourceView["models"]> {
  const key = `${id}:${service.dataDir}`;
  const kept = lists.get(key);
  if (kept && Date.now() - kept.at < LIST_KEPT_MS) return kept.models;
  try {
    const { args, read } = LISTS[id]!;
    const models = read(await askHelper(getHelperAdapter(id)!, args, service.dataDir));
    if (models.length) lists.set(key, { at: Date.now(), models });
    return models;
  } catch {
    return [];
  }
}

async function modelsOf(service: FaradayService, id: string, usable: boolean): Promise<ResourceView["models"]> {
  if (id === "claude") return CLAUDE_MODELS;
  if (!usable) return [];
  if (id === "agy") return agyModels(service);
  // Copilot has no command that lists its models.
  if (id === "copilot") return AUTO;
  if (!Object.hasOwn(LISTS, id)) return [];
  const models = await listedModels(service, id);
  return models.length === 0 && id === "codex" ? AUTO : models;
}

async function agent(service: FaradayService, helper: HelperInfo, now: string): Promise<ResourceView> {
  const refused = isShutIn(helper.id) && helper.installed ? await helperRefusal(helper.id, helper.name) : null;
  const held = heldRefusal(service.dataDir, helper.id, helper.name, now, undefined, true);
  const { left, resetAt } = allowance(service.dataDir, helper.id, now);
  const state: Pick<ResourceView, "state" | "why" | "resetAt"> = !isShutIn(helper.id)
    ? { state: "cannot-run", why: `Faraday can't shut ${helper.name} in yet, so it does not run it.` }
    : !helper.installed
      ? { state: "not-set-up", why: `${helper.name} is not installed.` }
      : refused
        ? { state: "cannot-run", why: refused }
        : !helper.canDelegate
          ? { state: "not-set-up", why: `Check ${helper.name} on the Connect page first.` }
          : held
            ? { state: "limited", why: held, ...(resetAt ? { resetAt } : {}) }
            : { state: "ready" };
  const models = await modelsOf(service, helper.id, state.state === "ready" || state.state === "limited");
  return { id: helper.id, label: helper.name, runs: "online", type: "agent", ...state, left, models };
}

/** What this chat's text may not go to, for the picker. */
export function chatLimits(service: FaradayService, sessionId: string): { staysLocal: boolean; appsBarred?: string } {
  const session = service.store.getSession(sessionId);
  const workspace = session && service.store.getWorkspace(session.workspaceId);
  if (!workspace) return { staysLocal: true };
  const barred = handoffBarred(service, sessionId, workspace);
  return { staysLocal: workspace.private || staysLocal(service.store, sessionId), ...(barred ? { appsBarred: barred } : {}) };
}

export async function listResources(service: FaradayService, now: string): Promise<ResourceView[]> {
  // Claude Code and Antigravity are always listed, so that they can be set up. Others only once installed.
  const helpers = service.connections.listHelpers().filter((h) => h.kind === "cli" && !h.blockedReason && (h.id === "claude" || h.id === "agy" || h.installed));
  const agents = [];
  for (const helper of helpers) agents.push(await agent(service, helper, now));
  return [await thisComputer(service), ...(await byKey(service, now)), ...agents];
}
