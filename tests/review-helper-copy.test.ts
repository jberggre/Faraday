// Found by Faraday's first job: helper copies left out every file that said "private", "secret" or "password".
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { copyWorkspaceFiltered } from "../packages/kernel/src/helperCopy.ts";
import { tempDir } from "./helpers.ts";

const PUBLIC: Record<string, string> = {
  "package.json": '{ "private": true, "name": "x" }',
  "src/login.ts": "const password = readPassword();\nfunction f(token: string, secret?: Secret) {}\nconst type = \"password\";\nconst key = { token: \"access_token\" };",
  "README.md": "Keys and passwords stay private. Set your secret in the settings.",
  "config.example.env": "API_KEY=your_key_here\nPASSWORD=changeme",
  "tests/a.test.ts": 'assert.match(err, /wrong password/);',
};
const SECRET: Record<string, string> = {
  "a/keys.ts": `export const k = "sk-${"a1".repeat(16)}";`,
  "b/db.ts": 'const password = "Tr0ub4dor&3";',
  "c/settings.yaml": "api_key: 9f8a7b6c5d4e3f2a1b0c",
  "d/notes.txt": "the wifi password is correcthorse7",
  "e/pem.txt": ["-----BEGIN RSA", "PRIVATE KEY-----\nabc"].join(" "),
  ".env": "X=1",
  "g/plain.txt": "a confidential note",
  "h/run.sh": `export GH_TOKEN=ghp_${"abcdefghij0123456789".repeat(2)}`,
};

test("a helper copy keeps ordinary code and leaves out real secrets, and says which", () => {
  const dir = tempDir();
  let dest = "";
  try {
    for (const [name, text] of Object.entries({ ...PUBLIC, ...SECRET })) {
      mkdirSync(dirname(join(dir.dir, name)), { recursive: true });
      writeFileSync(join(dir.dir, name), text);
    }
    const copy = copyWorkspaceFiltered(dir.dir, { checks: true, keywords: ["private", "confidential", "secret", "password", "passphrase", "api_key"] }, { fenceContent: true });
    dest = copy.dest;
    for (const name of Object.keys(PUBLIC)) assert.ok(existsSync(join(dest, name)), `${name} should be copied`);
    for (const name of Object.keys(SECRET)) assert.ok(!existsSync(join(dest, name)), `${name} should be left out`);
    assert.deepEqual([...copy.leftOut].sort(), Object.keys(SECRET).sort());
  } finally {
    if (dest) rmSync(dest, { recursive: true, force: true });
    dir.cleanup();
  }
});
