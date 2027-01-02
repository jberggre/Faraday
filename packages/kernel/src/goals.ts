// The owner's goals, kept by Faraday and edited on the Automate page. A goals file made by hand before this
// is read in once and left as it is.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clampText, newId, nowUnix, type Goal } from "@faraday/protocol";
import type { Store } from "./store.ts";

const KEY = "goals";
const LIMIT = 200;

export const goalsFile = (dataDir: string): string => join(dataDir, "FARADAY-GOALS.md");

function fromFile(dataDir: string): Goal[] {
  const path = [process.env.FARADAY_GOALS_FILE, goalsFile(dataDir), join(process.cwd(), "FARADAY-GOALS.md")].find((p): p is string => Boolean(p) && existsSync(p as string));
  if (!path) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .slice(0, LIMIT)
    .map((line) => {
      const done = /^(?:[-*]|\d+\.)?\s*\[x\]/i.test(line);
      return make(line.replace(/^([-*]|\d+\.)\s+/, "").replace(/^\[[ x]?\]\s*/i, ""), done);
    })
    .filter((goal) => goal.text);
}

function make(text: string, done = false): Goal {
  const now = nowUnix();
  return { id: newId("goal"), text: clampText(text.replace(/\s+/g, " ").trim(), 300), done, createdAt: now, ...(done ? { doneAt: now } : {}) };
}

export function listGoals(store: Store, dataDir: string): Goal[] {
  const saved = store.getMeta(KEY);
  if (saved !== undefined) return JSON.parse(saved) as Goal[];
  const goals = fromFile(dataDir);
  if (goals.length) store.setMeta(KEY, JSON.stringify(goals)); // With no file yet, one written later is still read.
  return goals;
}

const save = (store: Store, goals: Goal[]): void => store.setMeta(KEY, JSON.stringify(goals));

export function addGoal(store: Store, dataDir: string, text: string): Goal {
  const goal = make(text);
  if (!goal.text) throw new Error("Type the goal first.");
  const goals = listGoals(store, dataDir);
  if (goals.length >= LIMIT) throw new Error(`There are already ${LIMIT} goals. Delete some first.`);
  save(store, [...goals, goal]);
  return goal;
}

export function updateGoal(store: Store, dataDir: string, id: string, patch: { text?: unknown; done?: unknown }): Goal {
  const goals = listGoals(store, dataDir);
  const goal = goals.find((entry) => entry.id === id);
  if (!goal) throw new Error("Goal not found.");
  if (typeof patch.text === "string") {
    const text = make(patch.text).text;
    if (!text) throw new Error("A goal needs some words. Delete it instead.");
    goal.text = text;
  }
  if (typeof patch.done === "boolean") {
    goal.done = patch.done;
    goal.doneAt = patch.done ? nowUnix() : undefined;
  }
  save(store, goals);
  return goal;
}

export function removeGoal(store: Store, dataDir: string, id: string): boolean {
  const goals = listGoals(store, dataDir);
  const left = goals.filter((entry) => entry.id !== id);
  save(store, left);
  return left.length < goals.length;
}
