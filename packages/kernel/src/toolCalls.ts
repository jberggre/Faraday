// Tool calls inside a run: the tool context a run hands its tools, the policy
// check and execution of each model tool call, and run artifacts. Reached
// through service.toolCalls. Subagents and helper delegation live in subagents.ts (service.subagents).

import { noteAutoRun } from "./fleet/autoPick.ts";
import { takeShot, type Shot } from "./aloneCommand.ts";
import { aloneFor } from "./handsOffRun.ts";
import { worthChecking } from "./checkable.ts";
import { afterCheck, runsSomething } from "./doneNote.ts";
import { argumentProblem } from "./argumentCheck.ts";
import { closestTool } from "./closestTool.ts";
import { ASK_FOR_PATH, freeName, observeMissingPath } from "./missingPath.ts";
import type { JobRecord, AccessMode, Action, ApprovalDecision, Artifact, Fact, PolicyVerdict, RunMode, Workspace } from "@faraday/protocol";
import { clampText, newId, nowUnix } from "@faraday/protocol";
import type { FaradayService } from "./service.ts";
import type { SubagentLimits } from "./subagents.ts";
import type { MemoryService } from "./memory.ts";
import type { ModelAdapter, ModelMessage } from "./models.ts";
import { evaluateAction, isReadOnlyMode } from "./policy.ts";
import { observeCheck, observeEdit, observeLook } from "./backAndForth.ts";
import type { RunGuard } from "./loopGuard.ts";
import type { Store } from "./store.ts";
import type { ToolContext, ToolDefinition, ToolResult } from "./tools.ts";
import { bindCtx } from "./serviceTypes.ts";
import type { ConfigStore } from "./config.ts";
import { sanitizeForDisplay } from "./displayText.ts";
import { basename, dirname, resolve } from "node:path";
import { make3dModel } from "./make3dModel.ts";
import { approvedConcept, createFigureComfy } from "./make3dFigure.ts";
import { unattendedRuns } from "./askWords.ts";
import { pictureDirFor, readPictureSettings } from "./pictureComfy.ts";
import { releaseForRender } from "./fastEngine.ts";
import { IMAGE_MODEL, OLLAMA_URL, lookWithOllama } from "./imageCheck.ts";
import { ollamaTurn, waitForGpuTurn } from "./gpuTurns.ts";
import { makePictureForConfig, type PictureRecord } from "./pictureRender.ts";
import { assertMaySend, isLocalModel, PERSONAL_MARK } from "./reach.ts";
import { describeWatch, watchAsAsked, type WatchInput } from "./watch.ts";
import { describeMission } from "./jobOffer.ts";
import { KEEPS_AFTER_CHAT, kept, describeSchedule } from "./remember.ts";
import { NO_OTHER_WAY } from "./helperAsk.ts";
import type { MailDesk } from "./mail/account.ts";
import { refusedAfterMail } from "./mail/tools.ts";
import { watchWrites } from "./heldWrites.ts";
import { afterCommand, beforeCommand, usableScratch, strayRefusal } from "./workFolder.ts";
import { createReachState, isPersonalChat, judgeCall, judgeSending, staysLocal } from "./reachRun.ts";
import { holdRepeat } from "./runResume.ts";
import type { ResumePlan } from "./runResume.ts";
import { searchPastChats } from "./chatSearch.ts";

export interface ToolCallsContext {
  readonly store: Store;
  readonly config: ConfigStore;
  /** For the hands-off rules, which look at the whole service. */
  readonly service: FaradayService;
  readonly memory: MemoryService;
  readonly mail: MailDesk;
  readonly tools: Map<string, ToolDefinition>;
  /** Read live from the class: the set is cleared and filled while runs stop. */
  readonly cancelledRuns: Set<string>;
  readonly ops: FaradayService["ops"];
  readonly runControl: FaradayService["runControl"];
  /** Stays on the class. Passed as closures so the event sequence and audit log are unchanged. */
  audit: FaradayService["audit"];
  emitEvent: FaradayService["emitEvent"];
  createDraft: FaradayService["createDraft"];
  createJob: FaradayService["scheduler"]["createJob"];
  runners: FaradayService["runners"];
  createWatch: FaradayService["scheduler"]["createWatch"];
  prepareWatch: (input: WatchInput) => JobRecord;
  webSearch: FaradayService["webSearch"];
  gitInfo: FaradayService["gitInfo"];
  browserCheck: FaradayService["browserCheck"];
  untimedOwnerWait: <T>(runId: string, wait: () => Promise<T>) => Promise<T>;
  proposeApproval: (action: Action, verdict: PolicyVerdict, sessionId: string, runId: string, handler?: (action: Action, verdict: PolicyVerdict) => Promise<ApprovalDecision>) => Promise<boolean>;
  askOwner: (sessionId: string, runId: string, question: string, options?: string[]) => Promise<string>;
  spawnBackgroundProcess: (workspace: Workspace, sessionId: string, runId: string, privateMode: boolean, command: string, network: boolean) => Promise<string>;
  manageBackgroundProcess: (sessionId: string, workspaceId: string, action: string, id: string | undefined, lines?: number) => Promise<string>;
  runSubagent: (workspace: Workspace, sessionId: string, runId: string, privateMode: boolean, adapter: ModelAdapter, prompt: string, roleInput: string, leaves?: boolean, limits?: SubagentLimits) => Promise<string>;
  delegateToHelper: (helperId: string, prompt: string, workspace: Workspace, sessionId: string, runId: string, modeInput?: string) => Promise<string>;
}

