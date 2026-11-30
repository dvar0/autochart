// The browser model store (engine/web/modelStore.mjs) over a fake Cache
// Storage and model host: files stored once by content, models cached by URL
// before that reused, status and sizes from the catalog alone, the builds a
// device loads, optional components, a download that runs out of room giving
// back only what it added, and removal that keeps what another model uses.
// The store reads a small catalog made here in place of engine/catalog.json.
//   node scripts/test-web-model-store.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

let assertions = 0;
const pass = () => { assertions += 1; };
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const text = (value) => new TextEncoder().encode(typeof value === "string" ? value : `${JSON.stringify(value)}\n`);

// ---- the test catalog and the files the hosts serve ----

const LEGACY_REV = "a".repeat(40);
const AUDIO_REV = "b".repeat(40);
const beatBytes = text("shared beat finder graph");
const bodies = {
  "old/manifest.json": text({ graphs: { beat: { role: "beat-this-core", file: "beat.bin" } } }),
  "old/beat.bin": beatBytes,
  "stems-1/manifest.json": text({ graphs: { stems: { role: "stem-student", file: "stems.onnx" } }, stages: { stems: { channels: 6 } } }),
  "stems-1/stems.onnx": text("stem model ".repeat(40)),
  "beat-1/manifest.json": text({
    graphs: {
      beat: { role: "beat-this-core", file: "beat.onnx" },
      md: { role: "md-beat-core", file: "core.onnx", deviceFiles: { cpu: "core_cpu.onnx" } },
    },
    stages: { beat: { md: { steps: 4 } } },
  }),
  "beat-1/beat.onnx": beatBytes,
  "beat-1/core.onnx": text("gpu build ".repeat(30)),
  "beat-1/core_cpu.onnx": text("cpu build ".repeat(20)),
  "extra-1/manifest.json": text({ graphs: { extra: { role: "beat-this-mel", file: "x.onnx" } } }),
  "extra-1/x.onnx": text("optional finder ".repeat(10)),
  "guitar-1/manifest.json": text({
    components: ["stems-1", "beat-1"],
    optionalComponents: ["extra-1"],
    graphs: { decoder: { role: "transcriber-decoder", file: "g.onnx" } },
    stages: { vocalLm: { tokenizer: { vocab: "tokenizer/vocab.json" } }, beat: { detector: "md" } },
  }),
  "guitar-1/g.onnx": text("guitar graph ".repeat(25)),
  "guitar-1/g.onnx.data": text("guitar weights ".repeat(50)),
  "guitar-1/tokenizer/vocab.json": text({ a: 1 }),
  "drums-1/manifest.json": text({ components: ["stems-1", "beat-1"], optionalComponents: ["extra-1"], graphs: { decoder: { role: "transcriber-decoder", file: "d.onnx" } } }),
  "drums-1/d.onnx": text("drums graph ".repeat(15)),
};
const devicesOf = { "beat-1/core.onnx": ["webgpu"], "beat-1/core_cpu.onnx": ["cpu"] };
const pinned = (filePath) => ({
  path: filePath, size: bodies[filePath].length, sha256: sha256(bodies[filePath]), source: "remote",
  ...(devicesOf[filePath] ? { devices: devicesOf[filePath] } : {}),
});
const filesOf = (folder) => Object.keys(bodies).filter((key) => key.startsWith(`${folder}/`)).map(pinned);
const component = (id, repo, folder, extra = {}) => ({ id, repo, kind: "chart-model", label: id, files: filesOf(folder), ...extra });
const catalog = {
  schemaVersion: 2,
  repos: {
    legacy: { hub: "test/legacy", revision: LEGACY_REV },
    audio: { hub: "test/audio", revision: AUDIO_REV },
    parts: { hub: "test/parts", revision: "" },
  },
  components: [
    component("old-model", "legacy", "old", { generatorIds: ["old"], optionalRequires: ["beat-1"] }),
    component("stems-1", "audio", "stems-1", { kind: "audio-separation-model" }),
    component("beat-1", "audio", "beat-1", { kind: "timing-model" }),
    component("extra-1", "audio", "extra-1", { kind: "timing-model" }),
    component("guitar-1", "parts", "guitar-1", { generatorIds: ["g"], requires: ["stems-1", "beat-1"], optionalRequires: ["extra-1"] }),
    component("drums-1", "parts", "drums-1", { generatorIds: ["d"], requires: ["stems-1", "beat-1"], optionalRequires: ["extra-1"] }),
  ],
  packs: [],
};
const bytesOf = (...paths) => {
  const unique = new Map(paths.map((filePath) => [sha256(bodies[filePath]), bodies[filePath].length]));
  return [...unique.values()].reduce((sum, size) => sum + size, 0);
};

