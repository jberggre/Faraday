/**
 * Node's fetch gives up after 300 s without response headers, whatever the signal says, so a slow model
 * reply failed before the configured timeout. A longer wait goes through node:http, where only the signal ends it.
 */
import { request as httpRequest } from "node:http";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

/** Kept under Node's own 300 s so that the signal is always what ends a call. */
export const FETCH_WAIT_LIMIT_MS = 290_000;

export interface PostInit {
  method: string;
  headers: Record<string, string>;
  body: string;
}

export function modelFetch(url: string, init: PostInit, timeoutMs: number, signal: AbortSignal): Promise<Response> {
  if (timeoutMs <= FETCH_WAIT_LIMIT_MS) return fetch(url, { ...init, signal });
  return new Promise((resolvePromise, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const target = new URL(url);
    let response: IncomingMessage | undefined;
    const req = (target.protocol === "https:" ? httpsRequest : httpRequest)(target, { method: init.method, headers: { ...init.headers, "content-length": String(Buffer.byteLength(init.body)) } });
    // The caller gets the signal's own reason, as with fetch, also while the body is still arriving.
    const stop = (): void => {
      response?.destroy(signal.reason);
      req.destroy(signal.reason);
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
    req.on("close", () => { if (!response) signal.removeEventListener("abort", stop); });
    req.on("error", reject);
    req.on("response", (res) => {
      response = res;
      res.on("close", () => signal.removeEventListener("abort", stop));
      const status = res.statusCode ?? 502;
      const empty = status === 204 || status === 205 || status === 304;
      if (empty) res.resume();
      const headers = Object.entries(res.headers).flatMap(([name, value]) => (Array.isArray(value) ? value : [value ?? ""]).map((one): [string, string] => [name, one]));
      resolvePromise(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status, headers }));
    });
    req.end(init.body);
  });
}
