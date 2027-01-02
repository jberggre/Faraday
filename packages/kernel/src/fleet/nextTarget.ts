// Which line of a card takes a job next, or what happens when none can. Pure: `now`, the providers, what is left
// of their allowances and what has been tried are all given.
import type { AgentRole, AutoPolicy, ResourceView, RoleTarget, StepKind } from "@faraday/protocol";
import type { Gauge } from "../helperAllowance.ts";
import { canDo } from "../ledger/abilities.ts";
import { paceOf, type Difficulty, type PaceRead } from "../ledger/pace.ts";
import { isLocalModel } from "../reach.ts";
import { FREE_PROVIDERS } from "../secrets/providerCatalog.ts";
import { effectiveCascade, orderLines } from "./cascade.ts";

export interface Tried {
  target: RoleTarget;
  why: "limit" | "offline" | "failed";
  /** The position it was tried under. */
  role?: string;
  /** When a limit is over. Set it as the limit is recorded, from the provider or a guess, or the line stays out. */
  until?: string;
}

export interface NextInput {
  role: AgentRole;
  kind: StepKind;
  difficulty: Difficulty;
  localOnly: boolean;
  tried: Tried[];
  /** For a review: who built it. */
  builtBy?: RoleTarget;
  resources: ResourceView[];
  policy: AutoPolicy;
  /** Automatic runs in the last 5 hours, by provider. */
  autoRuns: Record<string, number>;
  gauges: (target: RoleTarget) => Gauge[];
  now: string;
  /** What "@main" stands for. */
  mainModel?: string;
  /** The job came from the queue, so it can wait a while for a better line. */
  queued?: boolean;
  /** The job has already gone up the chart once. */
  passedUp?: boolean;
}

export type NextTarget =
  | { action: "use"; target: RoleTarget; reason: string }
  | { action: "offer"; target: RoleTarget; reason: string }
  | { action: "wait"; until: string; reason: string }
  | { action: "pass-up"; to: string; reason: string }
  | { action: "ask"; reason: string };

const UNKNOWN_RESET_MS = 30 * 60_000;
const BETTER_LINE_WAIT_MS = 60 * 60_000;
const DEFAULT_LOCAL_TRIES = 2;
const LOCAL: PaceRead = { pace: "steady", ratio: null, binding: null, refresh: false, reason: "" };