// A second catalog shaped like the real one: bytes shared across components
// (the mel graph in the older models and in the mel component, the vocals
// models' tokenizer, Beat This in the older models and in its component).
const MEL = text("mel graph ".repeat(12));
const BEAT_THIS = text("beat this graph ".repeat(9));
const TOKENIZER = text({ vocab: ["a", "b"] });
const overlapBodies = {
  "ff2/manifest.json": text({ graphs: { enc: { role: "transcriber-encoder", file: "enc.onnx" } } }),
  "ff2/enc.onnx": text("ff2 encoder ".repeat(20)),
  "ff2/mel.onnx": MEL,
  "ff2/beat.onnx": BEAT_THIS,
  "ff2-lite/manifest.json": text({ graphs: { enc: { role: "transcriber-encoder", file: "lite.onnx" } } }),
  "ff2-lite/lite.onnx": text("lite encoder ".repeat(14)),
  "ff2-lite/mel.onnx": MEL,
  "mel-80-1/manifest.json": text({ graphs: { mel: { role: "transcriber-mel", file: "mel.onnx" } } }),
  "mel-80-1/mel.onnx": MEL,
  "md-1/manifest.json": text({ graphs: { md: { role: "md-beat-core", file: "md.onnx" } } }),
  "md-1/md.onnx": text("md beat ".repeat(30)),
  "bt-1/manifest.json": text({ graphs: { beat: { role: "beat-this-core", file: "beat.onnx" } } }),
  "bt-1/beat.onnx": BEAT_THIS,
  "st-1/manifest.json": text({ graphs: { stems: { role: "stem-student", file: "s.onnx" } } }),
  "st-1/s.onnx": text("stems ".repeat(40)),
  "al-1/manifest.json": text({ graphs: { al: { role: "lm-aligner", file: "a.onnx" } } }),
  "al-1/a.onnx": text("aligner ".repeat(33)),
  "pg-1/manifest.json": text({ components: ["st-1", "mel-80-1", "md-1"], graphs: { g: { role: "transcriber-decoder", file: "g.onnx" } } }),
  "pg-1/g.onnx": text("part guitar ".repeat(21)),
  "pb-1/manifest.json": text({ label: "bass", components: ["st-1", "mel-80-1", "md-1"], graphs: { b: { role: "transcriber-decoder", file: "b.onnx" } } }),
  "pb-1/b.onnx": text("part bass ".repeat(19)),
  "vl-1/manifest.json": text({ label: "large", components: ["st-1", "mel-80-1", "md-1", "al-1"], graphs: { lm: { role: "lm-decoder", file: "lm.onnx" } } }),
  "vl-1/lm.onnx": text("large lm ".repeat(50)),
  "vl-1/tok/vocab.json": TOKENIZER,
  "vs-1/manifest.json": text({ label: "small", components: ["st-1", "mel-80-1", "md-1", "al-1"], graphs: { lm: { role: "lm-decoder", file: "lm.onnx" } } }),
  "vs-1/lm.onnx": text("small lm ".repeat(25)),
  "vs-1/tok/vocab.json": TOKENIZER,
};
const overlapPin = (filePath) => ({ path: filePath, size: overlapBodies[filePath].length, sha256: sha256(overlapBodies[filePath]), source: "remote" });
const overlapFiles = (folder) => Object.keys(overlapBodies).filter((key) => key.startsWith(`${folder}/`)).map(overlapPin);
const overlapComponent = (id, repo, extra = {}) => ({ id, repo, kind: "chart-model", label: id, files: overlapFiles(id), ...extra });
const partOf = (requires) => ({ requires, optionalRequires: ["bt-1"] });
const overlapCatalog = {
  schemaVersion: 2,
  repos: {
    legacy: { hub: "test/legacy", revision: LEGACY_REV },
    audio: { hub: "test/audio", revision: AUDIO_REV },
  },
  components: [
    overlapComponent("ff2", "legacy", { generatorIds: ["ff2"], optionalRequires: ["md-1"] }),
    overlapComponent("ff2-lite", "legacy", { generatorIds: ["lite"], optionalRequires: ["md-1"] }),
    overlapComponent("st-1", "audio", { kind: "audio-separation-model" }),
    overlapComponent("mel-80-1", "audio", { kind: "audio-features" }),
    overlapComponent("md-1", "audio", { kind: "timing-model" }),
    overlapComponent("bt-1", "audio", { kind: "timing-model" }),
    overlapComponent("al-1", "audio", { kind: "vocal-aligner" }),
    overlapComponent("pg-1", "audio", { generatorIds: ["pg"], ...partOf(["st-1", "mel-80-1", "md-1"]) }),
    overlapComponent("pb-1", "audio", { generatorIds: ["pb"], ...partOf(["st-1", "mel-80-1", "md-1"]) }),
    overlapComponent("vl-1", "audio", { generatorIds: ["vl"], ...partOf(["st-1", "mel-80-1", "md-1", "al-1"]) }),
    overlapComponent("vs-1", "audio", { generatorIds: ["vs"], ...partOf(["st-1", "mel-80-1", "md-1", "al-1"]) }),
  ],
  packs: [],
};

