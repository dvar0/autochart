import { libraryFormat } from "../data/exportFormats.js";
import { isMissingLibraryFolderError } from "../hooks/useLibraryFolderGate.js";
import { t, tn } from "../i18n/index.js";
import { exportCover } from "../lib/coverArt/exportCover.js";
import { getSongRecord, loadCoverBlob, updateSongRecord } from "./songLibrary.js";
import { partTakeUpdate, wantsSongSections } from "../../shared/partTake.js";
import { noteInstalledGenerators } from "../data/generationSettings.js";
import {
  electronEngine,
  electronFiles,
  electronLibrary,
  getAutochartBridge,
  hasElectronEngine,
  hasElectronLibrary,
  isWebApp,
} from "./runtimeBridge.js";
import { getAppSettings } from "./appSettings.js";
import { noteExportForFeedback } from "./feedbackAsk.js";
import { routeFolderAccessError } from "./folderAccessHelp.js";
import { exportTiers } from "./ratings.js";
import { RB_MISSING_DIFFICULTIES_CODE, rbMissingForRecord } from "./rbExportCheck.js";
import { RB_MISSING_DIFFICULTIES_MESSAGE } from "../../shared/rbMidi.js";
import { rbFatxNameProblems } from "../../shared/rbSong.js";

// A finished export counts toward the feedback ask; a canceled one doesn't.
function countExport(result) {
  if (!result?.canceled) noteExportForFeedback().catch(() => {});
  return result;
}

// The browser version's engine takes the audio file itself; the desktop
// engine reads files from disk, so it needs the audio saved or picked.
function engineAcceptsAudioBlobs() {
  return Boolean(electronEngine()?.acceptsAudioBlobs);
}

export function requiresPathBackedAudio() {
  return hasElectronEngine() && !engineAcceptsAudioBlobs();
}

function webExport() {
  return getAutochartBridge()?.webExport || null;
}

async function audioPayloadFromInput(input) {
  if (engineAcceptsAudioBlobs()) {
    const blob = input.audioFile;
    if (!(blob instanceof Blob)) throw new Error(t("Choose a song file first."));
    return {
      kind: "blob",
      blob,
      name: blob.name || input.audioName || "audio",
      mime: blob.type || "application/octet-stream",
    };
  }
  const stored = input.audioSource?.kind === "project-asset" ? input.audioSource : null;
  if (stored) {
    return {
      ...stored,
      mime: stored.mime || "application/octet-stream",
    };
  }
  const blob = input.audioFile;
  const capability = blob
    ? await electronFiles()?.registerGenerationInput?.(blob)
    : null;
  if (!capability?.token) {
    throw new Error(t("This audio only exists in memory. Save it to the project, or pick a file from disk, before generating."));
  }
  return {
    kind: "selected-file",
    token: capability.token,
    name: blob.name || input.audioName || "audio.ogg",
    mime: blob.type || "application/octet-stream",
  };
}

export async function listGenerators() {
  if (!hasElectronEngine()) {
    return {
      available: false,
      generators: [],
      error: "Generator engine requires the Electron app.",
    };
  }
  const manifest = await electronEngine().getManifest();
  noteInstalledGenerators(manifest?.generators || []);
  return manifest;
}

// The queue and a project never run models at the same time. A project's run
// goes first: it waits for the queue's current song at most, and the queue
// doesn't start another song until project runs are over. Runs from projects
// can still overlap each other.
let queueSong = null;
let projectRuns = 0;
let projectsIdle = [];
const waitingJobs = new Map();

export function queueSongRunning() {
  return Boolean(queueSong);
}

export function projectRunsActive() {
  return projectRuns > 0;
}

export function whenProjectsIdle() {
  return projectRuns ? new Promise((resolve) => projectsIdle.push(resolve)) : Promise.resolve();
}

async function projectTurn(jobId, run) {
  projectRuns += 1;
  try {
    if (queueSong) {
      const canceled = await new Promise((resolve) => {
        if (jobId) waitingJobs.set(jobId, () => resolve(true));
        queueSong.then(() => resolve(false));
      });
      waitingJobs.delete(jobId);
      if (canceled) return { jobId, status: "canceled" };
    }
    return await run();
  } finally {
    projectRuns -= 1;
    if (!projectRuns) {
      projectsIdle.forEach((resolve) => resolve());
      projectsIdle = [];
    }
  }
}

const turnHolds = new Set();

// A song with parts still queued holds the project turn between its runs, so
// the Library's queue doesn't slip a song in while the count is briefly at
// zero. The key is the caller's; holds are idempotent.
export function holdProjectTurn(key) {
  if (turnHolds.has(key)) return;
  turnHolds.add(key);
  projectRuns += 1;
}

