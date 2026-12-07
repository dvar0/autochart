// The browser engine's model statuses (src/web/webEngine.js) over the real
// catalog and a fake browser: a model never downloaded is "missing" with its
// own size, though the shared pieces (or bytes another model also has) are in;
// Fretformer 2 is offered only from its own files; Remove frees what it says
// (the older models' bytes are kept by content); the builds a download picks
// follow Hardware Mode as it is when asked; and the Diffusion beat finder
// counts as installed only once a model that brings it is downloaded.
//   node scripts/test-web-engine-models.mjs
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";
import esbuild from "esbuild";
import catalog from "../engine/catalog.json" with { type: "json" };
import { componentClosure, componentFiles, uniqueBytes } from "../shared/modelCatalog.js";
import {
  DEFAULT_GENERATION_CONTROLS, MD_TIMING_DETECTOR_ID, DEFAULT_TIMING_DETECTOR_ID, noteInstalledGenerators, resolveGenerationSettings,
} from "../src/data/generationSettings.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let assertions = 0;
const pass = () => { assertions += 1; };

// ---- webEngine.js bundled for Node, with the browser-only stores stubbed ----

const OVERRIDE = "https://dev.example/models/";
const stubs = {
  [path.join(ROOT, "src/services/appSettings.js")]: `
    export async function getAppSettings() { return { ...globalThis.__testSettings }; }
    export function readStored() { return null; }
    export function writeStored() {}`,
  [path.join(ROOT, "engine/web/stemStore.mjs")]: `
    const none = async () => null;
    export const clearLeftovers = none, clearStems = none, hasMelTables = async () => false, loadMelTables = none,
      readStoredAudio = none, removeStemsExcept = none, removeStoredStems = none, saveAnalysisAudio = none, saveMelTables = none;
    export const melTablesKeyOf = () => null, melTablesPath = () => "", stemKey = () => "", stemPaths = () => [];
    export const storedStemBytes = async () => 0, storedStemNames = async () => [];`,
  [path.join(ROOT, "src/web/usageCounts.js")]: `
    export const count = () => {}, difficultyName = (v) => v, failureReason = () => "", languageCode = (v) => v,
      minutesRange = () => "", modelName = (id) => id, partName = (v) => v;
    export const runEnded = () => {}, runStarted = () => {}, runUpdate = () => {}, songLengthRange = () => "", stageName = () => "";`,
};
const built = await esbuild.build({
  entryPoints: [path.join(ROOT, "src/web/webEngine.js")],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
  loader: { ".js": "jsx", ".jsx": "jsx" },
  jsx: "automatic",
  logLevel: "error",
  define: { "import.meta.env": JSON.stringify({ DEV: false, VITE_AUTOCHART_MODELS_URL: OVERRIDE }) },
  plugins: [{
    name: "stubs",
    setup(build) {
      build.onLoad({ filter: /\.(m?js)$/ }, (args) => (stubs[args.path] ? { contents: stubs[args.path], loader: "js" } : undefined));
    },
  }],
});
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-web-engine-"));
const bundlePath = path.join(scratch, "webEngine.mjs");
await fs.writeFile(bundlePath, built.outputFiles[0].text);

// ---- the fake browser ----

const ORIGIN = "https://app.example";
globalThis.location = new URL(`${ORIGIN}/web.html`);
globalThis.document = { baseURI: `${ORIGIN}/web.html`, documentElement: {} };
globalThis.__testSettings = { hardwareMode: "auto" };

class FakeCache {
  constructor() { this.entries = new Map(); }
  keyOf(request) { return typeof request === "string" ? request : request.url; }
  async match(request) {
    const entry = this.entries.get(this.keyOf(request));
    return entry ? new Response(entry.body.slice(), { headers: entry.headers }) : undefined;
  }
  async put(request, response) {
    this.entries.set(this.keyOf(request), { body: new Uint8Array(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) });
  }
  async delete(request) { return this.entries.delete(this.keyOf(request)); }
  async keys() { return [...this.entries.keys()].map((url) => ({ url })); }
}
const cache = new FakeCache();
globalThis.caches = { open: async () => cache };
const adapter = { info: { vendor: "test", architecture: "gpu" } };
let adapterRequests = 0;
Object.defineProperty(globalThis, "navigator", {
  value: {
    storage: { estimate: async () => ({ quota: 1e12, usage: 0 }) },
    gpu: { requestAdapter: async () => { adapterRequests += 1; return adapter; } },
    hardwareConcurrency: 8,
    language: "en-US",
  },
  configurable: true,
});

