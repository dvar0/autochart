// Model files for the browser engine: fetched once, then served from the
// browser's Cache Storage, so a model downloads a single time per browser.
// Works in the page and in the engine worker (both have `caches`).
//
// A file the catalog (engine/catalog.json) pins is stored by its content, at
// <origin>/__autochart-blob/<sha256>: the same bytes are stored once, whichever
// model folder or repository they came from (the stem model and the beat
// finder are shared by every part). Files the catalog doesn't list (a
// development model folder) are stored by URL and trusted by it.

import catalog from "../catalog.json" with { type: "json" };
import { manifestComponents, mergeComponentManifests, graphFile } from "../lib/onnx/manifest.mjs";
import {
  componentClosure, componentFiles, componentOptionalRequires, componentRepo, componentsById as catalogComponentsById,
  downloadPlan, repoBaseUrl, uniqueBytes,
} from "../../shared/modelCatalog.js";

const CACHE_NAME = "autochart-models-v1";
const HASH_HEADER = "X-Autochart-Sha256";
const BLOB_PATH = "/__autochart-blob/";

const COMPONENTS = catalogComponentsById(catalog);
// Every pinned file by its catalog path ("<folder>/<file>", nested paths too).
const PINS = new Map(catalog.components.flatMap((component) =>
  (component.files || []).filter((file) => file.source === "remote").map((file) => [file.path, { ...file, component: component.id }])));
const PINNED_SHAS = new Set([...PINS.values()].map((file) => file.sha256));
const PINNED_SIZES = new Map([...PINS.values()].map((file) => [file.sha256, Number(file.size) || 0]));
const pinnedBytes = (shas) => shas.reduce((sum, sha) => sum + (PINNED_SIZES.get(sha) || 0), 0);
// The components each pinned file's bytes belong to: the same bytes can be in
// several (the mel graph in the older models and in mel-80-1, the vocals
// models' tokenizer files).
const OWNERS = new Map();
for (const file of PINS.values()) {
  if (!OWNERS.has(file.sha256)) OWNERS.set(file.sha256, new Set());
  OWNERS.get(file.sha256).add(file.component);
}
// The models (a part, or an older model): what a user downloads and removes.
// The rest are shared pieces they require or can use.
const isModel = (component) => Boolean((component?.generatorIds || []).length) || componentRepo(component) === "legacy";
const MODEL_IDS = catalog.components.filter(isModel).map((component) => component.id);

// Where model folders come from: one forced base for every folder (the dev
// server's /models/, VITE_AUTOCHART_MODELS_URL), or, when none is set, each
// component's repository at the revision the catalog pins.
let modelSource = "";
export function setModelSource(base) {
  modelSource = base ? new URL(String(base), globalThis.location?.href).href.replace(/\/+$/, "") : "";
}
export function getModelSource() {
  return modelSource;
}

// A model folder's URL (with a trailing slash): a catalog component's (or an
// older model's folder) in its repository (null while that repository isn't
// published), any other folder under the forced base (null without one).
export function componentBaseUrl(id) {
  const component = COMPONENTS.get(id) || COMPONENTS.get(componentsOfFolder(id)[0]);
  const base = component ? repoBaseUrl(catalog, componentRepo(component), modelSource) : modelSource || null;
  return base ? `${base}/${encodeURIComponent(id)}/` : null;
}

// The catalog pin a URL names: the longest end of its path that's a catalog
// path. Model URLs are always <base>/<catalog path>.
function pinOf(url) {
  const parts = new URL(url, globalThis.location?.href).pathname.split("/").map(decodeURIComponent);
  for (let start = 0; start < parts.length; start += 1) {
    const pin = PINS.get(parts.slice(start).join("/"));
    if (pin) return pin;
  }
  return null;
}

function expectedSha256(url) {
  return pinOf(url)?.sha256 || null;
}

// The model a file URL's bytes belong to, as the page names it while it
// downloads ("Fretformer 3 Drums", "Mel features"): "" for a folder the
// catalog doesn't list.
export function componentLabelOf(url) {
  const pin = pinOf(url);
  return (pin && COMPONENTS.get(pin.component)?.label) || "";
}