export function releaseProjectTurn(key) {
  if (!turnHolds.delete(key)) return;
  projectRuns -= 1;
  if (!projectRuns) {
    projectsIdle.forEach((resolve) => resolve());
    projectsIdle = [];
  }
}

export function subscribeGenerationEvents(callback) {
  if (!hasElectronEngine() || !electronEngine()?.onJobEvent) return () => {};
  return electronEngine().onJobEvent(callback);
}

/**
 * Cancel an in-flight generation job by jobId.
 * @param {string} jobId
 * @returns {Promise<{ ok: boolean, jobId?: string, status: string }>}
 */
export async function cancelGeneration(jobId) {
  if (!hasElectronEngine() || !electronEngine()?.cancelJob) {
    return { ok: true, status: "idle" };
  }
  if (waitingJobs.has(jobId)) {
    waitingJobs.get(jobId)();
    return { ok: true, jobId, status: "canceling" };
  }
  return electronEngine().cancelJob({ jobId });
}

/**
 * @param {{ audioFile?: File|Blob, audioSource?: object, difficulty: string, generation?: object, metadata?: object, sourceChart?: object, jobId?: string }} input
 * @returns {Promise<{ jobId: string, status: string }>}
 */
export async function generateChart(input) {
  if (hasElectronEngine()) return projectTurn(input.jobId, () => startChart(input));

  throw new Error("Chart generation requires the Electron app; browser mode is import and preview only.");
}

/** The queue's run. Call it only while projectRunsActive() is false. */
export function generateQueueChart(input) {
  const run = startChart(input);
  const held = run.catch(() => {}).then(() => {
    queueSong = null;
  });
  queueSong = held;
  return run;
}

const PART_RUNS = ["drums", "bass", "vocals"];

async function startChart(input) {
  const audio = await audioPayloadFromInput(input);
  // The browser version keeps its songs here: a drums, bass or vocals take
  // (input.part, of song input.songId) is saved in its song once the run ends,
  // as the desktop app's main process does (shared/partTake.js).
  const savesHere = engineAcceptsAudioBlobs() && PART_RUNS.includes(input.part) && input.songId;
  const record = savesHere ? await getSongRecord(input.songId) : null;
  const result = await electronEngine().generateChart({
    jobId: input.jobId,
    hardwareMode: input.hardwareMode === "cpu" ? "cpu" : undefined,
    generatorId: input.generatorId,
    audio,
    difficulty: input.difficulty,
    generation: input.generation,
    metadata: input.metadata,
    versionName: input.versionName,
    parentVersionId: input.parentVersionId,
    replaceFinal: Boolean(input.replaceFinal),
    // "drums", "bass" or "vocals": the take is saved in that part of the song
    ...(PART_RUNS.includes(input.part) ? { part: input.part } : {}),
    // A song with no sections gets them from the run (the main process asks
    // for itself).
    ...(record && wantsSongSections(record, input.part) ? { songSections: true } : {}),
    // Where the vocals run's lyrics came from: a count field only.
    ...(input.lyricsOrigin ? { lyricsOrigin: input.lyricsOrigin } : {}),
    demucsSeparation: input.demucsSeparation,
    sourceTransform: input.sourceTransform,
    sourceChart: input.sourceChart,
    title: input.metadata?.title,
  });
  if (!savesHere || result?.status !== "completed" || !result.chartText) return result;
  const latest = await getSongRecord(input.songId);
  if (!latest) return result;
  const { savedVersion, patch } = partTakeUpdate(latest, result, input);
  if (patch) await updateSongRecord(input.songId, patch);
  return { ...result, savedVersion, savedProjectId: input.songId };
}


export function canInpaint() {
  return Boolean(hasElectronEngine() && electronEngine()?.inpaintChart);
}

/**
 * Inpaint: new notes for bar spans of a take. Nothing is saved.
 * @param {{ audioSource: object, generatorId: string, inpaint: { chartText: string, difficulty: string, regions: object[], knobs: object, seed: number }, jobId?: string }} input
 * @returns {Promise<{ jobId: string, status: string, chartText?: string, inpaint?: { resolution: number, regions: { startTick: number, endTick: number, noteLines: number[][] }[] } }>}
 */
