// The box on Copilot's row for a GitHub token. The saved value never comes back to the page.
import { useEffect, useState } from "react";
import { apiDelete, apiGet, apiPut } from "../api.ts";
import { SECRET_FIELD } from "../secretField.ts";
import type { NotifyFn } from "../types.ts";
import { Button } from "../ui.tsx";

const PATH = "/helpers/copilot/token";
type Saved = { saved: boolean };

export function CopilotToken({ onChanged, notify }: { onChanged: () => Promise<void>; notify: NotifyFn }) {
  const [saved, setSaved] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // Refused from a phone, which then just sees the empty box refused on Save.
    apiGet<Saved>(PATH).then((got) => setSaved(got.saved)).catch(() => {});
  }, []);

  const change = async (send: () => Promise<Saved>) => {
    setBusy(true);
    try {
      setSaved((await send()).saved);
      setValue("");
      await onChanged();
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="fa-provider-token fa-small"
      onSubmit={(event) => {
        event.preventDefault();
        if (value) void change(() => apiPut<Saved>(PATH, { token: value }));
      }}
    >
      <label>
        GitHub token for Copilot <input {...SECRET_FIELD} placeholder="github_pat_…" value={value} onChange={(event) => setValue(event.target.value)} /> {/* placeholder-ok: the shape of the token */}
      </label>
      <Button type="submit" size="sm" variant="subtle" disabled={busy || !value}>{saved ? "Replace" : "Save"}</Button>
      {saved && (
        <>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void change(() => apiDelete<Saved>(PATH))}>Remove</Button>
          <span role="status">Token saved</span>
        </>
      )}
      <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">Create a token on GitHub</a>
    </form>
  );
}
