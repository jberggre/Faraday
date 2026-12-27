// The words of `faraday update`.
import { createInterface } from "node:readline/promises";
import { versionOf } from "./folder.mjs";
import { check, runUpdate } from "./update.mjs";

export const UPDATE_USAGE = `faraday update                      look for a new version, show what is new, and ask before updating
faraday update check                only look
faraday update back                 return to the version you had before
  --yes                             don't ask
  --set-changes-aside               update even though files in the program folder were changed (they are saved first)
  --restore-data                    with back: also put chats and settings back as they were before the update
  --wait MINUTES                    how long to wait for Faraday to finish a job (default 120)`;

export function parseUpdateArgs(words) {
  const options = {};
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === "back" && !options.back) options.back = true;
    else if (word === "check") options.check = true;
    else if (word === "--yes") options.yes = true;
    else if (word === "--set-changes-aside") options.setAside = true;
    else if (word === "--restore-data") options.restoreData = true;
    else if (word === "--wait" && /^\d+$/.test(words[i + 1] ?? "")) options.waitMinutes = Number(words[++i]);
    else if (word === "--version" && words[i + 1]) options.version = words[++i];
    else return null;
  }
  return options;
}

async function yes(text) {
  // Without a person at a terminal there is nobody to say yes.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log("Run this in a terminal, or add --yes.");
    return false;
  }
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  const closed = new Promise((done) => lines.once("close", () => done("")));
  const answer = await Promise.race([lines.question(text).catch(() => ""), closed]);
  lines.close();
  return /^y(es)?$/i.test(answer.trim());
}

export async function updateCommand(words, { root, dataDir }) {
  const options = parseUpdateArgs(words);
  if (!options) {
    console.log(UPDATE_USAGE);
    return words.includes("--help") || words.includes("-h") ? 0 : 1;
  }
  if (options.check) {
    try {
      const found = await check({ root, dataDir });
      if (!found.newer.length) console.log(`Faraday ${versionOf(root)}: no newer version has been published.`);
      else console.log(`Faraday ${found.newer[0].version} is ready. You have ${found.current}.\n\n${found.newer.map((r) => `New in ${r.version}:\n${r.notes || "(no notes)"}`).join("\n\n")}\n\nTo update: faraday update`);
      return 0;
    } catch (error) {
      console.log(error.message);
      return 1;
    }
  }
  return runUpdate({ root, dataDir, say: (text) => console.log(text), ask: yes, log: (text) => process.env.FARADAY_UPDATE_VERBOSE && process.stdout.write(text) }, options);
}