export async function inpaintChart(input) {
  if (!canInpaint()) throw new Error("Inpaint requires the Electron app.");
  return projectTurn(input.jobId, async () => {
    const audio = await audioPayloadFromInput(input);
    return electronEngine().inpaintChart({
      jobId: input.jobId,
      hardwareMode: input.hardwareMode === "cpu" ? "cpu" : undefined,
      generatorId: input.generatorId,
      audio,
      difficulty: input.inpaint.difficulty,
      // Which part's take is being rewritten (a count field; guitar sends none).
      ...(input.part ? { part: input.part } : {}),
      generation: input.generation,
      demucsSeparation: input.demucsSeparation,
      sourceTransform: input.sourceTransform,
      metadata: input.metadata,
      title: input.metadata?.title,
      inpaint: input.inpaint,
    });
  });
}

export function canAlignLyrics() {
  return Boolean(hasElectronEngine() && electronEngine()?.alignLyrics);
}

/**
 * Word by word: an LRC's timed lines aligned to the song's vocal with an
 * installed vocals model. Nothing is saved; the Lyrics tab builds its take.
 * @param {{ audioSource: object, audioFile?: Blob, generatorId: string, alignLyrics: { lines: object[] }, jobId?: string }} input
 * @returns {Promise<{ jobId: string, status: string, alignLyrics?: { lines: { start: number, end: number, times: number[] }[] } }>}
 */
export async function alignLyrics(input) {
  if (!canAlignLyrics()) throw new Error("Matching the singing requires the Electron app.");
  return projectTurn(input.jobId, async () => {
    const audio = await audioPayloadFromInput(input);
    return electronEngine().alignLyrics({
      jobId: input.jobId,
      hardwareMode: input.hardwareMode === "cpu" ? "cpu" : undefined,
      generatorId: input.generatorId,
      audio,
      sourceTransform: input.sourceTransform,
      metadata: input.metadata,
      title: input.metadata?.title,
      alignLyrics: input.alignLyrics,
    });
  });
}

export async function prepareDemucs(input) {
  if (!hasElectronEngine() || !electronEngine()?.prepareDemucs) {
    throw new Error("Demucs separation requires the Electron app.");
  }
  return projectTurn(null, async () => {
    const audio = await audioPayloadFromInput(input);
    return electronEngine().prepareDemucs({
      generatorId: input.generatorId,
      audio,
      audioName: input.audioName,
      separationId: input.separationId,
      name: input.name,
      metadata: input.metadata,
      sourceTransform: input.sourceTransform,
      title: input.metadata?.title,
      needStems: Boolean(input.needStems),
    });
  });
}

// Stores the mel tables an exported project brought (tables: [{ stemSet,
// bytes }]) as the song's separation. Resolves to the separation's
// { audioSha256, stems, stemSets }, or null where the engine can't.
export async function seedSeparation(input) {
  if (!hasElectronEngine() || !electronEngine()?.seedSeparation) return null;
  const audio = await audioPayloadFromInput(input);
  return electronEngine().seedSeparation({ audio, tables: input.tables });
}

function toArrayBuffer(data) {
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  if (data?.type === "Buffer" && Array.isArray(data.data)) return new Uint8Array(data.data).buffer;
  if (Array.isArray(data)) return new Uint8Array(data).buffer;
  return data;
}

export async function readEngineCacheFile(path) {
  if (!hasElectronEngine() || !electronEngine()?.readDemucsStem) {
    throw new Error("Engine cache playback requires the Electron app.");
  }
  const data = await electronEngine().readDemucsStem({ path });
  return toArrayBuffer(data);
}

// A Range-capable autochart-media://cache/... streaming URL for an engine
// cache file (cached padded lead-in analysis audio), plus its encoded size —
// so a long take can play through a streaming <audio> element instead of
// crossing IPC as a raw ArrayBuffer. Null outside the Electron app.
export async function readEngineCacheUrl(path) {
  if (!hasElectronEngine() || !electronEngine()?.readEngineCacheUrl) return null;
  return electronEngine().readEngineCacheUrl({ path });
}


// The square album art for the song folder, when the saved cover isn't one
// already. A cover that can't be prepared leaves the export as it was.
async function exportAlbumArt(songId, { forcePng = false } = {}) {
  try {
    const rec = await getSongRecord(songId);
    if (!rec) return null;
    const cover = await exportCover(await loadCoverBlob(rec), rec.meta, { forcePng });
    return cover && { name: cover.name, data: new Uint8Array(await cover.blob.arrayBuffer()) };
  } catch (error) {
    console.warn("[export] Album art left as is:", error);
    return null;
  }
}

