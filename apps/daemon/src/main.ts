#!/usr/bin/env node
// Start Faraday's local daemon and UI.

import { defaultDataDir, defaultWorkDir, includeVendorFolder } from "@faraday/kernel";
import { startNotices } from "./notify.ts";
import { pushToPhones } from "./phonePush.ts";
import { startSafetyCopies } from "./safetyCopy.ts";
import { createFaradayServer } from "./server.ts";
import { startUpdateChecks } from "./updateRoutes.ts";

const dataDir = defaultDataDir();
const port = Number(process.env.FARADAY_PORT ?? "3210");
const host = process.env.FARADAY_HOST ?? "127.0.0.1";

includeVendorFolder();

let running;
// An update tries a new version on a copy of the data: it must start and answer, and do nothing by itself.
const trial = process.env.FARADAY_TRIAL === "1";

try {
  running = await createFaradayServer({ dataDir, port, host, workDir: defaultWorkDir(), startScheduler: !trial, quiet: trial });
} catch (error) {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "EADDRINUSE") {
    console.error(`Port ${port} on ${host} is already in use. Stop the other program, run "faraday stop", or choose another port with FARADAY_PORT or faraday --port <n>.`);
  } else {
    console.error(`Faraday daemon failed to start: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exit(1);
}
console.log(`Faraday 2 daemon is running at ${running.url}`);
console.log(`Data folder: ${dataDir}`);
const flag = (name: string) => (process.env[name] === "1" ? "on" : "off");
console.log(`Flags: shadow-router=${flag("FARADAY_SHADOW_ROUTER")}, plans=${flag("FARADAY_PLANS")}, desktop=${flag("FARADAY_DESKTOP")}`);
console.log("Press Ctrl+C to stop.");
console.log("To let a new browser in: faraday open");

// Only the real program does these, so a test that starts the server shows no notices and makes no copies.
const notices = trial ? null : startNotices(running.service, { wake: () => void pushToPhones(running.service).catch(() => {}) });
const copies = trial ? null : startSafetyCopies(running.service);
const updates = trial ? null : startUpdateChecks(running.service);

const shutdown = async (): Promise<void> => {
  notices?.stop();
  copies?.stop();
  updates?.stop();
  await running.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
