// The sections of the phone, in the order of the bottom row and the menu. One more entry here adds a section to both.
import type { IconName } from "./PhoneIcons.tsx";
import type { Screen } from "./phoneTypes.ts";

export interface Section {
  id: Exclude<Screen, "settings">;
  label: string;
  icon: IconName;
}

export const SECTIONS: Section[] = [
  { id: "today", label: "Today", icon: "today" },
  { id: "chat", label: "Chat", icon: "chat" },
  { id: "running", label: "Running", icon: "running" },
  { id: "projects", label: "Projects", icon: "projects" },
];
