// One project's settings, opened from its row in Work (right-click, or the gear).
import { useState } from "react";
import type { Workspace } from "@faraday/protocol";
import { apiPatch } from "./api.ts";
import type { NotifyFn } from "./types.ts";
import { Button, Modal } from "./ui.tsx";

export function ProjectSettings({ project, onClose, onChanged, onRemove, notify }: { project: Workspace; onClose: () => void; onChanged: () => Promise<void>; onRemove: () => void; notify: NotifyFn }) {
  const [name, setName] = useState(project.name);
  const save = async (patch: object) => {
    try {
      await apiPatch(`/workspaces/${project.id}`, patch);
      await onChanged();
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    }
  };
  return (
    <Modal title="Project settings" onClose={onClose}>
      <div className="fa-stack-sm">
        <label className="fa-field">
          <span>Name</span>
          <input value={name} onChange={(event) => setName(event.target.value)} onBlur={() => name.trim() && name.trim() !== project.name && void save({ name: name.trim() })} />
        </label>
        <p className="fa-small-note">{project.path}</p>
        <label className="fa-field">
          <span>Hands-off</span>
          <select value={project.handsOff === undefined ? "follow" : project.handsOff ? "on" : "off"} onChange={(event) => void save({ handsOff: event.target.value === "follow" ? null : event.target.value === "on" })}>
            <option value="follow">Follow the main switch (on the Connect page)</option>
            <option value="on">On for this project</option>
            <option value="off">Off for this project</option>
          </select>
        </label>
        <p className="fa-small-note">Hands-off lets Faraday edit files and run commands and tests here without asking. Commands can change or delete project files, and Faraday cannot undo that.</p>
        <label className="fa-check-line">
          <input type="checkbox" checked={project.private} onChange={(event) => void save({ private: event.target.checked })} /> Private project: its work stays on this computer
        </label>
        <div className="fa-form-actions">
          <Button variant="primary" size="sm" onClick={onClose}>
            Done
          </Button>
          <Button variant="ghost" size="sm" onClick={onRemove}>
            Remove from this list
          </Button>
        </div>
      </div>
    </Modal>
  );
}