// Model files are served as stand-ins: the body is the file's pinned sha256,
// and hashing a stand-in gives that sha256 back, so the store checks it as the
// real bytes. The older models' manifests are the real files.
const PINS = new Map(catalog.components.flatMap((component) => (component.files || [])
  .filter((file) => file.source === "remote").map((file) => [file.path, { ...file, component: component.id }])));
const BLOB = `${ORIGIN}/__autochart-blob/`;
const realDigest = crypto.subtle.digest.bind(crypto.subtle);
const STAND_IN = new TextEncoder().encode("stand-in:");
crypto.subtle.digest = async (algorithm, data) => {
  const bytes = new Uint8Array(data.buffer ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data);
  if (bytes.length === STAND_IN.length + 64 && STAND_IN.every((byte, i) => bytes[i] === byte)) {
    const hex = new TextDecoder().decode(bytes.slice(STAND_IN.length));
    return Uint8Array.from(hex.match(/../g), (pair) => Number.parseInt(pair, 16)).buffer;
  }
  return realDigest(algorithm, data);
};
const standIn = (sha) => new Uint8Array([...STAND_IN, ...new TextEncoder().encode(sha)]);
const legacyFolders = new Set(["fretformer-v1", "fretformer-v2", "fretformer-v2-inpaint", "fretformer-v2-lite"]);
async function servedBytes(filePath) {
  if (filePath.endsWith("/manifest.json") && legacyFolders.has(filePath.split("/")[0])) {
    return new Uint8Array(await fs.readFile(path.join(ROOT, "engine/models-onnx", filePath)));
  }
  return standIn(PINS.get(filePath).sha256);
}
const requests = [];
globalThis.fetch = async (url, init = {}) => {
  const key = String(url);
  requests.push(`${init.method || "GET"} ${key}`);
  if (!key.startsWith(OVERRIDE)) return new Response(null, { status: 404 });
  const filePath = decodeURIComponent(key.slice(OVERRIDE.length));
  if (!PINS.has(filePath)) return new Response(null, { status: 404 });
  const body = await servedBytes(filePath);
  return new Response(init.method === "HEAD" ? null : body, { headers: { "Content-Length": String(body.length) } });
};

const { createWebBridge } = await import(pathToFileURL(bundlePath).href);
const bridge = createWebBridge();

// ---- helpers over the real catalog ----

const PACK_OF = { guitar: "fretformer-3-guitar", bass: "fretformer-3-bass", large: "vocals-large", small: "vocals-small" };
const GEN = {
  guitar: "autochart.fretformer.v3-guitar-onnx", bass: "autochart.fretformer.v3-bass-onnx", drums: "autochart.fretformer.v3-drums-onnx",
  small: "autochart.fretformer.v3-vocals-small-onnx", large: "autochart.fretformer.v3-vocals-large-onnx",
  f2: "autochart.fretformer.v2-onnx", inpaint: "autochart.fretformer.v2-inpaint-onnx", lite: "autochart.fretformer.v2-lite-onnx",
};
const componentOf = Object.fromEntries(catalog.components.flatMap((component) => (component.generatorIds || []).map((id) => [id, component.id])));
const deviceFiles = (ids, device) => componentFiles(catalog, componentClosure(catalog, ids), { devices: [device], remoteOnly: true });
const pinnedShas = () => new Set([...cache.entries.keys()].filter((key) => key.startsWith(BLOB)).map((key) => key.slice(BLOB.length)));
// Puts files in the browser the way a download leaves them.
const putFiles = async (files) => {
  for (const file of files) {
    cache.entries.set(`${BLOB}${file.sha256}`, {
      body: await servedBytes(file.path),
      headers: { "content-length": String(file.size), "x-autochart-sha256": file.sha256 },
    });
  }
};
const scan = async () => (await bridge.modelSetup.scan({ fresh: true })).generatorReadiness;
const mb = (bytes) => Math.round(bytes / 1e6);
const sizeOf = (ids, device, has = new Set()) => {
  const files = deviceFiles(ids, device).filter((file) => !has.has(file.sha256));
  return mb(uniqueBytes(files));
};

