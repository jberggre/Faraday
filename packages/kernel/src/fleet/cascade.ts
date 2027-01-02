// The list of provider and model pairs on a Fleet card: where it starts from and the order a job reads it in. Pure.
import type { AgentRole, AutoPolicy, ResourceView, RoleTarget, StepKind } from "@faraday/protocol";
import { canDo } from "../ledger/abilities.ts";
import type { Difficulty, Pace } from "../ledger/pace.ts";
import { SUGGESTED, type SuggestedLine } from "./suggested.ts";

/** Nothing is used without asking until the owner allows the provider. */
export const defaultAutoPolicy = (): AutoPolicy => ({ allowed: [], reserve: 0.3, runsPer5h: 4 });

/** The kind of work each position's lines must be able to do. */
export const ROLE_KIND: Record<string, StepKind> = { builder: "build", architect: "plan", reviewer: "review", "front-desk": "chat", vision: "vision" };

/** A model id as its parts, so that "neon-high" is not found in "neon-xhigh". */
const parts = (id: string): string[] => id.toLowerCase().split(/[-:/_ ]+/);

function matched(line: SuggestedLine, resources: ResourceView[]): RoleTarget | null {
  const resource = resources.find((entry) => entry.id === line.provider);
  if (!resource || (resource.state !== "ready" && resource.state !== "limited")) return null;
  // "@main" and "@vision" are worked out when the job runs.
  const model = line.model.startsWith("@") ? line.model : resource.models.find((entry) => line.match.every((word) => parts(entry.id).includes(word)))?.id;
  return model ? { provider: line.provider, model, level: line.level } : null;
}

export function starterCascade(roleId: string, resources: ResourceView[]): RoleTarget[] {
  const kind = ROLE_KIND[roleId];
  return (SUGGESTED.roles[roleId] ?? []).flatMap((line) => {
    if (line.auto === false || line.cost === "key" || (kind && !canDo(line.provider, kind))) return [];
    return matched(line, resources) ?? [];
  });
}

/** The owner's list when the card has one, else the starting list. A hand-edited file is read with care. */
export function effectiveCascade(role: AgentRole, resources: ResourceView[]): RoleTarget[] {
  if (role.runBy === "faraday") return [];
  if (!Array.isArray(role.cascade)) return starterCascade(role.id, resources);
  return role.cascade.flatMap((line) => {
    if (typeof line?.provider !== "string" || typeof line.model !== "string") return [];
    const level = [1, 2, 3].includes(line.level) ? line.level : line.provider === "ollama" ? 1 : 2;
    return [{ provider: line.provider, model: line.model, level }];
  });
}

/** Connected suggestions an edited card does not have. An unedited card picks them up by itself. */
export function offeredLines(role: AgentRole, resources: ResourceView[]): RoleTarget[] {
  if (!Array.isArray(role.cascade)) return [];
  const has = effectiveCascade(role, resources);
  return starterCascade(role.id, resources).filter((line) => !has.some((own) => own.provider === line.provider && own.model === line.model));
}

/** The order a job of this difficulty tries the lines in. Lines left out are not tried now. */
export function orderLines(lines: RoleTarget[], difficulty: Difficulty, pace: (target: RoleTarget) => { pace: Pace; ratio: number | null }): RoleTarget[] {
  const read = lines.map((target) => ({ target, ...pace(target) })).filter((entry) => entry.pace !== "save");
  if (difficulty === "hard") {
    // Best first. Two subscriptions of a level drain evenly; sorting is stable, so equal ones keep card order.
    return read.sort((a, b) => b.target.level - a.target.level || (b.ratio ?? 1) - (a.ratio ?? 1)).map((entry) => entry.target);
  }
  const open = read.filter((entry) => entry.pace !== "fast" || entry.target.provider === "ollama");
  open.sort(difficulty === "easy" ? (a, b) => a.target.level - b.target.level : (a, b) => Number(b.pace === "spare") - Number(a.pace === "spare"));
  return open.map((entry) => entry.target);
}
