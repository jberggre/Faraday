// The picture that stands for Faraday, the same on the computer and on a paired phone. A picture of the owner's own is
// kept only as a small square JPEG, rebuilt from the parts that draw it, so nothing else travels with it.
import type { FaradayService } from "@faraday/kernel";

const KEY = "faraday_picture";
const MAX_BYTES = 200 * 1024;
const MAX_SIDE = 384;
const PREFIX = "data:image/jpeg;base64,";

export interface FaradayPicture {
  choice: "a" | "b" | "c" | "custom";
  url?: string;
}

/** True when a segment holds exactly its tables and nothing after them. */
function tables(data: Buffer, size: (at: number) => number): boolean {
  let at = 0;
  while (at < data.length) at += size(at);
  return at === data.length && data.length > 0;
}

/** The same picture without any metadata, or null for anything but a whole, square JPEG of at most 384 pixels. */
export function cleanJpeg(bytes: Buffer): Buffer | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const kept: Buffer[] = [bytes.subarray(0, 2)];
  let frame = false;
  let scanned = false;
  let at = 2;
  while (bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    if (marker === 0xd9) {
      // Anything after the end is left behind.
      return scanned ? Buffer.concat([...kept, bytes.subarray(at, at + 2)]) : null;
    }
    if (at + 4 > bytes.length) return null;
    const end = at + 2 + bytes.readUInt16BE(at + 2);
    if (end < at + 4 || end > bytes.length) return null;
    const data = bytes.subarray(at + 4, end);
    let next = end;
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      at = next; // application data and comments
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xc2) {
      const parts = data[5];
      if (frame || (parts !== 1 && parts !== 3) || data.length !== 6 + 3 * parts || data[0] !== 8) return null;
      const height = data.readUInt16BE(1);
      if (height !== data.readUInt16BE(3) || height < 1 || height > MAX_SIDE) return null;
      frame = true;
    } else if (marker === 0xdb) {
      if (!tables(data, (i) => 1 + 64 * ((data[i]! >> 4) + 1))) return null;
    } else if (marker === 0xc4) {
      if (!tables(data, (i) => data.subarray(i + 1, i + 17).reduce((sum, n) => sum + n, 17))) return null;
    } else if (marker === 0xdd) {
      if (data.length !== 2) return null;
    } else if (marker === 0xda) {
      if (!frame || data.length !== 4 + 2 * data[0]!) return null;
      // The picture data runs to the next marker; a stuffed zero and restart markers belong to it.
      while (next + 1 < bytes.length && (bytes[next] !== 0xff || bytes[next + 1] === 0 || (bytes[next + 1]! >= 0xd0 && bytes[next + 1]! <= 0xd7))) next += 1;
      scanned = true;
    } else return null;
    kept.push(bytes.subarray(at, next));
    at = next;
  }
  return null;
}

export function readPicture(service: FaradayService): FaradayPicture | undefined {
  const stored = service.store.getMeta(KEY);
  return stored ? (JSON.parse(stored) as FaradayPicture) : undefined;
}

/** Keeps the owner's choice; `choice: null` goes back to the eye. Returns why it was refused, or null. */
export function savePicture(service: FaradayService, body: Record<string, unknown>): string | null {
  const { choice, url } = body;
  if (choice === null) {
    service.store.setMeta(KEY, "");
    return null;
  }
  if (choice !== "a" && choice !== "b" && choice !== "c" && choice !== "custom") return "Choose one of Faraday's pictures or your own.";
  const picture: FaradayPicture = { choice };
  if (choice === "custom") {
    const sent = typeof url === "string" && url.startsWith(PREFIX) && url.length <= PREFIX.length + Math.ceil(MAX_BYTES / 3) * 4 ? url.slice(PREFIX.length) : "";
    const bytes = /^[A-Za-z0-9+/]+={0,2}$/.test(sent) ? Buffer.from(sent, "base64") : null;
    const clean = bytes && bytes.length <= MAX_BYTES ? cleanJpeg(bytes) : null;
    if (!clean) return `Send a square JPEG picture, at most ${MAX_SIDE} pixels and 200 KB.`;
    picture.url = PREFIX + clean.toString("base64");
  }
  service.store.setMeta(KEY, JSON.stringify(picture));
  return null;
}
