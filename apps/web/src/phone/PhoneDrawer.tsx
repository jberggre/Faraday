import { useRef, useState } from "react";
import { Icon } from "./PhoneIcons.tsx";
import { SECTIONS } from "./phoneSections.ts";
import type { PhoneChatRow, Screen } from "./phoneTypes.ts";
import { useDialog } from "./useDialog.ts";

interface Props {
  open: boolean;
  wide: boolean;
  screen: Screen;
  waiting: number;
  picture: string;
  chats: PhoneChatRow[];
  chatId: string | null;
  onClose: () => void;
  onGo: (screen: Screen) => void;
  onOpenChat: (id: string) => void;
  onSettings: () => void;
  onNewChat: () => void;
}

/** The slide-out menu. From 600px wide it stays on the left as a column instead, and is no longer a dialog. */
export function PhoneDrawer({ open, wide, screen, waiting, picture, chats, chatId, onClose, onGo, onOpenChat, onSettings, onNewChat }: Props) {
  const box = useRef<HTMLElement>(null);
  const [search, setSearch] = useState("");
  useDialog(box, open && !wide, onClose);
  const words = search.trim().toLowerCase();
  const shown = [...chats].sort((a, b) => b.updatedAt - a.updatedAt).filter((chat) => !words || chat.title.toLowerCase().includes(words));

  return (
    <>
      {!wide && <div className={`ph-scrim${open ? " is-open" : ""}`} onClick={onClose} aria-hidden="true" />}
      <aside
        ref={box}
        className={`ph-drawer${open ? " is-open" : ""}`}
        aria-label="Faraday menu"
        role={wide ? undefined : "dialog"}
        aria-modal={!wide && open ? true : undefined}
        tabIndex={-1}
      >
        <div className="ph-drawer-head">
          <img className="ph-pic" src={picture} alt="" width={40} height={40} />
          <span className="ph-drawer-title">Faraday</span>
        </div>

        <nav className="ph-drawer-sections" aria-label="Sections">
          {SECTIONS.map((section) => (
            <button
              type="button"
              key={section.id}
              className={`ph-nav-btn${screen === section.id ? " is-active" : ""}`}
              aria-current={screen === section.id ? "page" : undefined}
              onClick={() => onGo(section.id)}
            >
              <Icon name={section.icon} />
              <span className="ph-grow">{section.label}</span>
              {section.id === "running" && waiting > 0 && (
                <span className="ph-badge" aria-label={`${waiting} waiting for you`}>
                  {waiting}
                </span>
              )}
            </button>
          ))}
        </nav>

        <h2 className="ph-drawer-recents">Recent chats</h2>
        <ul className="ph-drawer-chats">
          {shown.map((chat) => (
            <li key={chat.id}>
              <button type="button" className={`ph-chat-btn${screen === "chat" && chat.id === chatId ? " is-active" : ""}`} onClick={() => onOpenChat(chat.id)}>
                <span className="ph-ellipsis">{chat.title}</span>
              </button>
            </li>
          ))}
          {shown.length === 0 && <li className="ph-muted ph-pad">{words ? "No matching chats." : "No chats yet."}</li>}
        </ul>

        <div className="ph-drawer-foot">
          <button type="button" className={`ph-round${screen === "settings" ? " is-active" : ""}`} aria-label="Settings" aria-current={screen === "settings" ? "page" : undefined} onClick={onSettings}>
            <Icon name="settings" />
          </button>
          <label className="ph-search">
            <Icon name="search" size={17} />
            <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search" aria-label="Search chats" autoComplete="off" /> {/* placeholder-ok: a real hint in an input box */}
          </label>
          <button type="button" className="ph-round is-ember" aria-label="New chat" onClick={onNewChat}>
            <Icon name="plus" />
          </button>
        </div>
      </aside>
    </>
  );
}
