// A small model can leave out that one step needs another's files, and the two would then run at the same
// time. The missing wait is added here. Adding one only costs time; leaving one out spoils the result.
import type { PlanStep } from "@faraday/protocol";

const FILE = /[\w][\w./-]*\.[a-z][a-z0-9]{0,4}\b/gi;
const NOT_FILES = new Set(["e.g", "i.e"]);
const MAKES = /\b(create[sd]?|creating|writ(e|es|ing)|make[sd]?|making|generat\w*|produc\w*|add(s|ing)?|sav(e|es|ing)|new)\b/i;
/** Words for a step that is about what the other steps made, without naming the files. */
const GATHERS = /\b(summar\w*|combin\w*|merg(e|es|ing)|collat\w*|compil(e|es|ing)|gather\w*|index(?!\.)|table of contents|them|(all|each|every|other|above|previous|both|two|three|four|five|these|those)( of)?( the)?( \w+)? files?)\b/i;

const filesIn = (title: string): string[] => (title.match(FILE) ?? []).map((name) => name.toLowerCase().replace(/^\.\//, "")).filter((name) => !NOT_FILES.has(name));

/** The files a build step brings into being: those named after a word like "create". */
function makes(step: PlanStep): string[] {
  const verb = step.kind === "build" ? MAKES.exec(step.title) : null;
  // What follows "from", "with" and the like is read or changed, not made.
  return verb ? filesIn(step.title.slice(verb.index).split(/\b(?:from|using|with|based on|in|into|to|for|that|which|link\w*)\b/i)[0]) : [];
}

export function addMissingDeps(steps: PlanStep[]): PlanStep[] {
  const out = steps.map((s) => ({ ...s, dependsOn: [...s.dependsOn] }));
  const byId = new Map(out.map((s) => [s.id, s]));
  const needs = (from: string, on: string, seen = new Set<string>()): boolean =>
    (byId.get(from)?.dependsOn ?? []).some((dep) => dep === on || (!seen.has(dep) && (seen.add(dep), needs(dep, on, seen))));
  /** Never one that would make a loop, or that is already waited for through another step. */
  const wait = (step: PlanStep, on: PlanStep): void => {
    if (step.id !== on.id && !needs(on.id, step.id) && !needs(step.id, on.id)) step.dependsOn.push(on.id);
  };
  const made = out.map(makes);
  out.forEach((step, at) => {
    const own = new Set(made[at]);
    const named = filesIn(step.title);
    out.forEach((other, index) => {
      // Two steps that both make one file go in the plan's order; a user of a file waits for its maker.
      if (made[index].some((file) => named.includes(file) && (!own.has(file) || index < at))) wait(step, other);
    });
  });
  // Last, so that waits found by file name count first.
  out.forEach((step, at) => {
    if (GATHERS.test(step.title)) for (const other of out.slice(0, at)) if (other.kind === "build") wait(step, other);
  });
  return out;
}
