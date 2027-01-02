import { Icon } from "./PhoneIcons.tsx";
import { PhoneScreen } from "./PhoneScreen.tsx";
import { ago } from "./phoneTime.ts";
import type { PhoneState } from "./phoneTypes.ts";

/** Each project with its chats, newest first, and a New chat button for it. */
export function PhoneProjects({ state, onOpenChat, onNewChat }: { state: PhoneState; onOpenChat: (id: string) => void; onNewChat: (projectId: string) => void }) {
  const now = Date.now() / 1000;
  const known = new Set(state.projects.flatMap((project) => [project.id, project.name]));
  const byNewest = [...state.chats].sort((a, b) => b.updatedAt - a.updatedAt);
  const groups = state.projects.map((project) => ({
    key: project.id,
    name: project.name,
    projectId: project.id as string | null,
    chats: byNewest.filter((chat) => chat.project === project.name || chat.project === project.id),
  }));
  const loose = byNewest.filter((chat) => !known.has(chat.project));
  if (loose.length > 0) groups.push({ key: "other", name: "Other chats", projectId: null, chats: loose });

  return (
    <PhoneScreen label="Projects">
      {groups.length === 0 && <p className="ph-empty">There are no projects yet.</p>}
      {groups.map((group) => (
        <section className="ph-block" key={group.key} aria-label={group.name}>
          <div className="ph-project-head">
            <h2 className="ph-project-name">{group.name}</h2>
            {group.projectId && (
              <button type="button" className="ph-small-btn" aria-label={`New chat in ${group.name}`} onClick={() => onNewChat(group.projectId as string)}>
                <Icon name="plus" size={17} />
                <span>New chat</span>
              </button>
            )}
          </div>
          {group.chats.length === 0 ? (
            <p className="ph-empty">No chats in this project yet.</p>
          ) : (
            <ul className="ph-panel">
              {group.chats.map((chat) => (
                <li key={chat.id}>
                  <button type="button" className="ph-chat-row" onClick={() => onOpenChat(chat.id)}>
                    <span className="ph-chat-row-title">{chat.title}</span>
                    <span className="ph-muted ph-nowrap">{ago(chat.updatedAt, now)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </PhoneScreen>
  );
}
