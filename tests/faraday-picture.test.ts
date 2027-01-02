// The Faraday picture shared by the computer and the phone: only a clean, small, square JPEG is kept.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { createFaradayServer } from "../apps/daemon/src/server.ts";
import { cleanJpeg } from "../apps/daemon/src/faradayPicture.ts";
import { tempDir } from "./helpers.ts";

const segment = (marker: number, body: number[] | Buffer): Buffer => {
  const data = Buffer.from(body);
  return Buffer.concat([Buffer.from([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255]), data]);
};
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
const dqt = segment(0xdb, [0, ...new Array(64).fill(1)]);
const sof = (w: number, h: number, marker = 0xc0) => segment(marker, [8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]);
const dht = segment(0xc4, [0, 1, ...new Array(15).fill(0), 0]);
const sos = segment(0xda, [1, 1, 0, 0, 63, 0]);
const scan = Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]);
const jpeg = (...parts: Buffer[]) => Buffer.concat([SOI, ...parts, EOI]);
const plain = (w = 100, h = w) => jpeg(dqt, sof(w, h), dht, sos, scan);
const url = (bytes: Buffer, type = "image/jpeg") => `data:${type};base64,${bytes.toString("base64")}`;

test("metadata segments and anything after the picture are removed", () => {
  const dirty = Buffer.concat([
    jpeg(segment(0xe0, Buffer.from("JFIF\0SECRET")), segment(0xe1, Buffer.from("Exif\0\0SECRET")), segment(0xfe, Buffer.from("SECRET")), dqt, sof(100, 100), segment(0xed, Buffer.from("SECRET")), dht, sos, scan),
    Buffer.from("SECRET trailer"),
  ]);
  assert.deepEqual(cleanJpeg(dirty), plain());
  assert.deepEqual(cleanJpeg(plain(384)), plain(384));
  // Progressive pictures have more than one scan.
  const two = jpeg(dqt, sof(8, 8, 0xc2), dht, sos, scan, dht, sos, scan);
  assert.deepEqual(cleanJpeg(two), two);
});

test("anything that is not a small square JPEG, whole and well formed, is refused", () => {
  const bad: Record<string, Buffer> = {
    png: Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
    wide: plain(100, 99),
    big: plain(385),
    empty: plain(0),
    cut: plain().subarray(0, -3),
    noScan: jpeg(dqt, sof(10, 10), dht),
    noFrame: jpeg(dqt, dht, sos, scan),
    twoFrames: jpeg(dqt, sof(10, 10), sof(9000, 9000), dht, sos, scan),
    arithmetic: jpeg(dqt, sof(10, 10, 0xc9), dht, sos, scan),
    padded: jpeg(segment(0xdb, [0, ...new Array(64).fill(1), 83, 69, 67]), sof(10, 10), dht, sos, scan),
    paddedFrame: jpeg(dqt, segment(0xc0, [8, 0, 10, 0, 10, 1, 1, 0x11, 0, 83]), dht, sos, scan),
    longLength: Buffer.concat([SOI, Buffer.from([0xff, 0xdb, 0xff, 0xff, 0])]),
    secondPicture: Buffer.concat([SOI, SOI, EOI]),
  };
  for (const [name, bytes] of Object.entries(bad)) assert.equal(cleanJpeg(bytes), null, name);
});

test("the computer and the phone share one picture", async (t) => {
  const tmp = tempDir();
  const web = join(tmp.dir, "web");
  mkdirSync(web);
  writeFileSync(join(web, "index.html"), "<html></html>");
  const app = await createFaradayServer({ dataDir: join(tmp.dir, "data"), port: 0, seedSample: false, startScheduler: false, token: "the-key", webDist: web });
  t.after(async () => {
    const closed = app.close();
    app.server.closeAllConnections?.();
    await closed;
    tmp.cleanup();
  });
  const phoneKey = app.service.registry.createPairing("Pixel", "phone").token;
  const call = (key: string) => (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, any> }> =>
    new Promise((done, fail) => {
      const req = request({ host: "127.0.0.1", port: app.port, path, method, headers: { authorization: `Bearer ${key}` } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      });
      req.on("error", fail);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  const owner = call("the-key");
  const phone = call(phoneKey);
  const shown = async () => (await phone("GET", "/api/phone/state")).body.picture;

  assert.equal(await shown(), undefined);
  assert.deepEqual((await owner("GET", "/api/faraday-picture")).body, { ok: true });

  const dirty = jpeg(segment(0xe1, Buffer.from("Exif\0\0SECRET")), dqt, sof(100, 100), dht, sos, scan);
  assert.equal((await phone("PUT", "/api/phone/picture", { choice: "custom", url: url(dirty) })).status, 200);
  const kept = { choice: "custom", url: url(plain()) };
  assert.deepEqual(await shown(), kept);
  assert.deepEqual((await owner("GET", "/api/faraday-picture")).body.picture, kept);

  const huge = jpeg(dqt, sof(100, 100), dht, sos, Buffer.alloc(200 * 1024));
  for (const body of [
    {},
    { choice: "d" },
    { choice: "custom" },
    { choice: "custom", url: url(plain(), "image/png") },
    { choice: "custom", url: url(Buffer.from("not a picture")) },
    { choice: "custom", url: `${url(plain())}<script>` },
    { choice: "custom", url: url(huge) },
    { choice: "custom", url: "https://example.com/a.jpg" },
  ]) {
    assert.equal((await phone("PUT", "/api/phone/picture", body)).status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal((await owner("PUT", "/api/faraday-picture", body)).status, 400);
  }
  assert.deepEqual(await shown(), kept);

  assert.equal((await owner("PUT", "/api/faraday-picture", { choice: "b", url: url(plain()) })).status, 200);
  assert.deepEqual(await shown(), { choice: "b" });
  assert.equal((await phone("PUT", "/api/phone/picture", { choice: null })).status, 200);
  assert.equal(await shown(), undefined);
});
