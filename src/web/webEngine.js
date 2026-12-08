// The browser version's engine: the same bridge the desktop app gets from
// Electron (window.autochart.engine / modelSetup / hardware), backed by the
// ONNX engine in a worker. Audio comes in as the file itself; models stream
// from the model host into Cache Storage on first use; stems and lead-in audio
// live in the origin private file system.

import engineManifest from "../../engine/manifest.json";
import { t } from "../i18n/index.js";
import { modelLabel } from "../data/humanLabels.js";
import { audioContainer, decodeAudioFile, unsupportedAudioFormat } from "../../engine/web/audio.mjs";
import { unsupportedSongMessage } from "../services/browserAudio.js";
import {
  cachedModelSummary, clearModelCache, componentBaseUrl, downloadComponents, downloadCountUrls, ensureModelFiles, fitsInRoom,
  getModelSource, isCatalogFolder, isComponentFolder, loadModelManifest, modelFolderStatus, modelInBrowser, partStatus, removalBytes,
  removeModelFolder, removeModels as removeStoredModels, setModelSource, storageRoom,
} from "../../engine/web/modelStore.mjs";
import {
  clearLeftovers, clearStems, hasMelTables, loadMelTables, melTablesKeyOf, melTablesPath, readStoredAudio, removeStemsExcept,
  removeStoredStems, saveAnalysisAudio, saveMelTables, stemKey, stemPaths, storedStemBytes, storedStemNames,
} from "../../engine/web/stemStore.mjs";
import { getAppSettings } from "../services/appSettings.js";
import { tablesFileHeader } from "../../shared/projectFile.js";
import { MODEL_FAMILIES, MODEL_GENERATIONS } from "../data/modelFamilies.js";
import { LITE_FAMILY, browserNeedsLite } from "../pages/generate/liteOffer.js";
import { deviceFromProbe } from "../components/DeviceFacts.jsx";
import {
  count, difficultyName, failureReason, languageCode, minutesRange, modelName, partName, runEnded, runStarted, runUpdate, songLengthRange, stageName,
} from "./usageCounts.js";

const DEFAULT_DEMUCS_ID = "demucs_default";

// The browser offers Fretformer 3 (guitar, bass, drums; new projects start on
// it) and the small vocals model, each downloaded on its own. Fretformer 2
// and its Inpaint model stay listed once they're in the browser, Lite where
// it's needed; Fretformer 1 and the large vocals model stay in the desktop app.
const F2_FAMILY = MODEL_FAMILIES.find((family) => family.id === "fretformer-2");
const F3_GENERATOR_ID = "autochart.fretformer.v3-guitar-onnx";
// What a download in Settings (by pack id) brings: a Fretformer 2 family, or
// one line of the newer models. downloadMb is its size.
const WEB_DOWNLOADS = [
  ...MODEL_FAMILIES.filter((family) => !family.desktopOnly),
  ...MODEL_GENERATIONS.flatMap((group) => group.boxes.flatMap((box) => box.lines)).filter((line) => line.packId && !line.desktopOnly),
];
// Vocals: only the small model runs in a browser (the large one is too big
// for browser memory).
const WEB_GENERATOR_IDS = [
  F3_GENERATOR_ID, "autochart.fretformer.v3-bass-onnx", "autochart.fretformer.v3-drums-onnx",
  "autochart.fretformer.v3-vocals-small-onnx",
  F2_FAMILY.generatorId, F2_FAMILY.inpaintGeneratorId, LITE_FAMILY.generatorId,
];
// Fretformer 2's models are offered only once they're in the browser.
const KEPT_ONCE_DOWNLOADED = new Set([F2_FAMILY.generatorId, F2_FAMILY.inpaintGeneratorId]);
const WEB_GENERATORS = WEB_GENERATOR_IDS
  .map((id) => engineManifest.generators.find((generator) => generator.id === id))
  .filter(Boolean)
  .map((generator) => (KEPT_ONCE_DOWNLOADED.has(generator.id) ? { ...generator, availability: "installed" } : generator));
const MAX_LEAD_IN_MS = 30_000;

// Where model folders are served from: the dev server's /models/ (your
// installed models) or VITE_AUTOCHART_MODELS_URL, else each model repository
// at the revision engine/catalog.json pins, the same files the desktop app
// downloads, so a model update reaches the browser with an app update.
const MODELS_OVERRIDE = import.meta.env.VITE_AUTOCHART_MODELS_URL || (import.meta.env.DEV ? "models/" : "");
setModelSource(MODELS_OVERRIDE ? new URL(MODELS_OVERRIDE, document.baseURI).href : "");
// See vite.web.config.js: only the dev server needs onnxruntime's files pointed at.
const WASM_BASE = import.meta.env.DEV ? new URL("/ort/", document.baseURI).href : null;

const listeners = new Set();
const installListeners = new Set();

// After a model downloads: our usage count, and one request for each model
// repository's download count file, the same one the desktop installer asks
// for, so Hugging Face counts it (scripts/prepare-huggingface.py).
function modelDownloaded(generatorId, fetchedFrom = null) {
  // The model's status is "downloaded" from now on, so the next run doesn't
  // count as a first download again.
  generatorStatusCache = null;
  count("model_downloaded", { model: modelName(generatorId) });
  const urls = fetchedFrom
    ? fetchedFrom.map((base) => `${base}/meta.yaml`)
    : downloadCountUrls(folderOf(generatorById(generatorId)));
  for (const url of urls) fetch(url, { method: "HEAD", cache: "no-store" }).catch(() => {});
}

function emit(jobId, event) {
  const payload = { jobId, ...event, updatedAt: Date.now() };
  for (const listener of listeners) {
    try { listener(payload); } catch (err) { console.error("[webEngine] listener failed", err); }
  }
}

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function folderOf(generator) {
  return generator?.models?.onnxFolder || "fretformer-v1";
}

