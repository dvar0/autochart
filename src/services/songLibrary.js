// Song library: Electron filesystem (userData) when available, IndexedDB fallback.

import { parseChart } from "../lib/chart/parseChart.js";
import { buildPlayableTrack } from "../lib/chart/tempoMap.js";
import { importedGuitarTakeId, isGuitarTake, isImportedGuitarTake, withImportedGuitarTakes } from "../../shared/finalSlots.js";
import { partTakeCount } from "../../shared/partTracks.js";
import { coverArtSeed } from "../lib/coverArt/render.js";
import { trackSave } from "./pendingSaves.js";
import {
  createSongFromImport,
  mergeSongRecord,
  migrateRecord,
  stripBlobs,
} from "./songSchema.js";
import {
  electronFiles,
  electronLibrary,
  hasElectronLibrary,
  isWebApp,
} from "./runtimeBridge.js";
import { probeAudioUrlDuration, shouldStreamAudio } from "./audioStreamPolicy.js";
import { routeFolderAccessError } from "./folderAccessHelp.js";

const DB_NAME = "autochart";
const DB_VERSION = 2;
const STORE = "songs";
const INLINE_ASSET_LIMITS = {
  audio: 32 * 1024 * 1024,
  albumArt: 24 * 1024 * 1024,
  "background-image": 32 * 1024 * 1024,
  "background-video": 64 * 1024 * 1024,
};

async function blobToPayload(blob, fallbackName, fallbackMime, role) {
  if (!blob) return null;
  // Audio the main process made and already handed back as a file
  // capability (stemMix.js).
  if (typeof blob.selectedFileToken === "string") {
    return {
      name: blob.name || fallbackName,
      mime: blob.type || fallbackMime,
      source: { kind: "selected-file", token: blob.selectedFileToken },
    };
  }
  const capability = await electronFiles()?.registerLibraryAsset?.(blob, role);
  if (capability?.token) {
    return {
      name: blob.name || fallbackName,
      mime: blob.type || fallbackMime,
      source: { kind: "selected-file", token: capability.token },
    };
  }
  const limit = INLINE_ASSET_LIMITS[role];
  const size = Number(blob.size);
  if (!Number.isFinite(size) || size < 0 || size > limit) {
    throw new Error(
      `${role} media must be selected from disk or be smaller than ${Math.floor(limit / 1024 / 1024)} MB.`
    );
  }
  const buf = await blob.arrayBuffer();
  return {
    name: blob.name || fallbackName,
    mime: blob.type || fallbackMime,
    data: buf,
  };
}

export function mimeFromFile(fileName, fallback = "application/octet-stream") {
  const name = String(fileName || "").toLowerCase();
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
  if (name.endsWith(".webp")) return "image/webp";
  if (name.endsWith(".gif")) return "image/gif";
  if (name.endsWith(".mp3")) return "audio/mpeg";
  if (name.endsWith(".flac")) return "audio/flac";
  if (name.endsWith(".m4a")) return "audio/mp4";
  if (name.endsWith(".aac")) return "audio/aac";
  if (name.endsWith(".wav") || name.endsWith(".wave")) return "audio/wav";
  if (name.endsWith(".opus")) return "audio/opus";
  if (name.endsWith(".ogg") || name.endsWith(".oga") || name.endsWith(".ogx")) return "audio/ogg";
  if (name.endsWith(".mp4")) return "video/mp4";
  if (name.endsWith(".webm")) return "video/webm";
  if (name.endsWith(".ogv")) return "video/ogg";
  return fallback;
}