async function invokeLibraryExport(action, payload, { forcePng = false } = {}) {
  const albumArt = await exportAlbumArt(payload.songId, { forcePng });
  const tiers = await exportTiers(payload.songId, payload.versionId);
  payload = { ...payload, tiers, ...(albumArt ? { albumArt } : {}) };
  try {
    return await electronLibrary()[action](payload);
  } catch (error) {
    // A Windows Controlled folder access block gets a plain message and the
    // Windows Security button; other errors keep their own text.
    throw routeFolderAccessError(error);
  }
}

export function rbFatxWarning(filePath) {
  const base = String(filePath || "").split(/[\\/]/).pop() || "";
  const problems = rbFatxNameProblems(base);
  if (!problems.length) return "";
  if (problems.includes("too-long")) return t("Name is longer than 42 characters, so Xbox 360 may not read it.");
  if (problems.includes("comma-or-plus")) return t("Xbox 360 drives don't allow + or , in file names.");
  return t("Xbox 360 drives don't allow some characters in file names.");
}

function isRb3Format(format) {
  return format === "rb3-xbox360" || format === "rb3-con" || format === "rb3-ps3";
}

function exportSngLabels() {
  return { title: t("Save song file"), buttonLabel: t("Save") };
}

function exportRb3Labels() {
  return { title: t("Save Rock Band 3 package"), buttonLabel: t("Save") };
}

function exportRb3Ps3Labels() {
  return { title: t("Choose folder for Rock Band 3 PS3 export"), buttonLabel: t("Export here") };
}

function exportRb3PackLabels() {
  return { title: t("Save Rock Band 3 pack"), buttonLabel: t("Save") };
}

export function subscribeRb3PackProgress(callback) {
  const library = electronLibrary();
  if (!library?.onRb3PackProgress) return () => {};
  return library.onRb3PackProgress(callback);
}

export function cancelRb3Pack() {
  return electronLibrary()?.cancelRb3Pack?.().catch(() => ({ ok: false })) || Promise.resolve({ ok: false });
}

// Multi-song Rock Band 3 pack export: each song's prepared cover rides along.
export async function exportRb3Pack(items = [], options = {}) {
  if (!hasElectronLibrary() || !electronLibrary()?.exportSongsRb3Pack) {
    throw new Error(t("Rock Band 3 export is available in the desktop app."));
  }
  const prepared = [];
  for (const item of items) {
    if (!item?.songId) continue;
    const albumArt = item.albumArt !== undefined ? item.albumArt : await exportAlbumArt(item.songId, { forcePng: true });
    prepared.push({
      songId: item.songId,
      versionId: item.versionId ?? null,
      tiers: await exportTiers(item.songId, item.versionId),
      ...(albumArt ? { albumArt } : {}),
    });
  }
  if (!prepared.length) throw new Error(t("No songs selected to pack."));
  const isPs3Pack = options?.format === "rb3-ps3";
  let result;
  try {
    result = await electronLibrary().exportSongsRb3Pack({ items: prepared, fillMissing: options?.fillMissing === true, ...(isPs3Pack ? { format: "rb3-ps3" } : {}), labels: isPs3Pack ? exportRb3Ps3Labels() : exportRb3PackLabels() });
  } catch (error) {
    throw routeFolderAccessError(error);
  }
  if (result?.canceled) return { canceled: true, message: t("Export canceled.") };
  return countExport(result);
}

/**
 * Export a saved song to a Clone Hero folder or .sng in Electron, or download an
 * existing notes.chart file in browser preview mode.
 * @param {string} songId
 * @param {string=} versionId
 * @returns {Promise<{ path?: string, format?: string, message?: string, canceled?: boolean }>}
 */
