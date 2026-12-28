// The project's tests at the end of a plan. A step can only say the tests pass, so Faraday runs them itself, through the
// same rules and approval cards as any other command.
import { couldNotTest, projectTestCommand } from "../../../packages/kernel/src/autoCheck.ts";
import { createGuard } from "../../../packages/kernel/src/loopGuard.ts";
import { mainLocalAdapter, type FaradayService } from "@faraday/kernel";
import { newId, type RoutedPlan } from "@faraday/protocol";
import { probeSandbox } from "@faraday/sys";
import { workspaceOfSession } from "./planWiring.ts";

export type PlanTests = { passed?: boolean; line: string };

const ABOUT_TESTS = /\btests?\b/i;

/** Null when the plan neither changed code nor was asked about tests. */
export async function finalPlanTests(service: FaradayService, plan: RoutedPlan, sessionId: string, runId: string): Promise<PlanTests | null> {
  if (!plan.steps.some((step) => step.kind === "build" || ABOUT_TESTS.test(step.title)) && !ABOUT_TESTS.test(plan.task)) return null;
  const workspace = workspaceOfSession(service, sessionId);
  const command = projectTestCommand(workspace.path);
  if (!command) return { line: "the result was not tested: this project declares no test command" };
  const sandbox = await probeSandbox();
  const policy = { workspace, sessionId, runId, mode: "build" as const, access: "ask" as const, privateMode: plan.private, sandboxProven: sandbox.proven, autonomous: false, grants: service.store.listGrants() };
  // No model is asked anything. The tool only looks at which kind it would be, to decide what may leave this computer.
  const toolContext = service.toolCalls.toolContext(workspace, sessionId, runId, plan.private, () => mainLocalAdapter(service.config.config.models));
  const before = service.store.listEvents(sessionId).length;
  const ran = await service.toolCalls.handleToolCall({ id: newId("call"), name: "run_check", arguments: { command } }, { policyCtx: policy, policyArgs: policy }, toolContext, new Set(["run_check"]), { sessionId, runId, autonomous: false, halted: false, guard: createGuard() });
  const check = service.store.listEvents(sessionId).slice(before).find((event) => event.type === "check.finished" && event.runId === runId);
  if (!check) return { line: `the result was not tested: \`${command}\` was not allowed to run` };
  if (couldNotTest(String(check.data.output ?? ""))) return { line: `the result was not tested: \`${command}\` could not run here` };
  if (check.data.passed === true) return { passed: true, line: `Faraday ran \`${command}\` at the end, and it passed` };
  return { passed: false, line: `Faraday ran \`${command}\` at the end, and it failed:\n${ran.content.slice(-1500)}` };
}