// ---- nothing in the browser ----

let statuses = await scan();
assert.equal(statuses[GEN.guitar].status, "missing");
assert.equal(statuses[GEN.guitar].ownMb, sizeOf([componentOf[GEN.guitar]], "webgpu") - sizeOf(["melsplit-1", "mel-80-1", "md-beat-1"], "webgpu"));
assert.equal(statuses[GEN.f2].status, "missing");
assert.equal(statuses[GEN.f2].ready, false, "Fretformer 2 isn't offered before it's downloaded");
assert.equal(adapterRequests, 1, "the WebGPU adapter is asked once");
pass();

// ---- Fretformer 3 Guitar downloaded (WebGPU builds) ----

await putFiles(deviceFiles(["f3-guitar-1"], "webgpu"));
statuses = await scan();
assert.equal(statuses[GEN.guitar].status, "ready");
for (const id of [GEN.bass, GEN.drums, GEN.small]) {
  assert.equal(statuses[id].status, "missing", `${id}: never downloaded is missing, not partial`);
  assert.equal(statuses[id].downloaded, false);
}
assert.equal(statuses[GEN.large], undefined, "Vocals Large is not offered on the web");
assert.equal(statuses[GEN.bass].sharedMb, 0, "the second part shows only its own size");
assert.equal(statuses[GEN.bass].ownMb, sizeOf(["f3-bass-1"], "webgpu", pinnedShas()));
assert.equal(statuses[GEN.small].sharedMb, sizeOf(["vocal-aligner-1"], "webgpu"), "vocals still need the aligner");
// Even with Fretformer 3 Guitar and its mel frontend cached, older models
// haven't been downloaded and aren't offered.
for (const id of [GEN.f2, GEN.inpaint, GEN.lite]) assert.equal(statuses[id].status, "missing", id);
assert.equal(statuses[GEN.f2].ready, false);
assert.equal(statuses[GEN.inpaint].ready, false);
const guitarBytes = uniqueBytes(deviceFiles(["f3-guitar-1"], "webgpu"));
assert.equal(statuses[GEN.guitar].bytes, guitarBytes, "Remove frees the part and the shared pieces it alone uses");
pass();

// Removing it frees all of its files cleanly.
await bridge.modelSetup.remove({ packId: PACK_OF.guitar });
const left = pinnedShas();
for (const file of deviceFiles(["f3-guitar-1"], "webgpu")) assert(!left.has(file.sha256), `${file.path} left behind`);
pass();

// ---- Vocals Small downloaded: Large shares only its tokenizer ----

await putFiles(deviceFiles(["vocals-0.6b-1"], "webgpu"));
statuses = await scan();
assert.equal(statuses[GEN.small].status, "ready");
assert.equal(statuses[GEN.small].ready, true, "Vocals Small works on the web");
assert.equal(statuses[GEN.large], undefined, "Vocals Large stays out of the web app, whatever the small model shares");
await bridge.modelSetup.remove({ packId: PACK_OF.small });
const afterSmall = pinnedShas();
for (const file of deviceFiles(["vocals-0.6b-1"], "webgpu")) assert(!afterSmall.has(file.sha256), `${file.path} left behind`);
pass();

// ---- Fretformer 2 downloaded: its size after the move to content keys ----

const f2Files = componentFiles(catalog, ["fretformer-2-onnx"], { remoteOnly: true });
await putFiles(f2Files);
statuses = await scan();
assert.equal(statuses[GEN.f2].status, "ready");
assert.equal(statuses[GEN.f2].ready, true);
assert.equal(statuses[GEN.inpaint].ready, true, "its Inpaint model is offered with it");
assert.equal(statuses[GEN.inpaint].status, "missing");
// Its Inpaint model goes with it: only that model's manifest is in (the
// status check read it).
const inpaintIn = componentFiles(catalog, ["fretformer-2-fill-in-onnx"], { remoteOnly: true }).filter((file) => pinnedShas().has(file.sha256));
assert.deepEqual(inpaintIn.map((file) => file.path.split("/").pop()).filter((name) => name !== "manifest.json"),
  f2Files.filter((file) => inpaintIn.some((other) => other.sha256 === file.sha256)).map((file) => file.path.split("/").pop()));