const DESIGN_REPLY_MS = 600_000;
const markPersonal = (text: string): string => `${PERSONAL_MARK}\n${text}`;

export function toolContext(
  ctx: ToolCallsContext,
  workspace: Workspace,
  sessionId: string,
  runId: string,
  privateMode: boolean,
  getAdapter: () => ModelAdapter,
  allowSubagent = true,
  /** The run's own limits, read when a subagent starts. */
  limits?: () => SubagentLimits,
): ToolContext {
  const reach = createReachState(ctx, workspace, sessionId, runId, () => isLocalModel(getAdapter()));
  // What a task set up here may do: never more than this run, and never Full access, because nobody watches it.
  const taskRun = () => {
    const run = ctx.store.getRun(runId);
    const personal = staysLocal(ctx.store, sessionId);
    return {
      access: run?.access === "full" ? ("auto" as const) : (run?.access ?? "ask"),
      mode: run?.mode ?? "ask",
      route: privateMode || personal ? ("private" as const) : (run?.route ?? "private"),
      personal,
    };
  };
  // A watch asked for in this chat: its task may do no more than a task set up here.
  const ownerWords = (): string => ctx.store.listEvents(sessionId).filter((event) => event.runId === runId && (event.type === "turn.started" || (event.type === "note" && event.data.kind === "added-read"))).map((event) => String(event.data.typed ?? event.data.prompt ?? event.data.text ?? "")).join("\n");
  const watchHere = (input: WatchInput): WatchInput => {
    const run = taskRun();
    if (input.type === "page" && (privateMode || run.personal)) throw new Error("This chat stays on this computer, so it cannot set up a watch on a web page. The owner can add it on the Automate page.");
    return { ...input, workspaceId: workspace.id, access: run.access, mode: run.mode, route: run.route, personal: run.personal };
  };
  // What is remembered from a chat with a model on this computer stays with such models. The owner can share it later.
  const factStaysLocal = () => privateMode || isPersonalChat(ctx.store, sessionId) || isLocalModel(getAdapter());
  const dataDir = ctx.config.dataDir;
  // A folder the owner gave in answer to a question counts as named by them.
  const answers = (): string => ctx.store.listEvents(sessionId).filter((event) => event.type === "question.answered").map((event) => String(event.data.answer ?? "")).join("\n");
  return {
    workspace,
    reach,
    scratch: { dir: () => usableScratch(dataDir, sessionId), before: () => beforeCommand(dataDir, sessionId), after: () => afterCommand(dataDir, sessionId) },
    stray: (full) => strayRefusal(full, workspace.path, `${ownerWords()}\n${answers()}`),
    outputs: new Map(),
    sessionId,
    runId,
    privateMode,
    searchMemo: new Map(),
    offline: new Set(),
    timeouts: new Map(),
    callbacks: {
      searchMemory: (query) => ctx.memory.searchText(query, isLocalModel(getAdapter())),
      factStaysLocal,
      ...(allowSubagent ? { searchChats: (query: string) => searchPastChats(ctx.store, query, sessionId) } : {}),
      ownerWords,
      addMemory: (text) => {
        const fact = ctx.memory.addFact({
          text,
          source: "chat",
          workspaceId: workspace.id,
          // Facts marked private are never given to a model that runs online.
          private: factStaysLocal(),
        });
        return `Remembered: ${fact.text}`;
      },
      describeTaskRun: () => {
        const run = taskRun();
        return `Runs alone in ${workspace.name}: ${run.mode} mode, ${run.access} access, ${run.route === "private" ? "models on this computer only" : `${run.route} route`}. It cannot approve anything.`;
      },
      describeWatch: (input) => {
        const run = taskRun();
        const job = ctx.prepareWatch(watchHere(watchAsAsked(input, ownerWords())));
        return describeWatch(job, `It runs alone in ${workspace.name}: ${run.mode} mode, ${job.access} access, ${run.route === "private" ? "models on this computer only" : `${run.route} route`}. It cannot approve anything.`);
      },
      addWatch: (input) => {
        const job = ctx.createWatch(watchHere(watchAsAsked(input, ownerWords())));
        return `Watch set up: ${job.title}. It looks every ${job.watch!.everyMinutes} minutes. The owner sees it on the Automate page.`;
      },
      describeMission: (job) => {
        const run = taskRun();
        const who = run.route === "private" ? "Models on this computer only." : `The ${run.route} route, as in this chat.`;
        const limits =
          missionMode(run.mode, run.access) === "build"
            ? "Build mode. Routine steps inside the safe sandbox without asking. It cannot install, publish, send, spend or delete."
            : "It can read and plan only. For a job that changes files, ask from a chat in Build mode with Auto access.";
        return describeMission(job, workspace.name, who, limits);
      },
      addMission: (job) => {
        const run = taskRun();
        const runner = ctx.runners.create({
          kind: job.doneWhen ? "loop" : "mission",
          title: job.title,
          // The mark keeps a job written in a private-files chat away from online models.
          objective: run.personal ? markPersonal(job.objective) : job.objective,
          exitCondition: job.doneWhen,
          workspaceId: workspace.id,
          mode: missionMode(run.mode, run.access),
          access: run.access,
          route: run.route,
          maxTurns: job.turns,
          maxIterations: job.turns,
          maxMinutes: 480,
          hours: job.hours,
        });
        try {
          ctx.runners.start(runner.id);
        } catch (error) {
          return `Saved as "${runner.title}" on the Automate page, not started: ${error instanceof Error ? error.message : String(error)}`;
        }
        return `Started "${runner.title}". The owner follows it on the Automate page.`;
      },
      addSchedule: (made) => {
        const title = clampText(made.text.replace(/\s+/g, " "), 60);
        const when = describeSchedule(made.schedule);
        if (made.kind === "reminder") {
          ctx.createJob({ kind: "reminder", title, prompt: made.text, schedule: made.schedule, access: "ask", mode: "ask", route: "private" });
          return `Reminder set, ${when}. The owner sees it in Faraday when it is due.`;
        }
        const run = taskRun();
        // The mark keeps a task written in a private-files chat away from online models.
        const prompt = run.personal ? markPersonal(made.text) : made.text;
        ctx.createJob({ title, prompt, workspaceId: workspace.id, schedule: made.schedule, access: run.access, mode: run.mode, route: run.route });
        return `Task set up, ${when}.`;
      },
      mail: {
        desk: ctx.mail,
        draft: (to, subject, body) => ctx.createDraft({ to, subject, body }, { fromMail: true }).id,
        warn: (text) => void ctx.emitEvent(sessionId, runId, "note", { kind: "fence", text }),
        filesRead: () => [...new Set(ctx.store.listEvents(sessionId).filter((event) => event.runId === runId && event.type === "tool.started" && /^(fs_read|fs_read_range|fs_outline|fs_search|git_diff)$/.test(String(event.data.name))).map((event) => String((event.data.arguments as { path?: unknown } | undefined)?.path ?? "project files")))],
      },
      draftMail: (to, subject, body) => {
        const draft = ctx.createDraft({ to, subject, body });
        return draft.id;
      },
      delegate: async (helperId, prompt, mode) => ctx.delegateToHelper(helperId, prompt, workspace, sessionId, runId, mode),
      subagent: (prompt, role) => {
        if (!allowSubagent) return Promise.reject(new Error("Subagents cannot start another subagent."));
        return ctx.runSubagent(workspace, sessionId, runId, privateMode, getAdapter(), prompt, role, false, limits?.());
      },
      spawnBackground: (command, network) => ctx.spawnBackgroundProcess(workspace, sessionId, runId, privateMode, command, Boolean(network)),
      manageProcess: async (action, id, lines) => ctx.manageBackgroundProcess(sessionId, workspace.id, action, id, lines),
      askOwner: (question, options) => ctx.untimedOwnerWait(runId, () => ctx.askOwner(sessionId, runId, question, options)),
      updatePlan: (goal, steps) => {
        ctx.emitEvent(sessionId, runId, "plan.updated", { goal, items: steps.map((s) => s.title), steps });
        ctx.audit("plan.updated", `Plan updated: ${goal}`, { sessionId, runId, data: { steps } });
        return `Plan updated with ${steps.length} step(s): ${steps.map((s) => `[${s.status}] ${s.title}`).join("; ")}`;
      },
      webSearch: (query, maxResults) => ctx.webSearch(query, maxResults),
      makePicture: (input) =>
        ctx.runControl.untimedOwnerWait(runId, () => makePictureForConfig(ctx.config.configDir, input, {
          onStart: (info) => ctx.emitEvent(sessionId, runId, "note", { kind: "picture-progress", id: info.id, prompt: info.prompt, at: nowUnix() }),
          signal: ctx.runControl.runCancellation(runId).controller.signal,
          privateChat: privateMode || isPersonalChat(ctx.store, sessionId),
          ollamaUrl: ctx.config.config.models.ollamaUrl,
        })),
      make3dModel: (request, picture) => ctx.untimedOwnerWait(runId, async () => {
        const { signal } = ctx.runControl.runCancellation(runId).controller;
        // Only the owner's own message, after they could see the picture, starts the build. No `final` on a refusal: it would replace step 1's words.
        if (picture) {
          const approved = unattendedRuns.has(runId) ? null : approvedConcept(ctx.store.listEvents(sessionId), runId);
          if (!approved || resolve(workspace.path, picture) !== resolve(workspace.path, approved)) {
            return { ok: false, output: 'Not built. The owner has to see the concept picture and then say "build the 3D model" in a message of their own. Unattended work never builds one.' };
          }
        }
        return make3dModel({
          signal,
          figure: {
            comfy: createFigureComfy(readPictureSettings(ctx.config.configDir).url),
            settings: readPictureSettings(ctx.config.configDir),
            privateChat: privateMode || isPersonalChat(ctx.store, sessionId),
            letGo: (stop) => releaseForRender(ctx.config.config.models.ollamaUrl, stop),
            signal,
            dataDir: ctx.config.dataDir,
            pictureDir: pictureDirFor(ctx.config.configDir),
          },
          chat: async (messages) => {
            signal.throwIfAborted();
            const adapter = getAdapter();
            // These calls are not held to the spending limit, so no paid model makes them.
            if (!isLocalModel(adapter)) throw new Error(`3D designs are made only by a model on this computer, and ${adapter.model} runs online.`);
            assertMaySend(adapter, messages);
            await waitForGpuTurn({ configDir: ctx.config.configDir, adapter, signal });
            const began = Date.now();
            const response = await adapter.chat({ messages, tools: [], workspace, mode: "plan", privateMode, think: false, timeoutMs: DESIGN_REPLY_MS, signal });
            // Counted with the other model calls, so a paid model's design work shows in the spending.
            ctx.store.addMetric({ id: newId("met"), at: nowUnix(), kind: "model_call", name: adapter.model, tokensIn: response.tokensIn, tokensOut: response.tokensOut, costUsd: response.costUsd, durationMs: Date.now() - began, meta: { runId, sessionId } });
            return response.text;
          },
          // No web search here: a search from a run needs its own approval, and this tool does not ask for one.
          search: async () => "",
          look: async (path, question) => {
            signal.throwIfAborted();
            await waitForGpuTurn({ configDir: ctx.config.configDir, adapter: ollamaTurn(IMAGE_MODEL, OLLAMA_URL), signal });
            const { verdict } = await lookWithOllama({ path: basename(path), question }, dirname(path), signal);
            signal.throwIfAborted();
            return verdict;
          },
        }, workspace.path, request, picture);
      }),
      gitInfo: (action, path, staged) => ctx.gitInfo(workspace, action, path, staged),
      browserCheck: (url, fullPage) => ctx.browserCheck(workspace, url, fullPage),
      monitorReport: () => ctx.ops.monitorReport(),
    },
  };
}