// A generator's model folder URL; null while its repository isn't published.
function modelUrl(generator) {
  return componentBaseUrl(folderOf(generator));
}

function generatorById(generatorId) {
  return WEB_GENERATORS.find((g) => g.id === generatorId) || WEB_GENERATORS[0];
}

function stemSetOf(generator) {
  const separation = plainObject(generator?.separation);
  return separation.cacheSubdir ? String(separation.stemSet || separation.cacheSubdir) : "htdemucs";
}

function sourceTransformFrom(value) {
  const input = plainObject(value);
  const fromSeconds = Number(input.leadInSilenceSeconds) * 1000;
  const raw = Number(input.leadInSilenceMs ?? fromSeconds);
  const ms = Number.isFinite(raw) ? Math.max(0, Math.min(MAX_LEAD_IN_MS, Math.round(raw))) : 0;
  const seconds = ms / 1000;
  return {
    kind: ms > 0 ? "lead-in-silence" : "original",
    leadInSilenceSeconds: seconds,
    leadInSilenceMs: ms,
    key: `lead-in:${ms}`,
    label: ms > 0 ? `+${seconds}s lead-in` : "No lead-in",
  };
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomSeed() {
  const value = new Uint32Array(1);
  crypto.getRandomValues(value);
  return 1 + (value[0] % (2 ** 31 - 2));
}

// A random-seed run gets its seed here so the take records the one it used.
function generationWithSeed(generation) {
  const value = plainObject(generation);
  const controls = plainObject(value.controls);
  const resolved = plainObject(value.resolved);
  if (controls.seedMode !== "random" || resolved.seed != null) return value;
  return { ...value, controls: { ...controls, seed: null }, resolved: { ...resolved, seed: randomSeed() } };
}

async function hardwareDevice(payload) {
  if (payload.hardwareMode === "cpu") return "cpu";
  const settings = await getAppSettings().catch(() => ({}));
  const mode = String(settings.hardwareMode || "auto");
  return mode === "cpu" ? "cpu" : mode === "webgpu" ? "webgpu" : "auto";
}

// "Safari 26.1 on Mac" and the like, for the engine log.
function browserName(ua = "") {
  const browser = [[/Edg\/([\d.]+)/, "Edge"], [/Firefox\/([\d.]+)/, "Firefox"], [/FxiOS\/([\d.]+)/, "Firefox"], [/CriOS\/([\d.]+)/, "Chrome"],
    [/Chrome\/([\d.]+)/, "Chrome"], [/Version\/([\d.]+).*Safari/, "Safari"]]
    .map(([re, name]) => { const m = re.exec(ua); return m && `${name} ${m[1].split(".").slice(0, 2).join(".")}`; })
    .find(Boolean) || "unknown browser";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "Mac"
    : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "unknown OS";
  return `${browser} on ${os}`;
}

// ----- the worker and its job queue -----

let worker = null;
let active = null; // { id, resolve, reject, stage }
const queue = [];
// "webgpu" or "cpu" for each running job, for its usage count.
const jobEngines = new Map();
// Each job's working time, for its usage count: from the moment it reaches
// the worker, leaving out any model download shown on the progress card.
const jobClocks = new Map();

function clockDownload(jobId, downloading) {
  const clock = jobClocks.get(jobId);
  if (!clock) return;
  const now = Date.now();
  if (downloading && !clock.downloadSince) clock.downloadSince = now;
  if (!downloading && clock.downloadSince) {
    clock.downloadMs += now - clock.downloadSince;
    clock.downloadSince = 0;
  }
}

function workMinutes(jobId) {
  clockDownload(jobId, false);
  const clock = jobClocks.get(jobId);
  return clock ? minutesRange((Date.now() - clock.startedAt - clock.downloadMs) / 1000) : "unknown";
}

function startWorker() {
  worker = new Worker(new URL("../../engine/web/engine.worker.mjs", import.meta.url), { type: "module" });
  worker.onmessage = ({ data }) => {
    if (!active || data?.id !== active.id) return;
    if (data.type === "event") {
      const event = data.event;
      if (event.type === "runtime") {
        const gpu = event.webgpu ? `WebGPU on (readback ${Math.round(event.readbackMs ?? 0)} ms)` : "WebGPU off";
        const threads = event.crossOriginIsolated ? "multithreaded CPU" : "single-threaded CPU";
        emit(active.id, { type: "log", stage: "queued", stream: "stdout", message: `Browser engine: ${gpu}, ${threads} (${browserName(event.userAgent)})` });
        jobEngines.set(active.id, event.webgpu ? "webgpu" : "cpu");
        runUpdate(active.id, { engine: jobEngines.get(active.id) });
        return;
      }
      if (event.type === "stage") clockDownload(active.id, event.status === "running" && event.downloading === true);
      if (event.type === "download_done") clockDownload(active.id, false);
      if (event.type === "stage" && event.status === "running") {
        active.stage = event.stage;
        runUpdate(active.id, { stage: event.stage });
      }
      emit(active.id, event);
    } else if (data.type === "result") {
      finish(null, data.result);
    } else if (data.type === "error") {
      if (data.stack) console.error("[webEngine]", data.stack);
      finish(Object.assign(new Error(data.message), { stage: active.stage, code: data.code || undefined }));
    }
  };
  worker.onerror = (event) => {
    if (active) finish(new Error(event.message || t("The engine stopped unexpectedly.")));
  };
}

function finish(error, result = null) {
  const job = active;
  active = null;
  if (error) job.reject(error);
  else job.resolve(result);
  next();
}

function next() {
  if (active || !queue.length) return;
  const job = queue.shift();
  active = job;
  jobClocks.set(job.id, { startedAt: Date.now(), downloadMs: 0, downloadSince: 0 });
  if (!worker) startWorker();
  worker.postMessage(
    { type: "job", id: job.id, kind: job.kind, job: job.job, wasmPaths: WASM_BASE, modelSource: getModelSource() },
    // Mono audio shares one buffer between channels; each goes once.
    [...new Set(job.transfer)]
  );
}

// Jobs still reading their audio, before they reach the worker's queue, and
// the ones of those that were stopped meanwhile (as the desktop engine's
// pending cancels).
const preparing = new Set();
const stoppedWhilePreparing = new Set();

function runJob(kind, id, job, transfer = []) {
  preparing.delete(id);
  if (stoppedWhilePreparing.delete(id)) return Promise.reject(canceledError());
  return new Promise((resolve, reject) => {
    queue.push({ id, kind, job, transfer, resolve, reject, stage: "queued" });
    next();
  });
}

// Runs `work` as job `jobId`'s preparation: a stop before it reaches the
// worker ends the job there.
async function preparingJob(jobId, work) {
  preparing.add(jobId);
  try {
    return await work();
  } finally {
    preparing.delete(jobId);
    stoppedWhilePreparing.delete(jobId);
  }
}

function canceledError() {
  return Object.assign(new Error("Canceled."), { code: "CANCELED" });
}

async function cancelJob({ jobId } = {}) {
  const queued = queue.findIndex((job) => job.id === jobId);
  if (queued >= 0) {
    const [job] = queue.splice(queued, 1);
    job.reject(canceledError());
    emit(jobId, { type: "canceled" });
    return { ok: true, jobId, status: "canceled" };
  }
  if (active?.id === jobId) {
    // A run can't be interrupted mid-inference: drop the worker (and its models).
    worker?.terminate();
    worker = null;
    emit(jobId, { type: "canceled" });
    finish(canceledError());
    return { ok: true, jobId, status: "canceled" };
  }
  if (preparing.has(jobId)) {
    stoppedWhilePreparing.add(jobId);
    emit(jobId, { type: "canceled" });
    return { ok: true, jobId, status: "canceling" };
  }
  return { ok: true, jobId, status: "idle" };
}

// ----- shared steps -----

// The run's audio, decoded, plus what identifies it. The decoded channels are
// transferred to the worker, so each run decodes its own copy.
async function prepareAudio(jobId, payload) {
  const blob = payload.audio?.blob;
  if (!(blob instanceof Blob)) throw new Error(t("Choose a song file first."));
  emit(jobId, { type: "stage", stage: "queued", status: "running" });
  const bytes = await blob.arrayBuffer();
  const audioSha256 = await sha256Hex(bytes);
  let audio;
  try {
    audio = await decodeAudioFile(bytes);
  } catch {
    const message = (await unsupportedSongMessage(blob)) || t("This browser can't decode that file. Try an MP3, OGG, FLAC or WAV.");
    // The kind of file, such as "mp4" or "alac", is counted with the failure.
    const format = (await unsupportedAudioFormat(blob)) || audioContainer(new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 65536)));
    throw Object.assign(new Error(message), { code: "decode_failed", format });
  }
  return { audio, audioSha256, sourceTransform: sourceTransformFrom(payload.sourceTransform || payload.generation?.controls) };
}

