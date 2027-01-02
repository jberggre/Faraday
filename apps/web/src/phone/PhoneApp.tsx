// Faraday on a paired phone: a chat to come home to, what is waiting and running, and the projects. A device key reaches
// only the /phone/ routes. Settings, permissions and projects stay on the computer.
import { useEffect, useRef, useState } from "react";
import { apiPost, apiPut } from "../api.ts";
import { PhoneBottomRow } from "./PhoneBottomRow.tsx";
import { PhoneChat } from "./PhoneChat.tsx";
import { PhoneDrawer } from "./PhoneDrawer.tsx";
import { PhoneNewChatSheet } from "./PhoneNewChatSheet.tsx";
import { PhoneNoChat } from "./PhoneNoChat.tsx";
import { PhonePictureSheet } from "./PhonePictureSheet.tsx";
import { PhoneProjects } from "./PhoneProjects.tsx";
import { PhoneRunning } from "./PhoneRunning.tsx";
import { PhoneSettings } from "./PhoneSettings.tsx";
import { PhoneToday } from "./PhoneToday.tsx";
import { PhoneTopBar } from "./PhoneTopBar.tsx";
import { pictureSrc } from "./phonePicture.ts";
import type { Layer, Screen } from "./phoneTypes.ts";
import { useBackStack } from "./useBackStack.ts";
import { usePhoneState } from "./usePhoneState.ts";
import { usePhoneToday } from "./usePhoneToday.ts";
import { useVisualViewport, useWide } from "./useViewport.ts";
import "./phone.css";
import "./phone-shell.css";
import "./phone-screens.css";
import "./phone-chat.css";

export type { PhoneState } from "./phoneTypes.ts";

export function PhoneApp() {
  const { state, problem, setProblem, live, tick, act } = usePhoneState();
  const [screen, setScreen] = useState<Screen>("chat");
  const [layer, setLayer] = useState<Layer>(null);
  const [chatId, setChatId] = useState<string | null>(null);
  const pinned = useRef(false);
  const settingsFrom = useRef<Screen>("chat");
  const stage = useRef<HTMLDivElement>(null);
  const drafts = useRef(new Map<string, string>());
  const wide = useWide();
  const view = useVisualViewport();
  const [today, reloadToday] = usePhoneToday(tick, screen === "today");

  // Home is the chat updated most recently. It is chosen once: a later poll must not switch chats while the owner types.
  useEffect(() => {
    if (!state || pinned.current) return;
    const latest = [...state.chats].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (!latest) return;
    pinned.current = true;
    setChatId(latest.id);
  }, [state]);

  // The menu is a column, not a layer, once the screen is wide.
  useEffect(() => {
    if (wide && layer === "drawer") setLayer(null);
  }, [wide, layer]);

  useBackStack((screen === "settings" ? 1 : 0) + (layer ? 1 : 0), () => {
    if (layer) setLayer(null);
    else if (screen === "settings") {
      setProblem("");
      setScreen(settingsFrom.current);
    }
  });

  const shellClass = `ph-app${wide ? " is-wide" : ""}${view.keyboard ? " is-keyboard" : ""}`;
  if (!state) {
    return (
      <div className={shellClass} style={view.style}>
        <p className="ph-loading">{problem || "Reaching your computer…"}</p>
      </div>
    );
  }

  const waiting = state.approvals.length + state.questions.length;
  const go = (next: Screen) => {
    setProblem("");
    setScreen(next);
    setLayer(null);
  };
  const openChat = (id: string) => {
    pinned.current = true;
    setChatId(id);
    go("chat");
  };
  const openSettings = () => {
    if (screen !== "settings") settingsFrom.current = screen;
    go("settings");
  };
  const startChat = async (projectId: string) => {
    const worked = await act(async () => openChat((await apiPost<{ id: string }>("/phone/chats", { workspaceId: projectId })).id));
    // A failed start shows its error on the page, so the sheet must not stay in front of it.
    if (!worked) setLayer(null);
  };
  const suggest = (id: string, answer: "later" | "discard") => {
    void act(() => apiPost(`/phone/suggestions/${id}/${answer}`)).then(reloadToday);
  };
  const saveDraft = (id: string) => (text: string) => void drafts.current.set(id, text);
  const chooseModel = () => {
    const select = stage.current?.querySelector<HTMLSelectElement>(".ph-model select");
    if (!select) return;
    select.focus();
    try {
      select.showPicker();
    } catch {
      // Not every browser lets a script open the list: the focused menu is the fallback.
    }
  };

  const chatTitle = state.chats.find((chat) => chat.id === chatId)?.title ?? (chatId ? "Chat" : "Faraday");
  const titles: Record<Screen, string> = { today: "Today", chat: chatTitle, running: "Running", projects: "Projects", settings: "Settings" };

  return (
    <div className={shellClass} style={view.style}>
      <PhoneDrawer
        open={layer === "drawer"}
        wide={wide}
        screen={screen}
        waiting={waiting}
        picture={pictureSrc(state.picture)}
        chats={state.chats}
        chatId={chatId}
        onClose={() => setLayer(null)}
        onGo={go}
        onOpenChat={openChat}
        onSettings={openSettings}
        onNewChat={() => setLayer("newchat")}
      />

      <div className="ph-stage" ref={stage}>
        <PhoneTopBar
          title={titles[screen]}
          picture={pictureSrc(state.picture)}
          wide={wide}
          screen={screen}
          chatId={chatId}
          layer={layer}
          onModel={screen === "chat" && chatId ? chooseModel : null}
          onMenu={() => setLayer("drawer")}
          onPicture={() => setLayer("picture")}
          onNewChat={() => setLayer("newchat")}
        />

        {(!live || state.stopped || problem) && (
          <div className="ph-banners">
            {!live && (
              <p className="ph-note is-bad" role="alert">
                Your computer is not answering.
              </p>
            )}
            {state.stopped && <p className="ph-note is-bad">Stopped. Start it again on your computer.</p>}
            {problem && (
              <p className="ph-note is-bad" role="alert">
                {problem}
              </p>
            )}
          </div>
        )}

        {screen === "today" && <PhoneToday state={state} today={today} onGo={go} onOpenChat={openChat} onSuggestion={suggest} />}
        {screen === "chat" &&
          (chatId ? (
            <PhoneChat key={chatId} id={chatId} tick={tick} waiting={waiting} draft={drafts.current.get(chatId) ?? ""} onDraft={saveDraft(chatId)} onWaiting={() => go("running")} onNewChat={() => setLayer("newchat")} />
          ) : (
            <PhoneNoChat onNewChat={() => setLayer("newchat")} />
          ))}
        {screen === "running" && <PhoneRunning state={state} act={act} onOpenChat={openChat} />}
        {screen === "projects" && <PhoneProjects state={state} onOpenChat={openChat} onNewChat={(projectId) => void startChat(projectId)} />}
        {screen === "settings" && <PhoneSettings state={state} act={act} onProblem={setProblem} />}

        <PhoneBottomRow screen={screen} waiting={waiting} onGo={go} />
      </div>

      {layer === "newchat" && <PhoneNewChatSheet projects={state.projects} onPick={startChat} onClose={() => setLayer(null)} />}
      {layer === "picture" && (
        <PhonePictureSheet
          value={state.picture}
          onSave={async (value) => {
            await apiPut("/phone/picture", value);
            await act(async () => {});
          }}
          onClose={() => setLayer(null)}
        />
      )}
    </div>
  );
}
