// Who on the team gets a job, and how much of the team a job needs. Pure: nothing here reads or writes.
import type { AgentRole, StepKind } from "@faraday/protocol";
import { defaultAgents } from "../config.ts";

const ROLE_BY_KIND: Record<StepKind | "fix" | "split", string> = {
  research: "architect",
  plan: "architect",
  split: "architect",
  build: "builder",
  fix: "builder",
  art: "builder",
  gui: "builder",
  review: "reviewer",
  vision: "vision",
  chat: "front-desk",
  email: "front-desk",
  web: "front-desk",
};

/** The card that does this kind of work. A card the owner removed is read from the built-in team. */
export function roleForKind(kind: StepKind | "fix" | "split", agents: AgentRole[]): AgentRole {
  const id = ROLE_BY_KIND[kind];
  return agents.find((agent) => agent.id === id) ?? defaultAgents().find((agent) => agent.id === id)!;
}

/** Sign-in, payment, permission, deletion and database changes. */
const SENSITIVE_PATH = /(^|[\/_. -])(auth\w*|log ?in|sign ?in|session|oauth|password|credential|token|payment|billing|checkout|invoice|permission|polic(y|ie)|acl|role|delete|destroy|purge|migration|schema)s?($|[\/_. -])|\.sql$/i;
const SENSITIVE_TASK = /\b(sign(s|ing|ed)?[- ]?in|log(s|ging|ged)?[- ]?in|passwords?|authenticat\w*|authori[sz]\w*|payments?|billing|checkout|permissions?|delet(e|es|ed|ing|ion)|eras(e|es|ed|ing)|databases?|migrat\w*|schema)\b/i;

export function isSensitive(path: string, task: string): boolean {
  // "userAuth.ts" is about auth as much as "user-auth.ts" is.
  const words = path.replace(/([a-z])([A-Z])/g, "$1-$2").replaceAll("\\", "/").replaceAll("-", "_");
  return SENSITIVE_PATH.test(words) || SENSITIVE_TASK.test(task);
}

export function pathFor(job: { parts: number; filesChanged: number; touches: string[] }): { lead: boolean; review: "none" | "job" | "part" } {
  const lead = job.parts >= 2;
  if (job.touches.some((path) => isSensitive(path, ""))) return { lead, review: "part" };
  return { lead, review: lead || job.filesChanged > 5 ? "job" : "none" };
}
