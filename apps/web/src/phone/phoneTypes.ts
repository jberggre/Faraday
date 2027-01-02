// The shapes the phone screens read from the computer. Times are in seconds.

export interface PhoneApprovalItem {
  id: string;
  summary: string;
  kind: string;
  tool: string;
  preview: { kind: string; body: string };
  reversible: boolean;
  risk: string;
  reason: string;
  canAllow: boolean;
  whyNot?: string;
  sendOrKeep?: boolean;
  chat: string;
  project: string;
}

export interface PhoneQuestionItem {
  id: string;
  question: string;
  options: string[];
  chat: string;
  project: string;
}

export interface PhoneRunItem {
  id: string;
  sessionId: string;
  /** Sent by the server, but never shown on the phone. */
  prompt: string;
  startedAt: number;
  step: string;
  /** A plain line from the server about what is happening, when it sends one. */
  detail?: string;
  chat: string;
  project: string;
}

export interface PhoneChatRow {
  id: string;
  title: string;
  project: string;
  updatedAt: number;
}

export interface SharedPicture {
  choice: "a" | "b" | "c" | "custom" | null;
  url?: string;
}

export interface PhoneState {
  picture?: SharedPicture;
  device: { id: string; name: string; notices: boolean };
  stopped: boolean;
  approvals: PhoneApprovalItem[];
  questions: PhoneQuestionItem[];
  running: PhoneRunItem[];
  chats: PhoneChatRow[];
  projects: Array<{ id: string; name: string }>;
}

export interface Suggestion {
  id: string;
  title: string;
  why: string;
  offer: string;
  status: "proposed" | "drafting" | "ready" | "failed";
  note: string;
}

export interface TodayData {
  brief: { generatedAt: number | string; lines: Array<{ label: string; text: string }> };
  suggestions: Suggestion[];
}

export type Screen = "today" | "chat" | "running" | "projects" | "settings";

/** Something laid over the screen: the menu, or one of the two bottom sheets. */
export type Layer = null | "drawer" | "newchat" | "picture";

/** Runs a request, reloads what the phone shows, and says whether the request worked. */
export type Act = (work: () => Promise<unknown>) => Promise<boolean>;