const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-web-models-"));
const catalogPath = path.join(scratch, "catalog.json");
await fs.writeFile(catalogPath, JSON.stringify(catalog));
const catalogUrl = pathToFileURL(catalogPath).href;
const overlapCatalogPath = path.join(scratch, "overlap-catalog.json");
await fs.writeFile(overlapCatalogPath, JSON.stringify(overlapCatalog));
const overlapCatalogUrl = pathToFileURL(overlapCatalogPath).href;
registerHooks({
  resolve(specifier, context, next) {
    const parent = new URL(String(context.parentURL || "file:///"));
    if (specifier === "../catalog.json" && parent.pathname.endsWith("/engine/web/modelStore.mjs")) {
      return { url: parent.search === "?overlap" ? overlapCatalogUrl : catalogUrl, shortCircuit: true, importAttributes: context.importAttributes };
    }
    return next(specifier, context);
  },
});

// ---- the fake browser ----

const ORIGIN = "https://app.example";
globalThis.location = new URL(`${ORIGIN}/web.html`);

class FakeCache {
  constructor() { this.entries = new Map(); this.failPut = null; }
  keyOf(request) { return typeof request === "string" ? request : request.url; }
  async match(request) {
    const entry = this.entries.get(this.keyOf(request));
    return entry ? new Response(entry.body.slice(), { headers: entry.headers }) : undefined;
  }
  async put(request, response) {
    const key = this.keyOf(request);
    if (this.failPut?.(key)) throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
    this.entries.set(key, { body: new Uint8Array(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) });
  }
  async delete(request) { return this.entries.delete(this.keyOf(request)); }
  async keys() { return [...this.entries.keys()].map((url) => ({ url })); }
}
const cache = new FakeCache();
globalThis.caches = { open: async (name) => { assert.equal(name, "autochart-models-v1"); return cache; } };
let room = { quota: 1e9, usage: 0 };
Object.defineProperty(globalThis, "navigator", { value: { storage: { estimate: async () => room } }, configurable: true });

const OVERRIDE = "https://dev.example/models";
const HUB = "https://huggingface.co";
const requests = [];
const served = new Map();
for (const [filePath, body] of Object.entries(bodies)) {
  served.set(`${OVERRIDE}/${filePath}`, body);
  const repo = filePath.startsWith("old/") ? `test/legacy/resolve/${LEGACY_REV}` : `test/audio/resolve/${AUDIO_REV}`;
  served.set(`${HUB}/${repo}/${filePath}`, body);
}
globalThis.fetch = async (url, init = {}) => {
  const key = String(url);
  requests.push(`${init.method || "GET"} ${key}`);
  const body = served.get(key);
  if (!body) return new Response(null, { status: 404 });
  return new Response(init.method === "HEAD" ? null : body.slice(), { headers: { "Content-Length": String(body.length) } });
};

const store = await import("../engine/web/modelStore.mjs");
const blobKey = (filePath) => `${ORIGIN}/__autochart-blob/${sha256(bodies[filePath])}`;
const has = (filePath) => cache.entries.has(blobKey(filePath));

