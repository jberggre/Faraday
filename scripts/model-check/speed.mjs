// Measures one speed switch on one local model: the same jobs with it off and on. See docs/model-check.md.
//   node scripts/model-check/speed.mjs --model NAME --switch SWITCH [--reps 3] [--sets check,hard] [--only TEXT]
// Other options (--swap-model, --hours, --job-minutes, --ollama, --comfy) go to run.mjs. Finished jobs are not run
// again, so a stopped measurement goes on where it was, and one "off" run serves every switch.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SPEED_SWITCHES } from "../../packages/kernel/src/modelProfile.ts";
import { PROBED } from "./probe.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, fallback) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : fallback);
const model = opt("model", "");
const chosen = opt("switch", "");
if (!model || !SPEED_SWITCHES.includes(chosen)) {
  console.error(`usage: node scripts/model-check/speed.mjs --model NAME --switch ${SPEED_SWITCHES.join("|")}`);
  process.exit(2);
}
const work = resolve(opt("work", join(homedir(), ".cache", "faraday-model-check", "speed")));
const sets = opt("sets", "check,hard").split(",");
// Only these two need a subagent, and their "off" run has to be allowed one too.
const subagents = chosen === "helper-settings" || chosen === "subagent-trim";
const passed = ["reps", "only", "swap-model", "swap", "hours", "job-minutes", "ollama", "comfy"].flatMap((name) => (argv.includes(`--${name}`) ? [`--${name}`, opt(name)] : []));

const median = (values) => {
  const sorted = values.filter((value) => typeof value === "number").sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : undefined;
};

const lines = [["set", "switch", "passed", "first word", "total time"]];
let stopped = false;
for (const set of sets) {
  for (const arm of ["off", chosen]) {
    const dir = join(work, arm === "off" ? (subagents ? "off-subagents" : "off") : arm);
    const args = [join(HERE, "run.mjs"), "--model", model, "--set", set, "--work", dir, ...passed, ...(arm === "off" ? [] : ["--speed", arm]), ...(subagents ? ["--subagents"] : [])];
    const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", ...args], { stdio: ["ignore", "inherit", "inherit"] });
    stopped ||= run.status !== 0;
    const file = join(dir, model.replace(/\W+/g, "_") + (set === "check" ? "" : `-${set}`), "runs.jsonl");
    const rows = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    const first = median(rows.map((row) => row.firstWordMs));
    lines.push([set, arm, `${rows.filter((row) => row.passed).length} of ${rows.length}`, first === undefined ? "-" : `${(first / 1000).toFixed(1)} s`, `${rows.reduce((sum, row) => sum + row.seconds, 0)} s`]);
  }
}
// The switches the jobs do not reach get a small measurement of their own.
if (PROBED.includes(chosen)) {
  for (const arm of ["off", chosen]) {
    const args = [join(HERE, "probe.mjs"), "--model", model, "--switch", chosen, "--arm", arm, "--work", work, ...passed];
    const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", ...args], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
    if (run.status !== 0) stopped = true;
    else {
      const row = JSON.parse(run.stdout.trim().split("\n").at(-1));
      lines.push(["probe", arm, `${row.passed} of ${row.runs}`, row.firstWordMs === undefined ? "-" : `${(row.firstWordMs / 1000).toFixed(1)} s`, `${(row.ms / 1000).toFixed(1)} s each`]);
    }
  }
}
console.log(`\n${model}, switch ${chosen} (first word is the middle job's)`);
for (const line of lines) console.log(line.map((cell, at) => cell.padEnd([8, 18, 12, 12, 10][at])).join(""));
if (stopped) {
  console.log("A run stopped early, so the two rows may not cover the same jobs. Run the same command again.");
  process.exit(3);
}
