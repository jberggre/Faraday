import type { CSSProperties } from "react";
import { Icon } from "./PhoneIcons.tsx";
import { SECTIONS } from "./phoneSections.ts";
import type { Screen } from "./phoneTypes.ts";

/** The bottom row, built from SECTIONS. The Running icon carries a badge while something waits for the owner. */
export function PhoneBottomRow({ screen, waiting, onGo }: { screen: Screen; waiting: number; onGo: (screen: Screen) => void }) {
  return (
    <nav className="ph-bottom" aria-label="Sections" style={{ "--ph-cols": SECTIONS.length } as CSSProperties}>
      {SECTIONS.map((section) => {
        const badge = section.id === "running" ? waiting : 0;
        return (
          <button
            type="button"
            key={section.id}
            className={`ph-tab${screen === section.id ? " is-active" : ""}`}
            aria-current={screen === section.id ? "page" : undefined}
            aria-label={badge ? `${section.label}, ${badge} waiting for you` : section.label}
            onClick={() => onGo(section.id)}
          >
            <span className="ph-tab-pill">
              <Icon name={section.icon} />
              {badge > 0 && <span className="ph-badge is-corner">{badge}</span>}
            </span>
            <span>{section.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
