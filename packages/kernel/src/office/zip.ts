// The zip container of Word and Excel files, read and written with node:zlib only. A file may come from anyone, so
// every size is capped before and while unpacking. Parts that are not changed are copied over byte for byte.

import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

export const ZIP_LIMITS = { entries: 2000, partBytes: 20_000_000, totalBytes: 80_000_000 };

export class OfficeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OfficeError";
  }
}

export interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  size: number;
  packed: Buffer;
}

const DAMAGED = "The file is damaged and could not be read.";

export function readZip(data: Buffer, limits = ZIP_LIMITS): ZipEntry[] {
  // An old-style or password-locked Office file.
  if (data.length >= 4 && data.readUInt32BE(0) === 0xd0cf11e0) throw new OfficeError("The file is locked with a password, or is in the old .doc/.xls format. Faraday reads .docx and .xlsx without a password.");
  const end = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (data.length < 22 || end < 0 || end + 22 > data.length) throw new OfficeError(DAMAGED);
  const count = data.readUInt16LE(end + 10);
  let at = data.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff || count > limits.entries) throw new OfficeError("The file holds too many parts to be opened.");
  const entries: ZipEntry[] = [];
  const names = new Set<string>();
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) throw new OfficeError(DAMAGED);
    const flags = data.readUInt16LE(at + 8);
    const [method, crc] = [data.readUInt16LE(at + 10), data.readUInt32LE(at + 16)];
    const [packedSize, size] = [data.readUInt32LE(at + 20), data.readUInt32LE(at + 24)];
    const [nameLength, extra, comment] = [data.readUInt16LE(at + 28), data.readUInt16LE(at + 30), data.readUInt16LE(at + 32)];
    const local = data.readUInt32LE(at + 42);
    const name = data.toString("utf8", at + 46, at + 46 + nameLength);
    if (flags & 1) throw new OfficeError("The file is locked with a password.");
    if (method !== 0 && method !== 8) throw new OfficeError(DAMAGED);
    if (names.has(name)) throw new OfficeError(DAMAGED);
    names.add(name);
    total += size;
    if (size > limits.partBytes || total > limits.totalBytes) throw new OfficeError("The file is far bigger unpacked than Faraday will open.");
    if (local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50) throw new OfficeError(DAMAGED);
    const from = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    if (from + packedSize > data.length) throw new OfficeError(DAMAGED);
    entries.push({ name, method, crc, size, packed: data.subarray(from, from + packedSize) });
    at += 46 + nameLength + extra + comment;
  }
  return entries;
}

export function partText(entries: readonly ZipEntry[], name: string): string | null {
  const entry = entries.find((e) => e.name === name);
  if (!entry) return null;
  let body = entry.packed;
  if (entry.method === 8) {
    try {
      // The stated size can lie, so the unpacking is capped at it too.
      body = inflateRawSync(entry.packed, { maxOutputLength: entry.size + 1 });
    } catch {
      throw new OfficeError(DAMAGED);
    }
  }
  if (body.length !== entry.size || crc32(body) !== entry.crc) throw new OfficeError(DAMAGED);
  return body.toString("utf8");
}

export function makeEntry(name: string, text: string): ZipEntry {
  const body = Buffer.from(text, "utf8");
  return { name, method: 8, crc: crc32(body), size: body.length, packed: deflateRawSync(body) };
}

/** Puts `text` in place of the part called `name`, or adds it. */
export function setPart(entries: ZipEntry[], name: string, text: string): void {
  const made = makeEntry(name, text);
  const at = entries.findIndex((e) => e.name === name);
  if (at < 0) entries.push(made);
  else entries[at] = made;
}

/** The same entries in give the same bytes out: no clock is read. */
export function writeZip(entries: readonly ZipEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0); // version needed
    fields.writeUInt16LE(0x0800, 2); // UTF-8 names
    fields.writeUInt16LE(entry.method, 4);
    fields.writeUInt16LE(0x21, 8); // 1 January 1980
    fields.writeUInt32LE(entry.crc, 10);
    fields.writeUInt32LE(entry.packed.length, 14);
    fields.writeUInt32LE(entry.size, 18);
    fields.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), fields, name, entry.packed]);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    fields.copy(head, 6, 0, 24);
    head.writeUInt32LE(at, 42);
    central.push(head, name);
    chunks.push(local);
    at += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...chunks, directory, end]);
}
