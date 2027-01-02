// Pure flow helper for creating a plan from chat. No React, so tests can import it.
import { needsSplit, type RoutedPlan, type RouteName, type RunMode } from "@faraday/protocol";
import { plansOffNote } from "./planCardModel.ts";

export type PlanTaskResult =
  | { ok: true; plan: RoutedPlan }
  | { ok: false; error: string; plansOff: boolean };

/** True when a typed message asks for two or more results and is split into a plan. A picked model, attached files or
 *  "This computer only" keep the message as it is. */
export function shouldSplit(typed: { plansEnabled: boolean; mode: RunMode; route: RouteName; attachments: number; picked: boolean; text: string }): boolean {
  return typed.plansEnabled && typed.mode === "build" && typed.route !== "private" && typed.attachments === 0 && !typed.picked && needsSplit(typed.text);
}

/** Map a failed plan request to plain English, handling plans being off (404 "plans are off"). */
export function plainPlanError(error: unknown): { message: string; plansOff: boolean } {
  const raw = error instanceof Error ? error.message : String(error);
  const off = plansOffNote(raw);
  if (off) return { message: off, plansOff: true };
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? (error as { status?: unknown }).status
      : undefined;
  if (status === 404 && !/^no plan /.test(raw)) {
    return { message: "Plans are turned off", plansOff: true };
  }
  const trimmed = raw.trim();
  return { message: trimmed || "Could not create a plan.", plansOff: false };
}

/** Creates a plan for the current session and returns a plain-English error when it cannot. */
export async function requestPlan(
  task: string,
  sessionId: string,
  create: (task: string, sessionId: string) => Promise<RoutedPlan>,
): Promise<PlanTaskResult> {
  const clean = task.trim();
  if (!clean) {
    return { ok: false, error: "Type what you want to plan first.", plansOff: false };
  }
  try {
    const plan = await create(clean, sessionId);
    return { ok: true, plan };
  } catch (error) {
    const { message, plansOff } = plainPlanError(error);
    return { ok: false, error: message, plansOff };
  }
}