// ---- a model cached by URL before the content store ----

const legacyUrl = `${HUB}/test/legacy/resolve/${LEGACY_REV}/old/beat.bin`;
const legacyManifestUrl = `${HUB}/test/legacy/resolve/${LEGACY_REV}/old/manifest.json`;
const staleUrl = `${HUB}/test/legacy/resolve/${"c".repeat(40)}/old/manifest.json`;
const devUrl = `${OVERRIDE}/dev-folder/manifest.json`;
const header = (filePath, sha = sha256(bodies[filePath])) => ({ "content-length": String(bodies[filePath].length), "x-autochart-sha256": sha });
cache.entries.set(legacyUrl, { body: bodies["old/beat.bin"], headers: header("old/beat.bin") });
cache.entries.set(legacyManifestUrl, { body: bodies["old/manifest.json"], headers: header("old/manifest.json") });
cache.entries.set(staleUrl, { body: text("{}"), headers: { "x-autochart-sha256": "d".repeat(64) } });
cache.entries.set(devUrl, { body: text("{}"), headers: {} });

store.setModelSource(OVERRIDE);
const guitarWebgpu = await store.partStatus("guitar-1", { devices: "webgpu" });
assert(has("old/beat.bin") && !cache.entries.has(legacyUrl), "the URL-keyed copy moved to its content key");
assert(!cache.entries.has(staleUrl), "a copy of another version is removed");
assert(cache.entries.has(devUrl), "a file the catalog doesn't list stays by URL");
pass();

// ---- status and sizes from the catalog, nothing fetched ----

assert.deepEqual(requests, []);
assert.deepEqual(guitarWebgpu.componentIds, ["stems-1", "beat-1", "guitar-1"]);
assert.equal(guitarWebgpu.status, "missing");
assert.equal(guitarWebgpu.missingOwnBytes, bytesOf(...filesOf("guitar-1").map((file) => file.path)));
// The beat graph is the old model's bytes, already here; only the WebGPU md build counts.
assert.equal(guitarWebgpu.missingSharedBytes, bytesOf("stems-1/manifest.json", "stems-1/stems.onnx", "beat-1/manifest.json", "beat-1/core.onnx"));
const guitarCpu = await store.partStatus("guitar-1", { devices: "cpu" });
assert.equal(guitarCpu.missingSharedBytes, bytesOf("stems-1/manifest.json", "stems-1/stems.onnx", "beat-1/manifest.json", "beat-1/core_cpu.onnx"));
assert.equal(store.isComponentFolder("guitar-1"), true);
assert.equal(store.isComponentFolder("old"), false);
assert.equal(store.isCatalogFolder("old"), true);
pass();

// ---- downloading a part: its own files and what it requires, once ----

requests.length = 0;
const download = await store.downloadComponents(guitarWebgpu.componentIds, { devices: "webgpu" });
const fetched = requests.map((line) => line.replace(`GET ${OVERRIDE}/`, ""));
assert.deepEqual(fetched.sort(), [
  "beat-1/core.onnx", "beat-1/manifest.json", "guitar-1/g.onnx", "guitar-1/g.onnx.data", "guitar-1/manifest.json",
  "guitar-1/tokenizer/vocab.json", "stems-1/manifest.json", "stems-1/stems.onnx",
]);
assert.deepEqual(download.fetchedFrom, [OVERRIDE]);
assert.equal((await store.partStatus("guitar-1", { devices: "webgpu" })).downloaded, true);
assert.equal((await store.partStatus("guitar-1", { devices: "cpu" })).downloaded, false);
pass();

// The second part shows and downloads only its own bytes.
const drums = await store.partStatus("drums-1", { devices: "webgpu" });
assert.equal(drums.missingSharedBytes, 0);
assert.equal(drums.missingOwnBytes, bytesOf("drums-1/manifest.json", "drums-1/d.onnx"));
requests.length = 0;
await store.downloadComponents(drums.componentIds, { devices: "webgpu" });
assert.deepEqual(requests.map((line) => line.replace(`GET ${OVERRIDE}/`, "")).sort(), ["drums-1/d.onnx", "drums-1/manifest.json"]);
pass();

// ---- the merged manifest, offline ----

