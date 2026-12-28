// Sign-in details for mail and calendar go into the system keyring, never into a file. `secret-tool` is used when
// it is installed. Ubuntu's desktop ships Python with the keyring library but not secret-tool, so that is tried next.
// The secret always travels on stdin, so it is not seen in the process list.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

export interface Keyring {
  set(name: string, value: string): Promise<void>;
  get(name: string): Promise<string | null>;
  delete(name: string): Promise<void>;
}

export const NO_KEYRING = "Faraday could not use this computer's keyring, so nothing was saved. Sign in to a desktop session so the keyring is unlocked, or install it: sudo apt install libsecret-tools gnome-keyring";

const PYTHON = `
import sys, gi
gi.require_version("Secret", "1")
from gi.repository import Secret
op, folder, name = sys.argv[1:4]
schema = Secret.Schema.new("faraday.mail", Secret.SchemaFlags.DONT_MATCH_NAME, {"app": Secret.SchemaAttributeType.STRING, "folder": Secret.SchemaAttributeType.STRING, "name": Secret.SchemaAttributeType.STRING})
attrs = {"app": "faraday-mail", "folder": folder, "name": name}
if op == "store":
    if not Secret.password_store_sync(schema, attrs, Secret.COLLECTION_DEFAULT, "Faraday " + name, sys.stdin.read(), None):
        sys.exit(2)
elif op == "lookup":
    found = Secret.password_lookup_sync(schema, attrs, None)
    if found is None:
        sys.exit(1)
    sys.stdout.write(found)
else:
    Secret.password_clear_sync(schema, attrs, None)
`;

interface Ran {
  code: number;
  out: string;
  err: string;
  missing: boolean;
}

function run(command: string, args: string[], input?: string): Promise<Ran> {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd: "/", stdio: ["pipe", "pipe", "pipe"], timeout: 60_000 });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", (error: NodeJS.ErrnoException) => done({ code: -1, out, err: error.message, missing: error.code === "ENOENT" }));
    child.on("close", (code) => done({ code: code ?? -1, out, err, missing: false }));
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

type Op = "store" | "lookup" | "clear";

/** `folder` is Faraday's data folder, so that two copies of Faraday never read each other's sign-ins. */
export function systemKeyring(folder: string): Keyring {
  const id = createHash("sha256").update(folder).digest("hex").slice(0, 16);
  const call = async (op: Op, name: string, value?: string): Promise<Ran> => {
    const attributes = ["app", "faraday-mail", "folder", id, "name", name];
    const first = await run("secret-tool", op === "store" ? ["store", `--label=Faraday ${name}`, ...attributes] : [op, ...attributes], value);
    if (!first.missing) return first;
    // The system's own Python: one from conda or pyenv would not have the keyring library.
    return run("/usr/bin/python3", ["-I", "-c", PYTHON, op, id, name], value);
  };
  // "Not there" is silent in both programs. Anything said on stderr means the keyring itself failed.
  const failed = (ran: Ran): boolean => ran.code !== 0 && !(ran.code === 1 && ran.err.trim() === "");
  return {
    async set(name, value) {
      const ran = await call("store", name, value);
      if (ran.code !== 0 || (await call("lookup", name)).out !== value) throw new Error(NO_KEYRING);
    },
    async get(name) {
      const ran = await call("lookup", name);
      if (failed(ran)) throw new Error(NO_KEYRING);
      return ran.code === 0 ? ran.out : null;
    },
    async delete(name) {
      // Clearing what is not there is not a failure, so look afterwards instead of trusting the exit code.
      await call("clear", name);
      const left = await call("lookup", name);
      if (left.code === 0 || failed(left)) throw new Error("The sign-in could not be removed from the keyring. Open \"Passwords and Keys\" and delete the entries named Faraday.");
    },
  };
}
