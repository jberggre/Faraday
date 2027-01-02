// Context: who is working, on which plan step, and what they have in front of them.
import { useEffect, useState } from "react";
import type { RoutedPlan } from "@faraday/protocol";
import { apiGet } from "../api.ts";
import { loadPlan, planIdForSession } from "../planApi.ts";
import type { SessionDetail } from "../types.ts";
import { contextSize, currentSteps, filesInUse, isPlanActive, routesThatDiffer } from "./contextModel.ts";
import { isRunActive, type PanelContext } from "./shared.ts";

const REFRESH_MS = 2000;

/** The chat's plan, asked for again while it can still change. */
function usePlan(planId: string | undefined, changes: number): RoutedPlan | null {
  const [plan, setPlan] = useState<RoutedPlan | null>(null);
  useEffect(() => {
    if (!planId) return setPlan(null);
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      loadPlan(planId).then(
        (view) => {
          if (!alive) return;
          setPlan(view.plan);
          if (isPlanActive(view.plan.state)) timer = setTimeout(load, REFRESH_MS);
        },
        () => alive && setPlan(null),
      );
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [planId, changes]);
  return plan?.id === planId ? plan : null;
}

/** The chat a step on this computer runs in, refreshed while it is shown. */
function usePartChat(id: string | undefined): SessionDetail | null {
  const [part, setPart] = useState<SessionDetail | null>(null);
  useEffect(() => {
    if (!id) return setPart(null);
    let alive = true;
    const load = () => apiGet<SessionDetail>(`/sessions/${id}`).then((next) => alive && setPart(next), () => undefined);
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [id]);
  return part?.session.id === id ? part : null;
}

export function ContextTab({ ctx }: { ctx: PanelContext }) {
  const { detail, state } = ctx;
  const plan = usePlan(detail ? (detail.planId ?? planIdForSession(detail.session.id)) : undefined, detail?.events.length ?? 0);
  const active = plan && isPlanActive(plan.state) ? plan : null;
  const steps = active ? currentSteps(active) : [];
  const localStep = steps.find((step) => step.local);
  const partId = detail && localStep
    ? state.sessions.filter((s) => s.parentId === detail.session.id && s.title === `Plan part: ${localStep.title}`.slice(0, 120)).sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id
    : undefined;
  const part = usePartChat(partId);

  if (!detail) return <p className="fa-panel-muted">Open a chat to see what is being used.</p>;

  // While a plan step runs, what matters is that step's chat, not the chat the plan was made in.
  const shown = steps.length > 0 ? part : detail;
  const note = [...(shown?.events ?? [])].reverse().find((e) => e.type === "note" && e.data.kind === "context");
  const route = [...(shown?.events ?? [])].reverse().find((e) => e.type === "note" && e.data.kind === "route");
  const size = note ? contextSize(note.data) : null;
  const files = filesInUse(shown?.events ?? []);
  const factIds = Array.isArray(note?.data.factIds) ? (note.data.factIds as string[]) : [];
  const facts = state.facts.filter((fact) => factIds.includes(fact.id));
  const documents = Array.isArray(note?.data.knowledge) ? (note.data.knowledge as string[]) : [];
  const skills = Array.isArray(note?.data.skills) ? (note.data.skills as string[]) : [];
  const waiting = detail.approvals.some((a) => a.status === "pending");
  const running = detail.runs.some(isRunActive);
  const model = route ? String(route.data.model ?? "") : "";
  const routes = routesThatDiffer(state.routes);

  return (
    <div className="fa-panel-stack">
      <section className="fa-context-now" aria-label="Now">
        {steps.map((step) => (
          <div key={step.id} className="fa-panel-stack-tight">
            <span className="fa-muted fa-small">Step {step.number} of {step.total}</span>
            <strong>{step.title}</strong>
            <span className="fa-small">{step.who}{step.local && model && !step.who.includes("(") ? ` (${model})` : ""} is working on it.</span>
          </div>
        ))}
        {active && steps.length === 0 && (
          <strong>{active.state === "proposed" ? `A plan of ${active.steps.length} steps is waiting for your approval.` : "The plan is between steps."}</strong>
        )}
        {!active && <strong>{running ? `${model || "Faraday"} is working.` : "Nobody is working right now."}</strong>}
        {waiting && <span className="fa-small">Waiting for your answer.</span>}
      </section>

      {shown ? (
        <>
          <dl className="fa-panel-dl">
            <dt>Context size</dt>
            <dd>{size ? `${size} when this request started` : "Nothing sent yet"}{note?.data.compacted ? " · older messages summarized" : ""}</dd>
            {!active && !running && model && (
              <>
                <dt>Last answered by</dt>
                <dd>{model}</dd>
              </>
            )}
            {skills.length > 0 && (
              <>
                <dt>Skills</dt>
                <dd>{skills.join(", ")}</dd>
              </>
            )}
          </dl>
          <NameList label="Files in use" names={files} />
          <NameList label="Facts in use" names={facts.map((fact) => fact.text)} />
          {documents.length > 0 && <NameList label="Library documents" names={documents} />}
        </>
      ) : (
        <p className="fa-panel-muted">{steps.every((step) => !step.local) ? "Faraday can't see how much this helper has read." : "Waiting for the step to start."}</p>
      )}

      {routes && (
        <div>
          <span className="fa-panel-block-label">Who answers each kind of request</span>
          <dl className="fa-panel-dl">
            {routes.map((r) => (
              <div key={r.route} className="fa-context-route">
                <dt>{r.route}</dt>
                <dd>{r.chosen}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
}

function NameList({ label, names }: { label: string; names: string[] }) {
  return (
    <div>
      <span className="fa-panel-block-label">{label}</span>
      {names.length === 0 ? (
        <p className="fa-panel-muted">None.</p>
      ) : (
        <ul className="fa-panel-list">
          {names.slice(0, 8).map((name) => (
            <li key={name} className="fa-small fa-context-name" title={name}>{name}</li>
          ))}
          {names.length > 8 && <li className="fa-muted fa-small">and {names.length - 8} more</li>}
        </ul>
      )}
    </div>
  );
}
