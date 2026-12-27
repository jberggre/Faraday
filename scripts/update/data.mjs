// The owner's chats and settings around an update: what is still running, the safety copy, and putting a copy back.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const KEPT = 2;
/** Settings files that may hold a sign-in key. They are not copied. */
const KEY_FILE = /secret|token|key|auth|credential/i;

export const updateCopies = (dataDir) => join(dataDir, "backups", "before-update");

function query(dataDir, sql) {
  const path = join(dataDir, "faraday.db");
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(sql).all();
  } catch (error) {
    // A table an older or newer version does not have.
    if (/no such (table|column)/i.test(String(error))) return [];
    throw error;
  } finally {
    db.close();
  }
}

/** What Faraday is busy with, in a few words, or an empty string. Only true while Faraday is running. */
export function busyWith(dataDir) {
  const count = (sql) => Number(query(dataDir, sql)[0]?.n ?? 0);
  const runs = count("SELECT COUNT(*) AS n FROM runs WHERE status NOT IN ('done','failed','cancelled')");
  const jobs = count("SELECT COUNT(*) AS n FROM runners WHERE status = 'running'");
  const helpers = count("SELECT COUNT(*) AS n FROM lanes WHERE status IN ('queued','running')");
  const parts = [];
  if (runs) parts.push(`${runs} chat turn${runs === 1 ? "" : "s"}`);
  if (jobs) parts.push(`${jobs} long job${jobs === 1 ? "" : "s"}`);
  if (helpers) parts.push(`${helpers} helper task${helpers === 1 ? "" : "s"}`);
  return parts.join(", ");
}

/** Project folders inside `root`, other than the shipped sample. An update would move them. */
export function projectsInside(dataDir, root) {
  return query(dataDir, "SELECT path FROM workspaces WHERE removed_at IS NULL")
    .map((row) => String(row.path))
    .filter((path) => path.startsWith(`${root}/`) && !path.startsWith(`${root}/fixtures/`));
}

function copySettings(from, to) {
  if (!existsSync(from)) return;
  mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(from)) {
    const path = join(from, name);
    if (!name.endsWith(".json") || KEY_FILE.test(name) || !statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    chmodSync(join(to, name), 0o600);
  }
}

/** One consistent copy of chats and settings into `target`, readable by their owner only. */
export function copyData(dataDir, target) {
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const database = join(dataDir, "faraday.db");
  if (existsSync(database)) {
    const db = new DatabaseSync(database);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare("VACUUM INTO ?").run(join(target, "faraday.db"));
    } finally {
      db.close();
    }
    chmodSync(join(target, "faraday.db"), 0o600);
    const copy = new DatabaseSync(join(target, "faraday.db"), { readOnly: true });
    try {
      if (copy.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") throw new Error("the copy of your chats did not pass its check");
    } finally {
      copy.close();
    }
  }
  copySettings(join(dataDir, "config"), join(target, "config"));
  return target;
}

/** `keep` names copies that are still wanted, so they are not pruned however old they are. */
export function safetyCopy(dataDir, label, keep = [], now = new Date()) {
  const root = updateCopies(dataDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const target = join(root, `${now.toISOString().replace(/[:.]/g, "-")}-${label}`);
  try {
    copyData(dataDir, target);
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
  for (const old of readdirSync(root).sort().slice(0, -KEPT)) {
    if (!keep.includes(join(root, old))) rmSync(join(root, old), { recursive: true, force: true });
  }
  return target;
}

const parsed = (text, fallback) => {
  try {
    return JSON.parse(text) ?? fallback;
  } catch {
    return fallback;
  }
};

/** What the owner has closed to phones since a copy was made: removed devices, and phone access if it is off now. */
function closedNow(dataDir) {
  if (!existsSync(join(dataDir, "faraday.db"))) return { devices: new Set(), phoneAccess: null };
  try {
    const meta = new Map(query(dataDir, "SELECT key, value FROM meta WHERE key IN ('devices', 'phone_access')").map((row) => [row.key, String(row.value)]));
    const devices = parsed(meta.get("devices"), []);
    const access = meta.get("phone_access");
    return { devices: new Set(devices.filter((device) => device.revoked).map((device) => device.id)), phoneAccess: access && parsed(access, {}).enabled !== true ? access : null };
  } catch {
    // Today's chats cannot be read, so what was removed is not known: every phone has to be paired again.
    return { devices: "all", phoneAccess: JSON.stringify({ enabled: false, host: "" }) };
  }
}

/** Writes those removals into the database that is about to be put back, so an old copy does not let a phone in again. */
function keepClosed(database, closed) {
  const db = new DatabaseSync(database);
  try {
    const held = db.prepare("SELECT value FROM meta WHERE key = 'devices'").get();
    const devices = held ? parsed(String(held.value), []) : [];
    const revoke = (device) => device.id !== "device_local_browser" && (closed.devices === "all" || closed.devices.has(device.id));
    if (devices.some(revoke)) db.prepare("UPDATE meta SET value = ? WHERE key = 'devices'").run(JSON.stringify(devices.map((device) => (revoke(device) ? { ...device, revoked: true } : device))));
    if (closed.phoneAccess) db.prepare("INSERT INTO meta (key, value) VALUES ('phone_access', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(closed.phoneAccess);
  } catch (error) {
    // A version without these settings has no phone to let in.
    if (!/no such table/i.test(String(error))) throw error;
  } finally {
    db.close();
  }
}

/** Puts a copy back. Faraday must be stopped. */
export function restoreData(dataDir, copy) {
  if (!existsSync(copy)) throw new Error("the copy of your chats and settings is gone");
  const database = join(copy, "faraday.db");
  if (existsSync(database)) {
    // Copied beside first, so a full disk or an unreadable copy leaves today's chats in place.
    const next = join(dataDir, "faraday.db.restore");
    try {
      copyFileSync(database, next);
      chmodSync(next, 0o600);
      keepClosed(next, closedNow(dataDir));
      for (const name of ["faraday.db-wal", "faraday.db-shm"]) rmSync(join(dataDir, name), { force: true });
      renameSync(next, join(dataDir, "faraday.db"));
    } finally {
      rmSync(next, { force: true });
    }
  }
  copySettings(join(copy, "config"), join(dataDir, "config"));
}
