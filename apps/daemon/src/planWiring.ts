// Real dependencies for the plan service, built from the running FaradayService through accessors it
// already has. Steps run through the same paths as today: helper delegation (installed and proven
// helper, private-workspace refusal, privacy fence, checkpoints, audit) and the local model on this
// machine. The planner model is always the local Ollama model, never a hosted one, so task text
// does not leave the machine before the owner approves anything.
import { isPersonalChat, staysLocal } from "../../../packages/kernel/src/reachRun.ts";
import type { RoutedPlan } from "@faraday/protocol";
import { newId, nowUnix } from "@faraday/protocol";
import { isLocalModel, mainLocalAdapter } from "@faraday/kernel";
import { profileFor, speedOn } from "../../../packages/kernel/src/modelProfile.ts";
import { askWithFallback } from "../../../packages/kernel/src/thinking.ts";
import type { FaradayService } from "@faraday/kernel";
import { finalPlanTests } from "./planTests.ts";
import { writtenFiles } from "./planWrites.ts";
import { holdFiles } from "../../../packages/kernel/src/heldFiles.ts";
import { fileStamps } from "../../../packages/kernel/src/heldWrites.ts";
import type { Workspace } from "@faraday/protocol";
// Relative imports: the planner is not in the package index, and the worktree's node_modules resolves @faraday/kernel outside it.
import { runAcpStep, toStepOutcome, type PermissionAnswer } from "../../../packages/kernel/src/acp/acpRunner.ts";
import { getVerifiedAcpCommand } from "../../../packages/kernel/src/acp/commands.ts";
import { roleForKind } from "../../../packages/kernel/src/fleet/team.ts";
import { createNodeAcpSpawner } from "../../../packages/kernel/src/acp/nodeSpawner.ts";
import { maySendTyped } from "../../../packages/kernel/src/askWords.ts";
import { checkOutbound, policyOf } from "../../../packages/kernel/src/fenceFloor.ts";
import { getHelperAdapter } from "../../../packages/kernel/src/helperRegistry.ts";
import { AnthropicAdapter, OpenAiCompatibleAdapter, envKeyLookup, providerNeedsSignIn } from "../../../packages/kernel/src/models.ts";
import { waitForGpuTurn } from "../../../packages/kernel/src/gpuTurns.ts";
import { isShutIn, type HelperRunResult } from "../../../packages/kernel/src/orchestrator.ts";
import type { PlannerModel } from "../../../packages/kernel/src/planner/planTask.ts";
import type { StepRunners } from "../../../packages/kernel/src/planner/planService.ts";
import type { LocalStep, StepContext } from "../../../packages/kernel/src/planner/planRunStep.ts";
import type { DispatchResult } from "../../../packages/kernel/src/planner/dispatchPlan.ts";

/** How long one helper part of a plan may take; the card estimates the same. */
const STEP_TIMEOUT_MS = 600_000;

/** The workspace a session belongs to. Throws for an unknown session or workspace. */
export function workspaceOfSession(service: FaradayService, sessionId: string): Workspace {
  const session = service.store.getSession(sessionId);
  if (!session) throw new Error("Session not found.");
  const workspace = service.store.getWorkspace(session.workspaceId);
  if (!workspace) throw new Error("Workspace not found.");
  return workspace;
}

/** The configured "local" model, which the settings can point at another machine or a cloud model. */
function onThisComputer(service: FaradayService) {
  const adapter = mainLocalAdapter(service.config.config.models);
  if (!isLocalModel(adapter)) throw new Error(`Not sent: ${adapter.model} does not run on this computer. Pick a local model in Settings.`);
  return adapter;
}

/** The planner: one plain chat with the local model, no tools, working as the card that splits jobs. */
export function realPlannerModel(service: FaradayService, sessionId: string): PlannerModel {
  return async (prompt) => {
    const workspace = workspaceOfSession(service, sessionId);
    const adapter = onThisComputer(service);
    await waitForGpuTurn({ configDir: service.config.configDir, adapter });
    const own = profileFor(service.config.config.models, adapter.model);
    const lead = roleForKind("split", service.config.agents);
    const response = await askWithFallback(adapter, {
      messages: [{ role: "system", content: `You are the ${lead.name}. ${lead.mandate}` }, { role: "user", content: prompt }],
      tools: [],
      workspace,
      mode: "plan",
      privateMode: true,
      ...(speedOn(service.config.config.models, adapter.model, "helper-settings") ? { temperature: own.temperature, timeoutMs: own.replyTimeoutMs } : {}),
    });
    return response.text;
  };
}

