// Saves a file so that a full disk or a crash part way leaves the old one as it was: the new content goes into a
// temporary file beside it, which then takes its name. A link is followed, and the file keeps its permissions.

import { chmod, link, open, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { chmodSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { newId } from "@faraday/protocol";

/** `createOnly` fails with EEXIST rather than replace a file that is there. */
export async function writeWhole(path: string, data: string | Uint8Array, createOnly = false): Promise<void> {
  const full = createOnly ? path : await realpath(path).catch(() => path);
  const old = await stat(full).catch(() => null);
  const flag = createOnly ? "wx" : "w";
  // A file with other names (a hard link), or one that is not a plain file, can only be written where it is.
  if (old && !createOnly && (!old.isFile() || old.nlink > 1)) return writeFile(full, data, { flag });
  const temporary = join(dirname(full), `.faraday-save-${newId("t")}.tmp`);
  try {
    const file = await open(temporary, "wx");
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    if (old && !createOnly) await chmod(temporary, old.mode & 0o7777);
    // link() refuses a name that is taken, which rename() does not.
    if (createOnly) await link(temporary, full);
    else await rename(temporary, full);
  } catch (error) {
    // A folder that takes no new files, or a disk that has no links: write in place as before.
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (!["EACCES", "EPERM", "ENOTSUP", "ENOSYS"].includes(code)) throw error;
    await writeFile(full, data, { flag });
  } finally {
    await rm(temporary, { force: true });
  }
}

/** The same, for putting a file back on Undo. */
export function writeWholeSync(path: string, data: string | Uint8Array): void {
  const old = statSync(path, { throwIfNoEntry: false });
  if (old && (!old.isFile() || old.nlink > 1)) return writeFileSync(path, data);
  const full = old ? realpathSync(path) : path;
  const temporary = join(dirname(full), `.faraday-save-${newId("t")}.tmp`);
  try {
    writeFileSync(temporary, data, { flag: "wx" });
    if (old) chmodSync(temporary, old.mode & 0o7777);
    renameSync(temporary, full);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (!["EACCES", "EPERM", "ENOTSUP", "ENOSYS"].includes(code)) throw error;
    writeFileSync(full, data);
  } finally {
    rmSync(temporary, { force: true });
  }
}
