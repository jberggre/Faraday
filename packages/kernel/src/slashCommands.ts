// Typed /commands. A few are built in and only pick the mode. The rest are saved per project as plain text files in
// .faraday/commands, so they can arrive with a downloaded project: each is used only after the owner allowed its exact
// text, and it is sent as words to the model and nothing more. Mode, access and approvals stay what the owner chose.

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunMode } from "@faraday/protocol";
import { RequestError } from "./setup/controller.ts";
import { readDecisions, writeDecision } from "./projectRules.ts";

export const COMMANDS_FOLDER = ".faraday/commands";
export const COMMAND_MAX_CHARS = 4_000;
const COMMANDS_MAX = 50;
/** Commands that send what follows them in one mode, for that message only. */
export const MODE_COMMANDS: readonly RunMode[] = ["plan", "ask", "review", "research", "build"];
const RESERVED = new Set<string>([...MODE_COMMANDS, "help", "model", "new", "stop", "save", "continue"]);
const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const TYPED = /^\/([a-z][a-z0-9-]{0,31})(?=\s|$)/i;

export interface ProjectCommand {
  name: string;
  text: string;
  sha256: string;
  allowed: boolean;
}

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const keyOf = (workspacePath: string, name: string): string => `${workspacePath}#${COMMANDS_FOLDER}/${name}`;

/** Never through a link: a linked folder or file could put any file on the computer into the request. */
function plainFolder(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readCommand(workspacePath: string, decisionsPath: string, name: string): ProjectCommand | undefined {
  if (!NAME.test(name) || RESERVED.has(name)) return undefined;
  if (!plainFolder(join(workspacePath, ".faraday")) || !plainFolder(join(workspacePath, COMMANDS_FOLDER))) return undefined;
  try {
    const path = join(workspacePath, COMMANDS_FOLDER, `${name}.md`);
    const info = lstatSync(path);
    if (!info.isFile() || info.size > COMMAND_MAX_CHARS * 4) return undefined;
    // Control characters could hide text from the person who is asked to allow it, and so could direction marks.
    const text = readFileSync(path, "utf8").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu, "").trim();
    // Too long is left out whole: a cut command could mean something else.
    if (!text || text.length > COMMAND_MAX_CHARS) return undefined;
    const sha256 = sha(text);
    const saved = readDecisions(decisionsPath)[keyOf(workspacePath, name)];
    return { name, text, sha256, allowed: saved?.sha256 === sha256 && saved.decision === "use" };
  } catch {
    return undefined;
  }
}

export function listProjectCommands(workspacePath: string, decisionsPath: string): ProjectCommand[] {
  if (!plainFolder(join(workspacePath, ".faraday")) || !plainFolder(join(workspacePath, COMMANDS_FOLDER))) return [];
  return readdirSync(join(workspacePath, COMMANDS_FOLDER))
    .filter((file) => file.endsWith(".md"))
    .sort()
    .slice(0, COMMANDS_MAX)
    .flatMap((file) => readCommand(workspacePath, decisionsPath, file.slice(0, -3)) ?? []);
}

const allow = (workspacePath: string, decisionsPath: string, name: string, sha256: string): void =>
  writeDecision(decisionsPath, keyOf(workspacePath, name), { sha256, decision: "use", decidedAt: new Date().toISOString() });

/** The owner's yes to exactly the text they were shown. */
export function allowProjectCommand(workspacePath: string, decisionsPath: string, name: string, sha256: string): void {
  const command = readCommand(workspacePath, decisionsPath, name);
  if (!command || command.sha256 !== sha256) throw new RequestError(409, "That command changed or is gone. Read it again before allowing it.");
  allow(workspacePath, decisionsPath, name, sha256);
}

/** Saves words the owner typed as a command of this project. Their own words need no second yes. */
export function saveProjectCommand(workspacePath: string, decisionsPath: string, name: string, text: string, replace = false): ProjectCommand {
  const clean = text.replace(/\r\n?/g, "\n").trim();
  if (!NAME.test(name)) throw new RequestError(400, "A command name is up to 32 small letters, numbers and dashes, starting with a letter.");
  if (RESERVED.has(name)) throw new RequestError(400, `/${name} is built in. Choose another name.`);
  if (!clean || clean.length > COMMAND_MAX_CHARS) throw new RequestError(400, `Give the command some text, up to ${COMMAND_MAX_CHARS} characters.`);
  for (const folder of [join(workspacePath, ".faraday"), join(workspacePath, COMMANDS_FOLDER)]) {
    mkdirSync(folder, { recursive: true });
    if (!plainFolder(folder)) throw new RequestError(409, `${COMMANDS_FOLDER} is a link in this project, so Faraday will not write through it.`);
  }
  const path = join(workspacePath, COMMANDS_FOLDER, `${name}.md`);
  try {
    if (!lstatSync(path).isFile()) throw new RequestError(409, "That name is taken by something that is not a plain file.");
  } catch (error) {
    if (error instanceof RequestError) throw error;
  }
  const there = readCommand(workspacePath, decisionsPath, name);
  if (there && there.text.trim() !== clean && !replace) throw new RequestError(409, `/${name} already exists. To replace it, type /save --replace ${name} and the new text.`);
  writeFileSync(path, `${clean}\n`);
  const command = readCommand(workspacePath, decisionsPath, name);
  if (!command) throw new RequestError(400, "Faraday could not read the saved command back.");
  allow(workspacePath, decisionsPath, name, command.sha256);
  return { ...command, allowed: true };
}

export interface Expanded {
  prompt: string;
  /** What the owner typed, when the prompt is something else. */
  typed?: string;
  mode?: RunMode;
}

/** Turns a message the owner typed into what is asked. Text that is not a command comes back as it is. */
export function expandCommand(workspacePath: string, decisionsPath: string, input: string): Expanded {
  const match = TYPED.exec(input);
  if (!match) return { prompt: input };
  const name = match[1]!.toLowerCase();
  const rest = input.slice(match[0].length).trim();
  if ((MODE_COMMANDS as readonly string[]).includes(name)) {
    if (!rest) throw new RequestError(400, `Type what you want after /${name}.`);
    return { prompt: rest, typed: input, mode: name as RunMode };
  }
  const command = readCommand(workspacePath, decisionsPath, name);
  if (!command) {
    if (!rest) throw new RequestError(400, `There is no command /${name} in this project.`);
    return { prompt: input };
  }
  if (!command.allowed) throw new RequestError(409, `/${name} comes with this project and you have not allowed its current text. Allow it on the computer first.`);
  const prompt = command.text.includes("$ARGUMENTS") ? command.text.split("$ARGUMENTS").join(rest) : [command.text, rest].filter(Boolean).join("\n\n");
  return { prompt, typed: input };
}
