import { useState } from "react";
import { Icon } from "./PhoneIcons.tsx";
import { PhoneSheet } from "./PhoneSheet.tsx";

/** The bottom sheet that asks which project a new chat belongs in. */
export function PhoneNewChatSheet({ projects, onPick, onClose }: { projects: Array<{ id: string; name: string }>; onPick: (projectId: string) => Promise<unknown> | void; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const pick = (id: string) => {
    setBusy(true);
    void Promise.resolve(onPick(id)).finally(() => setBusy(false));
  };
  return (
    <PhoneSheet title="New chat" sub={projects.length ? "Which project?" : undefined} onClose={onClose}>
      {projects.length === 0 && <p className="ph-empty">There are no projects yet. Add one on your computer first.</p>}
      <div className="ph-sheet-list">
        {projects.map((project) => (
          <button type="button" key={project.id} className="ph-sheet-project" disabled={busy} aria-label={`New chat in ${project.name}`} onClick={() => pick(project.id)}>
            <span className="ph-sheet-icon">
              <Icon name="projects" size={18} />
            </span>
            <span className="ph-grow">{project.name}</span>
          </button>
        ))}
      </div>
      <button type="button" className="ph-sheet-cancel" aria-label="Cancel" onClick={onClose}>
        Cancel
      </button>
    </PhoneSheet>
  );
}