async function prepareElectronPayload(record) {
  const blobs = record._blobs || {};
  let manifest = stripBlobs(migrateRecord(record));
  const bgBlob = blobs.background?.blob || blobs.background;
  const bgType = blobs.background?.type || record.assets?.background?.type || "image";
  // Replacing the song audio without saying anything about stems drops the
  // old ones instead of leaving them attached to different audio.
  if (blobs.audio && manifest.assets && !Object.hasOwn(manifest.assets, "stems")) {
    manifest = { ...manifest, assets: { ...manifest.assets, stems: null } };
  }
  const stemSources = [];
  const stemsDeclaration = manifest.assets?.stems;
  const stemBlobs = blobs.stems;
  if (stemsDeclaration && stemBlobs && typeof stemBlobs === "object") {
    if (stemsDeclaration.origin === "rb-mogg" && stemBlobs.source) {
      const source = stemBlobs.source;
      const payload = await blobToPayload(source, stemsDeclaration.source || "source.ogg", "audio/ogg", "audio");
      if (payload) {
        stemSources.push({
          key: "source",
          index: 0,
          name: source.name || stemsDeclaration.source || "source.ogg",
          asset: payload,
        });
      }
    } else if (stemsDeclaration.origin === "folder-import" && stemsDeclaration.stems && typeof stemsDeclaration.stems === "object") {
      for (const [key, entries] of Object.entries(stemsDeclaration.stems)) {
        if (!Array.isArray(entries)) continue;
        const files = Array.isArray(stemBlobs[key]) ? stemBlobs[key] : [];
        for (let index = 0; index < entries.length && index < files.length; index += 1) {
          const blob = files[index];
          if (!blob) continue;
          const entry = entries[index] || {};
          const fallbackName = entry.name || blob.name || `${key}.ogg`;
          const payload = await blobToPayload(
            blob,
            fallbackName,
            blob.type || mimeFromFile(fallbackName, "audio/ogg"),
            "audio"
          );
          if (payload) {
            stemSources.push({ key, index, name: blob.name || fallbackName, asset: payload });
          }
        }
      }
    }
  }

  return {
    record: manifest,
    assets: {
      audio: await blobToPayload(blobs.audio, "song.ogg", "audio/ogg", "audio"),
      albumArt: await blobToPayload(
        blobs.albumArt,
        "album.png",
        "image/png",
        "albumArt"
      ),
      background: bgBlob
        ? {
            ...(await blobToPayload(
              bgBlob,
              bgType === "video" ? "background.mp4" : "background.png",
              bgType === "video" ? "video/mp4" : "image/png",
              bgType === "video" ? "background-video" : "background-image"
            )),
            type: bgType,
          }
        : null,
      ...(stemSources.length ? { stemSources } : {}),
    },
  };
}

// --- IndexedDB fallback ---

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function withStore(mode, op) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const store = db.transaction(STORE, mode).objectStore(STORE);
        const req = op(store);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }).finally(() => db.close())
  );
}

// The browser version keeps nothing between visits: its projects live in this
// tab's memory, copied in and out like IndexedDB rows. (Firefox also can't
// read an IndexedDB-backed audio blob again once its record is rewritten.)
const memoryRows = new Map();
// Saves since the last export, per project, so leaving the page can warn
// about charts that would be lost. A project's first save is its baseline.
const memoryRevisions = new Map();

function memoryStore(op) {
  const store = {
    put: (row) => {
      memoryRows.set(row.id, structuredClone(row));
      const revision = memoryRevisions.get(row.id);
      if (revision) revision.saved += 1;
      else memoryRevisions.set(row.id, { saved: 0, exported: 0 });
      return row.id;
    },
    get: (id) => (memoryRows.has(id) ? structuredClone(memoryRows.get(id)) : undefined),
    getAll: () => [...memoryRows.values()].map((row) => structuredClone(row)),
    delete: (id) => { memoryRows.delete(id); memoryRevisions.delete(id); },
  };
  return Promise.resolve().then(() => op(store));
}

/** Browser version: whether any open project changed since it was last exported. */
export function hasUnexportedWork() {
  return [...memoryRevisions.values()].some((revision) => revision.saved > revision.exported);
}

/** Browser version: the project's chart was just exported as it stands. */
export function markProjectExported(id) {
  const revision = memoryRevisions.get(id);
  if (revision) revision.exported = revision.saved;
}

