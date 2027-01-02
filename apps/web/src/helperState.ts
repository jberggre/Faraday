// Helper states for Dock and Connect. Pure functions, no React, so tests can import them.
import type { ConnectionView, HelperInfo } from "@faraday/protocol";
import { canBeUsed } from "./offered.ts";

/** The one definition of "connected" for helpers: installed, proof passed for this version, not blocked. Same as canDelegate. */
export function isConnectedHelper(helper: HelperInfo): boolean {
  return helper.canDelegate === true && !helper.blockedReason;
}

/**
 * What a helper shows as. Only a helper that was never detected (not installed) is hidden.
 * An installed helper that is blocked or whose proof lapsed stays visible as "Needs check".
 */
export function helperDisplayState(helper: HelperInfo): "connected" | "needs-check" | "hidden" {
  if (!helper.installed) return "hidden";
  return isConnectedHelper(helper) ? "connected" : "needs-check";
}

/** What the everyday route really answers with. Faraday always has four routes, so counting them says nothing. */
export function answeringWith(routes: Array<{ route: string; chosen: string; kind: string }>): string {
  const auto = routes.find((r) => r.route === "auto");
  return !auto || auto.kind === "demo" ? "No model ready (demo only)" : auto.chosen;
}

/** "tested" passed its test, but Faraday still can't hand it work. */
export type HelperRowState = "ready" | "tested" | "untested" | "failed";

export interface HelperRow {
  id: string;
  name: string;
  state: HelperRowState;
  /** Whether Faraday can hand it work, and if not, why. */
  handOff: string;
  /** Not ready, and the app has a test it can run. */
  canTest: boolean;
}

function rowState(helper: HelperInfo): HelperRowState {
  if (isConnectedHelper(helper)) return helper.cannotRun ? "tested" : "ready";
  // A test that ran and did not pass leaves evidence behind; one that never ran does not.
  return helper.blockedReason || (helper.reviewProof.status === "experimental" && helper.reviewProof.evidenceHash) ? "failed" : "untested";
}

/** The helpers installed here that Faraday could use. */
export function helperRows(helpers: HelperInfo[], connections: Array<Pick<ConnectionView, "id" | "canCheck">>, sandboxWorks = true): HelperRow[] {
  return helpers
    .filter((helper) => helper.installed && canBeUsed(helper))
    .map((helper) => {
      const tried = rowState(helper);
      const state = tried === "ready" && !sandboxWorks ? "tested" : tried;
      const connected = state === "ready" || state === "tested";
      const testable = connections.some((c) => c.id === helper.id && c.canCheck);
      const why = helper.blockedReason ?? helper.cannotRun ?? (state === "tested" ? "the sandbox does not work on this computer." : state === "failed" ? "its last test did not pass." : testable ? "it has not been tested." : "it has not been tested, and there is no test for it here.");
      return {
        id: helper.id,
        name: helper.name,
        state,
        handOff: state === "ready" ? "Faraday can hand it work." : `Faraday can't hand it work yet: ${why}`,
        canTest: !connected && testable,
      };
    });
}

/** One line for Today, such as "3 ready, 5 installed but not tested". */
export function helperSummary(helpers: HelperInfo[]): string {
  const rows = helperRows(helpers, []);
  if (rows.length === 0) return "None installed";
  const count = (state: HelperRowState) => rows.filter((row) => row.state === state).length;
  return [`${count("ready")} ready`, count("tested") && `${count("tested")} connected but can't be given work`, count("untested") && `${count("untested")} installed but not tested`, count("failed") && `${count("failed")} not working`].filter(Boolean).join(", ");
}