/** Helpers and configured hosted API providers that can take a plan step now. */
export function realReadyProviders(service: FaradayService): ReadonlySet<string> {
  const ready = new Set<string>();
  for (const helper of service.connections.listHelpers()) {
    const adapter = getHelperAdapter(helper.id);
    if (!adapter || adapter.kind === "web" || adapter.blockedReason || !isShutIn(helper.id)) continue;
    if (helper.installed && helper.reviewProof.status === "proven") ready.add(helper.id);
  }
  const keyFor = service.gateway.deps.keyFor ?? envKeyLookup;
  for (const provider of service.config.config.models.providers) {
    if (providerNeedsSignIn(provider.id)) continue;
    if (keyFor(provider.secretId, provider.apiKeyEnv)) ready.add(provider.id);
  }
  return ready;
}

/**
 * A build or web step done on this computer: an ordinary run in a chat of its own, which may change the project.
 * Its changes are also noted under the plan's run, so undoing the plan puts them back. Whatever it has to ask is
 * asked in the plan's chat.
 */
async function localWork(service: FaradayService, ctx: StepContext): Promise<LocalStep> {
  const models = service.config.config.models;
  const model = ctx.step.target?.model && ctx.step.target.model !== "@main" ? ctx.step.target.model : models.localModel;
  if (!isLocalModel({ kind: "local", model, baseUrl: models.ollamaUrl })) throw new Error(`Not sent: ${model} does not run on this computer. Pick a local model in Settings.`);
  const workspace = workspaceOfSession(service, ctx.sessionId);
  const alone = ctx.plan.private || ctx.step.private === true || ctx.held === true || workspace.private;
  if (alone && ctx.step.kind === "web") throw new Error("this part works with private information, so it can't look anything up online");
  const child = service.sessions.createSession(workspace.id, `Plan part: ${ctx.step.title}`.slice(0, 120), ctx.sessionId);
  const before = fileStamps(workspace.path);
  const { runId } = service.runControl.startTurn(
    child.id,
    { text: ctx.prompt, mode: "build", access: "auto", route: alone ? "private" : "auto", target: { provider: "ollama", model } },
    {
      autonomous: true,
      // A step on this computer is not handed on to an outside helper.
      approve: async (action, verdict) => (action.tool !== "delegate" && (await service.runControl.proposeApproval(action, verdict, ctx.sessionId, ctx.runId)) ? "once" : "deny"),
    },
  );
  service.audit("plan.local", `"${ctx.step.title}" is being done on this computer by ${model}`, { sessionId: ctx.sessionId, runId: ctx.runId, data: { planId: ctx.plan.id, stepId: ctx.step.id, childRunId: runId } });
  const stop = (): void => {
    service.runControl.cancelRun(runId);
    service.runControl.denyRunOwnerRequests(ctx.runId);
  };
  ctx.signal?.addEventListener("abort", stop, { once: true });
  if (ctx.signal?.aborted) stop();
  const changedFiles = (): string[] => [...new Set(service.store.listRunCheckpoints(runId).map((point) => point.path))];
  // What it has written that must not go into an outside copy, once it holds anything of the owner's.
  const written = (): string[] => (ctx.held === true || isPersonalChat(service.store, child.id) ? writtenFiles(service, child.id, workspace.path, changedFiles(), before) : []);
  ctx.writing?.(written);
  try {
    const result = await service.runControl.waitForRun(runId);
    if (ctx.signal?.aborted) throw new Error("cancelled by owner");
    if (result.status !== "done") throw new Error(result.error ?? "the run did not finish");
    const commands = service.store.listEvents(child.id).some((event) => event.type === "tool.finished" && event.data.name === "run_command" && event.data.ok === true);
    return { text: result.text, applied: changedFiles(), commands, childRunIds: [runId], staysLocal: isPersonalChat(service.store, child.id) };
  } catch (error) {
    const [applied, held] = [changedFiles(), isPersonalChat(service.store, child.id)];
    // What a failed part wrote can hold what it read, so the job's chat stays on this computer too.
    if (held && applied.length > 0 && !isPersonalChat(service.store, ctx.sessionId)) {
      service.emitEvent(ctx.sessionId, ctx.runId, "note", { kind: "personal", text: "A part of this job read your own files, changed the project and failed. From here on this chat stays with the models on your computer." });
    }
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { applied, staysLocal: held });
  } finally {
    ctx.signal?.removeEventListener("abort", stop);
    // On record for the project, so later plans and hand-offs leave them out too.
    holdFiles(service.store, workspace.path, written());
    // Oldest first, as they happened, and also when the run was stopped or failed part way.
    for (const point of service.store.listRunCheckpoints(runId).reverse()) service.store.addCheckpoint({ ...point, id: newId("ckpt"), runId: ctx.runId, sessionId: ctx.sessionId });
  }
}

function runSummary(result: DispatchResult): string {
  return result.reason ? `${result.status}: ${result.reason}` : result.status;
}