/** Browser version: drop a project that was closed for another song. */
export function forgetProject(id) {
  memoryRows.delete(id);
  memoryRevisions.delete(id);
}

function rowStore(mode, op) {
  return isWebApp() ? memoryStore(op) : withStore(mode, op);
}

function idbPut(record) {
  const migrated = migrateRecord(record);
  const toStore = stripBlobs(migrated);
  if (migrated._blobs) toStore._idbBlobs = migrated._blobs;
  return rowStore("readwrite", (s) => s.put(toStore));
}

// migrateRecord reads the stored _idbBlobs into _blobs.
function idbGetAll() {
  return rowStore("readonly", (s) => s.getAll()).then((rows) => (rows || []).map((row) => migrateRecord(row)));
}

function idbGet(id) {
  return rowStore("readonly", (s) => s.get(id)).then((row) => (row ? migrateRecord(row) : null));
}


// --- Public API ---

export function recordFromImport(result) {
  return createSongFromImport(result);
}

export async function saveSongRecord(record) {
  const migrated = migrateRecord(record);
  if (hasElectronLibrary()) {
    let toSave = migrated;
    if (migrated.id && !migrated._blobs?.audio) {
      try {
        const existing = await electronLibrary().getSong(migrated.id);
        if (existing) toSave = mergeSongRecord(existing, migrated);
      } catch {
        /* new */
      }
    }
    const payload = await prepareElectronPayload(toSave);
    let saved;
    try {
      saved = await electronLibrary().saveSong(payload);
    } catch (error) {
      throw routeFolderAccessError(error);
    }
    return migrateRecord(saved);
  }
  await idbPut(migrated);
  return migrated;
}

export async function getAllSongRecords() {
  if (hasElectronLibrary()) {
    const rows = await electronLibrary().listSongs();
    return rows.map((r) => migrateRecord(r));
  }
  return idbGetAll();
}

/** Browser-only IndexedDB library; false in Electron. */
export async function browserHasLocalSongRecords() {
  if (hasElectronLibrary()) return false;
  const rows = await idbGetAll();
  return rows.length > 0;
}

export async function getSongRecord(id) {
  if (hasElectronLibrary()) {
    const row = await electronLibrary().getSong(id);
    return row ? migrateRecord(row) : null;
  }
  return idbGet(id);
}
export async function getStoredAssetSource(id, fileName) {
  if (!hasElectronLibrary() || !electronLibrary()?.getAssetSource) return null;
  if (!id || !fileName) return null;
  const source = await electronLibrary().getAssetSource(id, fileName);
  return {
    ...source,
    mime: source?.mime || mimeFromFile(source?.name || fileName),
  };
}

async function getElectronAssetUrl(id, fileName) {
  if (!id || !fileName) return null;
  return electronLibrary().getAssetUrl(id, fileName);
}

// The audio's own length in seconds, or 0 when it can't be read. Most projects
// have no length saved.
export async function readSongAudioSeconds(record) {
  const url = await getRecordAudioUrl(record);
  if (!url) return 0;
  return probeAudioUrlDuration(url);
}

// A streamable URL for the record's audio: an autochart-media:// asset URL in
// Electron, a cached blob: URL in the browser. Cheap to make — no bytes are
// read — so callers can always have one and fall back to it when a whole-file
// decode is not wanted or fails.
export async function getRecordAudioUrl(rec) {
  if (!rec) return null;
  if (hasElectronLibrary() && rec.assets?.audio) {
    return getElectronAssetUrl(rec.id, rec.assets.audio);
  }
  const blob = rec._blobs?.audio?.blob || rec._blobs?.audio;
  if (!blob) return null;
  return cachedObjectUrl(cacheKey(rec.id, "audio", "idb"), [blob], blob.type || mimeFromFile(rec.assets?.audio, "audio/ogg"));
}

