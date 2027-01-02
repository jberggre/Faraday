import { PhoneScreen } from "./PhoneScreen.tsx";

/** Home with no chat yet. */
export function PhoneNoChat({ onNewChat }: { onNewChat: () => void }) {
  return (
    <PhoneScreen label="Chat">
      <div className="ph-none">
        <strong>No chats yet</strong>
        <p className="ph-muted">Start one and it will be here, ready on your computer.</p>
        <button type="button" className="ph-pill-btn is-primary" onClick={onNewChat}>
          New chat
        </button>
      </div>
    </PhoneScreen>
  );
}