// The song file of recent runs, for the live board to play while they run.
const RUN_AUDIO_PREFIX = "run-audio:";
const runAudio = new Map();

function keepRunAudio(jobId, blob) {
  runAudio.set(jobId, blob);
  while (runAudio.size > 2) runAudio.delete(runAudio.keys().next().value);
  return `${RUN_AUDIO_PREFIX}${jobId}`;
}

// The audio the run charts, announced so the live board can play along. Lead-in
// runs chart a padded copy of the song, which is kept so the take plays on the
// timeline it was charted on; other runs chart the song file as it is.
async function storeAnalysisAudio(jobId, blob, audio, audioSha256, sourceTransform) {
  const ms = sourceTransform.leadInSilenceMs;
  if (!ms) {
    emit(jobId, { type: "analysis_audio", path: keepRunAudio(jobId, blob), leadInSilenceMs: 0 });
    return null;
  }
  const pad = Math.round((ms / 1000) * audio.sampleRate);
  const left = new Float32Array(pad + audio.left.length);
  const right = new Float32Array(pad + audio.right.length);
  left.set(audio.left, pad);
  right.set(audio.right, pad);
  const path = await saveAnalysisAudio(`${audioSha256}__${sourceTransform.key}`, { left, right, sampleRate: audio.sampleRate });
  if (path) emit(jobId, { type: "analysis_audio", path, leadInSilenceMs: ms });
  return path;
}

// Every stem set this song's separation has stored, as the app records them:
// its mel tables, and its stems when they were kept to play.
async function separationStemSets(audioSha256, sourceTransform, separationId) {
  const sets = [...new Set(WEB_GENERATORS.map(stemSetOf))];
  const stemSets = {};
  for (const stemSet of sets) {
    const key = stemKey({ audioSha256, sourceVariantKey: sourceTransform.key, separationId, stemSet });
    const names = await storedStemNames(key);
    const melTables = await hasMelTables(key);
    if (names?.length || melTables) {
      stemSets[stemSet] = {
        stems: names?.length ? stemPaths(key, names) : {},
        ...(melTables ? { melTables: { path: melTablesPath(key) } } : {}),
      };
    }
  }
  return { stems: stemSets.htdemucs?.stems || {}, stemSets };
}

