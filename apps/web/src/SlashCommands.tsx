// What shows above the message box while a /command is being typed: the commands that fit, and for one that came with
// the project and is not allowed yet, its whole text and the button that allows it.

import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost } from "./api.ts";
import { Button } from "./ui.tsx";

interface Command {
  name: string;
  text: string;
  sha256: string;
  allowed: boolean;
}

const BUILT_IN: Array<[string, string]> = [
  ["plan", "plan this, change nothing"],
  ["ask", "answer only"],
  ["review", "look for problems, change nothing"],
  ["research", "read and report"],
  ["build", "do it"],
  ["model", "provider model: choose who answers"],
  ["new", "start a new chat"],
  ["stop", "stop the running job"],
  ["save", "name text: save text as a command of this project"],
];

/** `/save name the words` as its two parts, or null. */
export function parseSave(text: string): { name: string; text: string; replace?: boolean } | null {
  const match = /^\/save\s+(--replace\s+)?\/?([a-z0-9-]+)\s+([\s\S]+)$/i.exec(text.trim());
  return match ? { name: match[2]!.toLowerCase(), text: match[3]!, ...(match[1] ? { replace: true } : {}) } : null;
}

export const saveCommand = (workspaceId: string, name: string, text: string, replace?: boolean) => apiPost(`/workspaces/${workspaceId}/commands`, { name, text, replace });

export function SlashCommands({ text, workspaceId, onPick }: { text: string; workspaceId: string; onPick: (next: string) => void }) {
  const [commands, setCommands] = useState<Command[]>([]);
  const [error, setError] = useState("");
  const typed = /^\/([a-z0-9-]*)(\s|$)/i.exec(text);
  const open = typed !== null;

  const load = useCallback(async () => {
    try {
      setCommands((await apiGet<{ commands: Command[] }>(`/workspaces/${workspaceId}/commands`)).commands);
    } catch {
      setCommands([]);
    }
  }, [workspaceId]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  if (!typed || !workspaceId) return null;
  const name = typed[1]!.toLowerCase();
  const whole = typed[2] !== "";
  const waiting = commands.find((command) => command.name === name && !command.allowed);
  if (waiting) {
    const allow = async () => {
      setError("");
      try {
        await apiPost(`/workspaces/${workspaceId}/commands/allow`, { name, sha256: waiting.sha256 });
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
      await load();
    };
    return (
      <div className="fa-note fa-note-warn">
        <div>
          <p>/{name} came with this project. Read what it asks before you allow it. It cannot change what Faraday may do without your yes.</p>
          <pre className="fa-preview">{waiting.text}</pre>
          <Button variant="subtle" size="sm" onClick={() => void allow()}>Allow this command</Button>
          {error && <p className="fa-small-note">{error}</p>}
        </div>
      </div>
    );
  }
  if (whole && name !== "help") return null;
  const all: Array<[string, string]> = [...BUILT_IN, ...commands.map((command): [string, string] => [command.name, command.text.split("\n")[0]!.slice(0, 80)])];
  const fits = name === "help" ? all : all.filter(([item]) => item.startsWith(name));
  return (
    <div className="fa-note fa-note-quiet">
      <div>
        {fits.length === 0 ? <p>No command starts with /{name}.</p> : fits.map(([item, hint]) => (
          <p key={item} style={{ margin: "6px 0" }}>
            <Button variant="subtle" size="sm" onClick={() => onPick(`/${item} `)}>/{item}</Button> <span className="fa-muted fa-small">{hint}</span>
          </p>
        ))}
      </div>
    </div>
  );
}