assert.equal(statuses[GEN.f2].bytes, uniqueBytes([...f2Files, ...inpaintIn]), "Remove says what Fretformer 2 frees");
// Adding Guitar alongside Fretformer 2: stamped mel-80-1 has its own bytes,
// and removing Guitar still leaves Fretformer 2 intact.
const f2Shas = new Set(f2Files.map((file) => file.sha256));
const guitarFiles = deviceFiles(["f3-guitar-1"], "webgpu");
await putFiles(guitarFiles);
statuses = await scan();
assert.equal(
  statuses[GEN.guitar].bytes,
  uniqueBytes(guitarFiles.filter((file) => !f2Shas.has(file.sha256))),
  "any bytes Fretformer 2 also has aren't freed",
);
await bridge.modelSetup.remove({ packId: PACK_OF.guitar });
const kept = pinnedShas();
for (const file of f2Files) assert(kept.has(file.sha256), `${file.path} kept`);
await bridge.modelSetup.remove({ packId: "fretformer-2" });
const empty = pinnedShas();
for (const file of f2Files) {
  if (file.path.endsWith("manifest.json")) continue;
  assert(!empty.has(file.sha256), `${file.path} left behind`);
}
// Shared audio components (melsplit-1, mel-80-1, md-beat-1) stay cached when
// another model still uses them.
const bassFiles = deviceFiles(["f3-bass-1"], "webgpu");
const bassShas = new Set(bassFiles.map((file) => file.sha256));
await putFiles(guitarFiles);
await putFiles(bassFiles);
statuses = await scan();
assert.equal(
  statuses[GEN.guitar].bytes,
  uniqueBytes(guitarFiles.filter((file) => !bassShas.has(file.sha256))),
  "shared audio components Bass also uses aren't freed",
);
await bridge.modelSetup.remove({ packId: PACK_OF.guitar });
const keptAfterGuitar = pinnedShas();
for (const file of bassFiles) assert(keptAfterGuitar.has(file.sha256), `${file.path} kept`);
await bridge.modelSetup.remove({ packId: PACK_OF.bass });
const emptyAfterBass = pinnedShas();
for (const file of bassFiles) assert(!emptyAfterBass.has(file.sha256), `${file.path} left behind`);
pass();

// ---- the builds follow Hardware Mode as it is when asked ----

const mdCpu = PINS.get("md-beat-1/md_beat_core_cpu.onnx");
const mdGpu = PINS.get("md-beat-1/md_beat_core.onnx");
assert(mdCpu && mdGpu, "the catalog has both md builds");
statuses = await scan();
const gpuShared = statuses[GEN.bass].sharedMb;
globalThis.__testSettings = { hardwareMode: "cpu" };
// A scan that doesn't ask for fresh statuses still follows the mode change.
const keptAfterSwitch = (await bridge.modelSetup.scan()).generatorReadiness[GEN.bass].sharedMb;
assert.notEqual(keptAfterSwitch, gpuShared, "kept statuses are dropped when Hardware Mode changes");
statuses = await scan();
assert.equal(statuses[GEN.bass].sharedMb, sizeOf(["melsplit-1", "mel-80-1", "md-beat-1"], "cpu", pinnedShas()));
assert.notEqual(statuses[GEN.bass].sharedMb, gpuShared, "CPU mode counts the CPU builds");
requests.length = 0;
await bridge.modelSetup.install(PACK_OF.bass);
const fetched = requests.filter((line) => line.startsWith(`GET ${OVERRIDE}`)).map((line) => line.slice(`GET ${OVERRIDE}`.length));
assert(fetched.includes("md-beat-1/md_beat_core_cpu.onnx"), "CPU mode downloads the CPU build");
assert(!fetched.includes("md-beat-1/md_beat_core.onnx"), "and not the WebGPU one");
globalThis.__testSettings = { hardwareMode: "auto" };
statuses = await scan();
assert.equal(statuses[GEN.bass].status, "partial", "its own files are in, the WebGPU builds aren't yet");
assert.equal(statuses[GEN.bass].ownMb, 0);
assert(statuses[GEN.bass].sharedMb > 0);
requests.length = 0;
await bridge.modelSetup.install(PACK_OF.bass);
assert(requests.some((line) => line.endsWith("md-beat-1/md_beat_core.onnx")), "back on auto, the WebGPU build downloads");
assert.equal(adapterRequests, 1, "the adapter is still asked once");
pass();