// The separation a run uses: the one the take picked when it was made for
// this lead-in, else the lead-in's default.
function runSeparation(payload, sourceTransform) {
  const picked = plainObject(payload.demucsSeparation);
  const id = String(picked.engineId || picked.id || DEFAULT_DEMUCS_ID);
  const pickedKey = picked.sourceTransform?.key || picked.sourceVariantKey || "lead-in:0";
  const compatible = picked.id && (id === DEFAULT_DEMUCS_ID || pickedKey === sourceTransform.key);
  if (!compatible) return { separationId: DEFAULT_DEMUCS_ID, demucsSeparation: null };
  return {
    separationId: id,
    demucsSeparation: {
      id,
      name: picked.name || "Selected separation",
      profile: picked.profile || "Standard Demucs",
      sourceTransform,
      sourceVariantKey: sourceTransform.key,
    },
  };
}

// Stems are big (raw float32, hundreds of MB a song) and are only stored to
// play them; the browser works on one song at a time, so a job for one song
// removes every other song's stems. Mel tables stay. Each run's analysis audio
// stays until the page is next opened (a finished take still exports from it).
const songsInUse = new Map();


// Left over from a closed tab (stems, analysis audio): nothing can point at
// it any more. Mel tables stay. Skipped while another tab of the app is open
// (it may be using them); each tab holds a shared lock so the others can tell.
const TAB_LOCK = "autochart-open-tab";
async function clearLeftoverStems() {
  const locks = globalThis.navigator?.locks;
  if (!locks) return;
  try {
    const { held = [] } = await locks.query();
    const otherTabOpen = held.some((lock) => lock.name === TAB_LOCK);
    locks.request(TAB_LOCK, { mode: "shared" }, () => new Promise(() => {})).catch(() => {});
    if (!otherTabOpen) await clearLeftovers();
  } catch { /* leave it */ }
}

async function baseJob(jobId, payload) {
  const generator = generatorById(payload.generatorId);
  const { audio, audioSha256, sourceTransform } = await prepareAudio(jobId, payload);
  songsInUse.set(jobId, audioSha256);
  await removeStemsExcept(new Set(songsInUse.values()));
  const { separationId, demucsSeparation } = runSeparation(payload, sourceTransform);
  const metadata = plainObject(payload.metadata);
  const job = {
    schemaVersion: 1,
    generatorId: generator.id,
    generatorLabel: generator.label,
    generator,
    engineVersion: engineManifest.engineVersion,
    modelUrl: modelUrl(generator),
    audio,
    audioSha256,
    sourceTransform,
    separationId,
    ...(demucsSeparation ? { demucsSeparation } : {}),
    title: payload.title || metadata.title || "",
    metadata,
    difficulty: payload.difficulty || "expert",
    generation: generationWithSeed(payload.generation),
    device: await hardwareDevice(payload),
    // A drums, bass or vocals run on a song with no sections yet also writes
    // them, with Fretformer 3's section model.
    ...(payload.songSections ? {
      songSections: true,
      sectionsGeneratorId: F3_GENERATOR_ID,
      sectionsModelUrl: modelUrl(generatorById(F3_GENERATOR_ID)),
    } : {}),
  };
  return { job, generator, transfer: [audio.left.buffer, ...(audio.right.buffer !== audio.left.buffer ? [audio.right.buffer] : [])] };
}

function failedMessage(error, verb) {
  // Both already say what happened and what to do.
  if (error?.code === "CANCELED" || error?.code === "storage_full") return error;
  const stage = error?.stage && error.stage !== "queued" ? ` at ${error.stage}` : "";
  return new Error(`${verb} failed${stage}: ${error?.message || error}`);
}

// ----- the engine bridge -----

// The fields every count about a run carries.
function runFields(jobId, payload) {
  return {
    model: modelName(generatorById(payload.generatorId).id),
    difficulty: difficultyName(payload.inpaint?.difficulty || payload.difficulty),
    part: partName(payload.part),
    engine: jobEngines.get(jobId) || "",
  };
}

function countFailure(event, jobId, payload, err) {
  if (err?.code === "CANCELED") return;
  const reason = failureReason(err);
  const format = reason === "decode_failed" ? err?.format || "unknown" : "";
  count(event, { ...runFields(jobId, payload), stage: stageName(err?.stage || "prepare"), reason, format });
}

// Where a vocals run's lyrics came from, counted once when it starts. The
// words themselves never leave the page: only the fixed origin word.
const LYRICS_ORIGINS = new Set(["pasted", "lookup", "lrc"]);

function countVocalsLyrics(payload) {
  const resolved = plainObject(plainObject(payload.generation).resolved);
  const origin = LYRICS_ORIGINS.has(payload.lyricsOrigin) ? payload.lyricsOrigin : "pasted";
  count("vocals_lyrics", {
    kind: "generate",
    language: languageCode(resolved.lyricsLanguage),
    lyrics: String(resolved.lyrics || "") ? origin : "none",
  });
}

function generateChart(payload = {}) {
  const jobId = payload.jobId || crypto.randomUUID();
  return preparingJob(jobId, () => generateChartJob(jobId, payload));
}