function acpPermissionHandler(
  service: FaradayService,
  provider: string,
  sessionId: string,
  runId: string,
): (req: { tool: string; detail: string }) => Promise<PermissionAnswer> {
  return async (req) => {
    const action = {
      kind: "execute" as const,
      tool: `acp:${provider}:${req.tool}`.slice(0, 120),
      summary: `${provider} asks: ${req.tool}`.slice(0, 200),
      preview: { kind: "text" as const, body: req.detail },
      effects: {},
      dataClasses: ["workspace"],
      reversible: false,
      risk: "high" as const,
      ownerAct: false,
    };
    const verdict = {
      verdict: "ask" as const,
      code: "acp.permission",
      reason: `ACP helper ${provider} requested permission to run ${req.tool}.`,
    };
    try {
      const approved = await service.runControl.proposeApproval(action, verdict, sessionId, runId);
      return approved === true ? "allow_once" : "reject_once";
    } catch {
      return "reject_once";
    }
  };
}

/** Who a plan's text can go to: every provider of its steps that is not this computer, by the name the owner knows. */
function recipientsOf(service: FaradayService, plan: RoutedPlan): string[] {
  const names = new Map([...service.connections.listHelpers().map((helper) => [helper.id, helper.name] as const), ...service.config.config.models.providers.map((provider) => [provider.id, provider.label] as const)]);
  return [...new Set((plan.steps ?? []).map((step) => step.provider).filter((id) => id !== "local"))].map((id) => names.get(id) ?? id);
}

