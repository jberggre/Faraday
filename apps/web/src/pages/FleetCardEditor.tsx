// The panel that edits one Fleet card: which models it uses, in what order, and what happens when none can.
import { useEffect, useRef, useState } from "react";
import type { AgentRole, FleetCardView, FleetSuggestion, FleetView, RoleTarget } from "@faraday/protocol";
import { apiPut } from "../api.ts";
import { COST_WORDS, LEVELS, cascadeRows, draftChanged, moveLine, paceWords, targetKey, withLines, type CardDraft } from "../fleetCardModel.ts";
import { Badge, Button, Icon } from "../ui.tsx";

/** Saving a list does not yet change which model does the work. Remove once work moves along the list by itself. */
const MAX_LINES = 8;

const longDate = (day: string): string => new Date(`${day}T12:00:00`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });

export function FleetCardEditor({ agent, card, view, above, onClose, onSaved }: {
  agent: AgentRole;
  card: FleetCardView;
  view: FleetView;
  /** Who this position passes problems to. */
  above: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const start: CardDraft = { lines: card.lines, localTries: card.localTries, whenUsedUp: card.whenUsedUp, follows: !card.edited };
  const [draft, setDraft] = useState(start);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [dragging, setDragging] = useState<number | null>(null);
  const [said, setSaid] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  /** The control to hold the keyboard after the rows change. */
  const focusNext = useRef("");

  // A modal dialog keeps the keyboard inside it, and hands it back to the card when it closes.
  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement as HTMLElement | null;
    element?.showModal();
    return () => {
      element?.close();
      opener?.focus();
    };
  }, []);
  useEffect(() => {
    if (!focusNext.current) return;
    dialog.current?.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focusNext.current)}"]`)?.focus();
    focusNext.current = "";
  });

  const rows = cascadeRows({ cascade: draft.lines }, view.resources, view.mainModel, view.paid);
  const setLines = (lines: RoleTarget[]): void => { setError(""); setDraft((now) => withLines(now, lines, card.starter, now.follows)); };
  const has = new Set(draft.lines.map(targetKey));
  const full = draft.lines.length >= MAX_LINES;
  const from = card.addable.find((entry) => entry.provider === provider);
  const models = from?.models.filter((entry) => !has.has(targetKey({ provider, model: entry.id, level: 1 }))) ?? [];
  const chosen = models.some((entry) => entry.id === model) ? model : models[0]?.id ?? "";

  const add = (target: RoleTarget): void => {
    setLines([...draft.lines, { provider: target.provider, model: target.model, level: target.level }]);
    setSaid(`Added to the end of the list, place ${draft.lines.length + 1}.`);
  };
  const move = (index: number, to: number, control: "up" | "down"): void => {
    if (to < 0 || to >= draft.lines.length) return;
    focusNext.current = `${control} ${targetKey(draft.lines[index]!)}`;
    setSaid(`Moved ${rows[index]!.label} to place ${to + 1} of ${rows.length}.`);
    setLines(moveLine(draft.lines, index, to));
  };
  const remove = (index: number): void => {
    const next = draft.lines.filter((_, i) => i !== index);
    const neighbour = next[Math.min(index, next.length - 1)];
    focusNext.current = neighbour ? `remove ${targetKey(neighbour)}` : "provider";
    setSaid(`Removed ${rows[index]!.label}.`);
    setLines(next);
  };
  const close = (): void => {
    if (!draftChanged(draft, start)) return onClose();
    focusNext.current = "keep";
    setLeaving(true);
  };
  const save = async (): Promise<void> => {
    setSaving(true);
    setError("");
    try {
      await apiPut(`/fleet/${agent.id}`, { cascade: draft.follows ? null : draft.lines, localTries: draft.localTries, whenUsedUp: draft.whenUsedUp });
      onSaved();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setSaving(false);
    }
  };

  const ready = card.suggestions.filter((entry) => !entry.why && !has.has(targetKey(entry)));
  const later = card.suggestions.filter((entry) => entry.why);
  const suggestion = (entry: FleetSuggestion) => (
    <li className="fa-fleet-suggestion" key={`${targetKey(entry)} ${entry.note}`}>
      <div>
        <span>{entry.note}</span>
        <div className="fa-chip-row">
          <Badge>{COST_WORDS[entry.cost]}</Badge>
          {entry.why && <span className="fa-muted fa-small">{entry.why}</span>}
        </div>
      </div>
      {!entry.why && (
        <Button size="sm" variant="subtle" disabled={full} onClick={() => add(entry)}>
          <Icon name="plus" size={14} />Add<span className="fa-sr">{` ${entry.note}`}</span>
        </Button>
      )}
    </li>
  );

  return (
    <dialog
      ref={dialog}
      className="fa-fleet-panel"
      aria-labelledby="fa-fleet-title"
      onCancel={(event) => { event.preventDefault(); close(); }}
      onClick={(event) => event.target === event.currentTarget && close()}
    >
      <div className="fa-fleet-sheet">
        <header className="fa-fleet-head">
          <div>
            <h2 id="fa-fleet-title">{agent.name}</h2>
            <p className="fa-muted fa-small">{agent.mandate}</p>
          </div>
          <button type="button" className="fa-icon-button" onClick={close} aria-label="Close"><Icon name="x" /></button>
        </header>

        <div className="fa-fleet-body">
          <section>
            <h3>Models to use, in order</h3>
            <p className="fa-muted fa-small">The first one that can take a job gets it. A hard job starts with the ones marked Best. A model online is used without asking only if you have allowed its provider.</p>
            {draft.follows && <p className="fa-muted fa-small">This is the starting list. It changes by itself when you connect something new.</p>}
            <ol className="fa-fleet-rows">
              {rows.map((row, index) => {
                const key = targetKey(row.target);
                const pace = card.paces[key];
                return (
                  <li
                    key={key}
                    className={`fa-fleet-row${row.usable ? "" : " is-off"}${dragging === index ? " is-dragging" : ""}`}
                    draggable
                    onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", key); setDragging(index); }}
                    onDragOver={(event) => dragging !== null && event.preventDefault()}
                    onDrop={(event) => { event.preventDefault(); if (dragging !== null) setLines(moveLine(draft.lines, dragging, index)); setDragging(null); }}
                    onDragEnd={() => setDragging(null)}
                  >
                    <span className="fa-fleet-place" aria-hidden="true">{index + 1}</span>
                    <div className="fa-fleet-what">
                      <strong>{row.label}</strong>
                      <div className="fa-chip-row">
                        <Badge tone={row.where === "here" ? "ok" : "info"}>{row.where === "here" ? "On this computer" : "Online"}</Badge>
                        {row.note && <span className={`fa-small ${row.usable ? "fa-muted" : "fa-fleet-warn"}`}>{row.note}</span>}
                        {row.usable && pace && <span className="fa-small fa-muted">{paceWords(pace)}</span>}
                      </div>
                    </div>
                    <div className="fa-fleet-controls">
                      <select
                        aria-label={`Use ${row.label} for`}
                        value={row.target.level}
                        onChange={(event) => setLines(draft.lines.map((line, i) => (i === index ? { ...line, level: Number(event.target.value) as 1 | 2 | 3 } : line)))}
                      >
                        {LEVELS.map((entry) => <option key={entry.level} value={entry.level}>{entry.label}</option>)}
                      </select>
                      <button type="button" className="fa-button fa-button-subtle fa-button-sm" data-focus={`up ${key}`} aria-disabled={index === 0} aria-label={`Move ${row.label} up`} onClick={() => move(index, index - 1, "up")}>Up</button>
                      <button type="button" className="fa-button fa-button-subtle fa-button-sm" data-focus={`down ${key}`} aria-disabled={index === rows.length - 1} aria-label={`Move ${row.label} down`} onClick={() => move(index, index + 1, "down")}>Down</button>
                      <button type="button" className="fa-button fa-button-ghost fa-button-sm" data-focus={`remove ${key}`} aria-label={`Remove ${row.label}`} onClick={() => remove(index)}>Remove</button>
                    </div>
                  </li>
                );
              })}
            </ol>
            {rows.length === 0 && <p className="fa-note">No models on this card. Add one below, or connect something on the Connect page.</p>}
            <p className="fa-sr" role="status">{said}</p>
          </section>

          <section>
            <h3>Add a provider and model</h3>
            {full ? (
              <p className="fa-muted fa-small">A card holds up to {MAX_LINES}. Remove one to add another.</p>
            ) : (
              <div className="fa-fleet-add">
                <label className="fa-field">
                  <span>Provider</span>
                  <select data-focus="provider" value={provider} onChange={(event) => { setProvider(event.target.value); setModel(""); }}>
                    <option value="">Choose…</option>
                    {card.addable.map((entry) => <option key={entry.provider} value={entry.provider}>{entry.label}</option>)}
                  </select>
                </label>
                <label className="fa-field">
                  <span>Model</span>
                  <select value={chosen} disabled={models.length === 0} onChange={(event) => setModel(event.target.value)}>
                    {models.length === 0 && <option value="">{provider ? "All are on the list" : "Choose a provider first"}</option>}
                    {models.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
                  </select>
                </label>
                <Button variant="subtle" disabled={!chosen} onClick={() => add({ provider, model: chosen, level: provider === "ollama" ? 1 : 2 })}>Add to list</Button>
              </div>
            )}
          </section>

          <section className="fa-fleet-settings">
            <label className="fa-field">
              <span>Tries a model on this computer gets before the next one</span>
              <select value={draft.localTries} onChange={(event) => setDraft({ ...draft, localTries: Number(event.target.value) as 1 | 2 | 3 })}>
                {[1, 2, 3].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            {agent.escalation === "owner" ? (
              <p className="fa-small">When every model on the list has failed, Faraday asks you.</p>
            ) : (
              <label className="fa-field">
                <span>When every model on the list has failed</span>
                <select value={draft.whenUsedUp} onChange={(event) => setDraft({ ...draft, whenUsedUp: event.target.value as "pass-up" | "ask" })}>
                  <option value="pass-up">Pass it up to the {above}</option>
                  <option value="ask">Ask me</option>
                </select>
              </label>
            )}
            <p className="fa-muted fa-small">A usage limit is not a failure: Faraday waits for it to reset.</p>
          </section>

          {(ready.length > 0 || later.length > 0) && (
            <section>
              {ready.length > 0 && <><h3>Suggested</h3><ul className="fa-fleet-suggestions">{ready.map(suggestion)}</ul></>}
              {later.length > 0 && <><h3>Suggested, not available yet</h3><ul className="fa-fleet-suggestions">{later.map(suggestion)}</ul></>}
              <p className="fa-muted fa-small">Suggestions last checked {longDate(view.suggestedAsOf)}. They are a judgement, not a test on your computer.</p>
            </section>
          )}
        </div>

        <footer className="fa-fleet-foot">
          {error && <p className="fa-form-error" role="alert">{error}</p>}
          {leaving ? (
            <div className="fa-fleet-actions" role="alert" key="leaving">
              <span className="fa-small">Your changes are not saved.</span>
              <Button variant="danger" onClick={onClose}>Throw them away</Button>
              <button type="button" className="fa-button fa-button-subtle fa-button-md" data-focus="keep" onClick={() => { focusNext.current = "cancel"; setLeaving(false); }}>Keep editing</button>
            </div>
          ) : (
            <div className="fa-fleet-actions" key="editing">
              <Button variant="ghost" onClick={() => { setError(""); setDraft({ ...draft, lines: card.starter, follows: true }); setSaid("Back to the starting list. Press Save to keep it."); }}>
                Back to the starting list
              </Button>
              <span className="fa-fleet-spacer" />
              <button type="button" className="fa-button fa-button-subtle fa-button-md" data-focus="cancel" onClick={onClose}>Cancel</button>
              <Button variant="primary" disabled={saving || !draftChanged(draft, start)} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</Button>
            </div>
          )}
        </footer>
      </div>
    </dialog>
  );
}
