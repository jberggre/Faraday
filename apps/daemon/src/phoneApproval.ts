// What a phone may say yes to. It may always say no. Some things are only ever allowed at the computer: the owner's
// own acts, anything that changes settings or drives the desktop, anything outside the project, anything that sends
// something out after the owner's own files were read, and anything that sends work or files online.
import type { Approval } from "@faraday/protocol";

const COMPUTER_KINDS = new Set(["config", "desktop", "external_send", "spend", "publish", "credentials", "destructive"]);
const ONLINE_TOOLS = new Set(["delegate", "cloud_fence", "outbox_send"]);

/** Why this approval must be given at the computer, or null when a paired phone may allow it once. */
export function computerOnly(approval: Approval): string | null {
  const { action } = approval;
  if (action.ownerAct || COMPUTER_KINDS.has(action.kind)) return "This one can only be allowed at your computer. You can still deny it here.";
  // A page address or a search can carry text out, a plugin can upload, and so can a command given the network.
  const online = action.kind === "network" || action.tool.startsWith("mcp__") || action.args?.network === true;
  if (online || ONLINE_TOOLS.has(action.tool)) return "This sends work online, so it can only be allowed at your computer. You can still deny it here.";
  // It would go on running after the phone was removed.
  if (action.tool === "schedule_task" || action.tool === "watch" || action.tool === "mission") return "A task that runs later can only be set up at your computer. You can still deny it here.";
  // These are still there after the phone is removed.
  if (action.tool === "memory_add" || action.tool === "remind") return "Something Faraday keeps for later can only be saved at your computer. You can still deny it here.";
  if (action.effects.atComputer) return "This reaches outside the project or sends your files out, so it can only be allowed at your computer. You can still deny it here.";
  return null;
}