export function nextTarget(input: NextInput): NextTarget {
  const { role, resources, policy, now } = input;
  if (role.runBy === "faraday") return { action: "ask", reason: `Faraday runs the ${role.name} itself, with no model.` };
  const at = Date.parse(now);
  const localTries = [1, 2, 3].includes(role.localTries!) ? role.localTries! : DEFAULT_LOCAL_TRIES;
  const modelOf = (t: RoleTarget): string => (t.model === "@main" && input.mainModel ? input.mainModel : t.model).replace(/:latest$/, "");
  const same = (a: RoleTarget, b: RoleTarget): boolean => a.provider === b.provider && modelOf(a) === modelOf(b);

  const lines = effectiveCascade(role, resources);
  const open: { target: RoleTarget; index: number; allowed: boolean; paid: boolean; pace: PaceRead; name: string }[] = [];
  const limited: { target: RoleTarget; until: number; name: string }[] = [];
  const passed: { index: number; note: string }[] = [];
  let failed = false;

  for (const [index, target] of lines.entries()) {
    const resource = resources.find((entry) => entry.id === target.provider);
    const local = target.provider === "ollama";
    const name = target.model === "@main" ? "the main local model" : `${resource?.label ?? target.provider} ${target.model}`;
    const skip = (note: string): void => { passed.push({ index, note }); };
    // The one privacy rule: only a model on this computer, never a cloud one behind the local server.
    if (input.localOnly && !(local && resource?.runs !== "online" && isLocalModel({ kind: "local", model: modelOf(target) }))) {
      skip(`${name} runs online, and this job stays on this computer`);
      continue;
    }
    if (!canDo(target.provider, input.kind)) { skip(`${name} can't do ${input.kind} work`); continue; }
    if (input.kind === "review" && input.builtBy && same(target, input.builtBy)) { skip(`${name} built it`); continue; }

    const entries = input.tried.filter((entry) => same(entry.target, target));
    const gaveUp = entries.some((entry) => entry.why === "offline" || (entry.role !== undefined && entry.role !== role.id))
      || entries.filter((entry) => entry.why === "failed").length >= (local ? localTries : 1);
    if (gaveUp) { failed = true; skip(`${name} already failed this`); continue; }

    if (!resource) { skip(`${name} is not connected`); continue; }
    if (resource.state !== "ready" && resource.state !== "limited") { skip(`${name}: ${resource.why ?? resource.state}`); continue; }
    if (!target.model.startsWith("@") && !resource.models.some((entry) => entry.id.replace(/:latest$/, "") === modelOf(target))) {
      skip(`${name}: ${target.model} is not installed or listed any more`);
      continue;
    }

    // A group of the provider's can be empty while another is not.
    const gauges = local ? [] : input.gauges(target);
    const empty = gauges.filter((g) => g.remaining !== null && g.remaining <= 0 && g.resetAt !== null && Date.parse(g.resetAt) > at);
    const hit = entries.filter((entry) => entry.why === "limit" && !(entry.until && Date.parse(entry.until) <= at));
    if (resource.state === "limited" || empty.length > 0 || hit.length > 0) {
      const resets = [resource.resetAt, ...empty.map((g) => g.resetAt!), ...hit.map((entry) => entry.until)]
        .flatMap((reset) => (reset && Date.parse(reset) > at ? [Date.parse(reset)] : []));
      limited.push({ target, name, until: resets.length ? Math.max(...resets) : at + UNKNOWN_RESET_MS });
      skip(`${name} is at its limit`);
      continue;
    }

    const pace = local ? LOCAL : paceOf(gauges, now, policy.reserve);
    // A provider reached by key that has no free tier costs money each time, so it is never used unasked.
    const paid = !local && resource.type === "model" && !FREE_PROVIDERS.some((entry) => entry.id === target.provider);
    const allowed = local || (!paid && policy.allowed.includes(target.provider));
    if (pace.pace === "save") { skip(`${name} is being saved: ${pace.reason}`); continue; }
    if (pace.pace === "unknown" && allowed && !local) {
      if (input.difficulty !== "hard") { skip(`${name}: ${pace.reason}, so it is kept for hard jobs`); continue; }
      if ((input.autoRuns[target.provider] ?? 0) >= policy.runsPer5h) { skip(`${name} has had its ${policy.runsPer5h} runs for these 5 hours`); continue; }
    }
    open.push({ target, index, allowed, paid, pace, name });
  }

  const order = orderLines(open.map((entry) => entry.target), input.difficulty, (t) => open.find((entry) => entry.target === t)!.pace);
  const ordered = order.map((t) => open.find((entry) => entry.target === t)!);
  for (const entry of open) {
    if (!ordered.includes(entry)) passed.push({ index: entry.index, note: `${entry.name} is going fast and is kept for hard jobs: ${entry.pace.reason}` });
  }

  const soonest = (list: typeof limited): NextTarget => {
    const first = list.reduce((low, entry) => (entry.until < low.until ? entry : low));
    const until = new Date(first.until).toISOString();
    return { action: "wait", until, reason: `Waiting for ${first.name}, back at ${until}.` };
  };
  if (input.queued && input.difficulty === "hard" && !ordered.some((entry) => entry.target.level >= 2)) {
    const better = limited.filter((entry) => entry.target.level >= 2 && entry.until - at <= BETTER_LINE_WAIT_MS);
    if (better.length > 0) return soonest(better);
  }

  const pick = ordered.find((entry) => entry.allowed) ?? ordered[0];
  if (pick) {
    const why = [`${pick.name} is next on the ${role.name} card.`];
    if (input.difficulty === "hard") why.push("A hard job goes to the best line first.");
    if (pick.pace.pace === "spare") why.push(`To spare: ${pick.pace.reason}.`);
    why.push(...passed.filter((entry) => entry.index < pick.index).map((entry) => `Passed over: ${entry.note}.`));
    if (pick.allowed) return { action: "use", target: pick.target, reason: why.join(" ") };
    why.push(pick.paid ? `${pick.name} is paid by use, so you are asked first.` : `You have not allowed ${pick.name} to be used without asking.`);
    return { action: "offer", target: pick.target, reason: why.join(" ") };
  }
  if (limited.length > 0) return soonest(limited);

  const notes = passed.map((entry) => entry.note).join("; ") || "no model is on the card";
  const reason = `Nothing on the ${role.name} card can take this: ${notes}.`;
  if (failed && role.whenUsedUp !== "ask" && !input.passedUp && role.escalation !== "owner") return { action: "pass-up", to: role.escalation, reason };
  return { action: "ask", reason };
}