requests.length = 0;
const manifest = await store.loadModelManifest(store.componentBaseUrl("guitar-1"));
assert.deepEqual(requests, [], "pinned manifests come from the browser");
assert.deepEqual(manifest.loadedComponents, ["stems-1", "beat-1"]);
assert.equal(manifest.graphs.md.component, "beat-1");
assert.equal(manifest.stages.beat.detector, "md");
assert.equal(manifest.stages.beat.md.steps, 4);
assert.equal(manifest.componentBaseUrls["beat-1"], `${OVERRIDE}/beat-1/`);
assert.equal(store.graphFileUrl(manifest, manifest.graphs.md, "core_cpu.onnx"), `${OVERRIDE}/beat-1/core_cpu.onnx`);
const cpuFiles = store.modelFiles(manifest, { devices: "cpu" });
assert(cpuFiles.includes(`${OVERRIDE}/beat-1/core_cpu.onnx`) && !cpuFiles.includes(`${OVERRIDE}/beat-1/core.onnx`));
assert(cpuFiles.includes(`${OVERRIDE}/guitar-1/tokenizer/vocab.json`));
assert.equal(await store.hasExternalData(`${OVERRIDE}/guitar-1/g.onnx`), true);
assert.equal(await store.hasExternalData(`${OVERRIDE}/drums-1/d.onnx`), false);
assert.deepEqual(requests, [], "the catalog answers which graphs have .data");
pass();

// A WebGPU-to-CPU fallback fetches just the CPU build.
const missingCpu = await store.missingModelFiles(manifest, { devices: ["cpu"] });
assert.deepEqual(missingCpu.urls, [`${OVERRIDE}/beat-1/core_cpu.onnx`]);
assert.equal(missingCpu.total, bodies["beat-1/core_cpu.onnx"].length);
assert.equal((await store.ensureModelFiles(manifest, { devices: ["cpu"] })).downloaded, 1);
pass();

// An optional component is merged when asked for (a run that picks it), or once it's in.
const withExtra = await store.loadModelManifest(store.componentBaseUrl("guitar-1"), { optional: ["extra-1"] });
assert.deepEqual(withExtra.loadedComponents, ["stems-1", "beat-1", "extra-1"]);
assert(!has("extra-1/x.onnx"));
pass();

// A nested file is checked against its own pin (not the folder/file pair).
served.set(`${OVERRIDE}/guitar-1/tokenizer/vocab.json`, text({ a: 2 }));
cache.entries.delete(blobKey("guitar-1/tokenizer/vocab.json"));
await assert.rejects(store.fetchModelFile(`${OVERRIDE}/guitar-1/tokenizer/vocab.json`), { code: "model_mismatch" });
served.set(`${OVERRIDE}/guitar-1/tokenizer/vocab.json`, bodies["guitar-1/tokenizer/vocab.json"]);
await store.fetchModelFile(`${OVERRIDE}/guitar-1/tokenizer/vocab.json`);
pass();

// ---- out of room: only what that download added goes ----

const before = new Set(cache.entries.keys());
cache.failPut = (key) => key === blobKey("extra-1/x.onnx");
await assert.rejects(store.downloadComponents(["extra-1"]), { code: "storage_full" });
cache.failPut = null;
assert.deepEqual(new Set(cache.entries.keys()), before, "the extra manifest it added is given back, nothing else");
room = { quota: 100, usage: 90 };
requests.length = 0;
await assert.rejects(store.downloadComponents(["extra-1"]), { code: "storage_full" });
assert.deepEqual(requests, [], "a download that won't fit doesn't start");
room = { quota: 1e9, usage: 0 };
await store.downloadComponents(["extra-1"]);
assert(has("extra-1/x.onnx"));
pass();

// Shared bytes count once in the summary.
const summary = await store.cachedModelSummary();
const blobs = [...cache.entries.keys()].filter((key) => key.includes("/__autochart-blob/"));
assert.equal(new Set(blobs).size, blobs.length);
assert.equal(summary.urls.filter((url) => url === blobKey("beat-1/beat.onnx")).length, 1);
pass();

// ---- removal keeps what another model uses ----