async function generateChartJob(jobId, payload) {
  const { model, difficulty, part } = runFields(jobId, payload);
  count("generate_started", { model, difficulty, part });
  runStarted(jobId, { kind: "generate", model, part });
  if (payload.part === "vocals") countVocalsLyrics(payload);
  try {
    const { job, generator, transfer } = await baseJob(jobId, payload);
    const songSeconds = job.audio.left.length / job.audio.sampleRate;
    runUpdate(jobId, { length: songLengthRange(songSeconds) });
    const sourceChartText = String(payload.sourceChart?.text || "");
    if (sourceChartText.trim()) {
      job.sourceChartText = sourceChartText;
      job.sourceChart = {
        sha256: await sha256Hex(new TextEncoder().encode(sourceChartText)),
        versionId: String(payload.sourceChart?.versionId || ""),
        name: String(payload.sourceChart?.name || "Imported Clone Hero"),
      };
    }
    const analysisAudioPath = await storeAnalysisAudio(jobId, payload.audio.blob, job.audio, job.audioSha256, job.sourceTransform);
    const firstDownload = keepModelsIfDownloading(generator);
    const result = await runJob("generate", jobId, job, transfer);
    const minutes = workMinutes(jobId);
    if (await firstDownload) modelDownloaded(generator.id);
    const stems = await separationStemSets(job.audioSha256, job.sourceTransform, job.separationId);
    const base = result.sourceSeparation || job.demucsSeparation || null;
    const sourceSeparation = base
      ? {
          ...base,
          sourceTransform: base.sourceTransform || job.sourceTransform,
          sourceVariantKey: base.sourceVariantKey || job.sourceTransform.key,
          cache: { workspace: stemKey({ audioSha256: job.audioSha256, sourceVariantKey: job.sourceTransform.key, separationId: job.separationId, stemSet: stemSetOf(generator) }) },
          ...(Object.keys(stems.stems).length ? { stems: stems.stems } : {}),
          ...(Object.keys(stems.stemSets).length ? { stemSets: stems.stemSets } : {}),
        }
      : null;
    emit(jobId, { type: "stage", stage: "saved", status: "completed" });
    count("generate_finished", {
      ...runFields(jobId, payload),
      minutes,
      length: songLengthRange(songSeconds),
    });
    return {
      ...result,
      jobId,
      status: "completed",
      generatorId: generator.id,
      generatorLabel: generator.label,
      audioSha256: job.audioSha256,
      originalAudioSha256: job.audioSha256,
      analysisAudioSha256: job.audioSha256,
      analysisAudioPath,
      sourceTransform: job.sourceTransform,
      sourceSeparation,
    };
  } catch (err) {
    if (err?.code === "CANCELED") {
      runEnded(jobId, { stopped: true });
      return { jobId, status: "canceled" };
    }
    countFailure("generate_failed", jobId, payload, err);
    emit(jobId, { type: "error", message: err?.message || String(err) });
    throw failedMessage(err, "Generation");
  } finally {
    songsInUse.delete(jobId);
    jobEngines.delete(jobId);
    jobClocks.delete(jobId);
    runEnded(jobId);
  }
}

function prepareDemucs(payload = {}) {
  const jobId = payload.jobId || crypto.randomUUID();
  return preparingJob(jobId, () => prepareDemucsJob(jobId, payload));
}

async function prepareDemucsJob(jobId, payload) {
  try {
    const { job, generator, transfer } = await baseJob(jobId, payload);
    const separationId = String(payload.separationId || DEFAULT_DEMUCS_ID);
    const name = String(payload.name || (separationId === DEFAULT_DEMUCS_ID ? "Default separation" : "Regenerated separation"));
    job.separationId = separationId;
    job.demucsSeparation = { id: separationId, name, profile: "Standard Demucs" };
    job.needStems = Boolean(payload.needStems);
    void keepModelsIfDownloading(generator);
    const result = await runJob("prepareDemucs", jobId, job, transfer);
    const stems = await separationStemSets(job.audioSha256, job.sourceTransform, separationId);
    emit(jobId, { type: "stage", stage: "saved", status: "completed" });
    return {
      ...result,
      id: separationId,
      name,
      jobId,
      status: "completed",
      generatorId: generator.id,
      generatorLabel: generator.label,
      audioSha256: job.audioSha256,
      originalAudioSha256: job.audioSha256,
      sourceTransform: job.sourceTransform,
      profile: "Standard Demucs",
      stems: stems.stems,
      stemSets: stems.stemSets,
      cache: result.cache,
    };
  } catch (err) {
    if (err?.code !== "CANCELED") emit(jobId, { type: "error", message: err?.message || String(err) });
    throw failedMessage(err, "Demucs preparation");
  } finally {
    songsInUse.delete(jobId);
  }
}

function inpaintChart(payload = {}) {
  const jobId = payload.jobId || crypto.randomUUID();
  return preparingJob(jobId, () => inpaintChartJob(jobId, payload));
}

async function inpaintChartJob(jobId, payload) {
  if (!payload.inpaint) throw new Error(t("Inpaint needs bars to rewrite."));
  const { model, difficulty, part } = runFields(jobId, payload);
  runStarted(jobId, { kind: "inpaint", model, part });
  try {
    const { job, generator, transfer } = await baseJob(jobId, payload);
    runUpdate(jobId, { length: songLengthRange(job.audio.left.length / job.audio.sampleRate) });
    if (!generator.capabilities?.inpaint) throw new Error(t("{model} can't redo part of a chart.", { model: modelLabel(generator.label) }));
    job.inpaint = payload.inpaint;
    const firstDownload = keepModelsIfDownloading(generator);
    const result = await runJob("inpaint", jobId, job, transfer);
    const minutes = workMinutes(jobId);
    if (await firstDownload) modelDownloaded(generator.id);
    const { engine } = runFields(jobId, payload);
    count("inpaint_finished", { model, part, difficulty, engine, minutes });
    return { jobId, status: result.status, chartText: result.chartText, inpaint: result.inpaint };
  } catch (err) {
    if (err?.code === "CANCELED") {
      runEnded(jobId, { stopped: true });
      return { jobId, status: "canceled" };
    }
    countFailure("inpaint_failed", jobId, payload, err);
    throw failedMessage(err, "Inpaint");
  } finally {
    songsInUse.delete(jobId);
    jobEngines.delete(jobId);
    jobClocks.delete(jobId);
    runEnded(jobId);
  }
}