function blobKey(sha256) {
  return new URL(`${BLOB_PATH}${sha256}`, globalThis.location?.origin || "https://autochart.invalid").href;
}

function isBlobKey(key) {
  return new URL(key).pathname.startsWith(BLOB_PATH);
}

async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fileName(url) {
  return decodeURIComponent(new URL(url).pathname.split("/").pop());
}

class ModelMismatchError extends Error {
  constructor(url) {
    super(`${fileName(url)} on the model host doesn't match this version of Autochart. Reload the page and try again.`);
    this.name = "ModelMismatchError";
    this.code = "model_mismatch";
  }
}

let cachePromise = null;

function openCache() {
  if (!globalThis.caches) return Promise.resolve(null);
  cachePromise ??= caches.open(CACHE_NAME).catch(() => null);
  return cachePromise;
}

function cacheKey(url) {
  return new URL(url, globalThis.location?.href).href;
}

// Room the browser gives this site, in bytes: { free, quota, usage }, or null
// when it won't say. Browsers estimate, so treat it as a guide.
export async function storageRoom() {
  try {
    const { quota, usage } = await globalThis.navigator.storage.estimate();
    if (!Number.isFinite(quota) || quota <= 0) return null;
    const used = Number.isFinite(usage) ? usage : 0;
    return { free: Math.max(0, quota - used), quota, usage: used };
  } catch {
    return null;
  }
}

function megabytes(bytes) {
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

// Thrown when the device has no room for a model. needed and free are bytes
// (free is null when the browser didn't say).
export class StorageFullError extends Error {
  constructor(needed, free) {
    super(free == null
      ? "There isn't enough space on this device for the model. Free up space, or remove models in Settings."
      : `There isn't enough space on this device for the model: it needs ${megabytes(needed)}, about ${megabytes(free)} is free. Free up space, or remove models in Settings.`);
    this.name = "StorageFullError";
    this.code = "storage_full";
    this.needed = needed;
    this.free = free;
  }
}

function isQuotaError(err) {
  return err?.name === "QuotaExceededError" || err?.code === 22;
}

// Models take some room beyond their bytes once stored.
const STORAGE_MARGIN = 1.05;

// Whether bytes fit in a storageRoom() estimate (true when there's none).
export function fitsInRoom(bytes, room) {
  return !room || !bytes || bytes * STORAGE_MARGIN <= room.free;
}

// Throws StorageFullError when bytes won't fit, by the browser's estimate.
export async function checkStorageRoom(bytes) {
  const room = await storageRoom();
  if (!fitsInRoom(bytes, room)) throw new StorageFullError(bytes, room.free);
}

// Whether a cached response is the file this version of the app expects.
function isCurrent(key, response) {
  if (isBlobKey(key)) return response.headers.get(HASH_HEADER) === new URL(key).pathname.slice(BLOB_PATH.length);
  const expected = expectedSha256(key);
  return !expected || response.headers.get(HASH_HEADER) === expected;
}

// Files cached by URL before the content store (this cache's first layout):
// the ones holding pinned bytes move to their content key, so a model
// downloaded before keeps working and nothing is stored twice. Copies of
// other model versions are removed. Done once per page or worker.
let migrated = null;
function migrateUrlKeys(cache) {
  migrated ??= (async () => {
    if (!cache) return;
    for (const request of await cache.keys()) {
      if (isBlobKey(request.url)) continue;
      const response = await cache.match(request);
      const sha256 = response?.headers.get(HASH_HEADER) || "";
      if (sha256 && PINNED_SHAS.has(sha256)) {
        const key = blobKey(sha256);
        if (!(await cache.match(key))) await cache.put(key, response);
        await cache.delete(request);
      } else if (response && !isCurrent(request.url, response)) {
        await cache.delete(request);
      }
    }
  })().catch(() => {});
  return migrated;
}

async function openStore() {
  const cache = await openCache();
  await migrateUrlKeys(cache);
  return cache;
}

// Where a file's bytes are kept: its content key when the catalog pins it.
function storeKey(url) {
  const pin = pinOf(url);
  return pin ? blobKey(pin.sha256) : cacheKey(url);
}

// The cached copy of a file, or null. A copy from another model version is
// removed: nothing can use it, and it holds room.
async function cachedCopy(cache, url) {
  const key = storeKey(url);
  const hit = cache && (await cache.match(key));
  if (!hit) return null;
  if (isCurrent(key, hit)) return hit;
  await cache.delete(key).catch(() => {});
  return null;
}

export async function isCached(url) {
  return Boolean(await cachedCopy(await openStore(), cacheKey(url)));
}

// The sha256 of every pinned file in the browser (a cheap listing: no file
// is read).
async function cachedShas(cache) {
  const shas = new Set();
  if (!cache) return shas;
  for (const request of await cache.keys()) {
    if (isBlobKey(request.url)) shas.add(new URL(request.url).pathname.slice(BLOB_PATH.length));
  }
  return shas;
}

// Cached with its size, so adding up the cache never has to read the files,
// and its hash when the catalog lists one.
function cachedResponse(bytes, sha256 = null) {
  return new Response(bytes, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(bytes.length),
      ...(sha256 ? { [HASH_HEADER]: sha256 } : {}),
    },
  });
}

