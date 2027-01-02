// The Automate page's one list: missions, loops, scheduled tasks, reminders and watches, each as a card.
import type { JobRecord, JobSchedule, RunnerRecord } from "@faraday/protocol";

export type JobGroup = "working" | "scheduled" | "finished";

export interface JobCard {
  key: string;
  id: string;
  from: "runner" | "job";
  type: "Mission" | "Loop" | "Scheduled task" | "Reminder" | "Watch";
  title: string;
  about: string;
  status: string;
  group: JobGroup;
  /** Turns done out of the most allowed, for missions and loops that have started. */
  progress?: { done: number; total: number };
  note?: string;
  /** Where it runs and what it may do. */
  detail?: string;
  /** A mission or loop that can take a note from the owner. */
  steerable?: boolean;
  /** The question a paused mission asked. */
  needs?: string;
  actions: Array<"run" | "check" | "start" | "pause" | "resume" | "stop" | "enable" | "disable" | "delete">;
  sessionId?: string;
}

const NEEDS = "needs you: ";
/** The mark that keeps a text on this computer is for the models, not the page. */
const plain = (text: string): string => text.replace(/^\[From outside the project[^\]]*\]\s*/, "");

export interface Words {
  time: (at?: number) => string;
  schedule: (value: JobSchedule) => string;
  project: (id?: string) => string | undefined;
}

const joined = (...parts: Array<string | undefined | false>): string | undefined => parts.filter(Boolean).join(" · ") || undefined;
const lastReport = (runner: RunnerRecord): string | undefined => plain(runner.progress.at(-1)?.split("\n")[0] ?? "").slice(0, 220) || undefined;

function runnerCard(runner: RunnerRecord, { time, project }: Words): JobCard {
  const loop = runner.kind === "loop";
  const done = loop ? runner.iterations : runner.turns;
  const total = loop ? runner.maxIterations : runner.maxTurns;
  const needs = runner.status === "paused" && runner.stopReason?.startsWith(NEEDS) ? runner.stopReason.slice(NEEDS.length) : undefined;
  const waiting = runner.status === "running" && runner.waitingFrom !== undefined;
  const over = runner.status === "done" || runner.status === "failed" || runner.status === "stopped";
  const status = needs
    ? "Needs you"
    : waiting
      ? (runner.stopReason ?? "Waiting").replace(/^waiting/, "Waiting")
      : runner.status === "running"
        ? "Working now"
        : runner.status === "paused"
          ? "Paused"
          : runner.status === "done"
            ? "Finished"
            : runner.status === "failed"
              ? "Failed"
              : runner.status === "stopped"
                ? "Stopped"
                : runner.schedule && runner.nextRunAt
                  ? `Next: ${time(runner.nextRunAt)}`
                  : "Not started";
  return {
    key: `runner-${runner.id}`,
    id: runner.id,
    from: "runner",
    type: loop ? "Loop" : "Mission",
    title: runner.title,
    about: plain(runner.objective),
    status,
    group: over ? "finished" : runner.status === "running" && !waiting ? "working" : "scheduled",
    progress: done > 0 || runner.status === "running" ? { done, total } : undefined,
    // Why it stopped or could not start comes before what it last did.
    note: needs || waiting ? lastReport(runner) : (runner.lastError ?? runner.stopReason ?? lastReport(runner)),
    detail: joined(
      project(runner.workspaceId),
      `${runner.mode}, ${runner.access} access`,
      runner.budgetTokens !== undefined && `at most ${runner.budgetTokens} tokens`,
      runner.budgetUsd !== undefined && `at most $${runner.budgetUsd}`,
    ),
    steerable: !over && !needs && runner.status !== "idle",
    needs,
    actions: over ? ["delete"] : runner.status === "running" ? ["pause", "stop"] : [runner.status === "idle" ? "start" : "resume", "stop", "delete"],
    sessionId: runner.sessionId,
  };
}

function jobCard(job: JobRecord, { time, schedule, project }: Words): JobCard {
  const watch = job.kind === "watch" ? job.watch : undefined;
  const reminder = job.kind === "reminder";
  // A one-time task is turned off as it starts, and is still working.
  const working = !watch && job.lastStatus === "started";
  const spent = !job.enabled && job.schedule.kind === "once" && !watch && (job.lastRunAt !== undefined || (job.nextRunAt ?? 0) * 1000 < Date.now());
  const status = working
    ? "Working now"
    : spent
      ? "Finished"
      : !job.enabled
        ? "Paused"
        : watch
          ? job.lastRunAt
            ? `Checked ${time(job.lastRunAt)}`
            : "Not looked yet"
          : job.nextRunAt
            ? `Next: ${time(job.nextRunAt)}`
            : "Not scheduled";
  return {
    key: `job-${job.id}`,
    id: job.id,
    from: "job",
    type: watch ? "Watch" : reminder ? "Reminder" : "Scheduled task",
    title: job.title,
    about: watch
      ? `${watch.action === "task" ? `Then: ${plain(job.prompt)}` : "Then: tell me"} Looks every ${watch.everyMinutes} min.`
      : `${plain(job.prompt)}${reminder ? "" : ` · ${schedule(job.schedule)}`}`,
    status,
    group: working ? "working" : spent ? "finished" : "scheduled",
    note: watch
      ? joined(job.lastStatus !== "watching" && job.lastStatus, watch.found && `Last found: ${watch.found}`)
      : job.lastStatus && job.lastStatus !== "started"
        ? `Last run: ${job.lastStatus}${job.lastRunAt ? `, ${time(job.lastRunAt)}` : ""}`
        : undefined,
    detail: reminder ? undefined : joined(project(job.workspaceId), !watch && `${job.mode}, ${job.access} access`, watch?.contains && `only "${watch.contains}"`),
    actions: [
      ...(watch && job.enabled ? (["check"] as const) : []),
      ...(!watch && !reminder ? (["run"] as const) : []),
      ...(spent ? [] : job.enabled ? (["disable"] as const) : (["enable"] as const)),
      "delete",
    ],
    sessionId: job.lastSessionId,
  };
}

const ORDER: Record<JobGroup, number> = { working: 0, scheduled: 1, finished: 2 };

export function jobCards(runners: RunnerRecord[], jobs: JobRecord[], words: Words): JobCard[] {
  return [...runners.map((runner) => runnerCard(runner, words)), ...jobs.map((job) => jobCard(job, words))].sort(
    (a, b) => ORDER[a.group] - ORDER[b.group],
  );
}
