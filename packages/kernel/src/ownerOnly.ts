import { chmodSync } from "node:fs";

/** Chats and settings are for this account only. A file system without such rights keeps what it has. */
export function ownerOnly(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // Not ours to change, or no rights to set here.
  }
}
