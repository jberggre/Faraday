// The Fleet cards as a plan uses them: which line takes a step, what the chat is told when it moves, and whether the
// plan may go ahead without asking.

import type { RoleTarget, RoutedPlan, RoutedStep } from "@faraday/protocol";
import { handoffBarred } from "../handoff.ts";
import { mayRunAlone, runOrigin } from "../handsOff.ts";
import { difficultyOf, smallJob } from "../ledger/pace.ts";
import type { StepMover } from "../planner/planRunStep.ts";
import { reviewedBuilds } from "../planner/verify.ts";
import { staysLocal } from "../reachRun.ts";
import type { FaradayService } from "../service.ts";
import { fleetOn, mayUseNow, noteAutoRun, noteOutcome, pickTarget, pickView } from "./autoPick.ts";
import type { NextTarget, Tried } from "./nextTarget.ts";
import { roleForKind } from "./team.ts";

export interface PlanFleet {
  /** Whether any provider may be used without asking. */
  active: () => boolean;
  pick: (plan: RoutedPlan, sessionId: string, step: RoutedStep, seen: { tried: Tried[]; filesChanged: string[] }) => Promise<NextTarget | null>;
  outcome: StepMover["outcome"];
  moved: (sessionId: string, runId: string, from: RoutedStep, to: RoutedStep, why: string) => void;
  used: (sessionId: string, runId: string, step: RoutedStep) => void;
  alone: (plan: RoutedPlan, sessionId: string) => { yes: boolean; reason: string };
  approvedAlone: (plan: RoutedPlan, sessionId: string) => void;
}

const nameOf = (step: RoutedStep): string => (step.target?.provider === "ollama" ? (step.target.model === "@main" ? "the main local model" : step.target.model) : `${step.provider} ${step.model}`);

export function planFleet(service: FaradayService): PlanFleet {
  return {
    active: () => service.config.config.auto.allowed.length > 0,
    async pick(plan, sessionId, step, seen) {
      let role = roleForKind(step.kind, service.config.agents);
      if (!fleetOn(service, role)) return null;
      const session = service.store.getSession(sessionId);
      const workspace = session && service.store.getWorkspace(session.workspaceId);
      if (!workspace) return null;
      const here = plan.private || step.private === true || handoffBarred(service, sessionId, workspace) !== null || staysLocal(service.store, sessionId);
      const failedTargets = new Set(seen.tried.filter((entry) => entry.why === "failed").map((entry) => `${entry.target.provider}/${entry.target.model}`)).size;
      const parts = plan.steps.filter((each) => each.kind === "build").length;
      const difficulty = difficultyOf({ kind: step.kind, task: step.title, parts, filesChanged: seen.filesChanged.length, touches: seen.filesChanged, failedTargets, small: smallJob(plan.task, parts) });
      const builtBy = reviewedBuilds(plan.steps, step).map((build) => plan.ran?.[build.id] ?? build.target).find(Boolean);
      const view = await pickView(service);
      const input = { kind: step.kind, difficulty, localOnly: here, tried: seen.tried, ...(builtBy ? { builtBy } : {}) };
      const pick = pickTarget(service, view, { role, ...input });
      if (pick.action !== "pass-up") return pick;
      const above = service.config.agents.find((agent) => agent.id === pick.to);
      if (!above) return { action: "ask", reason: pick.reason };
      role = above;
      return pickTarget(service, view, { role, ...input, passedUp: true });
    },
    outcome: (step, ok) => {
      if (step.target) noteOutcome(service, step.kind, step.target, ok);
    },
    moved: (sessionId, runId, from, to, why) => {
      service.emitEvent(sessionId, runId, "note", { kind: "moved", text: `"${to.title}" moved from ${nameOf(from)} to ${nameOf(to)}: ${why}` });
    },
    used: (sessionId, runId, step) => {
      if (step.target) noteAutoRun(service, step.target, sessionId, runId);
    },
    alone: (plan, sessionId) => {
      const session = service.store.getSession(sessionId);
      const workspace = session && service.store.getWorkspace(session.workspaceId);
      if (!workspace) return { yes: false, reason: "The project is gone." };
      if (service.autonomyState().stopped) return { yes: false, reason: "STOP is on." };
      const main = service.config.config.models.localModel;
      const open = plan.steps.filter((step) => plan.done?.[step.id] === undefined);
      // A line on this computer is judged by where its model really runs.
      const targets = open.map((step): RoleTarget => {
        const target = step.target ?? { provider: step.provider === "local" ? "ollama" : step.provider, model: step.provider === "local" ? "@main" : step.model, level: 1 };
        return target.model === "@main" ? { ...target, model: main } : target;
      });
      // The router's own picks have not been paced, as a card's have.
      const spent = open.find((step) => step.provider !== "local" && step.via !== "card" && !mayUseNow(service, step.provider));
      if (spent) return { yes: false, reason: `${spent.provider} is not to be used without asking just now.` };
      // What a web step read is now part of what later parts are told.
      const readOutside = plan.steps.some((step) => step.kind === "web" && plan.done?.[step.id] !== undefined);
      return mayRunAlone({
        workspace,
        origin: plan.origin === "untrusted" || readOutside ? "untrusted" : runOrigin(service.store, sessionId),
        localOnly: plan.private || handoffBarred(service, sessionId, workspace) !== null || staysLocal(service.store, sessionId),
        targets,
        policy: service.config.config.auto,
      });
    },
    approvedAlone: (plan, sessionId) => {
      service.audit("plan.alone", "A plan was approved without asking, in a hands-off project", { sessionId, data: { planId: plan.id } });
    },
  };
}
