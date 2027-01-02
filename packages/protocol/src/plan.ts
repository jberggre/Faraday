// Planner vocabulary (plan 2): steps, scopes and routed plans.
// Shared by the kernel planner, the daemon routes and the plan card.

import type { RoleTarget } from "./index.ts";

export type StepKind = "research" | "plan" | "build" | "review" | "vision" | "art" | "web" | "email" | "gui" | "chat";

export const STEP_KINDS: readonly StepKind[] = [
  "research",
  "plan",
  "build",
  "review",
  "vision",
  "art",
  "web",
  "email",
  "gui",
  "chat",
];

// Raw numbers for one call or one reservation. Converted per window by the router.
export type Units = { requests: number; tokensIn: number; tokensOut: number; usd: number };

export type GuiScope = {
  apps: string[];
  hostnames: string[];
  actions: Array<"read" | "navigate" | "type" | "click">;
};

export type PlanStep = {
  id: string;
  title: string;
  kind: StepKind;
  dependsOn: string[];
  gui?: GuiScope;
  /** Stays on this computer, with every step that needs it. */
  private?: boolean;
};

export type RoutingPlan = {
  id: string;
  task: string;
  private: boolean;
  origin: "owner" | "untrusted";
  steps: PlanStep[];
};

export type RoutedStep = PlanStep & {
  /** The Fleet position that does this step. Plans stored by an earlier version have neither this nor a target. */
  role?: string;
  /** The line that takes it: "ollama" is this computer, and "@main" its main model. */
  target?: RoleTarget;
  /** "card" when the line came from the position's card, so it is chosen again as the step starts. */
  via?: "card";
  provider: string;
  model: string;
  reason: string;
  estimate: string;
  reservedUnits: Units;
};

export type RoutedPlan = Omit<RoutingPlan, "steps"> & {
  steps: RoutedStep[];
  droppedVerify?: string;
  state: "proposed" | "approved" | "rejected" | "running" | "done" | "failed";
  /** Parts that have really finished, with what each reported. A retry does not run them again. */
  done?: Record<string, string>;
  /** Parts that stopped after writing files: why, and which. The files stay, and the next try goes on from them. */
  partial?: Record<string, { why: string; files: string[] }>;
  /** What checks said was not finished, by step, and which line had done it. */
  feedback?: Record<string, Array<{ text: string; by: RoleTarget }>>;
  /** The line that really did each finished step. */
  ran?: Record<string, RoleTarget>;
  /** Approved without asking, under the hands-off rules, which are checked again before each step. */
  alone?: boolean;
  /** Parts that read the owner's own files, or needed the result of one that did. */
  heldSteps?: string[];
  /** Files those parts wrote. An outside provider's copy of the project does not get them. */
  heldFiles?: string[];
  /** What was left out of each outside part's copy for that reason. */
  leftOut?: Record<string, string[]>;
};