export async function getProjectDeletionDetails(id) {
  if (hasElectronLibrary()) {
    return electronLibrary().getProjectDeletionDetails(id);
  }
  const record = await idbGet(id);
  if (!record) throw new Error("Project not found in browser storage.");
  return {
    id,
    title: String(record.meta?.title || id),
    path: `IndexedDB / ${DB_NAME} / ${STORE} / ${id}`,
    disposition: "delete",
  };
}

export async function deleteProjectRecord(id, expectedPath, expectedTitle) {
  if (hasElectronLibrary()) {
    return electronLibrary().trashProject({ id, expectedPath, expectedTitle });
  }
  const details = await getProjectDeletionDetails(id);
  if (
    !expectedPath ||
    expectedPath !== details.path ||
    expectedTitle !== details.title
  ) {
    throw new Error("The confirmed project details no longer match the project being deleted.");
  }
  await rowStore("readwrite", (s) => s.delete(id));
  return { ok: true, path: details.path, disposition: "delete" };
}

/**
 * Merge patches into an existing record and persist.
 * @param {string} id
 * @param {object} patch - meta, settings, chart, assets, _blobs
 */
// Every patch is tracked so closing the app waits for it to land.
export function updateSongRecord(id, patch) {
  return trackSave(patchSongRecord(id, patch));
}

// Browser storage has no main process queue: a patch is a read, a merge and a
// write, so two at once would lose one of them. They run in turn, per song; a
// failed one doesn't stop the next.
const patchQueues = new Map();

function queuePatch(id, run) {
  const previous = patchQueues.get(id) || Promise.resolve();
  const task = previous.then(run);
  const settled = task.then(() => {}, () => {});
  patchQueues.set(id, settled);
  settled.then(() => {
    if (patchQueues.get(id) === settled) patchQueues.delete(id);
  });
  return task;
}

async function patchSongRecord(id, patch) {
  // Which takes the save removed: a replaced list can't say, and the record
  // keeps it out of song.json (electron/libraryStore.cjs patchSong reads it).
  const { removedVersions = [], ...rest } = patch;
  if (hasElectronLibrary() && electronLibrary().patchSong) {
    const payload = await prepareElectronPayload({ ...rest, id });
    // Send only the requested fields. Sending a stale whole record for a
    // favorite toggle can overwrite a take committed by background generation.
    payload.record = { ...stripBlobs(rest), id, ...(removedVersions.length ? { removedVersions } : {}) };
    try {
      return migrateRecord(await electronLibrary().patchSong(payload));
    } catch (error) {
      throw routeFolderAccessError(error);
    }
  }
  return queuePatch(id, async () => {
    const existing = await getSongRecord(id);
    if (!existing) throw new Error("Project not found in library storage.");
    const merged = mergeSongRecord(existing, rest);
    return saveSongRecord(merged);
  });
}

export async function setSongFavorite(id, favorite) {
  const next = Boolean(favorite);
  return updateSongRecord(id, { meta: { favorite: next } });
}

// --- UI helpers ---

const assetUrlCache = new Map();

function cacheKey(id, kind, fileName = "") {
  return `${id}:${kind}:${fileName}`;
}

function assetCacheKey(rec, kind, fileName = "") {
  return cacheKey(rec.id, kind, `${fileName}:${rec.updatedAt || rec.createdAt || ""}`);
}

function cachedObjectUrl(key, blobParts, mime) {
  if (assetUrlCache.has(key)) return assetUrlCache.get(key);
  const url = URL.createObjectURL(new Blob(blobParts, { type: mime }));
  assetUrlCache.set(key, url);
  return url;
}

export function revokeCoverUrl(id) {
  for (const [key, url] of assetUrlCache) {
    if (!key.startsWith(`${id}:`)) continue;
    if (String(url).startsWith("blob:")) URL.revokeObjectURL(url);
    assetUrlCache.delete(key);
  }
}