// Stores mel tables brought in with a song (an exported project) as that
// song's default separation, so its takes regenerate without separating.
// tables: [{ stemSet, bytes }]. Tables already stored for the song stay.
async function seedSeparation(payload = {}) {
  const blob = payload.audio?.blob;
  if (!(blob instanceof Blob)) throw new Error(t("Choose a song file first."));
  const audioSha256 = await sha256Hex(await blob.arrayBuffer());
  const transform = sourceTransformFrom({});
  const known = new Set(WEB_GENERATORS.map(stemSetOf));
  for (const table of Array.isArray(payload.tables) ? payload.tables : []) {
    const stemSet = String(table?.stemSet || "");
    if (!known.has(stemSet) || !(await tablesFileHeader(table.bytes))) continue;
    const key = stemKey({ audioSha256, sourceVariantKey: transform.key, separationId: DEFAULT_DEMUCS_ID, stemSet });
    if (!(await hasMelTables(key))) await saveMelTables(key, table.bytes);
  }
  const stems = await separationStemSets(audioSha256, transform, DEFAULT_DEMUCS_ID);
  return { audioSha256, stems: stems.stems, stemSets: stems.stemSets, cache: {} };
}

async function readDemucsStem({ path } = {}) {
  if (String(path).startsWith(RUN_AUDIO_PREFIX)) {
    const blob = runAudio.get(String(path).slice(RUN_AUDIO_PREFIX.length));
    if (!blob) throw new Error(t("This run's audio is no longer loaded."));
    return blob.arrayBuffer();
  }
  // A separation's mel tables (the Separation tab draws and plays from them).
  const tablesKey = melTablesKeyOf(path);
  if (tablesKey) {
    const bytes = await loadMelTables(tablesKey);
    if (!bytes) throw new Error("This separation is no longer stored in the browser.");
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }
  return readStoredAudio(path);
}

// ----- models: which generators the model host has, and what's downloaded -----

let generatorStatusCache = null;
let generatorStatusDevice = null;
let needsLitePromise = null;

// Whether this browser can't separate stems in reasonable time, so Lite is
// offered (and preselected) before anything downloads.
function deviceNeedsLite() {
  needsLitePromise ??= probeHardware().then((probe) => browserNeedsLite(deviceFromProbe(probe))).catch(() => false);
  return needsLitePromise;
}

// Lite is listed only on a device that needs it, once it's picked, or once
// it's downloaded; elsewhere it stays out of the model picker.
async function liteOffered(status) {
  if (status.downloaded || status.status === "partial") return true;
  const settings = await getAppSettings().catch(() => ({}));
  return settings.defaultGeneratorId === LITE_FAMILY.generatorId || (await deviceNeedsLite());
}

// Bytes of a model folder cached by URL (one the catalog doesn't pin).
function folderBytes(sizes, folderUrl) {
  return Object.entries(sizes).reduce((sum, [url, bytes]) => sum + (url.startsWith(folderUrl) ? bytes : 0), 0);
}

// The folders one download's models are in: a family's generator and its
// Inpaint model, or one model line.
function downloadFolders(family) {
  return [...new Set([family.generatorId, family.inpaintGeneratorId].filter(Boolean))].map((id) => folderOf(generatorById(id)));
}

// What removing a generator's download frees: catalog models by their
// content (shared bytes another model keeps don't count), others by URL.
async function removeBytesOf(generator, sizes) {
  const family = downloadOf(generator.id);
  const folders = family ? downloadFolders(family) : [folderOf(generator)];
  const pinned = folders.filter(isCatalogFolder);
  const byUrl = folders.filter((folder) => !isCatalogFolder(folder)).map(componentBaseUrl).filter(Boolean);
  return (pinned.length ? await removalBytes(pinned) : 0) + byUrl.reduce((sum, url) => sum + folderBytes(sizes, url), 0);
}

// The device the browser's runs load graphs for (a graph with a CPU and a
// WebGPU build downloads the one it runs): Hardware Mode, read each time, on
// a browser that has WebGPU.
async function statusDevice() {
  try {
    const [{ webgpu }, settings] = await Promise.all([webgpuAdapter(), getAppSettings().catch(() => ({}))]);
    return selectedHardwareMode(settings, webgpu);
  } catch {
    return "cpu";
  }
}

function selectedHardwareMode(settings, webgpu) {
  return String(settings?.hardwareMode || "auto") === "cpu" || !webgpu ? "cpu" : "webgpu";
}

// The browser's WebGPU adapter, asked once: { webgpu, info }.
let adapterPromise = null;
function webgpuAdapter() {
  adapterPromise ??= (async () => {
    let adapter = null;
    try {
      adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    } catch {
      adapter = null;
    }
    return { webgpu: Boolean(adapter) && !adapter.info?.isFallbackAdapter, info: adapter?.info || {} };
  })();
  return adapterPromise;
}

const megabytesOf = (bytes) => Math.round((Number(bytes) || 0) / 1e6);

// What's in the browser of a generator's model, and what it would still
// download. Models in the catalog answer from it, offline and with nothing
// fetched: own bytes and shared ones (the stem model, the beat finder) apart.
async function folderStatus(generator, sizes) {
  const url = modelUrl(generator);
  if (!url) return null;
  const folder = folderOf(generator);
  const bytes = await removeBytesOf(generator, sizes);
  if (isComponentFolder(folder)) {
    const part = await partStatus(folder, { devices: await statusDevice() });
    return {
      status: part.status,
      files: part.files,
      cachedFiles: part.cachedFiles,
      bytes,
      missingBytes: part.missingBytes,
      ownMb: megabytesOf(part.missingOwnBytes),
      sharedMb: megabytesOf(part.missingSharedBytes),
    };
  }
  let manifest = null;
  try {
    manifest = await loadModelManifest(url);
  } catch {
    return null;
  }
  const { files, cachedFiles } = await modelFolderStatus(manifest);
  const downloaded = cachedFiles === files;
  // Partly in only when some of its own files are: the mel graph it shares
  // with the newer models doesn't count.
  const started = isCatalogFolder(folder) ? await modelInBrowser(folder) : cachedFiles > 0;
  const downloadMb = downloadOf(generator.id)?.downloadMb || 0;
  return {
    status: downloaded ? "ready" : started ? "partial" : "missing",
    files,
    cachedFiles,
    bytes,
    missingBytes: downloaded ? 0 : downloadMb * 1e6,
  };
}

