// The hands-off rules as they stand for one tool call. Read each time, so turning the switch off takes hold at once.

import { mayUseNow } from "./fleet/autoPick.ts";
import { handoffBarred } from "./handoff.ts";
import { isHandsOff, mayRunAlone, runOrigin } from "./handsOff.ts";
import { staysLocal } from "./reachRun.ts";
import type { FaradayService } from "./service.ts";

/** Undefined when nothing runs alone here. Otherwise the providers a hand-off may go to without a card. */
export function aloneFor(service: FaradayService, sessionId: string, runId: string): { providers: string[] } | undefined {
  const run = service.store.getRun(runId);
  const workspace = run && service.store.getWorkspace(run.workspaceId);
  const policy = service.config.config.auto;
  if (!run || !workspace || !isHandsOff(workspace, policy)) return undefined;
  if (!mayRunAlone({ workspace, origin: runOrigin(service.store, sessionId, runId), localOnly: false, targets: [], policy }).yes) return undefined;
  const barred = run.route === "private" || handoffBarred(service, sessionId, workspace) !== null || staysLocal(service.store, sessionId);
  return { providers: barred ? [] : policy.allowed.filter((provider) => mayUseNow(service, provider)) };
}
