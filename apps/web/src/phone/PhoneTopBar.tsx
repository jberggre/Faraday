import { useEffect, useRef, useState } from "react";
import { Icon } from "./PhoneIcons.tsx";
import type { Layer, Screen } from "./phoneTypes.ts";
import { useDialog } from "./useDialog.ts";

interface Props {
  title: string;
  picture: string;
  wide: boolean;
  screen?: Screen;
  chatId?: string | null;
  layer?: Layer;
  /** Opens the model choice in the message box, or null when there is no chat to choose for. */
  onModel: (() => void) | null;
  onMenu: () => void;
  onPicture: () => void;
  onNewChat: () => void;
}

/** Menu button left, Faraday's picture in the middle with the screen or chat name under it, options button right. */
export function PhoneTopBar({ title, picture, wide, screen, chatId, layer, onModel, onMenu, onPicture, onNewChat }: Props) {
  const [more, setMore] = useState(false);
  const popover = useRef<HTMLDivElement>(null);
  useDialog(popover, more, () => setMore(false));
  useEffect(() => {
    setMore(false);
  }, [screen, chatId, layer]);
  const pick = (action: () => void) => {
    setMore(false);
    action();
  };

  return (
    <header className="ph-topbar">
      <button type="button" className={`ph-round${wide ? " is-hidden" : ""}`} aria-label="Open menu" onClick={onMenu}>
        <Icon name="menu" />
      </button>

      <div className="ph-topbar-center">
        <button type="button" className="ph-pic-btn" aria-label="Faraday's picture" onClick={onPicture}>
          <img className="ph-pic" src={picture} alt="" width={56} height={56} />
        </button>
        <p className="ph-pill">{title}</p>
      </div>

      <button type="button" className="ph-round" aria-label="More options" aria-expanded={more} aria-haspopup="menu" onClick={() => setMore((now) => !now)}>
        <Icon name="more" />
      </button>

      {more && (
        <>
          <button type="button" className="ph-popover-dismiss" aria-label="Close options" tabIndex={-1} onClick={() => setMore(false)} />
          <div ref={popover} className="ph-popover" role="menu" aria-label="Options" tabIndex={-1}>
            <button type="button" role="menuitem" className="ph-popover-item" onClick={() => pick(onNewChat)}>
              <Icon name="plus" />
              <span>New chat</span>
            </button>
            {onModel && (
              <button type="button" role="menuitem" className="ph-popover-item" onClick={() => pick(() => void window.requestAnimationFrame(onModel))}>
                <Icon name="down" />
                <span>Choose model</span>
              </button>
            )}
          </div>
        </>
      )}
    </header>
  );
}