export function realRunners(service: FaradayService): StepRunners {
  return {
    helper: async (helperId, mode, ctx) => {
      let output = "";
      let applied: string[] = [];
      let skipped: string[] = [];
      let sent = false;
      let usage: HelperRunResult["usage"];
      const text = await service.subagents.delegateToHelper(helperId, ctx.prompt, workspaceOfSession(service, ctx.sessionId), ctx.sessionId, ctx.runId, mode, ctx.signal, STEP_TIMEOUT_MS, {
        merge: true,
        keepPartial: true,
        // A card line and the owner's own pick name a model. The router's picks leave it to the helper.
        // A pick saved by an older card could carry another app's model name for Claude; Claude Code then uses its own.
        ...((ctx.step.via === "card" || (ctx.step.reason === "chosen by owner" && (helperId !== "claude" || /^(opus|sonnet|haiku)$/.test(ctx.step.model)))) && ctx.step.model !== "*" ? { model: ctx.step.model } : {}),
        ...(ctx.keepOut ? { keepOut: ctx.keepOut } : {}),
        onSend: () => {
          sent = true;
        },
        recipients: recipientsOf(service, ctx.plan),
        onResult: (result) => {
          output = result.output;
          applied = result.appliedChanges.map((change) => change.path);
          skipped = result.skipped;
          usage = result.usage;
          if (result.heldBack?.length) ctx.leftOut?.(result.heldBack);
        },
      }).catch((error: unknown) => {
        // Refused before the text left: nothing of the provider's allowance was used.
        if (!sent && error instanceof Error) Object.assign(error, { notSent: true });
        if (applied.length > 0 && error instanceof Error) Object.assign(error, { applied });
        throw error;
      });
      return { text, output, applied, skipped, succeeded: true, ...(usage ? { usage } : {}) };
    },
    hosted: async (providerId, ctx) => {
      const provider = service.config.config.models.providers.find((p) => p.id === providerId);
      if (!provider) return null;
      const workspace = workspaceOfSession(service, ctx.sessionId);
      // The chat is asked again here: it can have seen the owner's files since the plan was made.
      const seen = staysLocal(service.store, ctx.sessionId);
      if (ctx.plan.private || ctx.step.private || workspace.private || seen) {
        return {
          ok: false,
          kind: "error",
          detail: seen ? "this chat has seen your own files or was used on This computer only, so it uses no outside provider" : "a private plan never uses an outside provider",
          actual: { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 },
        };
      }
      if (ctx.step.kind === "build") {
        return {
          ok: false,
          kind: "error",
          detail: `${providerId} cannot run build steps`,
          actual: { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 },
        };
      }
      const fence = checkOutbound(policyOf(service.config.config.privacy), {
        text: ctx.prompt,
        privateProject: workspace.private,
        work: true,
      });
      if (fence.blocked) {
        return {
          ok: false,
          kind: "error",
          detail: `outbound blocked by Cloud Fence: ${fence.reason}`,
          actual: { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 },
        };
      }
      const kept = await maySendTyped(service.runControl, { policy: policyOf(service.config.config.privacy), text: ctx.plan.task, to: recipientsOf(service, ctx.plan), sessionId: ctx.sessionId, runId: ctx.runId, canAsk: true });
      if (kept) return { ok: false, kind: "error", detail: kept, actual: { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 } };
      const keyFor = service.gateway.deps.keyFor ?? envKeyLookup;
      const model = ctx.step.model && ctx.step.model !== "*" ? ctx.step.model : provider.model;
      const adapter = provider.kind === "anthropic"
        ? new AnthropicAdapter(provider.id, provider.baseUrl, model, provider.apiKeyEnv, provider.secretId, keyFor)
        : new OpenAiCompatibleAdapter(provider.id, provider.baseUrl, model, provider.apiKeyEnv, provider.secretId, keyFor);
      const cap = service.config.config.spend.monthlyCapUsd;
      const spent = service.store.sumModelCost(Math.floor(new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime() / 1000));
      if (spent >= cap) return { ok: false, kind: "error", detail: `Monthly hosted spend cap reached ($${spent.toFixed(2)} of $${cap.toFixed(2)}).`, actual: { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 } };
      const callStarted = Date.now();
      const response = await adapter.chat({
        messages: [{ role: "user", content: fence.text }],
        tools: [],
        workspace,
        mode: ctx.step.kind,
        privateMode: false,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      service.store.addMetric({
        id: newId("met"),
        at: nowUnix(),
        kind: "model_call",
        name: adapter.model,
        tokensIn: response.tokensIn,
        tokensOut: response.tokensOut,
        costUsd: response.costUsd,
        durationMs: Date.now() - callStarted,
        meta: { runId: ctx.runId, sessionId: ctx.sessionId, planId: ctx.plan.id },
      });
      return {
        ok: true,
        kind: "done",
        artifact: response.text,
        actual: {
          requests: 1,
          tokensIn: response.tokensIn,
          tokensOut: response.tokensOut,
          usd: response.costUsd,
        },
      };
    },
    acp: async (step, ctx) => {
      const workspace = workspaceOfSession(service, ctx.sessionId);
      if (workspace.private) {
        return {
          ok: false,
          kind: "error",
          detail: "a private workspace never uses an outside provider",
          actual: { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 },
        };
      }
      const fence = checkOutbound(policyOf(service.config.config.privacy), {
        text: ctx.prompt,
        privateProject: workspace.private,
        work: true,
      });
      if (fence.blocked) {
        return {
          ok: false,
          kind: "error",
          detail: `outbound blocked by Cloud Fence: ${fence.reason}`,
          actual: { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 },
        };
      }
      // A helper spoken to over ACP works in the real folder and needs this computer's network, so it cannot be shut
      // in like the others, and is not run.
      return {
        ok: false,
        kind: "error",
        detail: `Faraday can't shut ${step.provider} in for planned steps yet, so it does not run it.`,
        actual: { requests: 0, tokensIn: 0, tokensOut: 0, usd: 0 },
      };
    },
    local: async (ctx) => {
      if (ctx.signal?.aborted) throw new Error("cancelled by owner");
      if (ctx.step.kind === "build" || ctx.step.kind === "web") return localWork(service, ctx);
      const role = ctx.step.kind === "review" ? "review" : ctx.step.kind === "plan" ? "plan" : "explore";
      const workspace = workspaceOfSession(service, ctx.sessionId);
      const text = await service.subagents.runSubagent(workspace, ctx.sessionId, ctx.runId, true, onThisComputer(service), ctx.prompt, role, !(ctx.plan.private || ctx.step.private));
      if (ctx.signal?.aborted) throw new Error("cancelled by owner");
      return text;
    },
    beginRun: (plan: RoutedPlan, sessionId: string) => {
      const workspace = workspaceOfSession(service, sessionId);
      const runId = newId("run");
      service.store.createRun({
        id: runId,
        sessionId,
        workspaceId: workspace.id,
        status: "acting",
        mode: plan.steps.some((s) => s.kind === "build") ? "build" : "research",
        access: "ask",
        route: plan.private ? "private" : "auto",
        model: `plan:${plan.id}`,
        prompt: plan.task,
        startedAt: nowUnix(),
      });
      service.audit("plan.dispatch", `Approved plan started with ${plan.steps.length} step(s)`, { sessionId, runId, data: { planId: plan.id } });
      return runId;
    },
    endRun: (runId: string, result: DispatchResult) => {
      const ok = result.status === "ran";
      const stopped = result.reason === "cancelled by owner";
      service.store.updateRun(runId, ok
        ? { status: "done", finishedAt: nowUnix() }
        : { status: stopped ? "cancelled" : "failed", error: runSummary(result), finishedAt: nowUnix() });
      service.audit("plan.finished", `Plan run ${runSummary(result)}`, { runId, data: { status: result.status } });
    },
    finalTests: (plan: RoutedPlan, sessionId: string, runId: string) => finalPlanTests(service, plan, sessionId, runId),
    autonomyStopped: () => service.autonomyState().stopped,
    runStopped: (runId: string) => service.runControl.runCancellation(runId).controller.signal.aborted,
  };
}
