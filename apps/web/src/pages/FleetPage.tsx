import { useCallback, useEffect, useState } from "react";
import type { AgentRole, BootstrapState, FleetView } from "@faraday/protocol";
import { apiGet } from "../api.ts";
import { cascadeRows } from "../fleetCardModel.ts";
import type { NotifyFn } from "../types.ts";
import { Card, EmptyState, Icon, SectionHeader } from "../ui.tsx";
import { FleetCardEditor } from "./FleetCardEditor.tsx";
import "../fleet.css";

const OWNER_ID = "owner";

export interface OrgNode {
  agent: AgentRole;
  reports: OrgNode[];
}

/**
 * Builds the reporting tree from each role's escalation line. Work escalates
 * from a role to the role named in `escalation`; "owner" is the top of the
 * chain. A role whose escalation names nothing known sits at the top with a warning.
 */
export function buildOrgTree(agents: AgentRole[]): { top: OrgNode[]; orphans: AgentRole[]; cycles: AgentRole[] } {
  const nodes = new Map<string, OrgNode>(agents.map((agent) => [agent.id, { agent, reports: [] }]));
  const top: OrgNode[] = [];
  const orphans: AgentRole[] = [];
  for (const agent of agents) {
    const node = nodes.get(agent.id)!;
    if (agent.escalation === OWNER_ID) {
      top.push(node);
    } else if (nodes.has(agent.escalation) && agent.escalation !== agent.id) {
      nodes.get(agent.escalation)!.reports.push(node);
    } else {
      orphans.push(agent);
      top.push(node);
    }
  }
  // Anything not reachable from the owner sits in a loop (A escalates to B, B to A).
  const reached = new Set<string>();
  const walk = (node: OrgNode) => {
    if (reached.has(node.agent.id)) return;
    reached.add(node.agent.id);
    node.reports.forEach(walk);
  };
  top.forEach(walk);
  const cycles = agents.filter((agent) => !reached.has(agent.id));
  return { top, orphans, cycles };
}


const TEAMS = [
  { id: "coding", title: "Coding team", subtitle: "Builds and checks your projects. A line shows who passes problems up to whom." },
  { id: "everyday", title: "Everyday help", subtitle: "Questions, files, mail, reminders and pictures." },
] as const;

interface CardsContext {
  byId: Map<string, AgentRole>;
  view: FleetView | null;
  open: (id: string) => void;
}

/** What the position works with: its models, or what Faraday does in its place. */
function CardModels({ agent, context }: { agent: AgentRole; context: CardsContext }) {
  const { view } = context;
  if (agent.runBy === "faraday") {
    if (agent.id === "release") return <p className="fa-small-note"><strong>Always asks you first:</strong> publishing, sending and spending money.</p>;
    if (agent.id !== "tester") return <p className="fa-small-note">No model: Faraday does this itself.</p>;
    return (
      <div className="fa-small-note">
        <strong>Checks it runs:</strong>
        {view && view.checks.length === 0 && " no project added yet"}
        {view?.checks.map((check) => (
          <div key={check.project}>{check.project}: {check.command ? <code className="fa-inline-code">{check.command}</code> : "no check found"}</div>
        ))}
      </div>
    );
  }
  const card = view?.cards.find((entry) => entry.id === agent.id);
  if (!view || !card) return <p className="fa-small-note">Loading models…</p>;
  const [first, ...rest] = cascadeRows({ cascade: card.lines }, view.resources, view.mainModel, view.paid);
  return (
    <p className="fa-small-note">
      {first ? <><strong>First:</strong> {first.label}{first.note ? ` (${first.note})` : ""}{rest.length > 0 && <span className="fa-nowrap"> +{rest.length} more</span>}</> : "No model chosen"}
    </p>
  );
}

function OrgCard({ node, context }: { node: OrgNode; context: CardsContext }) {
  const { agent } = node;
  const editable = agent.runBy !== "faraday" && Boolean(context.view?.cards.some((card) => card.id === agent.id));
  return (
    <article className={`fa-org-card${editable ? " is-editable" : ""}`}>
      <div className="fa-org-card-head">
        <span className="fa-role-avatar"><Icon name="fleet" size={16} /></span>
        <div className="fa-org-card-title">
          <strong>{agent.name}</strong>
        </div>
        {/* The button covers the whole card, so a click anywhere on it opens the editor. */}
        {editable && <button type="button" className="fa-org-open" onClick={() => context.open(agent.id)}>Edit<span className="fa-sr"> {agent.name}</span></button>}
      </div>
      <p className="fa-org-mandate">{agent.mandate}</p>
      <CardModels agent={agent} context={context} />
      <p className="fa-small-note">
        <strong>Passes problems to:</strong> {agent.escalation === OWNER_ID ? "you" : context.byId.get(agent.escalation)?.name ?? `${agent.escalation} (unknown)`}
      </p>
    </article>
  );
}

