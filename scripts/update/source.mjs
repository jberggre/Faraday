// Where updates come from: published releases of Faraday's one public repository, over HTTPS. The repository is named by
// its number, which stays the same when it is renamed, and which nobody else can take over. A request sends nothing about
// this computer or its owner: no version, no name, no identifier.
export const REPOSITORY_ID = 1474959299;
const API = `https://api.github.com/repositories/${REPOSITORY_ID}`;
const HOSTS = new Set(["api.github.com", "codeload.github.com"]);
const TAG = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.]+))?$/;
const NOTES_LIMIT = 4000;
const ARCHIVE_LIMIT = 100 * 1024 * 1024;

export class UpdateError extends Error {}

export function parseVersion(text) {
  const found = TAG.exec(String(text).trim());
  return found ? { numbers: found.slice(1, 4).map(Number), pre: found[4] ? found[4].split(".") : [] } : null;
}

/** Semantic version order: below 0 when `a` is older than `b`. */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (let i = 0; i < 3; i++) if (x.numbers[i] !== y.numbers[i]) return x.numbers[i] - y.numbers[i];
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === q) continue;
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    const numeric = /^\d+$/;
    if (numeric.test(p) && numeric.test(q)) return Number(p) - Number(q);
    if (numeric.test(p) !== numeric.test(q)) return numeric.test(p) ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** Release notes are shown as plain text. Control characters could rewrite a terminal, so they are taken out. */
const plain = (text) => String(text ?? "").replace(/\r\n?/g, "\n").replace(/[^\P{C}\n\t]/gu, "").trim().slice(0, NOTES_LIMIT);

async function get(url, { fetchImpl = fetch, accept, timeoutMs }) {
  let next = new URL(url);
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop < 5; hop++) {
    if (next.protocol !== "https:" || !HOSTS.has(next.hostname)) throw new UpdateError(`Refused to fetch from ${next.protocol}//${next.hostname}.`);
    let res;
    try {
      res = await fetchImpl(next.href, { redirect: "manual", signal, headers: { accept, "user-agent": "faraday-update" } });
    } catch {
      throw new UpdateError("Could not reach GitHub. Check the internet connection and try again.");
    }
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (location) {
      next = new URL(location, next);
      continue;
    }
    if (res.status === 403 || res.status === 429) throw new UpdateError("GitHub is not answering requests from this network right now. Try again in an hour.");
    if (!res.ok) throw new UpdateError(`GitHub answered with an error (${res.status}). Try again later.`);
    return res;
  }
  throw new UpdateError("GitHub sent the request round in circles.");
}

/** Every published release, newest first. Drafts and tags that are not versions are left out. */
export async function listReleases(options = {}) {
  const res = await get(`${API}/releases?per_page=50`, { ...options, accept: "application/vnd.github+json", timeoutMs: 20_000 });
  let list;
  try {
    list = await res.json();
  } catch {
    throw new UpdateError("GitHub's answer could not be read. A network sign-in page can cause this.");
  }
  if (!Array.isArray(list)) throw new UpdateError("GitHub's answer could not be read.");
  return list
    .filter((r) => r && r.draft === false && r.published_at && parseVersion(r.tag_name))
    .map((r) => ({ tag: r.tag_name, version: r.tag_name.replace(/^v/, ""), prerelease: r.prerelease === true, publishedAt: String(r.published_at), notes: plain(r.body) }))
    .sort((a, b) => compareVersions(b.version, a.version));
}

/** Releases newer than `current`. A beta copy is offered betas too; a finished one only finished releases. */
export function newerThan(releases, current) {
  if (!parseVersion(current)) return [];
  const beta = parseVersion(current).pre.length > 0;
  return releases.filter((r) => compareVersions(r.version, current) > 0 && (beta || (!r.prerelease && !parseVersion(r.version).pre.length)));
}

export async function downloadRelease(release, options = {}) {
  if (!parseVersion(release.tag)) throw new UpdateError("That is not a release name.");
  const res = await get(`${API}/tarball/${release.tag}`, { ...options, accept: "application/vnd.github+json", timeoutMs: 300_000 });
  let bytes;
  try {
    bytes = Buffer.from(await res.arrayBuffer());
  } catch {
    throw new UpdateError("The download stopped part way. Try again.");
  }
  if (bytes.length === 0 || bytes.length > ARCHIVE_LIMIT) throw new UpdateError("The download is not the size a release should be.");
  return bytes;
}
