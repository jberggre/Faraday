import { useEffect, useState } from "react";
import { apiGet, apiPost } from "../api.ts";
import { SECRET_FIELD } from "../secretField.ts";
import type { NotifyFn } from "../types.ts";
import { Badge, Button, Card } from "../ui.tsx";

interface MailState {
  mail: { address: string; host: string } | null;
  calendars: number;
  drafts: number;
  chats: number;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

export function MailCard({ notify, onChanged }: { notify: NotifyFn; onChanged: () => void }) {
  const [state, setState] = useState<MailState | null>(null);
  const [form, setForm] = useState({ address: "", password: "", server: "", calendar: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [sure, setSure] = useState(false);

  const load = () => apiGet<MailState>("/mail").then(setState, (err) => setError(message(err)));
  useEffect(() => {
    void load();
  }, []);

  const send = async (path: string, body: object, done: string) => {
    setBusy(true);
    setError("");
    try {
      setState(await apiPost<MailState>(path, body));
      setForm({ address: "", password: "", server: "", calendar: "" });
      notify(done, "ok");
      onChanged();
    } catch (err) {
      setError(message(err));
      void load();
    } finally {
      setBusy(false);
      setSure(false);
    }
  };

  const field = (key: keyof typeof form, label: string, type: string, hint: string) => ( // placeholder-ok
    <label className="fa-field">
      <span>{label}</span>
      <input {...(type === "password" ? SECRET_FIELD : { type, autoComplete: "off", spellCheck: false, "data-1p-ignore": true, "data-lpignore": "true" })} value={form[key]} placeholder={hint} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />{/* placeholder-ok: an input hint */}
    </label>
  );

  const connected = state !== null && (state.mail !== null || state.calendars > 0);
  const known = !/@(?!(gmail|googlemail|icloud|me|mac|yahoo|aol|fastmail)\.)[^@]+\.[a-z]{2,}$/i.test(form.address.trim());

  return (
    <Card title="Mail and calendar" subtitle="Ask what is on tomorrow, or what needs a reply.">
      <div className="fa-stack-sm">
        <p className="fa-muted fa-small">
          Faraday can only read. It never sends, deletes or marks mail as read, and it cannot change your calendar. Replies it writes wait in the outbox for you to send. Only models on this computer see any of it. Your sign-in is kept in this computer's keyring.
        </p>

        {connected && (
          <>
            {state.mail && <div><Badge tone="ok">Mail</Badge> {state.mail.address}</div>}
            {state.calendars > 0 && <div><Badge tone="ok">Calendar</Badge> {count(state.calendars, "calendar")}</div>}
            <p className="fa-small-note">
              Disconnecting erases the saved sign-in, {count(state.drafts, "reply draft")} and {count(state.chats, "chat")} that read your mail or calendar. It cannot be undone. Also delete the app password at your mail provider.
            </p>
            <div className="fa-form-actions">
              <Button variant="danger" size="sm" disabled={busy} onClick={() => (sure ? void send("/mail/disconnect", {}, "Disconnected and erased.") : setSure(true))}>
                {sure ? "Click again to erase" : "Disconnect and erase"}
              </Button>
            </div>
          </>
        )}

        <details open={state !== null && !connected}>
          <summary>{connected ? "Change or add" : "Connect"}</summary>
          <div className="fa-stack-sm">
            {field("address", "Mail address", "email", "you@example.com")}
            {field("password", "App password (not your normal password)", "password", "")}
            <p className="fa-small-note">
              Gmail: turn on 2-Step Verification, then make one at <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">myaccount.google.com/apppasswords</a>. iCloud: <a href="https://account.apple.com" target="_blank" rel="noreferrer">account.apple.com</a>, App-Specific Passwords. Outlook.com and Hotmail mail cannot be connected yet.
            </p>
            {(!known || form.server) && field("server", "Mail server (IMAP)", "text", "imap.example.com")}
            {field("calendar", "Calendar address (optional)", "password", "https://calendar.google.com/calendar/ical/.../basic.ics")}
            <p className="fa-small-note">
              Google Calendar: Settings, click your calendar's name, Integrate calendar, copy "Secret address in iCal format". Anyone who has that link can read the calendar, so treat it like a password.
            </p>
            <div className="fa-form-actions">
              <Button variant="primary" size="sm" disabled={busy || !(form.calendar.trim() || (form.address.trim() && form.password))} onClick={() => void send("/mail/connect", form, "Connected.")}>
                {busy ? "Checking..." : "Connect"}
              </Button>
            </div>
          </div>
        </details>
        {error && <p className="fa-form-error" role="alert">{error}</p>}
      </div>
    </Card>
  );
}