// The bytes' hash when the catalog expects one; throws when they differ.
async function verifiedSha256(key, bytes) {
  const expected = expectedSha256(key);
  if (!expected) return null;
  if ((await sha256Hex(bytes)) !== expected) throw new ModelMismatchError(key);
  return expected;
}

// A dropped connection is retried this many times, after these pauses (ms).
const RETRY_PAUSES = [1000, 2500, 5000];

class DownloadError extends Error {
  constructor(key, status) {
    super(`Couldn't download ${fileName(key)} (${status})`);
    this.status = status;
  }
}

// Worth another try: a dropped connection (fetch throws a TypeError) or a
// busy host. A missing or forbidden file stays missing.
function isRetryable(err) {
  if (err instanceof DownloadError) return err.status >= 500 || err.status === 429 || err.status === 408;
  return err?.name === "TypeError";
}

// The file's bytes from the network. When the connection drops, it tries
// again from the bytes it already has (or from the start, if the host won't
// resume); the hash check afterwards covers the joined copy.
async function download(key, onProgress, { pauses = RETRY_PAUSES } = {}) {
  let chunks = [];
  let loaded = 0;
  let total = 0;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await fetch(key, loaded ? { headers: { Range: `bytes=${loaded}-` } } : undefined);
      // Dropped after the last byte: nothing is left to fetch.
      if (loaded && response.status === 416 && total && loaded >= total) break;
      if (!response.ok) throw new DownloadError(key, response.status);
      if (loaded && response.status !== 206) {
        chunks = [];
        loaded = 0;
      }
      const whole = /\/(\d+)\s*$/.exec(response.headers.get("Content-Range") || "");
      total = whole ? Number(whole[1]) : loaded + (Number(response.headers.get("Content-Length")) || 0);
      if (!response.body) {
        const rest = new Uint8Array(await response.arrayBuffer());
        chunks.push(rest);
        loaded += rest.length;
      } else {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          loaded += value.length;
          onProgress?.({ loaded, total });
        }
      }
      break;
    } catch (err) {
      if (attempt >= pauses.length || !isRetryable(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, pauses[attempt]));
    }
  }
  const bytes = new Uint8Array(loaded);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

// The file's bytes, from the cache or the network. onProgress gets
// { loaded, total } while the file downloads.
export async function fetchModelFile(url, { onProgress = null, retryPauses } = {}) {
  const key = cacheKey(url);
  const cache = await openStore();
  const hit = await cachedCopy(cache, key);
  if (hit) return new Uint8Array(await hit.arrayBuffer());

  // A file a run asks for that isn't in yet (a CPU build after a WebGPU
  // failure) checks for room first, as a download does.
  const pin = pinOf(key);
  if (pin) await checkStorageRoom(pin.size);
  let bytes;
  try {
    bytes = await download(key, onProgress, { pauses: retryPauses });
  } catch (err) {
    if (err?.name === "TypeError") {
      throw new Error(`${fileName(key)} isn't downloaded yet, and the model host can't be reached. Connect to the internet and try again.`);
    }
    throw err;
  }
  const sha256 = await verifiedSha256(key, bytes);
  if (cache) {
    try {
      await cache.put(storeKey(key), cachedResponse(bytes, sha256));
    } catch (err) {
      // Out of room: stop, rather than download it again on every run.
      if (isQuotaError(err)) throw new StorageFullError(bytes.length, (await storageRoom())?.free ?? null);
      // Storage unavailable (some private windows): it downloads each time.
    }
  }
  return bytes;
}

