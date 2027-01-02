// A run belongs to the process that started it: the running Faraday, or a `faraday run` of its own.
// Only that process can end it, so a Stop from anywhere else is left in the database for it to pick up.
import { readFileSync } from "node:fs";

/** When the process began (Linux). With the pid it names one process, so a reused pid is never mistaken for it. */
export function processBorn(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

/** True while that very process is still there. */
export function ownerAlive(owner: { pid: number; born: string | null }): boolean {
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  return owner.born === null || processBorn(owner.pid) === owner.born;
}