async function generatorStatuses({ fresh = false } = {}) {
  // Sizes and statuses depend on the device's builds, so a Hardware Mode
  // change makes the kept ones stale.
  const device = await statusDevice();
  if (generatorStatusCache && !fresh && generatorStatusDevice === device) return generatorStatusCache;
  const [{ sizes }, room] = await Promise.all([cachedModelSummary(), storageRoom()]);
  const entries = await Promise.all(WEB_GENERATORS.map(async (generator) => {
    const folder = await folderStatus(generator, sizes);
    if (!folder) {
      return [generator.id, { ready: false, status: "unsupported", message: t("Not available in the browser yet.") }];
    }
    const downloaded = folder.status === "ready";
    const downloadMb = downloaded ? 0 : megabytesOf(folder.missingBytes);
    const status = {
      // Usable either way: a model that isn't downloaded yet downloads on first use.
      ready: true,
      status: folder.status,
      downloaded,
      bytes: folder.bytes,
      ...(downloadMb ? { downloadMb } : {}),
      ...(folder.ownMb != null && !downloaded ? { ownMb: folder.ownMb, sharedMb: folder.sharedMb } : {}),
      message: downloaded ? t("Downloaded.") : t("Downloads the first time you use it."),
    };
    // A model that won't fit says so before its download starts.
    if (!downloaded && downloadMb && !fitsInRoom(folder.missingBytes, room)) {
      status.spaceShort = { neededMb: downloadMb, freeMb: Math.floor(room.free / 1e6) };
    }
    if (generator.id === LITE_FAMILY.generatorId && !(await liteOffered(status))) {
      return [generator.id, { ...status, ready: false, message: t("Offered on slower devices.") }];
    }
    return [generator.id, status];
  }));
  const statuses = Object.fromEntries(entries);
  // Fretformer 2 and its Inpaint model come as one: both are offered once
  // either is in the browser (the Inpaint model then downloads on first use).
  const f2Kept = [...KEPT_ONCE_DOWNLOADED].some((id) => statuses[id]?.downloaded || statuses[id]?.status === "partial");
  for (const id of KEPT_ONCE_DOWNLOADED) {
    if (statuses[id] && statuses[id].status !== "unsupported" && !f2Kept) {
      statuses[id] = { ...statuses[id], ready: false, message: t("Download {model} in Settings first", { model: F2_FAMILY.label }) };
    }
  }
  generatorStatusCache = statuses;
  generatorStatusDevice = device;
  return generatorStatusCache;
}

// The download a generator comes in: its own line, or its family's.
function downloadOf(generatorId) {
  return WEB_DOWNLOADS.find((item) => item.generatorId === generatorId)
    || WEB_DOWNLOADS.find((item) => item.inpaintGeneratorId === generatorId);
}

async function getManifest() {
  const statuses = await generatorStatuses({ fresh: true });
  const settings = await getAppSettings().catch(() => ({}));
  const generators = WEB_GENERATORS.map((generator) => ({
    ...generator,
    setup: statuses[generator.id],
  }));
  const ready = generators.some((generator) => generator.setup.ready);
  return {
    ...engineManifest,
    available: true,
    generators,
    supportedPlatform: true,
    setup: {
      ready,
      setupComplete: true,
      standardReady: ready,
      status: ready ? "ready" : "missing",
      message: ready ? t("At least one model is ready.") : t("No model is reachable right now."),
    },
    preferences: {
      defaultGeneratorId: settings.defaultGeneratorId || F3_GENERATOR_ID,
      catalogDefaultGeneratorId: F3_GENERATOR_ID,
      fillInDrafts: settings.fillInDrafts === true,
      liteOfferDeclined: settings.liteOfferDeclined === true,
    },
  };
}

// What the Models card offers to download first, when the model host has it.
function downloadFamily(statuses) {
  const main = downloadOf(F3_GENERATOR_ID);
  return main && statuses[main.generatorId]?.status !== "unsupported" ? main : null;
}

async function scanModels({ fresh = false } = {}) {
  const statuses = await generatorStatuses({ fresh });
  const family = downloadFamily(statuses);
  const [{ bytes }, stemBytes] = await Promise.all([cachedModelSummary(), storedStemBytes()]);
  return {
    schemaVersion: 1,
    scannedAt: Date.now(),
    platform: "web",
    sourceRoots: [],
    components: [],
    packs: [],
    standardPack: family
      ? {
          id: family.id,
          label: family.label,
          defaultGeneratorId: family.generatorId,
          ready: Boolean(statuses[family.generatorId]?.downloaded),
        }
      : null,
    generatorReadiness: statuses,
    readyGeneratorIds: Object.keys(statuses).filter((id) => statuses[id].ready),
    generationReady: Object.values(statuses).some((status) => status.ready),
    combinedStatus: Object.values(statuses).some((status) => status.ready) ? "ready" : "missing",
    supportedPlatform: true,
    cachedBytes: bytes,
    stemBytes,
    message: t("Models download into this browser the first time they're used."),
  };
}

function emitInstall(event) {
  for (const listener of installListeners) {
    try { listener(event); } catch { /* ignore */ }
  }
}