export async function fetchModelJson(url) {
  return JSON.parse(new TextDecoder().decode(await fetchModelFile(url)));
}

// One folder's manifest.json. A pinned one comes from the browser when it's
// there (it can't have changed: its hash is pinned), else from the network.
// Any other comes from the network when it can be reached (so a changed
// development model is picked up), else from the cached copy. null when
// neither has it (offlineOnly: only the browser is asked).
async function folderManifest(baseUrl, { offlineOnly = false } = {}) {
  const url = new URL("manifest.json", baseUrl).href;
  const pinned = Boolean(pinOf(url));
  const cache = await openStore();
  let bytes = null;
  let mismatch = null;
  if (pinned) {
    const hit = await cachedCopy(cache, url);
    if (hit) bytes = new Uint8Array(await hit.arrayBuffer());
  }
  if (!bytes && !offlineOnly) {
    try {
      const response = await fetch(url, { cache: "no-cache" });
      if (response.ok) {
        const fetched = new Uint8Array(await response.arrayBuffer());
        try {
          const sha256 = await verifiedSha256(url, fetched);
          bytes = fetched;
          try { await cache?.put(storeKey(url), cachedResponse(bytes, sha256)); } catch { /* not cached, fine */ }
        } catch (err) {
          mismatch = err;
        }
      }
    } catch { /* offline: use the cached copy */ }
  }
  if (!bytes && !pinned) {
    const hit = await cachedCopy(cache, url);
    if (hit) bytes = new Uint8Array(await hit.arrayBuffer());
  }
  if (!bytes) {
    if (mismatch) throw mismatch;
    if (offlineOnly) return null;
    throw new Error(`Couldn't reach the model at ${baseUrl}`);
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

function folderUrlOf(value) {
  return new URL(String(value).endsWith("/") ? String(value) : `${value}/`, globalThis.location?.href).href;
}

// A component's files in the browser: all of them for the device policy
// (see partStatus), or some.
function componentCached(id, shas, devices) {
  const files = componentFiles(catalog, [id], { devices, remoteOnly: true });
  return files.length > 0 && files.every((file) => shas.has(file.sha256));
}

// A model folder's manifest merged with the components it names (see
// mergeComponentManifests): manifest.baseUrl is the folder's own URL (its
// tables and other files), manifest.componentBaseUrls each component's.
// Required components are always merged. An optional one (another beat
// finder) is merged when `optional` names it or it's already in the browser;
// `optional` may also name a component the folder doesn't list (a model
// borrowing the masked-diffusion beat finder).
export async function loadModelManifest(folderUrl, { offlineOnly = false, optional = [] } = {}) {
  const baseUrl = folderUrlOf(folderUrl);
  const part = await folderManifest(baseUrl, { offlineOnly });
  if (!part) return null;
  const { required, optional: listed } = manifestComponents(part);
  const asked = (Array.isArray(optional) ? optional : []).filter((id) => id && !required.includes(id));
  const shas = await cachedShas(await openStore());
  const components = [];
  const componentBaseUrls = {};
  const add = async (id, mustHave) => {
    const url = componentBaseUrl(id);
    const manifest = url ? await folderManifest(url, { offlineOnly }).catch((err) => {
      if (mustHave) throw err;
      return null;
    }) : null;
    if (!manifest) {
      if (mustHave) throw new Error(`The model files ${id} can't be downloaded yet.`);
      return;
    }
    components.push({ id, manifest });
    componentBaseUrls[id] = url;
  };
  for (const id of required) await add(id, true);
  for (const id of [...new Set([...listed, ...asked])]) {
    if (asked.includes(id) || componentCached(id, shas, null) || componentCached(id, shas, "webgpu") || componentCached(id, shas, "cpu")) {
      await add(id, false);
    }
  }
  const manifest = components.length || required.length || listed.length
    ? mergeComponentManifests(part, components)
    : { ...part };
  manifest.baseUrl = baseUrl;
  manifest.componentBaseUrls = componentBaseUrls;
  return manifest;
}

// Graphs the browser never loads: Demucs' STFTs run in JS (stft.mjs).
const UNUSED_ROLES = new Set(["demucs-analysis-stft", "demucs-synthesis-istft"]);

// The URL of one of a graph's files: from its component's folder, or the
// model folder's own.
export function graphFileUrl(manifest, graph, file) {
  const base = graph?.component ? manifest.componentBaseUrls?.[graph.component] : manifest.baseUrl;
  if (!base) throw new Error(`The model files ${graph.component} aren't loaded.`);
  return new URL(file, base).href;
}

// A graph's file URLs: the build each device in `devices` loads (every build
// when devices is null).
function graphUrls(manifest, graph, devices = null) {
  const files = devices
    ? devices.map((device) => graphFile(graph, device))
    : [graph.file, ...Object.values(graph.deviceFiles || {})];
  return [...new Set(files)].map((file) => graphFileUrl(manifest, graph, file));
}

function normalizeDevices(devices) {
  if (!devices) return null;
  const list = (Array.isArray(devices) ? devices : [devices]).map((device) => (device === "webgpu" ? "webgpu" : "cpu"));
  return [...new Set(list)];
}

// Every file URL a model's manifest points at (graphs, tables and a
// tokenizer's files), for the devices given (every build without). Graphs
// whose weights sit in a file beside them (<graph>.data) add it once the host
// is asked (externalDataFiles).
export function modelFiles(manifest, { devices = null } = {}) {
  const wanted = normalizeDevices(devices);
  const urls = new Set();
  for (const graph of Object.values(manifest?.graphs || {})) {
    if (!graph?.file || UNUSED_ROLES.has(graph.role)) continue;
    for (const url of graphUrls(manifest, graph, wanted)) urls.add(url);
  }
  const own = (file) => urls.add(new URL(file, manifest.baseUrl).href);
  for (const stage of Object.values(manifest?.stages || {})) {
    for (const [key, value] of Object.entries(stage || {})) {
      if (value && typeof value === "object" && typeof value.file === "string") own(value.file);
      if (key === "tokenizer" && value && typeof value === "object") {
        for (const file of Object.values(value)) if (typeof file === "string") own(file);
      }
    }
  }
  return [...urls];
}

// Whether a graph keeps its weights in <graph>.data beside it (the large
// vocals graphs do). The catalog says so for the files it pins; for others
// the model host is asked once per file and the answer remembered, and a copy
// already in the browser answers without asking.
const externalData = new Map();
export function hasExternalData(graphUrl) {
  const url = `${cacheKey(graphUrl)}.data`;
  if (pinOf(graphUrl)) return Promise.resolve(Boolean(pinOf(url)));
  if (!externalData.has(url)) {
    externalData.set(url, (async () => {
      if (await isCached(url)) return true;
      try {
        const head = await fetch(url, { method: "HEAD" });
        return head.ok;
      } catch {
        return false;
      }
    })());
  }
  return externalData.get(url);
}

// The <graph>.data files of these graph URLs (see hasExternalData).
async function externalDataFiles(manifest, urls) {
  const graphs = new Set(Object.values(manifest?.graphs || {}).flatMap((graph) => (graph?.file ? graphUrls(manifest, graph) : [])));
  const found = await Promise.all(urls.filter((url) => graphs.has(url)).map(async (url) =>
    ((await hasExternalData(url)) ? `${url}.data` : null)));
  return found.filter(Boolean);
}

// The file URLs stem separation needs: the Demucs graphs or the mel stem model,
// and the mel graph that turns the stems into the mel tables kept in their
// place.
export function separationFiles(manifest, { devices = null } = {}) {
  return Object.values(manifest?.graphs || {})
    .filter((graph) => graph?.file && !UNUSED_ROLES.has(graph.role) &&
      (String(graph.role || "").startsWith("demucs-") || graph.role === "mel-stems" || graph.role === "transcriber-mel"))
    .flatMap((graph) => graphUrls(manifest, graph, normalizeDevices(devices)));
}

// The file URLs of a model's graphs with these roles.
export function roleFiles(manifest, roles, { devices = null } = {}) {
  const wanted = new Set(roles);
  return Object.values(manifest?.graphs || {})
    .filter((graph) => graph?.file && wanted.has(graph.role))
    .flatMap((graph) => graphUrls(manifest, graph, normalizeDevices(devices)));
}

// A file's size: pinned, or from the host.
async function fileSize(url) {
  const pin = pinOf(url);
  if (pin) return Number(pin.size) || 0;
  try {
    const head = await fetch(url, { method: "HEAD" });
    return Number(head.headers.get("Content-Length")) || 0;
  } catch {
    return 0;
  }
}

// The files a model still needs (or only the listed URLs), with their sizes:
// { urls, sizes, total }. Bytes another file already brought (the same
// content in another folder) aren't fetched or counted again.
export async function missingModelFiles(manifest, { only = null, devices = null } = {}) {
  const cache = await openStore();
  const listed = [...new Set(only || modelFiles(manifest, { devices }))];
  const urls = [];
  const seen = new Set();
  for (const url of [...listed, ...(await externalDataFiles(manifest, listed))]) {
    const key = storeKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!(await cachedCopy(cache, url))) urls.push(url);
  }
  const sizes = await Promise.all(urls.map(fileSize));
  return { urls, sizes, total: sizes.reduce((sum, n) => sum + n, 0) };
}

// The repository base a URL was fetched from, for the download count (each
// repository's meta.yaml, see the desktop installer).
function repoBaseOf(url) {
  const pin = pinOf(url);
  if (!pin) return modelSource || null;
  return repoBaseUrl(catalog, componentRepo(COMPONENTS.get(pin.component)), modelSource);
}

// Fetches these URLs into the browser. A download that runs out of room
// gives back what it added (never files that were already in: another model
// may use them) and throws StorageFullError.
async function fetchAll(urls, sizes, total, onProgress) {
  if (!urls.length) return { downloaded: 0, bytes: 0, fetchedFrom: [] };
  await checkStorageRoom(total);
  const added = [];
  const fetchedFrom = new Set();
  let done = 0;
  try {
    for (const [i, url] of urls.entries()) {
      const file = decodeURIComponent(url.split("/").pop());
      const label = componentLabelOf(url);
      await fetchModelFile(url, {
        onProgress: ({ loaded }) => onProgress?.({ loaded: done + loaded, total, file, label }),
      });
      added.push(storeKey(url));
      const base = repoBaseOf(url);
      if (base) fetchedFrom.add(base);
      done += sizes[i];
    }
  } catch (err) {
    if (err?.code === "storage_full") {
      const cache = await openStore();
      await Promise.all(added.map((key) => cache?.delete(key).catch(() => {})));
      throw new StorageFullError(total, err.free);
    }
    throw err;
  }
  return { downloaded: urls.length, bytes: total, fetchedFrom: [...fetchedFrom] };
}

// Downloads whatever the model's manifest needs that isn't in the browser
// yet (for the devices given, or every build), or only the listed URLs.
// onProgress gets { loaded, total, file, label } in bytes across the missing
// files (label: the model the file being fetched belongs to, see
// componentLabelOf).
export async function ensureModelFiles(manifest, { onProgress = null, only = null, devices = null } = {}) {
  const { urls, sizes, total } = await missingModelFiles(manifest, { only, devices });
  return fetchAll(urls, sizes, total, onProgress);
}

// The catalog components a model folder is (a part's id, or the legacy
// model a generator's folder holds).
function componentsOfFolder(folder) {
  if (COMPONENTS.has(folder)) return [folder];
  return catalog.components.filter((component) =>
    (component.files || []).some((file) => file.source === "remote" && file.path.startsWith(`${folder}/`))).map((component) => component.id);
}

// The files that show a component is in the browser: bytes no other
// component has (a shared file can be in for another model), other than its
// manifest.json, which a status check may fetch alone. A component with no
// such file goes by its unique files.
function distinctFiles(id) {
  const unique = componentFiles(catalog, [id], { remoteOnly: true }).filter((file) => OWNERS.get(file.sha256)?.size === 1);
  const weights = unique.filter((file) => file.path.split("/").pop() !== "manifest.json");
  return weights.length ? weights : unique;
}

// Whether any of a component is in the browser (all of it, or some).
function componentPresent(id, shas) {
  return distinctFiles(id).some((file) => shas.has(file.sha256));
}

// The pinned bytes (by sha256) in the browser that removing these model
// components drops: theirs, and the shared pieces' (what they require or can
// use), unless a model left in the browser needs them. A model is left when
// some of its own bytes are in (componentPresent); what it requires stays, and
// so do the components it can use that are in (Beat This for a part), except
// an older model's: it borrows the masked-diffusion beat finder only while a
// newer model that requires it is in. So removing the last model
// frees all it used, bytes another component merely shares (the mel graph an
// older model also has) keep nothing alive, and other models' files aren't
// touched.
function removalPlan(removing, shas) {
  const left = MODEL_IDS.filter((id) => !removing.has(id) && componentPresent(id, shas));
  const keep = new Set(componentClosure(catalog, left));
  for (const id of [...keep]) {
    if (componentRepo(COMPONENTS.get(id)) === "legacy") continue;
    for (const optional of componentOptionalRequires(COMPONENTS.get(id))) {
      if (!removing.has(optional) && componentPresent(optional, shas)) keep.add(optional);
    }
  }
  const kept = new Set(componentFiles(catalog, [...keep], { remoteOnly: true }).map((file) => file.sha256));
  const gone = new Set([
    ...removing,
    ...catalog.components.filter((component) => !isModel(component) && !keep.has(component.id)).map((component) => component.id),
  ]);
  return [...shas].filter((sha) => !kept.has(sha) && [...(OWNERS.get(sha) || [])].some((id) => gone.has(id)));
}

// Bytes removing these model folders frees in the browser.
export async function removalBytes(folders) {
  const shas = await cachedShas(await openStore());
  return pinnedBytes(removalPlan(new Set(folders.flatMap(componentsOfFolder)), shas));
}

// Whether some of a model folder's own files are in the browser (not only
// bytes it shares with another model).
export async function modelInBrowser(folder) {
  const shas = await cachedShas(await openStore());
  return componentsOfFolder(folder).some((id) => componentPresent(id, shas));
}

// Whether the catalog pins a model folder's files (so removing it is
// reference-counted).
export function isCatalogFolder(folder) {
  return componentsOfFolder(folder).length > 0;
}

// Whether a model folder is a catalog component with a folder of its own, so
// its status and download come from the catalog alone. (The older models'
// folders also hold graphs the browser never loads; they go by manifest.)
export function isComponentFolder(folder) {
  const component = COMPONENTS.get(folder);
  return Boolean(component) && componentRepo(component) !== "legacy";
}

// The download count file of each repository a model folder's files come from.
export function downloadCountUrls(folder) {
  const own = componentsOfFolder(folder);
  if (!own.length) return modelSource ? [`${modelSource}/meta.yaml`] : [];
  const bases = new Set(componentClosure(catalog, own).map((id) => repoBaseUrl(catalog, componentRepo(COMPONENTS.get(id)), modelSource)).filter(Boolean));
  return [...bases].map((base) => `${base}/meta.yaml`);
}

// How much of a model is in the browser, from the catalog alone (offline,
// nothing read): for the files its devices load, the components it needs
// with what they require. { status: "ready"|"partial"|"missing", downloaded,
// files, cachedFiles, bytes (what removing it frees), missingOwnBytes,
// missingSharedBytes, missingBytes, componentIds }. "partial" is a model with
// some of its own files in; one never downloaded is "missing", even when the
// shared pieces (or bytes another model also has) are in.
export async function partStatus(folder, { devices = null } = {}) {
  const shas = await cachedShas(await openStore());
  const own = componentsOfFolder(folder);
  const wanted = normalizeDevices(devices);
  const plan = downloadPlan(catalog, own, { devices: wanted, has: (file) => shas.has(file.sha256) });
  const files = componentFiles(catalog, plan.componentIds, { devices: wanted, remoteOnly: true });
  const unique = new Map(files.map((file) => [file.sha256, file]));
  const cachedFiles = [...unique.keys()].filter((sha) => shas.has(sha)).length;
  const downloaded = cachedFiles === unique.size;
  return {
    status: downloaded ? "ready" : own.some((id) => componentPresent(id, shas)) ? "partial" : "missing",
    downloaded,
    files: unique.size,
    cachedFiles,
    bytes: pinnedBytes(removalPlan(new Set(own), shas)),
    missingOwnBytes: plan.ownBytes,
    missingSharedBytes: plan.sharedBytes,
    missingBytes: plan.totalBytes,
    componentIds: plan.componentIds,
  };
}

// Downloads catalog components (and what they require) for these devices,
// straight from the catalog's file list: what Settings' Download does.
export async function downloadComponents(ids, { devices = null, onProgress = null } = {}) {
  const shas = await cachedShas(await openStore());
  const plan = downloadPlan(catalog, ids, { devices: normalizeDevices(devices), has: (file) => shas.has(file.sha256) });
  const unique = [...new Map(plan.files.map((file) => [file.sha256, file])).values()];
  const urls = [];
  for (const file of unique) {
    const base = repoBaseUrl(catalog, componentRepo(COMPONENTS.get(file.component)), modelSource);
    if (!base) throw new Error(`${COMPONENTS.get(file.component)?.label || file.component} can't be downloaded yet.`);
    urls.push(`${base}/${file.path.split("/").map(encodeURIComponent).join("/")}`);
  }
  return fetchAll(urls, unique.map((file) => Number(file.size) || 0), uniqueBytes(unique), onProgress);
}

// How much of a model folder is in the browser: { files, cachedFiles }.
export async function modelFolderStatus(manifest, { devices = null } = {}) {
  const listed = modelFiles(manifest, { devices });
  const files = [...listed, ...(await externalDataFiles(manifest, listed))];
  let cachedFiles = 0;
  for (const file of files) {
    if (await isCached(file)) cachedFiles += 1;
  }
  return { files: files.length, cachedFiles };
}

// The cached files' total size in bytes, their keys, and each one's size.
// Copies from another model version don't count: they're replaced on use.
// Shared bytes are stored, and so counted, once.
export async function cachedModelSummary() {
  const cache = await openStore();
  if (!cache) return { bytes: 0, urls: [], sizes: {} };
  const keys = await cache.keys();
  let bytes = 0;
  const sizes = {};
  for (const request of keys) {
    const response = await cache.match(request);
    if (!response || !isCurrent(request.url, response)) continue;
    const length = Number(response.headers.get("Content-Length"));
    const size = Number.isFinite(length) && length > 0 ? length : (await response.clone().blob()).size;
    sizes[request.url] = size;
    bytes += size;
  }
  return { bytes, urls: Object.keys(sizes), sizes };
}

// Removes models from the browser: the components of these folders, and
// every shared piece no model left in the browser needs (see removalPlan),
// never a file another model still uses. Files cached by URL under the
// folders go too.
export async function removeModels(folders) {
  const cache = await openStore();
  if (!cache) return;
  const removing = new Set(folders.flatMap(componentsOfFolder));
  const drop = removalPlan(removing, await cachedShas(cache));
  await Promise.all(drop.map((sha) => cache.delete(blobKey(sha))));
  await removeModelFolders(folders, cache);
}

async function removeModelFolders(folders, cache) {
  const bases = folders.map((folder) => componentBaseUrl(folder)).filter(Boolean);
  const keys = await cache.keys();
  await Promise.all(keys.filter((request) => bases.some((base) => request.url.startsWith(base))).map((request) => cache.delete(request)));
}

// Removes a model folder's files cached by URL (a folder the catalog doesn't
// list).
export async function removeModelFolder(folderUrl) {
  const cache = await openStore();
  if (!cache) return;
  const base = cacheKey(folderUrlOf(folderUrl));
  const keys = await cache.keys();
  await Promise.all(keys.filter((request) => request.url.startsWith(base)).map((request) => cache.delete(request)));
}

// Empties the cache rather than deleting it: the engine worker keeps the
// cache it opened, and files put in a deleted cache are lost.
export async function clearModelCache() {
  const cache = await openCache();
  if (!cache) return;
  const keys = await cache.keys();
  await Promise.all(keys.map((request) => cache.delete(request)));
}
