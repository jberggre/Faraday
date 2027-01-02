// The plan card: the steps of a plan, with approve, change, remove and cancel while it waits for approval.
// All words come from planCardModel.ts. SessionPlanCard is the only mount; it shows nothing unless a plan exists for the session.
import { useEffect, useState } from "react";
import type { RoutedPlan, StepChoice } from "@faraday/protocol";
import { approvePlan, editPlanStep, forgetPlanForSession, loadPlan, loadStepChoices, planIdForSession, recoverPlanIdForSession, rejectPlan, removePlanStep, retryPlan, type PlanView } from "./planApi.ts";
import { planCardView, planProgress, plansOffNote, stepState, stepWho, shouldPollPlan, type LastRunShape, type PlanStepLine } from "./planCardModel.ts";
import type { NotifyFn } from "./types.ts";
import { Badge, Button, statusTone } from "./ui.tsx";

export interface PlanCardProps {
  plan: RoutedPlan;
  lastRun?: LastRunShape;
  busy?: boolean;
  onApprove: () => void;
  onRetry?: () => void;
  onReject: () => void;
  onRemove: (stepId: string) => void;
  onEdit: (stepId: string, change: { provider: string; model: string }) => void;
}

function StepEditor({
  planId,
  line,
  current,
  onSave,
  onCancel,
}: {
  planId: string;
  line: PlanStepLine;
  current: { provider: string; model: string };
  onSave: (change: { provider: string; model: string }) => void;
  onCancel: () => void;
}) {
  const [choices, setChoices] = useState<StepChoice[] | null>(null);
  const [failed, setFailed] = useState("");
  const [provider, setProvider] = useState(current.provider);
  const [model, setModel] = useState(current.model);
  const label = `Step ${line.number}`;
  useEffect(() => {
    let alive = true;
    loadStepChoices(planId, line.id).then(
      (found) => {
        if (!alive) return;
        setChoices(found);
        // A saved pair that isn't on the lists starts from the first that is.
        const theirs = found.find((c) => c.id === current.provider) ?? found[0];
        if (!theirs) return;
        setProvider(theirs.id);
        setModel(theirs.models.some((m) => m.id === current.model) ? current.model : theirs.models[0]!.id);
      },
      (error: unknown) => alive && setFailed(error instanceof Error ? error.message : String(error)),
    );
    return () => {
      alive = false;
    };
  }, [planId, line.id, current.provider, current.model]);
  const models = choices?.find((c) => c.id === provider)?.models ?? [];
  return (
    <form
      className="fa-plan-editor"
      onSubmit={(event) => {
        event.preventDefault();
        if (models.some((m) => m.id === model)) onSave({ provider, model });
      }}
    >
      {failed && <p className="fa-plan-note">The list of providers did not load: {failed}</p>}
      {!choices && !failed && <p className="fa-plan-note">Looking up providers and models…</p>}
      {choices && (
        <>
          <label>
            Provider for {label}
            <select
              value={provider}
              onChange={(event) => {
                setProvider(event.target.value);
                setModel(choices.find((c) => c.id === event.target.value)?.models[0]?.id ?? "");
              }}
            >
              {choices.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Model for {label}
            <select value={model} onChange={(event) => setModel(event.target.value)}>
              {models.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      <div className="fa-plan-actions">
        <Button type="submit" variant="primary" size="sm" disabled={!models.some((m) => m.id === model)}>
          Save change
        </Button>
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

const MARKS = { done: { mark: "✓", label: "Done" }, now: { mark: "●", label: "Working on it" }, stopped: { mark: "✕", label: "Stopped here" }, waiting: { mark: "○", label: "Not started" } } as const;

export function PlanCard({ plan, lastRun, busy = false, onApprove, onReject, onRetry, onRemove, onEdit }: PlanCardProps) {
  const view = planCardView(plan, lastRun);
  const [editing, setEditing] = useState<string | null>(null);
  const [dismissedOfferFor, setDismissedOfferFor] = useState<string | null>(null);
  const { buttons } = view;
  const finished = view.lines.filter((line) => stepState(plan, line.id) === "done");
  const stepLine = (line: PlanStepLine) => {
    const state = stepState(plan, line.id);
    const provider = plan.steps.find((s) => s.id === line.id)?.provider ?? "";
    return (
      <li key={line.id} className={`fa-plan-step is-${state}`}>
        <details open={editing === line.id || undefined}>
          <summary>
            <span className="fa-plan-mark" role="img" aria-label={MARKS[state].label}>{MARKS[state].mark}</span>
            <span className="fa-plan-name">
              {line.number}. {line.title}
            </span>
            <span className="fa-muted fa-small">{stepWho(provider)}</span>
          </summary>
          <p className="fa-small-note">{line.kindLabel}</p>
            <p className="fa-small-note">Model: {line.providerModel}</p>
            <p className="fa-small-note">{line.reason}</p>
            <p className="fa-small-note">Time: {line.estimate}</p>
            {line.leftOut && <p className="fa-small-note">{line.leftOut}</p>}
            {line.gui && (
              <ul className="fa-plan-gui">
                {line.gui.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
            {(buttons.edit || buttons.remove) && (
              <div className="fa-plan-actions">
                {buttons.edit && (
                  <button
                    type="button"
                    className="fa-button fa-button-subtle fa-button-sm"
                    aria-label={`Change the model for step ${line.number}: ${line.title}`}
                    disabled={busy}
                    onClick={() => setEditing(line.id)}
                  >
                    Change model
                  </button>
                )}
                {buttons.remove && plan.steps.length > 1 && (
                  <button
                    type="button"
                    className="fa-button fa-button-ghost fa-button-sm"
                    aria-label={`Remove step ${line.number}: ${line.title}`}
                    disabled={busy}
                    onClick={() => onRemove(line.id)}
                  >
                    Remove step
                  </button>
                )}
              </div>
            )}
            {editing === line.id && (
              <StepEditor
                planId={plan.id}
                line={line}
                current={{
                  provider: plan.steps.find((s) => s.id === line.id)?.provider ?? "",
                  model: plan.steps.find((s) => s.id === line.id)?.model ?? "",
                }}
                onCancel={() => setEditing(null)}
                onSave={(change) => {
                  setEditing(null);
                  onEdit(line.id, change);
                }}
              />
            )}
        </details>
      </li>
    );
  };
  return (
    <section className="fa-plan" aria-label="Plan for this task">
      <div className="fa-plan-head">
        <strong>{view.task}</strong>
        <Badge tone={view.stateLabel === "Done, not fully checked" ? "warn" : statusTone(plan.state)}>{view.stateLabel}</Badge>
      </div>
      {view.banner && (
        <p className="fa-plan-banner" role="note">
          {view.banner}
        </p>
      )}
      {view.droppedVerify && <p className="fa-plan-note">{view.droppedVerify}</p>}
      {finished.length > 0 && (
        <details className="fa-plan-finished">
          <summary>{finished.length === 1 ? "1 step done" : `${finished.length} steps done`}</summary>
          <ol className="fa-plan-steps">{finished.map(stepLine)}</ol>
        </details>
      )}
      <ol className="fa-plan-steps">{view.lines.filter((line) => !finished.includes(line)).map(stepLine)}</ol>
      {(buttons.approve || buttons.reject) && (
        <div className="fa-plan-actions">
          {buttons.approve && (
            <Button variant="primary" size="sm" disabled={busy} onClick={onApprove}>
              Approve and run
            </Button>
          )}
          {buttons.reject && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={onReject}>
              Cancel plan
            </Button>
          )}
        </div>
      )}
      {buttons.retry && onRetry && (
        <div className="fa-plan-actions">
          <Button variant="primary" size="sm" disabled={busy} onClick={onRetry}>
            {plan.state === "done" ? "Run the checks again" : "Try the unfinished parts again"}
          </Button>
        </div>
      )}
      {view.lastRun && <p className="fa-small-note">{view.lastRun}</p>}
      {view.offer && dismissedOfferFor !== plan.id && (
        <div className="fa-plan-banner" role="note" aria-label={view.offer.title}>
          <strong>{view.offer.title}</strong>
          <p className="fa-small-note">{view.offer.body}</p>
          {view.offer.actions.length > 0 && (
            <p className="fa-small-note">Options: {view.offer.actions.join(" · ")}</p>
          )}
          <p className="fa-small-note">
            {plan.state === "failed"
              ? "Try the unfinished parts again with another provider, or wait for the reset."
              : "Edit a step to switch to This computer (local) or wait for reset."}
          </p>
          <div className="fa-plan-actions">
            <Button variant="ghost" size="sm" onClick={() => setDismissedOfferFor(plan.id)}>
              Dismiss
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

/** Shows the plan made for this session, if there is one. Otherwise renders nothing. */
export function SessionPlanCard({
  sessionId,
  notify,
  onOpenPanel,
  planId: planIdProp,
}: {
  sessionId: string;
  notify: NotifyFn;
  planId?: string | null;
  /** Given in the chat: once the plan is under way only one line stays there, and the steps live in the side panel. */
  onOpenPanel?: () => void;
}) {
  const [recoveredPlanId, setRecoveredPlanId] = useState<string | null>(() => planIdProp ?? planIdForSession(sessionId) ?? null);
  const planId = planIdProp ?? recoveredPlanId;
  const [view, setView] = useState<PlanView | null>(null);
  const [plansOff, setPlansOff] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (planIdProp !== undefined && planIdProp !== null) {
      setRecoveredPlanId(planIdProp);
      return;
    }
    setRecoveredPlanId(planIdForSession(sessionId) ?? null);
    let alive = true;
    void recoverPlanIdForSession(sessionId).then((id) => {
      if (alive && id) setRecoveredPlanId(id);
    });
    return () => {
      alive = false;
    };
  }, [sessionId, planIdProp]);

  useEffect(() => {
    setView(null);
    setPlansOff(null);
    if (!planId) return;
    let alive = true;
    loadPlan(planId)
      .then((next) => alive && setView(next))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (/404|not found|no plan/i.test(message)) {
          forgetPlanForSession(sessionId);
          if (alive) setRecoveredPlanId(null);
          return;
        }
        const off = plansOffNote(message);
        if (alive && off) setPlansOff(off);
        else if (alive) notify(message, "error");
      });
    return () => {
      alive = false;
    };
  }, [planId]);

  const planState = view?.plan.state;
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (!planId || !planState || !shouldPollPlan(planState)) return;
    let alive = true;
    const timer = setInterval(() => {
      loadPlan(planId)
        .then((next) => alive && setView(next))
        .catch(() => {
          // Keep current view on transient poll error; next tick retries.
        });
    }, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [planId, planState]);

  if (!planId) return null;
  if (plansOff) return <p className="fa-small-note">{plansOff}</p>;
  if (!view) return null;

  const run = async (action: () => Promise<RoutedPlan>) => {
    setBusy(true);
    try {
      const plan = await action();
      setView({ plan });
      const fresh = await loadPlan(plan.id);
      setView(fresh);
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  };

  const progress = onOpenPanel ? planProgress(view.plan) : null;
  const line = progress && (
    <div className="fa-plan-line-short">
      <span>
        <strong>Plan</strong> · {progress}
      </span>
      <Button size="sm" variant="ghost" onClick={onOpenPanel!}>
        Open in side panel
      </Button>
      {/* Narrow windows have no side panel, so the steps can open here too. */}
      <Button size="sm" variant="ghost" onClick={() => setShown((was) => !was)}>
        {shown ? "Hide steps" : "Show steps"}
      </Button>
    </div>
  );
  if (line && !shown) return line;

  const card = (
    <PlanCard
      plan={view.plan}
      lastRun={view.lastRun}
      busy={busy}
      onApprove={() => void run(() => approvePlan(view.plan.id))}
      onReject={() => void run(() => rejectPlan(view.plan.id))}
      onRetry={() => void run(() => retryPlan(view.plan.id))}
      onRemove={(stepId) => void run(() => removePlanStep(view.plan.id, stepId))}
      onEdit={(stepId, change) => void run(() => editPlanStep(view.plan.id, stepId, change))}
    />
  );
  return (
    <>
      {line}
      {card}
    </>
  );
}
