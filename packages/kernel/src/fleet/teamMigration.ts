// Defaults version 4: the roles become the team. A card still carrying its old name and mandate takes the new ones;
// a card the owner edited is left alone. Tester and Release are added, and an unused Memory Indexer is taken out.
import type { AgentRole } from "@faraday/protocol";

export const TEAM_VERSION = 4;

const OLD: Readonly<Record<string, { name: string; mandate: string; escalation: string; jobs: string[] }>> = {
  "front-desk": { name: "Front Desk", mandate: "Understand the request, choose the right route and hand work to the right role.", escalation: "builder", jobs: ["quick answer", "triage"] },
  builder: { name: "Builder", mandate: "Make the smallest correct change, run the checks and show the evidence.", escalation: "architect", jobs: ["build", "fix"] },
  architect: { name: "Architect", mandate: "Decide structure, find root causes and propose measured designs. It does not edit files.", escalation: "owner", jobs: ["design", "plan"] },
  reviewer: { name: "Reviewer", mandate: "Review a change in a proven no-edit, no-shell state and report concrete risks.", escalation: "owner", jobs: ["review"] },
  vision: { name: "Vision", mandate: "Read an image and describe only what is visible.", escalation: "architect", jobs: ["image"] },
};

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function unusedIndexer(role: AgentRole): boolean {
  return role.id === "indexer" && role.name === "Memory Indexer" && role.mandate === "Turn text into searchable facts and documents with sources."
    && role.modelRoute === "fast" && role.maxSteps === 4 && role.escalation === "owner" && same(role.skills, []) && same(role.jobs, ["memory"])
    && Array.isArray(role.tools) && role.tools.every((tool) => tool === "memory_search");
}

/** Returns new roles and, in words, what changed. The given roles are not touched. */
export function planTeamMigration(agents: AgentRole[], builtins: AgentRole[]): { agents: AgentRole[]; changed: string[] } {
  const changed: string[] = [];
  const next: AgentRole[] = [];
  for (const role of agents) {
    if (unusedIndexer(role)) {
      changed.push("indexer removed");
      continue;
    }
    const old = OLD[role.id];
    const now = builtins.find((entry) => entry.id === role.id);
    if (!old || !now || role.name !== old.name || role.mandate !== old.mandate) {
      next.push(role);
      continue;
    }
    changed.push(`${role.id} is now ${now.name}`);
    next.push({
      ...role,
      name: now.name,
      mandate: now.mandate,
      ...(now.team ? { team: now.team } : {}),
      // Where it passes work up and what it is picked for move too, unless the owner changed those.
      ...(role.escalation === old.escalation ? { escalation: now.escalation } : {}),
      ...(same(role.jobs, old.jobs) ? { jobs: [...now.jobs] } : {}),
    });
  }
  for (const id of ["tester", "release"]) {
    const added = builtins.find((entry) => entry.id === id);
    if (!added || next.some((role) => role.id === id)) continue;
    changed.push(`${added.name} added`);
    next.push(structuredClone(added));
  }
  return { agents: next, changed };
}

// Defaults version 5: research moved to the Tech Lead, whose card lacked memory search and subagents. Both only read.
export const RESEARCH_VERSION = 5;
const RESEARCH_TOOLS = ["memory_search", "subagent"];
const FIRST_LEAD_TOOLS = ["ask_owner", "delegate", "fs_list", "fs_outline", "fs_read", "fs_read_range", "fs_search", "git_diff", "git_log", "git_status", "update_plan", "web_fetch", "web_search"];

/** Gives an unedited Tech Lead card what research had before. A card the owner changed is left alone. */
export function planResearchTools(agents: AgentRole[], builtins: AgentRole[]): { agents: AgentRole[]; added: { role: string; tools: string[] }[] } {
  const lead = builtins.find((role) => role.id === "architect")!;
  const added: { role: string; tools: string[] }[] = [];
  const next = agents.map((role) => {
    if (role.id !== lead.id || role.name !== lead.name || role.mandate !== lead.mandate || !Array.isArray(role.tools)) return role;
    // An update before this one may already have added memory search.
    const rest = role.tools.filter((tool) => !RESEARCH_TOOLS.includes(tool)).sort();
    const tools = RESEARCH_TOOLS.filter((tool) => !role.tools.includes(tool));
    if (!same(rest, FIRST_LEAD_TOOLS) || tools.length === 0) return role;
    added.push({ role: role.id, tools });
    return { ...role, tools: [...role.tools, ...tools] };
  });
  return { agents: next, added };
}