async function resolveCoverUrl(rec) {
  if (hasElectronLibrary() && rec.assets?.albumArt) {
    // A Library listing comes with it.
    if (rec.coverUrl) return rec.coverUrl;
    const key = assetCacheKey(rec, "cover", rec.assets.albumArt);
    if (assetUrlCache.has(key)) return assetUrlCache.get(key);
    const url = await getElectronAssetUrl(rec.id, rec.assets.albumArt);
    assetUrlCache.set(key, url);
    return url;
  }
  const blob = rec._blobs?.albumArt;
  if (!blob) return null;
  const key = assetCacheKey(rec, "cover", "idb");
  return cachedObjectUrl(key, [blob], blob.type || "image/png");
}

// One formatter for every card; building one per call is slow for a big library.
const ADDED_DATE = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });

// `rec` is a migrated record, as getAllSongRecords gives them.
export async function recordToCard(r) {
  const m = r.meta || {};
  const s = r.settings || {};
  return {
    id: r.id,
    title: m.title || "Untitled",
    artist: m.artist || "Unknown",
    album: m.album || "",
    year: m.year || "",
    genre: m.genre || "",
    charter: m.charter || "Imported",
    // Guitar takes (an imported chart's difficulties too) and the parts' takes.
    takes: withImportedGuitarTakes(r.versions || []).filter(isGuitarTake).length + partTakeCount(r),
    // A Library listing drops chart text (shared/librarySummary.js) and keeps
    // `hasText` and each part's filled difficulties instead.
    hasChart: Boolean(r.chart?.text
      || (r.versions || []).some((version) => version.chart?.text || version.chart?.hasText)
      || Object.values(r.partSummary?.finalSlots || {}).some((slots) => slots.length > 0)),
    added: ADDED_DATE.format(new Date(r.createdAt)),
    status: r.status || "charted",
    fav: Boolean(r.meta?.favorite),
    diff: s.difficulty || "expert",
    style: s.style || "default",
    artSeed: coverArtSeed(m.title, m.artist),
    cover: await resolveCoverUrl(r),
    imported: true,
    source: r.source,
  };
}

// The song's own album art as a Blob, or null when it has none.
export async function loadCoverBlob(rec) {
  if (hasElectronLibrary() && rec.assets?.albumArt) {
    const url = await getElectronAssetUrl(rec.id, rec.assets.albumArt);
    const response = await fetch(url);
    if (!response.ok) throw new Error("Album art could not be loaded.");
    return response.blob();
  }
  return rec._blobs?.albumArt || null;
}

async function loadAudioBuffer(rec) {
  if (hasElectronLibrary() && rec.assets?.audio) {
    // Short songs play through WebAudio decodeAudioData, which needs one
    // complete ArrayBuffer. Long songs stream from their asset URL instead
    // (see recordToImported), so this read is skipped for them. The
    // main-process media policy caps saved audio at 512 MB; unlike
    // persistence, this read is required for buffer-mode playback only.
    const url = await getElectronAssetUrl(rec.id, rec.assets.audio);
    const response = await fetch(url);
    if (!response.ok) throw new Error("Audio asset could not be loaded.");
    return response.arrayBuffer();
  }
  const blob = rec._blobs?.audio;
  if (!blob) throw new Error("Audio asset missing for this project.");
  return blob.arrayBuffer();
}

// Raw encoded bytes of a project's audio, loaded on demand for the operations
// that genuinely need them (waveform decode, stem rendering, generation
// input). Streaming-mode playback never calls this.
export async function loadRecordAudioBuffer(rec) {
  return loadAudioBuffer(migrateRecord(rec));
}

function audioFileForProject(rec, audioBuffer, audioSource) {
  const blob = rec._blobs?.audio?.blob || rec._blobs?.audio;
  if (blob) return blob;
  if (hasElectronLibrary() && audioSource) {
    return {
      name: audioSource.name || rec.assets?.audio || "audio.bin",
      type: audioSource.mime || mimeFromFile(rec.assets?.audio),
      size: audioSource.size || 0,
      stored: true,
    };
  }
  if (!audioBuffer) return null;
  return new Blob([audioBuffer], {
    type: mimeFromFile(rec.assets?.audio, "application/octet-stream"),
  });
}