await store.removeModels(["guitar-1"]);
for (const filePath of filesOf("guitar-1").map((file) => file.path)) assert(!has(filePath), filePath);
for (const filePath of ["stems-1/stems.onnx", "beat-1/core.onnx", "beat-1/beat.onnx", "extra-1/x.onnx", "drums-1/d.onnx"]) assert(has(filePath), filePath);
pass();

// The last part: its shared components go, the optional one too, and the
// beat finder the old model could borrow (only while a newer model requires
// it); the old model's own beat graph (the same bytes as beat-1's) stays.
await store.removeModels(["drums-1"]);
for (const filePath of ["drums-1/d.onnx", "stems-1/stems.onnx", "extra-1/x.onnx", "beat-1/core.onnx", "beat-1/manifest.json"]) assert(!has(filePath), filePath);
for (const filePath of ["old/beat.bin", "old/manifest.json"]) assert(has(filePath), filePath);
assert(cache.entries.has(devUrl));
pass();

// Removing the old model leaves nothing shared behind.
await store.removeModels(["old"]);
assert(!has("old/beat.bin") && !has("beat-1/core.onnx"));
pass();

// ---- each repository at its pinned revision when no source is forced ----

store.setModelSource("");
assert.equal(store.componentBaseUrl("stems-1"), `${HUB}/test/audio/resolve/${AUDIO_REV}/stems-1/`);
assert.equal(store.componentBaseUrl("old"), `${HUB}/test/legacy/resolve/${LEGACY_REV}/old/`);
assert.equal(store.componentBaseUrl("guitar-1"), null, "an unpublished repository has no URL");
assert.equal(store.componentBaseUrl("dev-folder"), null);
await assert.rejects(store.downloadComponents(["guitar-1"]), /can't be downloaded yet/);
assert.deepEqual(store.downloadCountUrls("drums-1"), [`${HUB}/test/audio/resolve/${AUDIO_REV}/meta.yaml`]);
requests.length = 0;
const fromHub = await store.downloadComponents(["stems-1"]);
assert.deepEqual(fromHub.fetchedFrom, [`${HUB}/test/audio/resolve/${AUDIO_REV}`]);
assert(requests.every((line) => line.startsWith(`GET ${HUB}/test/audio/`)));
pass();

// ---- bytes shared across components keep nothing alive ----
// A fresh store over the real-shape catalog and an empty browser.

const overlapCache = new FakeCache();
globalThis.caches = { open: async () => overlapCache };
for (const [filePath, body] of Object.entries(overlapBodies)) served.set(`${OVERRIDE}/${filePath}`, body);
const shared = await import("../engine/web/modelStore.mjs?overlap");
shared.setModelSource(OVERRIDE);
const pinnedKeys = () => [...overlapCache.entries.keys()].filter((key) => key.includes("/__autochart-blob/"));
const holds = (filePath) => overlapCache.entries.has(`${ORIGIN}/__autochart-blob/${sha256(overlapBodies[filePath])}`);
const overlapBytes = (...paths) => {
  const unique = new Map(paths.map((filePath) => [sha256(overlapBodies[filePath]), overlapBodies[filePath].length]));
  return [...unique.values()].reduce((sum, size) => sum + size, 0);
};
const downloadPart = async (id) => shared.downloadComponents((await shared.partStatus(id)).componentIds);
// Puts an older model's files in the browser as a past download did.
const cacheOlderModel = async (folder) => {
  for (const file of overlapFiles(folder)) await shared.fetchModelFile(`${OVERRIDE}/${file.path}`);
};

// No older model in the browser: a lone part's removal frees everything,
// though its mel graph is the older models' bytes.
await downloadPart("pg-1");
assert.equal((await shared.partStatus("pg-1")).status, "ready");
assert.equal((await shared.partStatus("pb-1")).status, "missing", "a part never downloaded isn't partial");
assert.equal((await shared.partStatus("vl-1")).status, "missing");
assert.equal(await shared.modelInBrowser("ff2"), false, "the shared mel graph doesn't make the older model downloaded");
assert.equal(await shared.modelInBrowser("pg-1"), true);
assert.equal((await shared.partStatus("pb-1")).missingOwnBytes, overlapBytes("pb-1/manifest.json", "pb-1/b.onnx"));
assert.equal((await shared.partStatus("pb-1")).missingSharedBytes, 0);
const loneGuitar = overlapBytes(...["pg-1", "st-1", "mel-80-1", "md-1"].flatMap((id) => overlapFiles(id).map((file) => file.path)));
assert.equal((await shared.partStatus("pg-1")).bytes, loneGuitar, "removing the last part frees what it alone used");
assert.equal(await shared.removalBytes(["pg-1"]), loneGuitar);
await shared.removeModels(["pg-1"]);
assert.deepEqual(pinnedKeys(), [], "nothing left behind");
pass();

// Two parts: removing one frees only its own files.
await downloadPart("pg-1");
await downloadPart("pb-1");
assert.equal((await shared.partStatus("pg-1")).bytes, overlapBytes("pg-1/manifest.json", "pg-1/g.onnx"));
await shared.removeModels(["pg-1"]);
for (const filePath of ["st-1/s.onnx", "mel-80-1/mel.onnx", "md-1/md.onnx", "pb-1/b.onnx"]) assert(holds(filePath), filePath);
assert(!holds("pg-1/g.onnx"));
await shared.removeModels(["pb-1"]);
assert.deepEqual(pinnedKeys(), []);
pass();

// The vocals models share their tokenizer: the small one alone doesn't make
// the large one partial or keep it (and what it requires) alive.
await downloadPart("vs-1");
const large = await shared.partStatus("vl-1");
assert.equal(large.status, "missing");
assert.equal(large.bytes, 0, "removing the large model, which isn't in, frees nothing");
assert.equal(large.missingOwnBytes, overlapBytes("vl-1/manifest.json", "vl-1/lm.onnx"), "the tokenizer is already in");
await shared.removeModels(["vs-1"]);
assert.deepEqual(pinnedKeys(), [], "the small model's removal frees the aligner and the rest");
await downloadPart("vs-1");
await downloadPart("vl-1");
await shared.removeModels(["vl-1"]);
assert(holds("vs-1/tok/vocab.json") && holds("al-1/a.onnx") && !holds("vl-1/lm.onnx"), "the small model keeps the tokenizer it shares");
await shared.removeModels(["vs-1"]);
assert.deepEqual(pinnedKeys(), []);
pass();

// An older model in the browser: it keeps the bytes it holds (mel, Beat
// This), only while it's there; not the beat finder it could borrow.
await cacheOlderModel("ff2");
assert.equal(await shared.modelInBrowser("ff2"), true);
assert.equal(await shared.modelInBrowser("ff2-lite"), false, "Lite shares only the mel graph");
await downloadPart("pg-1");
assert.equal((await shared.partStatus("pg-1")).bytes,
  overlapBytes("pg-1/manifest.json", "pg-1/g.onnx", "st-1/manifest.json", "st-1/s.onnx", "mel-80-1/manifest.json", "md-1/manifest.json", "md-1/md.onnx"));
await shared.removeModels(["pg-1"]);
for (const filePath of ["ff2/enc.onnx", "ff2/mel.onnx", "ff2/beat.onnx"]) assert(holds(filePath), filePath);
for (const filePath of ["pg-1/g.onnx", "st-1/s.onnx", "mel-80-1/manifest.json", "md-1/md.onnx"]) assert(!holds(filePath), filePath);
const olderBytes = overlapBytes(...overlapFiles("ff2").map((file) => file.path));
assert.equal(await shared.removalBytes(["ff2"]), olderBytes);
await shared.removeModels(["ff2"]);
assert.deepEqual(pinnedKeys(), [], "the older model's removal frees what it kept");
pass();

// A part and the older model: removing the older model drops its Beat This
// bytes unless the Beat This component is in (picked for a part's run).
await cacheOlderModel("ff2");
await downloadPart("pg-1");
await shared.removeModels(["ff2"]);
assert(!holds("ff2/beat.onnx") && !holds("ff2/enc.onnx"));
assert(holds("ff2/mel.onnx"), "the part's mel graph stays (same bytes)");
await cacheOlderModel("ff2");
await shared.downloadComponents(["bt-1"]);
await shared.removeModels(["ff2"]);
assert(holds("bt-1/beat.onnx"), "the Beat This a part can use stays when it's in");
await shared.removeModels(["pg-1"]);
assert.deepEqual(pinnedKeys(), []);
pass();

await fs.rm(scratch, { recursive: true, force: true });
console.log(`Web model store checks passed: ${assertions} checks.`);
