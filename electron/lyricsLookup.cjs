// Song lyrics from LRCLIB (https://lrclib.net), a free community lyrics
// database. The renderer can't reach the network (its CSP allows only the
// app), so lookups go through here: two read-only endpoints on one host, with
// the app named in User-Agent as LRCLIB asks, one request at a time, and its
// Retry-After honored when it's busy.

const HOST = "https://lrclib.net";
const ENDPOINTS = {
  get: { path: "/api/get", params: ["track_name", "artist_name", "album_name", "duration"] },
  search: { path: "/api/search", params: ["q", "track_name", "artist_name", "album_name"] },
};
const TIMEOUT_MS = 12_000;
const MAX_BYTES = 4 * 1024 * 1024;
// LRCLIB asks batch clients to leave a gap between requests.
const GAP_MS = 300;

function lookupError(message, code, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function cleanParams(endpoint, input = {}) {
  const params = new URLSearchParams();
  for (const key of endpoint.params) {
    const value = input[key];
    if (value === undefined || value === null || value === "") continue;
    if (key === "duration") {
      const seconds = Math.round(Number(value));
      if (seconds >= 1 && seconds <= 3600) params.set(key, String(seconds));
      continue;
    }
    params.set(key, String(value).slice(0, 300));
  }
  return params;
}

function createLyricsLookup({ version = "", fetchImpl = globalThis.fetch } = {}) {
  const userAgent = `Autochart${version ? ` v${version}` : ""} (https://github.com/dvar0/autochart)`;
  let chain = Promise.resolve();
  let lastAt = 0;
  let busyUntil = 0;

  async function send(name, input) {
    const endpoint = ENDPOINTS[name];
    if (!endpoint) throw lookupError("Unknown lyrics request.", "bad-request");
    const params = cleanParams(endpoint, input);
    if (name === "get" && (!params.get("track_name") || !params.get("artist_name"))) return null;
    if (name === "search" && !params.get("q") && !params.get("track_name")) return [];
    if (Date.now() < busyUntil) {
      throw lookupError("LRCLIB is busy.", "busy", { retryAfter: Math.ceil((busyUntil - Date.now()) / 1000) });
    }
    const wait = lastAt + GAP_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    lastAt = Date.now();
    let response;
    try {
      response = await fetchImpl(`${HOST}${endpoint.path}?${params}`, {
        headers: { "User-Agent": userAgent, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw lookupError("Couldn't reach LRCLIB.", "offline");
    }
    if (response.status === 404) return name === "get" ? null : [];
    if (response.status === 429) {
      const seconds = Math.min(600, Math.max(1, Number(response.headers.get("retry-after")) || 30));
      busyUntil = Date.now() + seconds * 1000 * (1 + Math.random() * 0.3);
      throw lookupError("LRCLIB is busy.", "busy", { retryAfter: seconds });
    }
    if (!response.ok) throw lookupError(`LRCLIB answered ${response.status}.`, "failed");
    const length = Number(response.headers.get("content-length")) || 0;
    if (length > MAX_BYTES) throw lookupError("LRCLIB's answer was too big.", "failed");
    const text = await response.text();
    if (text.length > MAX_BYTES) throw lookupError("LRCLIB's answer was too big.", "failed");
    try {
      return JSON.parse(text);
    } catch {
      throw lookupError("LRCLIB's answer couldn't be read.", "failed");
    }
  }

  // One request at a time, in the order asked.
  function request(name, input) {
    const run = chain.then(() => send(name, input));
    chain = run.catch(() => {});
    return run;
  }

  return { request };
}

module.exports = { createLyricsLookup };