async function resolveBackground(rec) {
  const bg = rec.assets?.background;
  const legacy = rec._blobs?.background;
  if (!bg?.file && !legacy) return null;

  if (hasElectronLibrary() && bg?.file) {
    const key = assetCacheKey(rec, "background", bg.file);
    let url = assetUrlCache.get(key);
    if (!url) {
      url = await getElectronAssetUrl(rec.id, bg.file);
      assetUrlCache.set(key, url);
    }
    return {
      type: bg.type || "image", url,
      ...(bg.type === "video" ? {
        source: { kind: "project-asset", projectId: rec.id, fileName: bg.file },
      } : {}),
    };
  }

  if (legacy) {
    const blob = legacy.blob || legacy;
    const type = legacy.type || bg?.type || "image";
    const mime = blob.type || (type === "video" ? "video/mp4" : "image/png");
    return { type, url: cachedObjectUrl(cacheKey(rec.id, "background", "idb"), [blob], mime), file: blob };
  }
  return null;
}

// Refreshing takes after a chart-only save does not need to reload song media.
// An imported chart comes with a guitar take for each difficulty it charts
// (shared/finalSlots.js withImportedGuitarTakes).
export function playableVersionsFromRecord(rec) {
  return readVersionsFromRecord(rec).playable;
}

// The record's takes split into those that play and those that don't (no
// chart, or one that can't be read). The second are never shown, but a save
// writes them back so they aren't lost (versionsForSave).
export function readVersionsFromRecord(rec) {
  const r = migrateRecord(rec);
  const playable = [];
  const unplayable = [];
  for (const version of withImportedGuitarTakes(r.versions || [])) {
    if (!version.chart?.text) {
      unplayable.push(version);
      continue;
    }
    try {
      playable.push(playableVersion(version, r.settings?.difficulty));
    } catch (err) {
      console.warn("[library] Skipping invalid chart version:", version.id, err);
      unplayable.push(version);
    }
  }
  return { playable, unplayable };
}

// A take as song.json keeps it: without what playing it added. The imported
// chart's guitar takes come from the chart itself and aren't saved.
export function versionForSave(version) {
  if (!version || isImportedGuitarTake(version)) return null;
  const { track, difficulty, noteCount, ...rest } = version;
  return rest;
}

// The takes a save writes: those listed, then the ones that couldn't be read
// when the project was loaded. Those never show, so they can't have been
// removed here, and leaving them out would delete them from song.json.
export function versionsForSave(list, unplayable = []) {
  const saved = list.map(versionForSave).filter(Boolean);
  const ids = new Set(saved.map((version) => version.id));
  return [...saved, ...unplayable.filter((version) => !ids.has(version.id)).map(versionForSave).filter(Boolean)];
}

// A take with its chart read into a playable track. `songDifficulty`: the
// song's own, for a take that names none. Throws on a chart that can't be read.
export function playableVersion(version, songDifficulty) {
  const chart = parseChart(version.chart.text, {
    fiveLaneDrums: version.meta?.fiveLaneDrums === true ? true : null,
  });
  let chosen = version.settings?.difficulty || songDifficulty || "expert";
  if (!chart.tracks[chosen]?.notes.length) {
    const order = ["expert", "hard", "medium", "easy"];
    // A chart with no guitar part keeps the asked difficulty: its track
    // comes back empty.
    chosen = order.find((d) => chart.tracks[d]?.notes.length) || order.find((d) => chart.tracks[d]) || chosen;
  }
  const track = buildPlayableTrack(chart, chosen);
  return {
    ...version,
    difficulty: chosen,
    noteCount: version.meta?.noteCount || track.notes.length,
    track,
  };
}