// Downloads a model now instead of on first use: Fretformer 3 by default, or
// what a pack id names (Settings passes one). Fretformer 2's Inpaint model is
// a separate, opt-in download: pass inpaint to get it.
async function installModels(request = {}) {
  const { inpaint = false } = plainObject(request);
  const statuses = await generatorStatuses({ fresh: true });
  const named = typeof request === "string" && WEB_DOWNLOADS.find((item) => item.packId === request);
  const family = named && statuses[named.generatorId] && statuses[named.generatorId].status !== "unsupported"
    ? named
    : downloadFamily(statuses);
  if (!family) throw new Error(t("No model is reachable right now."));
  const ids = [inpaint && family.inpaintGeneratorId ? family.inpaintGeneratorId : family.generatorId];
  emitInstall({ phase: "starting", percent: 0, message: t("Preparing download.") });
  keepModelsStored();
  const fetchedFrom = new Set();
  for (const [index, id] of ids.entries()) {
    const generator = generatorById(id);
    const onProgress = ({ loaded, total }) => {
      const part = total ? loaded / total : 0;
      emitInstall({
        phase: "downloading",
        percent: Math.floor(((index + part) / ids.length) * 100),
        message: t("Downloading {model}.", { model: family.label }),
      });
    };
    const url = modelUrl(generator);
    if (!url) throw new Error(t("{model} can't be downloaded yet.", { model: family.label }));
    // A catalog model downloads from the catalog's list: its own files, what
    // it requires that isn't in yet, the builds this browser's device loads.
    const result = isComponentFolder(folderOf(generator))
      ? await downloadComponents(await partStatus(folderOf(generator)).then((part) => part.componentIds), { devices: await statusDevice(), onProgress })
      : await ensureModelFiles(await loadModelManifest(url), { onProgress });
    for (const base of result.fetchedFrom || []) fetchedFrom.add(base);
  }
  emitInstall({ phase: "complete", percent: 100, message: t("Downloaded.") });
  for (const id of ids) modelDownloaded(id, [...fetchedFrom]);
  return { setup: await scanModels({ fresh: true }) };
}

async function probeHardware() {
  const { webgpu, info } = await webgpuAdapter();
  const settings = await getAppSettings().catch(() => ({}));
  const requestedMode = String(settings.hardwareMode || "auto");
  const selectedMode = selectedHardwareMode(settings, webgpu);
  return {
    platform: "web",
    platformLabel: "Browser",
    arch: "",
    supportedPlatform: true,
    supportLabel: t("Runs in this browser."),
    cpu: "",
    cpuCount: navigator.hardwareConcurrency || null,
    totalMemoryMb: navigator.deviceMemory ? navigator.deviceMemory * 1024 : null,
    appleSilicon: false,
    nvidia: { detected: false, cudaAvailable: false, gpus: [] },
    gpu: webgpu ? [info.vendor, info.architecture || info.device].filter(Boolean).join(" ") || "WebGPU" : "",
    // Firefox-based browsers often leave these empty: they don't name the card.
    gpuDetails: webgpu ? [...new Set([info.vendor, info.architecture, info.device, info.description].filter(Boolean))].join(" · ") : "",
    webgpuAvailable: webgpu,
    requestedMode,
    selectedMode,
    effectiveHardwareMode: selectedMode,
    selectedModeLabel: selectedMode === "webgpu" ? "WebGPU" : "CPU mode",
    selectedRuntimePack: "onnxruntime-web",
    fallbackReason: webgpu ? "" : t("This browser has no usable WebGPU, so models run on the CPU."),
    crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
    smokeTest: { status: "skipped", message: t("Checked when a chart is generated.") },
  };
}

async function clearBrowserCaches() {
  await Promise.all([clearModelCache(), clearStems()]);
  generatorStatusCache = null;
}

// Frees room: one download's models ({ packId }: a family's generator and
// Inpaint model, or one model line), or every model and stored separation
// ({ all: true }). Songs, charts and the audio takes play on stay.
async function removeModels(request = {}) {
  const { packId = "", all = false } = plainObject(request);
  if (all) {
    await Promise.all([clearModelCache(), removeStoredStems()]);
  } else {
    const family = WEB_DOWNLOADS.find((item) => item.packId === packId);
    if (!family) throw new Error(t("Unknown model."));
    const folders = downloadFolders(family);
    // A catalog model's files go unless another model in the browser uses
    // them (the stem model, the beat finder); other folders by URL.
    await removeStoredModels(folders.filter(isCatalogFolder));
    await Promise.all(folders.filter((folder) => !isCatalogFolder(folder)).map((folder) => {
      const url = componentBaseUrl(folder);
      return url ? removeModelFolder(url) : null;
    }));
  }
  generatorStatusCache = null;
  return { setup: await scanModels({ fresh: true }) };
}

// Asks the browser to keep downloaded models when the device runs low on
// space, instead of clearing them (and downloading 500 MB again). Chrome
// decides on its own; Firefox may ask once. Asked when a download starts
// (Settings, or a run that downloads its model first), while the page shows
// it, never out of the blue after a run.
let keepRequested = false;
function keepModelsStored() {
  if (keepRequested || !globalThis.navigator?.storage?.persist) return;
  keepRequested = true;
  navigator.storage.persisted()
    .then((persisted) => (persisted ? true : navigator.storage.persist()))
    .catch(() => {});
}

// Also says whether the run downloads its model first.
async function keepModelsIfDownloading(generator) {
  const status = (await generatorStatuses().catch(() => ({})))[generator.id];
  if (!status || status.downloaded) return false;
  keepModelsStored();
  return true;
}

export function createWebBridge() {
  void clearLeftoverStems();
  return {
    platform: "web",
    engine: {
      isAvailable: () => true,
      acceptsAudioBlobs: true,
      getManifest,
      generateChart,
      inpaintChart,
      cancelJob,
      prepareDemucs,
      readDemucsStem,
      seedSeparation,
      onJobEvent: (callback) => {
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
    },
    modelSetup: {
      isAvailable: () => true,
      scan: scanModels,
      install: installModels,
      remove: removeModels,
      clear: clearBrowserCaches,
      onInstallEvent: (callback) => {
        installListeners.add(callback);
        return () => installListeners.delete(callback);
      },
    },
    hardware: {
      isAvailable: () => true,
      probe: probeHardware,
    },
    usage: { count },
  };
}