/** A job changes files only when its chat could without asking; otherwise it reads and plans. */
const missionMode = (mode: RunMode, access: AccessMode): RunMode => (mode === "research" ? mode : mode === "build" && access === "auto" ? "build" : "plan");

function judgePlaceOf(toolCtx: ToolContext, call: { name: string; arguments: Record<string, unknown> }): ReturnType<typeof judgeCall> | Error {
  if (!toolCtx.reach) return null;
  try {
    return judgeCall(toolCtx.workspace.path, call.name, call.arguments, toolCtx.reach);
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/** The chat's tools without those a setting or the mode would turn away, so a hint never names one of them. */
function usableHere(ctx: ToolCallsContext, allowed: Set<string>, run: { mode: RunMode; privateMode: boolean; sandboxProven: boolean }): string[] {
  return [...allowed].filter((name) => {
    const effect = ctx.tools.get(name)?.sideEffect;
    if (!effect) return false;
    if (name === "web_search" && ctx.config.config.search.provider === "none") return false;
    if (isReadOnlyMode(run.mode) && (effect === "workspace" || effect === "process")) return false;
    if (run.privateMode && effect === "network") return false;
    return !(effect === "process" && !run.sandboxProven && !name.startsWith("mcp__"));
  });
}

export async function handleToolCall(
  ctx: ToolCallsContext,
  /** `mustAsk` marks a call Faraday makes itself: it runs only on the owner's yes, whatever the access setting. */
  call: { id: string; name: string; arguments: Record<string, unknown>; mustAsk?: boolean },
  context: {
    policyCtx: Parameters<typeof evaluateAction>[1];
    policyArgs: { workspace: Workspace; sessionId: string; runId: string; mode: RunMode; access: AccessMode; privateMode: boolean; sandboxProven: boolean; autonomous: boolean };
  },
  toolCtx: ToolContext,
  allowedTools: Set<string>,
  state: { sessionId: string; runId: string; approvalHandler?: (action: Action, verdict: PolicyVerdict) => Promise<ApprovalDecision>; noGrants?: boolean; autonomous: boolean; halted: boolean; endWith?: string; guard: RunGuard; resume?: ResumePlan | null },
): Promise<ModelMessage> {
  const { sessionId, runId } = state;
  // A stop between two tool calls of one reply must not let the later calls run.
  if (ctx.cancelledRuns.has(runId)) throw new Error("Run cancelled.");
  const failMessage = (text: string): ModelMessage => ({
    role: "tool",
    toolCallId: call.id,
    toolName: call.name,
    // A helper that was asked for and not allowed: say so before the model goes looking for another way in.
    content: call.name === "delegate" && /^(TOOL NOT|TOOL ERROR|TOOL FAILED|DENIED|NOT )/.test(text) ? `${text}\n\n${NO_OTHER_WAY}` : text,
  });
  if (!allowedTools.has(call.name)) {
    ctx.emitEvent(sessionId, runId, "tool.finished", { toolCallId: call.id, name: call.name, ok: false, denied: true, reason: "This tool is not allowed for the current role, mode or privacy level." });
    if (ctx.tools.has(call.name)) return failMessage(`TOOL NOT AVAILABLE: ${call.name} is not allowed here.`);
    const close = closestTool(call.name, usableHere(ctx, allowedTools, context.policyArgs));
    const next = close ? `The closest one you can use here is ${close}. Nothing was run.` : "Use only the tools you were given. Nothing was run.";
    return failMessage(`TOOL NOT AVAILABLE: there is no tool called ${call.name.slice(0, 80)}. ${next}`);
  }
  const tool = ctx.tools.get(call.name);
  if (!tool) return failMessage(`TOOL NOT FOUND: ${call.name}.`);
  // The file name Faraday chose for a write that keeps coming without one. Never in a job nobody watches.
  let chosen: string | null = null;
  const nameless = observeMissingPath(state.guard.missingPath, call);
  if (nameless !== null) {
    const { mode, autonomous } = context.policyArgs;
    const mayChoose = state.guard.missingPath.streak > 2 && !state.guard.missingPath.declined && !autonomous && !isReadOnlyMode(mode);
    chosen = mayChoose ? freeName(toolCtx.workspace.path, nameless) : null;
    if (!chosen) return failMessage(ASK_FOR_PATH);
    call = { ...call, arguments: { ...call.arguments, path: chosen } };
  }
  const problem = argumentProblem(call.name, tool.parameters, call.arguments);
  if (problem) return failMessage(`TOOL ERROR (bad arguments): ${problem}`);
  // Checked before there is a card, an event or a log line that could hold the text.
  const refused = KEEPS_AFTER_CHAT.has(call.name) ? ctx.memory.refusal(kept([call.arguments.text, call.arguments.objective, call.arguments.title, call.arguments.done_when].filter((part) => typeof part === "string").join(" "))) : null;
  if (refused) {
    ctx.emitEvent(sessionId, runId, "tool.finished", { toolCallId: call.id, name: call.name, ok: false, denied: true, code: "not_kept", reason: refused, durationMs: 0 });
    ctx.audit("tool.denied", `${call.name}: ${refused}`, { sessionId, runId, data: { code: "not_kept" } });
    return failMessage(`NOT SAVED: ${refused} Tell the owner it was not saved, without repeating it.`);
  }
  let action: Action;
  try {
    action = tool.action(call.arguments, toolCtx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failMessage(`TOOL ERROR (bad arguments): ${message}`);
  }
  // What the owner reads to decide, before any wording a later step adds: a tool's arguments can come from the
  // model, which can be steered by text in a file or a web page, so this text is never trusted to lay itself out.
  action.summary = sanitizeForDisplay(action.summary);
  action.preview = { ...action.preview, body: sanitizeForDisplay(action.preview.body) };
  const place = judgePlaceOf(toolCtx, call);
  if (place instanceof Error) return failMessage(`TOOL ERROR (bad arguments): ${place.message}`);
  const outside = place?.verdict ?? (toolCtx.reach && isPersonalChat(ctx.store, sessionId) ? judgeSending(action) : null);
  if (outside?.verdict === "ask") {
    action.effects = { ...action.effects, onlyOnce: true, atComputer: true };
    if (place) action.summary = `${action.summary} (outside this project: ${place.where})`;
  }
  if (chosen) {
    const note = `The model gave no file name, so Faraday chose ${chosen}.`;
    action.effects = { ...action.effects, onlyOnce: true };
    action.summary = `${action.summary}. ${note}`;
    action.preview = { ...action.preview, body: `${note}\n${action.preview.body ?? ""}` };
  }
  ctx.emitEvent(sessionId, runId, "tool.requested", {
    toolCallId: call.id,
    name: call.name,
    arguments: call.arguments,
    action,
  });
  const held = holdRepeat(state.resume, call.name, call.arguments, toolCtx.workspace.path);
  if (held) {
    ctx.emitEvent(sessionId, runId, "tool.finished", { toolCallId: call.id, name: call.name, ok: false, denied: true, code: "already_done", reason: held, durationMs: 0 });
    return failMessage(held);
  }
  const alone = aloneFor(ctx.service, sessionId, runId);
  const currentCtx = { ...context.policyArgs, grants: state.noGrants ? [] : ctx.store.listGrants(), outside, ...(alone ? { alone } : {}) };
  const strangers = refusedAfterMail(ctx.store, sessionId, call.name);
  let verdict: PolicyVerdict = strangers ? { verdict: "deny", code: "after_mail", reason: strangers } : evaluateAction(action, currentCtx);
  // Access settings and grants cover names the model picked. One that Faraday picked is always asked about.
  if (chosen && verdict.verdict === "allow") verdict = { verdict: "ask", code: "chosen_name", reason: "Faraday chose this file name because the model sent none." };
  if (call.mustAsk && verdict.verdict === "allow") verdict = { verdict: "ask", code: "network_ask", reason: "This command failed for want of network. Running it with internet access needs your yes." };
  // A command runs alone only when the project could be read first, so its changes can be undone.
  let shot: Shot | undefined;
  if (verdict.code === "hands_off" && action.kind === "execute") {
    const taken = takeShot(toolCtx.workspace.path);
    if (typeof taken === "string") verdict = { verdict: "ask", code: "no_undo", reason: taken };
    else shot = taken;
  }
  // What runs at sign-in runs outside the sandbox, so a paired phone cannot allow it, even with a home folder as the project.
  if (verdict.code === "startup_file") action.effects = { ...action.effects, onlyOnce: true, atComputer: true };
  let allowed = verdict.verdict === "allow";
  if (verdict.verdict === "deny") {
    ctx.emitEvent(sessionId, runId, "tool.finished", {
      toolCallId: call.id,
      name: call.name,
      ok: false,
      denied: true,
      code: verdict.code,
      reason: verdict.reason,
      alternative: verdict.alternative,
      durationMs: 0,
    });
    ctx.audit("tool.denied", `${call.name}: ${verdict.reason}`, { sessionId, runId, data: { code: verdict.code } });
    return failMessage(`DENIED (${verdict.code}): ${verdict.reason}${verdict.alternative ? ` ${verdict.alternative}` : ""}`);
  }
  if (verdict.verdict === "ask") {
    const approved = await ctx.proposeApproval(action, verdict, sessionId, runId, state.approvalHandler);
    if (!approved) {
      // cancelRun records the stop before it denies the waiting approval, so a stop shows up here as a cancel, not an owner denial.
      const cancelled = ctx.cancelledRuns.has(runId);
      if (chosen) state.guard.missingPath.declined = true;
      const reason = cancelled ? "The run was cancelled before this action was approved." : "The owner did not approve this action.";
      ctx.emitEvent(sessionId, runId, "tool.finished", {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        denied: true,
        code: "not_approved",
        reason,
        durationMs: 0,
      });
      const notApproved = cancelled ? "The run was cancelled before this action was approved" : "The owner did not approve this action";
      return failMessage(`NOT APPROVED: ${notApproved} (${action.tool}). Do not retry the same action; explain what you need or choose another way.`);
    }
    allowed = true;
    place?.approve();
    tool.approved?.(call.arguments, toolCtx);
  }
  if (!allowed) return failMessage(`NOT ALLOWED: ${action.tool}.`);
  if (verdict.code === "hands_off_handoff") noteAutoRun(ctx.service, { provider: String(call.arguments.helperId), model: "default", level: 2 }, sessionId, runId);

  const started = Date.now();
  // Said before the plugin runs, so that the chat stays here even if the run stops halfway.
  if (tool.plugin && !tool.plugin.public && !isPersonalChat(ctx.store, sessionId)) {
    ctx.emitEvent(sessionId, runId, "note", { kind: "personal", text: `Faraday used the plugin ${tool.plugin.label}. From here on this chat stays with the models on your computer.` });
  }
  ctx.emitEvent(sessionId, runId, "tool.started", { toolCallId: call.id, name: call.name, arguments: call.arguments, ...(tool.plugin?.public ? { publicPlugin: true } : {}) });
  const writes = watchWrites(ctx.store, toolCtx.workspace.path, sessionId, runId, call.name, tool.sideEffect);
  let result: ToolResult;
  try {
    result = await tool.run(call.arguments, chosen ? { ...toolCtx, createOnly: true } : shot ? { ...toolCtx, lock: shot.lock } : toolCtx);
    if (chosen && result.ok) {
      state.guard.missingPath.streak = 0;
      result.output = `You sent no path, so Faraday named the file ${chosen}. Use that path from now on.\n${result.output}`;
    }
  } catch (error) {
    result = { ok: false, output: `Error: ${error instanceof Error ? error.message : String(error)}` };
  }
  const wrote = result.checkpoint ? [result.checkpoint.path] : [];
  if (shot) {
    const { changes, notes } = shot.finish();
    wrote.push(...changes.map((change) => change.path));
    for (const change of changes) ctx.store.addCheckpoint({ id: newId("ckpt"), runId, sessionId, workspaceId: toolCtx.workspace.id, ...change, createdAt: nowUnix() });
    if (notes.length > 0) result.output = `${result.output}\n${notes.join("\n")}`;
    if (!result.ok && /read-only file system/i.test(result.output)) result.output += "\nThis command ran without asking, so .git, rules files and installed packages were read-only.";
  }
  writes(wrote);
  const durationMs = Date.now() - started;
  // A successful change to the workspace makes earlier search results stale.
  if (result.ok && (call.name === "fs_write" || call.name === "fs_patch" || call.name === "fs_edit_lines" || call.name === "run_command")) toolCtx.searchMemo?.clear();
  // fs_edit_lines runs its own check and reports it as the third output line; a pass needs no re-check.
  const editCheckPassed = call.name === "fs_edit_lines" && result.output.split("\n")[2] === "Check passed.";
  const edited = result.ok && (call.name === "fs_write" || call.name === "fs_patch" || call.name === "fs_edit_lines") && worthChecking(toolCtx.workspace.path, String(chosen ?? call.arguments.path ?? ""));
  if (edited) {
    if (!editCheckPassed) state.guard.unverifiedEdit = true;
    // A syntax check is not a test, so the note still counts this change as untested.
    state.guard.changedCode = true;
    state.guard.codeState = "untested";
  }
  if (call.name === "run_check" || call.name === "run_command") {
    // A command that never started, or only looked around, checked nothing.
    if (result.check && runsSomething(result.check.command)) state.guard.unverifiedEdit = false;
    if (result.check) state.guard.codeState = afterCheck(state.guard.codeState, state.guard.changedCode === true, result.check);
    state.guard.lastCheck = result.output.slice(0, 300);
  }
  // A shell command that writes a file counts as a change too, or a test fixed that way could never be rerun.
  if (call.name === "run_command" && result.ok && /(^|[^0-9&>])>{1,2}(?![&>])|\bsed\s+-i|\btee\s/.test(String(call.arguments.command ?? ""))) toolCtx.timeouts?.clear();
  if (result.checkpoint) {
    // A command that hung on the old files may finish on the changed ones.
    toolCtx.timeouts?.clear();
    observeEdit(state.guard.progress, result.checkpoint.path, result.checkpoint.before ?? "", result.checkpoint.after ?? "");
    ctx.store.addCheckpoint({
      id: newId("ckpt"),
      runId,
      sessionId,
      workspaceId: toolCtx.workspace.id,
      path: result.checkpoint.path,
      existed: result.checkpoint.existed,
      before: result.checkpoint.before,
      after: result.checkpoint.after,
      createdAt: nowUnix(),
    });
  }
  if (result.final) state.endWith = result.final;
  for (const artifact of [result.artifact, result.extraArtifact]) {
    if (artifact) addArtifact(ctx, sessionId, runId, artifact.kind, artifact.title, artifact.body);
  }
  if (result.check) {
    const check = {
      id: newId("chk"),
      runId,
      sessionId,
      name: result.check.name,
      command: result.check.command,
      passed: result.check.passed,
      output: clampText(result.output, 8000),
      durationMs: result.check.durationMs,
      createdAt: nowUnix(),
    };
    ctx.store.addCheck(check);
    ctx.emitEvent(sessionId, runId, "check.finished", { ...check });
  }
  ctx.store.addMetric({
    id: newId("met"),
    at: nowUnix(),
    kind: "tool_call",
    name: call.name,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    durationMs,
    meta: { runId, sessionId, ok: result.ok },
  });
  if (action.kind !== "read") {
    ctx.audit("tool.ran", `${call.name} ${result.ok ? "succeeded" : "failed"}`, { sessionId, runId, data: { durationMs } });
  }
  ctx.emitEvent(sessionId, runId, "tool.finished", {
    toolCallId: call.id,
    name: call.name,
    ok: result.ok,
    output: clampText(result.output, 12_000),
    durationMs,
  });
  const showsTests = call.name === "run_check" || call.name === "run_command" || call.name === "fs_edit_lines";
  const advice = showsTests ? observeCheck(state.guard.progress, call, result.output) : null;
  if (advice) ctx.emitEvent(sessionId, runId, "note", { kind: "advice", text: advice });
  if (result.ok) observeLook(state.guard.progress, call);
  // The owner is offered the network here, so it does not depend on the model asking. A run that works alone is offered
  // it only when it can put a card to the owner, as a plan part can, and a private one never uses the network.
  const { autonomous, privateMode } = context.policyArgs;
  let offered = "";
  if (result.needsNetwork && (!autonomous || state.approvalHandler) && !privateMode && allowedTools.has("run_background")) {
    const again = { id: `${call.id}-network`, name: "run_background", arguments: { command: result.needsNetwork, network: true }, mustAsk: true };
    offered = `\n\nFaraday then offered the owner to run it with network, so do not ask for that again. The answer: ${(await handleToolCall(ctx, again, context, toolCtx, allowedTools, state)).content}`;
  }
  return failMessage(`${result.ok ? "" : "TOOL FAILED: "}${result.output}${advice ? `\n\n${advice}` : ""}${offered}`);
}

export function addArtifact(ctx: ToolCallsContext, sessionId: string, runId: string | undefined, kind: Artifact["kind"], title: string, body: string): Artifact {
  const artifact: Artifact = {
    id: newId("art"),
    sessionId,
    runId,
    kind,
    title,
    body,
    createdAt: nowUnix(),
  };
  ctx.store.addArtifact(artifact);
  ctx.emitEvent(sessionId, runId, "artifact.created", { artifact });
  return artifact;
}

export function createToolCallsApi(ctx: ToolCallsContext) {
  return {
    handleToolCall: bindCtx(ctx, handleToolCall),
    addArtifact: bindCtx(ctx, addArtifact),
    toolContext: bindCtx(ctx, toolContext),
  };
}