export async function recordToImported(rec, { audioBuffer: providedAudioBuffer = null } = {}) {
  const r = migrateRecord(rec);
  const { playable: versions, unplayable: unplayableVersions } = readVersionsFromRecord(r);
  // The imported chart opens on its guitar take for the song's difficulty.
  let activeId = r.settings?.activeVersionId || versions[0]?.id;
  const activeImported = versions.find((v) => v.id === activeId && v.source === "imported-chart" && !v.importedFrom);
  if (activeImported) {
    const takes = versions.filter((v) => v.importedFrom === activeImported.id);
    activeId = (takes.find((v) => v.id === importedGuitarTakeId(r.meta?.difficulty || activeImported.settings?.difficulty)) || takes[takes.length - 1] || activeImported).id;
  }
  const activeVersion = versions.find((v) => v.id === activeId) || versions[0];
  const chartText = activeVersion?.chart?.text || r.chart?.text || "";

  const m = { ...r.meta };
  const settings = r.settings || {};
  let chosen = activeVersion?.difficulty || settings.difficulty || "expert";
  let track = activeVersion?.track;
  if (!track && chartText) {
    const chart = parseChart(chartText, { fiveLaneDrums: m.fiveLaneDrums === true ? true : null });
    if (!chart.tracks[chosen]?.notes.length) {
      const order = ["expert", "hard", "medium", "easy"];
      chosen = order.find((d) => chart.tracks[d]?.notes.length) || order.find((d) => chart.tracks[d]) || chosen;
    }
    track = buildPlayableTrack(chart, chosen);
  }
  const audioSource = r.assets?.audio
    ? await getStoredAssetSource(r.id, r.assets.audio)
    : null;
  // A streamable URL is cheap (no bytes read), so it is always available:
  // long songs play through it directly, and short songs can fall back to it
  // if a whole-file decode fails. The encoded size comes from the stored
  // asset source (Electron) or the blob (browser); the duration from a
  // metadata-only probe of the URL.
  const audioUrl = await getRecordAudioUrl(r);
  const audioBytes = audioSource?.size ?? (r._blobs?.audio?.size || 0);
  const audioDurationSeconds = audioUrl ? await probeAudioUrlDuration(audioUrl) : 0;
  const streamAudio = Boolean(audioUrl) && shouldStreamAudio({ size: audioBytes, durationSeconds: audioDurationSeconds });
  // Source replacement has already read the selected file for immediate
  // playback. Reuse that buffer after reloading the persisted record instead
  // of retaining a second complete copy of a potentially large media file.
  // A song that streams (long or large) is not read into an ArrayBuffer at
  // all — its playback goes through audioUrl, and raw bytes stay available
  // on demand through loadRecordAudioBuffer.
  const audioBuffer = providedAudioBuffer || (streamAudio ? null : await loadAudioBuffer(r));
  const audioFile = audioFileForProject(r, audioBuffer, audioSource);
  const albumUrl =
    r.assets?.albumArt || r._blobs?.albumArt
      ? await resolveCoverUrl(r)
      : null;
  const background = await resolveBackground(r);

  return {
    id: r.id,
    meta: { ...m, difficulty: chosen },
    settings,
    track,
    versions,
    unplayableVersions,
    arrangements: r.arrangements || [],
    sourceArtifacts: r.sourceArtifacts || {},
    parts: r.parts || {},
    // The song's own sections (a model's sections pass), for songs whose
    // guitar take names none.
    sections: r.sections || null,
    activeVersionId: activeVersion?.id || null,
    audioBuffer,
    // Streamable playback URL (autochart-media:// in Electron, blob: in the
    // browser); null only when the project has no audio at all.
    audioUrl,
    // True when the song is long/large enough to play via the streaming
    // <audio> path instead of decodeAudioData.
    streamAudio,
    audioDurationSeconds,
    audioFile,
    audioSource,
    audioName: audioFile?.name || r.assets?.audio || "audio.bin",
    albumUrl,
    background,
    status: r.status,
    source: r.source,
  };
}

export { migrateRecord };
