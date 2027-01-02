// The owner's goals: add, edit, tick off, delete, and turn one into a job.
import { useEffect, useState } from "react";
import type { Goal } from "@faraday/protocol";
import { apiDelete, apiGet, apiPatch, apiPost } from "./api.ts";
import type { NotifyFn } from "./types.ts";
import { Button, Card, EmptyState } from "./ui.tsx";

export function GoalsCard({ notify, planJob }: { notify: NotifyFn; planJob: (objective: string) => void }) {
  const [goals, setGoals] = useState<Goal[] | null>(null);
  const [text, setText] = useState("");
  const [ideas, setIdeas] = useState<Array<{ id: string; title: string; why: string; facts: string[] }>>([]);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);

  const attempt = async (work: () => Promise<unknown>) => {
    try {
      await work();
      setGoals((await apiGet<{ goals: Goal[] }>("/goals")).goals);
      // A phone is refused, and the goals still work there.
      setIdeas(await apiGet<{ goals: typeof ideas }>("/suggestions/goal-ideas").then((body) => body.goals ?? [], () => []));
      return true;
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
      return false;
    }
  };
  useEffect(() => {
    void attempt(async () => undefined);
  }, []);

  const add = async () => {
    if (text.trim() && (await attempt(() => apiPost("/goals", { text })))) setText("");
  };
  const save = async () => {
    if (editing && (await attempt(() => apiPatch(`/goals/${editing.id}`, { text: editing.text })))) setEditing(null);
  };

  return (
    <Card title="Your goals" subtitle="Add, edit and tick them off here. No file to make.">
      <form className="fa-needs-row" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Add a goal, such as: launch the new website by spring" aria-label="New goal" /> {/* placeholder-ok */}
        <Button variant="primary" size="sm" type="submit" disabled={!text.trim()}>Add</Button>
      </form>
      {ideas.map((idea) => (
        <div className="fa-needs-row" key={idea.id}>
          <span><strong>Suggested: {idea.title}</strong><br /><span className="fa-small fa-muted">{idea.why} Based on: {idea.facts.join(" ")}</span></span>
          <Button variant="primary" size="sm" onClick={() => void attempt(() => apiPost("/suggestions/goal-ideas", { id: idea.id, add: true }))}>Add it</Button>
          <Button variant="ghost" size="sm" onClick={() => void attempt(() => apiPost("/suggestions/goal-ideas", { id: idea.id, add: false }))}>No</Button>
        </div>
      ))}
      {goals === null ? (
        <p className="fa-muted">Loading goals…</p>
      ) : goals.length === 0 ? (
        <EmptyState icon="book" title="No goals yet" text="Write one above." />
      ) : (
        <ul className="fa-goals">
          {goals.map((goal) => (
            <li key={goal.id}>
              <input type="checkbox" checked={goal.done} aria-label={`Done: ${goal.text}`} onChange={(e) => void attempt(() => apiPatch(`/goals/${goal.id}`, { done: e.target.checked }))} />
              {editing?.id === goal.id ? (
                <form className="fa-needs-row" onSubmit={(e) => { e.preventDefault(); void save(); }}>
                  <input value={editing.text} onChange={(e) => setEditing({ id: goal.id, text: e.target.value })} aria-label="Goal" autoFocus />
                  <Button variant="primary" size="sm" type="submit">Save</Button>
                  <Button variant="ghost" size="sm" onClick={() => setEditing(null)}>Cancel</Button>
                </form>
              ) : (
                <>
                  <span className={goal.done ? "fa-muted" : ""}>{goal.text}</span>
                  {!goal.done && <Button variant="subtle" size="sm" onClick={() => planJob(goal.text)}>Plan a job</Button>}
                  <Button variant="ghost" size="sm" onClick={() => setEditing({ id: goal.id, text: goal.text })}>Edit</Button>
                  <Button variant="ghost" size="sm" onClick={() => window.confirm(`Delete "${goal.text}"?`) && void attempt(() => apiDelete(`/goals/${goal.id}`))}>Delete</Button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