// ---- the Diffusion beat finder counts once a model that brings it is downloaded ----

await bridge.modelSetup.remove({ packId: PACK_OF.bass });
await putFiles(f2Files);
let manifest = await bridge.engine.getManifest();
const f2 = manifest.generators.find((generator) => generator.id === GEN.f2);
const guitar = manifest.generators.find((generator) => generator.id === GEN.guitar);
assert.equal(guitar.setup.ready, true, "a newer model that isn't downloaded is still usable (downloads on first use)");
noteInstalledGenerators(manifest.generators);
assert.equal(resolveGenerationSettings(DEFAULT_GENERATION_CONTROLS, f2).timingDetector, DEFAULT_TIMING_DETECTOR_ID,
  "Fretformer 2 keeps Beat This while no newer model is downloaded");
assert.equal(resolveGenerationSettings(DEFAULT_GENERATION_CONTROLS, guitar).timingDetector, MD_TIMING_DETECTOR_ID,
  "the newer models default to the Diffusion beat finder");
await putFiles(deviceFiles(["f3-guitar-1"], "webgpu"));
manifest = await bridge.engine.getManifest();
noteInstalledGenerators(manifest.generators);
assert.equal(resolveGenerationSettings(DEFAULT_GENERATION_CONTROLS, manifest.generators.find((generator) => generator.id === GEN.f2)).timingDetector,
  MD_TIMING_DETECTOR_ID, "once it's in, Fretformer 2 can borrow it");
pass();

// ---- a job that names no beat finder runs the model's default ----

const engineManifest = JSON.parse(await fs.readFile(path.join(ROOT, "engine/manifest.json"), "utf8"));
const { normalizeTranscriberSettings, normalizeGenerationPayload, MD_TIMING_DETECTOR } = await import("../engine/lib/transcriberSettings.mjs");
const { beatComponents } = await import("../engine/web/jobs.mjs");
const shared = engineManifest.sharedComponents;
const generatorOf = (id) => engineManifest.generators.find((generator) => generator.id === id);
for (const generator of engineManifest.generators) {
  const folder = generator.models?.onnxFolder;
  const modelManifestPath = path.join(ROOT, "engine/models-onnx", folder || "", "manifest.json");
  const modelManifest = await fs.readFile(modelManifestPath, "utf8").then(JSON.parse).catch(() => null);
  if (!modelManifest) continue;
  const mdDefault = modelManifest.stages?.beat?.detector === "md";
  assert.equal(Boolean(generator.capabilities?.mdTiming), mdDefault, `${generator.id}: mdTiming matches its manifest's default beat finder`);
  const settings = normalizeTranscriberSettings({ generation: {} }, generator);
  assert.equal(settings.timingDetector, mdDefault ? MD_TIMING_DETECTOR : DEFAULT_TIMING_DETECTOR_ID, generator.id);
  assert.equal(normalizeGenerationPayload(undefined, generator.id, generator).resolved.timingDetector, settings.timingDetector);
  // The browser downloads Beat This only when it's picked for a newer model.
  assert.deepEqual(beatComponents(settings, generator), mdDefault ? [shared.mdBeat] : [], `${generator.id}: no extra beat finder by default`);
}
const pickedBeatThis = normalizeTranscriberSettings({ generation: { resolved: { timingDetector: DEFAULT_TIMING_DETECTOR_ID } } }, generatorOf(GEN.guitar));
assert.deepEqual(beatComponents(pickedBeatThis, generatorOf(GEN.guitar)), [shared.beatThis], "Beat This picked for a newer model");
const pickedDiffusion = normalizeTranscriberSettings({ generation: { resolved: { timingDetector: MD_TIMING_DETECTOR } } }, generatorOf(GEN.f2));
assert.deepEqual(beatComponents(pickedDiffusion, generatorOf(GEN.f2)), [shared.mdBeat], "an older model borrows the Diffusion one when picked");
assert.equal(normalizeTranscriberSettings({ timingDetector: DEFAULT_TIMING_DETECTOR_ID }, generatorOf(GEN.small)).timingDetector, DEFAULT_TIMING_DETECTOR_ID,
  "a job that names Beat This keeps it");
pass();

await fs.rm(scratch, { recursive: true, force: true });
console.log(`Web engine model status checks passed: ${assertions} checks.`);