function OrgBranch({ nodes, context }: { nodes: OrgNode[]; context: CardsContext }) {
  return (
    <ul className="fa-org-branch">
      {nodes.map((node) => (
        <li className="fa-org-item" key={node.agent.id}>
          <OrgCard node={node} context={context} />
          {node.reports.length > 0 && (
            <div className="fa-org-children">
              <OrgBranch nodes={node.reports} context={context} />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

/** One team's chart. A position that reports to someone in the other team sits at the top of its own. */
export function teamTree(agents: AgentRole[], team: "coding" | "everyday"): OrgNode[] {
  const own = agents.filter((agent) => (agent.team ?? "coding") === team);
  const ids = new Set(own.map((agent) => agent.id));
  const tree = buildOrgTree(own.map((agent) => (ids.has(agent.escalation) ? agent : { ...agent, escalation: OWNER_ID })));
  const real = new Map(own.map((agent) => [agent.id, agent]));
  const restore = (node: OrgNode): OrgNode => ({ agent: real.get(node.agent.id)!, reports: node.reports.map(restore) });
  return [...tree.top, ...tree.cycles.map((agent) => ({ agent, reports: [] }))].map(restore);
}

export function FleetPage({
  state,
  notify,
}: {
  state: BootstrapState;
  refresh?: () => Promise<void>;
  notify?: NotifyFn;
}) {
  const byId = new Map(state.agents.map((agent) => [agent.id, agent]));
  const { orphans, cycles } = buildOrgTree(state.agents);
  const [view, setView] = useState<FleetView | null>(null);
  const [failed, setFailed] = useState("");
  const [editing, setEditing] = useState("");

  const load = useCallback(async (): Promise<void> => {
    try {
      setView(await apiGet<FleetView>("/fleet"));
      setFailed("");
    } catch (error) {
      setFailed(error instanceof Error ? error.message : String(error));
    }
  }, []);
  useEffect(() => void load(), [load]);

  const context: CardsContext = { byId, view, open: setEditing };
  const agent = byId.get(editing);
  const card = view?.cards.find((entry) => entry.id === editing);
  const names = (list: AgentRole[]) => list.map((entry) => entry.name).join(", ");

  return (
    <div className="fa-page">
      <SectionHeader
        eyebrow="Your team"
        title="Fleet"
        text="Each position is a job on your team. Open one to choose which models it uses, and in what order. Connect models and helpers on the Connect page."
      />

      {failed && (
        <div className="fa-note fa-note-warn" role="alert">
          <Icon name="alert" size={14} />
          <span>The models could not be loaded: {failed} <button type="button" className="fa-button fa-button-subtle fa-button-sm" onClick={() => void load()}>Try again</button></span>
        </div>
      )}
      {orphans.length > 0 && (
        <div className="fa-note fa-note-warn">
          <Icon name="alert" size={14} />
          <span>{names(orphans)}: passes problems to a position that does not exist. Fix it in the team settings file.</span>
        </div>
      )}
      {cycles.length > 0 && (
        <div className="fa-note fa-note-warn">
          <Icon name="alert" size={14} />
          <span>{names(cycles)}: pass problems round in a circle, so they never reach you. Fix it in the team settings file.</span>
        </div>
      )}

      {state.agents.length === 0 ? (
        <EmptyState icon="fleet" title="No positions yet" text="Positions come from the team settings file." />
      ) : (
        TEAMS.map((team) => (
          <Card key={team.id} title={team.title} subtitle={team.subtitle}>
            <div className="fa-org-root">
              <div className="fa-org-owner">
                <Icon name="shield" size={16} />
                <strong>You</strong>
                <span className="fa-muted fa-small">The top of the team</span>
              </div>
              <OrgBranch nodes={teamTree(state.agents, team.id)} context={context} />
            </div>
          </Card>
        ))
      )}

      {view && agent && card && (
        <FleetCardEditor
          agent={agent}
          card={card}
          view={view}
          above={byId.get(agent.escalation)?.name ?? "position above"}
          onClose={() => setEditing("")}
          onSaved={() => {
            setEditing("");
            notify?.(`Saved the ${agent.name} card.`, "ok");
            void load();
          }}
        />
      )}
    </div>
  );
}