export async function exportChart(songId, versionId = null, format = null, options = {}) {
  if (!songId) throw new Error("No project selected to export.");
  if (isRb3Format(format) && !hasElectronLibrary()) {
    throw new Error(t("Rock Band 3 export is available in the desktop app."));
  }
  if (webExport()) {
    return countExport(await webExport().download(songId, versionId, format));
  }

  if (hasElectronLibrary()) {
    const rec = await getSongRecord(songId);
    if (!rec) throw new Error("Project not found in library.");
    if (isRb3Format(format)) {
      if (!electronLibrary()?.exportSongRb3) {
        throw new Error(t("Rock Band 3 export is available in the desktop app."));
      }
      const fillMissing = options?.fillMissing === true;
      if (!fillMissing) {
        const { missing, parts } = rbMissingForRecord(rec, versionId);
        if (Object.keys(missing).length) {
          throw Object.assign(new Error(t(RB_MISSING_DIFFICULTIES_MESSAGE)), {
            code: RB_MISSING_DIFFICULTIES_CODE,
            details: { missing, parts, songId, versionId },
          });
        }
      }
      const isPs3 = format === "rb3-ps3";
      const result = await invokeLibraryExport("exportSongRb3", { songId, versionId, fillMissing, ...(isPs3 ? { format } : {}), labels: isPs3 ? exportRb3Ps3Labels() : exportRb3Labels() }, { forcePng: true });
      if (result.canceled) return { canceled: true, message: t("Export canceled.") };
      countExport(result);
      const filledCount = Array.isArray(result.filled) ? result.filled.length : 0;
      const filledMsg = filledCount
        ? ` · ${tn(filledCount, "Filled {count} difficulty by copying", "Filled {count} difficulties by copying", { count: filledCount })}`
        : "";
      const nameWarning = isPs3 ? "" : rbFatxWarning(result.path);
      const nameMsg = nameWarning ? ` · ${nameWarning}` : "";
      return result.path ? { ...result, message: `${t("Exported to {path}", { path: result.path })}${filledMsg}${nameMsg}` } : result;
    }
    const labels = format === "sng" ? exportSngLabels() : exportFolderLabels();
    const result = await invokeLibraryExport("exportSong", { songId, versionId, format, labels });
    if (result.canceled) {
      return { canceled: true, message: t("Export canceled.") };
    }
    countExport(result);
    return result.path ? { ...result, message: t("Exported to {path}", { path: result.path }) } : result;
  }

  const rec = await getSongRecord(songId);
  const activeVersion = rec?.versions?.find((v) => v.id === (versionId || rec.settings?.activeVersionId));
  const chartText = activeVersion?.chart?.text || rec?.chart?.text;
  if (!chartText) {
    throw new Error("Browser mode can download an existing notes.chart only; generate charts and export folders in Electron.");
  }

  const blob = new Blob([chartText], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "notes.chart";
  a.click();
  URL.revokeObjectURL(url);
  countExport({});

  return {
    format: "clone-hero",
    message: "Downloaded notes.chart (browser mode). Use Electron for full folder export.",
  };
}

// Save to the game library a Save button names (`formatId`), or to the
// default one: Clone Hero / YARG's songs folder or a Rock Band 3 one.
export async function saveChartToGameLibrary(songId, versionId = null, formatId = null) {
  if (!songId) throw new Error("No project selected to save.");
  const platform = isWebApp() ? "web" : "desktop";
  const format = libraryFormat(formatId || (await getAppSettings().catch(() => null))?.librarySaveFormat, platform);
  const library = format?.libraryName || "Clone Hero / YARG";
  if (webExport()) {
    return countExport(await webExport().saveToFolder(songId, versionId));
  }
  const action = isRb3Format(format?.id) ? "saveSongToRb3Library" : "saveSongToCloneHeroLibrary";
  if (!hasElectronLibrary() || !electronLibrary()?.[action]) {
    throw new Error(`Saving to a ${library} library folder requires the Electron app.`);
  }
  let result;
  try {
    result = await invokeLibraryExport(action, { songId, versionId, format: format.id }, { forcePng: isRb3Format(format.id) });
  } catch (error) {
    if (isMissingLibraryFolderError(error)) error.format = format.id;
    throw error;
  }
  countExport(result);
  const filledCount = Array.isArray(result?.filled) ? result.filled.length : 0;
  const filledMsg = filledCount
    ? ` · ${tn(filledCount, "Filled {count} difficulty by copying", "Filled {count} difficulties by copying", { count: filledCount })}`
    : "";
  // The song is also there from a save in the other format, which stays.
  const otherCopyMsg = !result?.otherCopy ? "" : ` · ${format.id === "sng"
    ? t("The song folder you saved before is still there, so the song may show twice.")
    : t("The .sng file you saved before is still there, so the song may show twice.")}`;
  return { ...result, message: `${t("Saved final chart to {library}: {path}", { library, path: result?.path || "" })}${filledMsg}${otherCopyMsg}` };
}

// Export all: one folder picked once, then each song into it.
// The system folder picker's title and button, in the app's language.
function exportFolderLabels() {
  return { title: t("Choose folder for Clone Hero export"), buttonLabel: t("Export here") };
}

export function chooseExportFolder() {
  return electronLibrary().chooseExportFolder(exportFolderLabels());
}

export async function exportChartToChosenFolder(songId, versionId, grant, format = null, options = {}) {
  return countExport(await invokeLibraryExport(
    "exportSongToChosenFolder",
    { songId, versionId, grant, format, fillMissing: options?.fillMissing === true },
    { forcePng: isRb3Format(format) }
  ));
}

// Holds off system sleep while the queue runs.
export function keepAwake(on) {
  electronEngine()?.keepAwake?.(on)?.catch?.(() => {});
}
