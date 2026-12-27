// The Settings page's view of updates, and its button. The work itself is scripts/update, run as its own program so that
// it outlives the Faraday it stops. Nothing here is a tool: no model, project or web page can reach it.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FaradayService } from "@faraday/kernel";
import { PREVIOUS_MARK, readJson, refusal, versionOf } from "../../../scripts/update/folder.mjs";
import { serviceOf } from "../../../scripts/update/process.mjs";
import { check, previousOf, updateDir } from "../../../scripts/update/update.mjs";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const DAY_MS = 24 * 60 * 60 * 1000;
const UNDER_WAY = new Set(["downloading", "installing", "trying", "waiting", "switching", "starting", "undoing"]);

export interface UpdateRouteOptions {
  root?: string;
  fetchImpl?: typeof fetch;
  /** Starts the updater. Tests give a fake. */
  launch?: (command: string, args: string[], log: string) => boolean;
}

/** Outside this Faraday's service, or stopping the service would stop the updater with it. */
function launchUpdater(command: string, args: string[], logFile: string): boolean {
  const unit = serviceOf(process.pid);
  if (unit) {
    const env = ["PATH", "FARADAY_HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME"].filter((name) => process.env[name]).map((name) => `--setenv=${name}=${process.env[name]}`);
    const started = spawnSync("systemd-run", ["--user", "--collect", "--quiet", `--unit=faraday-update-${Date.now()}`, `--property=StandardOutput=append:${logFile}`, `--property=StandardError=append:${logFile}`, ...env, command, ...args], { stdio: "ignore", timeout: 15_000 });
    return started.status === 0;
  }
  const log = openSync(logFile, "a", 0o600);
  const child = spawn(command, args, { detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  child.on("error", () => {});
  child.unref();
  return child.pid !== undefined;
}

function alive(pid: unknown): boolean {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function status(service: FaradayService, root: string) {
  const dir = updateDir(service.dataDir);
  const current = versionOf(root);
  const checked = readJson(join(dir, "check.json"));
  const state = readJson(join(dir, "state.json"));
  const underWay = Boolean(state && UNDER_WAY.has(state.phase) && alive(state.pid));
  const cutOff = state && UNDER_WAY.has(state.phase) && !underWay;
  // An answer saved for another version says nothing about this one.
  const fresh = checked?.current === current ? checked : null;
  return {
    ok: true,
    current,
    refused: refusal({ root, dataDir: service.dataDir }),
    checkEnabled: service.config.config.harness.updateCheck,
    checkedAt: fresh?.checkedAt ?? null,
    error: fresh?.error ?? null,
    newer: fresh?.published ? fresh.newer : [],
    underWay,
    last: state ? { phase: cutOff ? "failed" : state.phase, message: cutOff ? "The last update was cut off before it finished." : state.message, at: state.at } : null,
    previous: readJson(join(previousOf(root), PREVIOUS_MARK))?.version ?? null,
  };
}

export async function routeUpdate(
  service: FaradayService,
  method: string,
  path: string,
  body: Record<string, unknown>,
  options: UpdateRouteOptions = {},
): Promise<{ status: number; body: unknown }> {
  const root = options.root ?? ROOT;
  const fail = (code: number, error: string) => ({ status: code, body: { ok: false, error } });
  if (method === "GET") return { status: 200, body: status(service, root) };
  if (path === "/api/update/check") {
    try {
      await check({ root, dataDir: service.dataDir, fetchImpl: options.fetchImpl });
    } catch {
      // The reason is saved with the answer.
    }
    return { status: 200, body: status(service, root) };
  }
  const now = status(service, root);
  if (path === "/api/update/cancel") {
    if (!now.underWay) return fail(409, "No update is under way.");
    writeFileSync(join(updateDir(service.dataDir), "cancel"), "");
    return { status: 200, body: now };
  }
  if (now.refused) return fail(409, now.refused);
  if (now.underWay) return fail(409, "An update is already under way.");
  // Only the version the person was shown.
  if (!now.newer.some((r: { version: string }) => r.version === body.version)) return fail(400, "That version is not one that was offered. Check again.");
  const dir = updateDir(service.dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const args = [join(root, "bin", "faraday.mjs"), "update", "--yes", "--version", String(body.version)];
  if (!(options.launch ?? launchUpdater)(process.execPath, args, join(dir, "update.log"))) {
    return fail(500, "The updater could not be started from here. Run this in a terminal: faraday update");
  }
  // Until the updater writes its own first report.
  writeFileSync(join(dir, "state.json"), JSON.stringify({ phase: "downloading", message: "Starting the update.", at: Date.now(), pid: process.pid }), { mode: 0o600 });
  service.audit("ops.update", `Update to ${String(body.version)} started from the Settings page`);
  return { status: 202, body: status(service, root) };
}

/** A look a minute after the start and then daily, unless the person turned it off or this copy can't be updated this way. */
export function startUpdateChecks(service: FaradayService, options: UpdateRouteOptions & { firstMs?: number } = {}): { stop: () => void } {
  const root = options.root ?? ROOT;
  const look = () => {
    if (!service.config.config.harness.updateCheck || refusal({ root, dataDir: service.dataDir })) return;
    const file = join(updateDir(service.dataDir), "check.json");
    const last = existsSync(file) ? readJson(file) : null;
    // A restart does not ask again the same day.
    if (last?.current === versionOf(root) && !last.error && Date.now() - last.checkedAt < DAY_MS) return;
    check({ root, dataDir: service.dataDir, fetchImpl: options.fetchImpl }).catch(() => {});
  };
  const first = setTimeout(look, options.firstMs ?? 60_000);
  const again = setInterval(look, 60 * 60 * 1000);
  first.unref();
  again.unref();
  return {
    stop: () => {
      clearTimeout(first);
      clearInterval(again);
    },
  };
}
