import { isMissingLibraryFolderError } from "../hooks/useLibraryFolderGate.js";
import { partFinalSlots } from "../../shared/partTracks.js";
import {
  DEFAULT_GENERATION_CONTROLS,
  GENERATION_PRESETS,
  controlsForGenerationPreset,
  descriptorKnobsForGenerator,
} from "../data/generationSettings.js";
import {
  PART_BY_ID,
  defaultGeneratorIdFrom,
  partGeneratorChoices,
  partGeneratorFrom,
  selectableGeneratorsFrom,
} from "../data/modelFamilies.js";
import { isJapaneseText } from "../../shared/jaLyrics.js";
import { separatedStemSets } from "../../shared/librarySummary.js";
import { mergeMissingOverrides, resetRequestedRuns, rbMissingQueuePlan } from "../../shared/rbMissingQueue.js";
import { guessLanguage, parseLyrics } from "../lib/chart/lyrics.js";
import { canRetryUsingCpu } from "../pages/generate/hardwareRecovery.js";
import { engineFailureMessage } from "../lib/engineErrors.js";
import { lyricSetPatch } from "../pages/generate/vocals/LyricSets.jsx";
import { FINAL_SLOT_ORDER } from "./finalChart.js";
import { ensureFinalVersionSaved } from "./finalChartSave.js";
import {
  cancelGeneration,
  chooseExportFolder,
  exportChartToChosenFolder,
  exportRb3Pack,
  rbFatxWarning,
  generateQueueChart,
  keepAwake,
  listGenerators,
  projectRunsActive,
  saveChartToGameLibrary,
  subscribeGenerationEvents,
  subscribeRb3PackProgress,
  whenProjectsIdle,
} from "./generation.js";
import { rbMissingForRecord } from "./rbExportCheck.js";
import { toRomajiLyrics } from "./jaReadings.js";
import { findSongLyrics, lookupSong, searchLyrics } from "./lyricsLookup.js";
import { generatorDifficultyIds, generatorStemSetId, readsStems } from "./projectRun.js";
import { buildPartJobInput, buildTimedLyricsTake, initialPartSlots } from "./runInput.js";
import { hasElectronEngine, isWebApp } from "./runtimeBridge.js";
import { count } from "./usageCounts.js";
import { getSongRecord, getStoredAssetSource, readSongAudioSeconds, updateSongRecord } from "./songLibrary.js";
import { msg, t, tn } from "../i18n/index.js";
import { languageCode } from "../../shared/usageFields.js";

// Where lyrics may say they came from; anything else counts as pasted.
const LYRICS_ORIGINS = new Set(["pasted", "lookup", "lrc"]);

// The desktop app's batch generation queue: songs charted one job at a time,
// every enabled part of a song finishing before the next song starts. Lives
// outside the Library's queue panel so batches keep running across navigation.

export const QUEUE_PARTS = Object.freeze(["guitar", "drums", "bass", "vocals"]);

// Vocals either sing with a model, given the song's lyrics when it has some
// ("sing"), or are made from lyrics with times and no model ("timed").
const VOCALS_MODES = ["sing", "timed"];

const STORAGE_KEY = "autochart.generationQueue.v2";

// Kept in English with the queue; shown with t(stage).
const STAGE_LABELS = {
  audio: msg("Getting ready"),
  demucs: msg("Separating"),
  timing: msg("Finding the beat"),
  smoothing: msg("Finding the beat"),
  transcription: msg("Charting"),
  chart: msg("Charting"),
  done: msg("Charting"),
};

// Relative weights for progress estimation within a single run.
const WORK = { sep: 0.3, beats: 0.03, chart: 0.67 };
const FALLBACK_SECONDS = 240;

function defaultPartSettings(part) {
  return {
    enabled: part === "guitar",
    generatorId: "",
    difficulties: ["expert"],
    presetId: "standard",
    style: {},
    ...(part === "vocals" ? { mode: "sing" } : {}),
  };
}

function defaultPartsSettings() {
  return Object.fromEntries(QUEUE_PARTS.map((part) => [part, defaultPartSettings(part)]));
}

function emptyLyricsState() {
  return {
    status: "idle", // "idle" | "loading" | "found" | "multiple" | "none" | "error"
    results: [],
    pickedId: "",
    setId: "",
    timed: false,
    hasLyrics: false,
    error: "",
  };
}

let state = {
  open: false,
  items: [],
  settings: {
    parts: defaultPartsSettings(),
    saveWhenDone: false,
  },
  generators: { guitar: null, drums: null, bass: null, vocals: null },
  choices: { guitar: [], drums: [], bass: [], vocals: [] },
  manifestLoaded: false,
  running: false,
  stopping: false,
  pauseAfterSong: false,
  saving: null,
  note: "",
};

let loaded = false;
let current = null;
let stopRequested = false;
// Songs Clear all stopped: they leave once their run has wound down.
let clearWhenStopped = new Set();
let stopSignal = null;
let wakeStop = null;
let lyricsLoopActive = false;
let lyricsRetryUntil = 0;
let lyricsRetryTimer = null;
const lyricsInFlight = new Map();
const listeners = new Set();

function emit() {
  state = { ...state };
  listeners.forEach((listener) => listener());
}

function plainStyle(style) {
  return style && typeof style === "object" && !Array.isArray(style) ? style : {};
}

// Queues saved before had "find-sing", "listen" (both a model singing now) and
// "find-timed".
function vocalsMode(mode) {
  if (VOCALS_MODES.includes(mode)) return mode;
  return mode === "find-timed" ? "timed" : "sing";
}

function normalizePartSettings(part, raw) {
  const base = defaultPartSettings(part);
  if (!raw || typeof raw !== "object") return base;
  const difficulties = Array.isArray(raw.difficulties) && raw.difficulties.length
    ? raw.difficulties.filter((d) => FINAL_SLOT_ORDER.includes(d))
    : base.difficulties;
  return {
    ...base,
    enabled: Boolean(raw.enabled),
    generatorId: typeof raw.generatorId === "string" ? raw.generatorId : "",
    difficulties: difficulties.length ? difficulties : ["expert"],
    presetId: typeof raw.presetId === "string" && raw.presetId ? raw.presetId : "standard",
    style: plainStyle(raw.style),
    ...(part === "vocals"
      ? { mode: vocalsMode(raw.mode) }
      : {}),
  };
}

function normalizeLyrics(raw) {
  const base = emptyLyricsState();
  if (!raw || typeof raw !== "object") return base;
  return {
    ...base,
    status: raw.status === "loading" ? "idle" : String(raw.status || "idle"),
    results: Array.isArray(raw.results) ? raw.results : [],
    pickedId: String(raw.pickedId || ""),
    setId: String(raw.setId || ""),
    timed: Boolean(raw.timed),
    hasLyrics: Boolean(raw.hasLyrics),
    error: String(raw.error || ""),
  };
}

function normalizePartOverrides(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const part of QUEUE_PARTS) {
    const difficulties = Array.isArray(raw[part]?.difficulties)
      ? raw[part].difficulties.filter((d) => FINAL_SLOT_ORDER.includes(d))
      : [];
    if (difficulties.length) out[part] = { difficulties };
  }
  return out;
}

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      settings: state.settings,
      items: state.items.map((item) => ({
        songId: item.songId,
        title: item.title,
        artist: item.artist,
        durationSec: item.durationSec,
        lengthKnown: item.lengthKnown,
        separated: item.separated,
        disabledParts: item.disabledParts,
        partOverrides: item.partOverrides || {},
        hardwareMode: item.hardwareMode,
        saved: item.saved,
        lyrics: {
          ...item.lyrics,
          status: item.lyrics.status === "loading" ? "idle" : item.lyrics.status,
        },
        runs: item.runs.map(({ part, difficulty, status, separates, error, canUseCpu, skipReason }) => ({
          part,
          difficulty,
          // A run the app closed on starts over.
          status: status === "running" ? "waiting" : status,
          separates,
          error,
          canUseCpu,
          skipReason: skipReason || "",
        })),
      })),
    }));
  } catch {
    // Without storage the queue just doesn't survive a restart.
  }
}

function changed() {
  persist();
  emit();
}

function newRun(part, difficulty) {
  return {
    part,
    difficulty,
    status: "waiting",
    separates: false,
    sep: 0,
    beats: 0,
    chart: 0,
    error: "",
    canUseCpu: false,
    jobId: "",
    skipReason: "",
  };
}

function restoredRun(run) {
  const part = QUEUE_PARTS.includes(run.part) ? run.part : "guitar";
  const done = run.status === "done" || run.status === "skipped";
  return {
    ...newRun(part, run.difficulty || "expert"),
    ...run,
    part,
    sep: done ? 1 : 0,
    beats: done ? 1 : 0,
    chart: done ? 1 : 0,
  };
}

function newItem({ songId, title, artist, durationSec, separated, disabledParts, lyrics }) {
  return {
    songId,
    title: title || "Untitled",
    artist: artist || "",
    durationSec: Number(durationSec) > 0 ? Number(durationSec) : FALLBACK_SECONDS,
    lengthKnown: Number(durationSec) > 0,
    separated: Array.isArray(separated) ? separated : [],
    disabledParts: Array.isArray(disabledParts) ? disabledParts.filter((p) => QUEUE_PARTS.includes(p)) : [],
    runs: [],
    partOverrides: {},
    lyrics: normalizeLyrics(lyrics),
    stage: "",
    onCpu: false,
    hardwareMode: "auto",
    saved: false,
    saveError: "",
  };
}

function lyricsFromRecord(record) {
  const vocals = record?.parts?.vocals;
  const sets = Array.isArray(vocals?.lyricSets) ? vocals.lyricSets : [];
  const picked = vocals?.lyricsPick ? sets.find((set) => set.id === vocals.lyricsPick) : null;
  if (!picked?.text) return emptyLyricsState();
  let timed = false;
  try {
    timed = Boolean(parseLyrics(picked.text).timed);
  } catch {
    timed = false;
  }
  return {
    status: "found",
    results: [],
    pickedId: `saved:${picked.id}`,
    setId: picked.id,
    timed,
    hasLyrics: true,
    error: "",
  };
}

function itemFromRecord(record) {
  return newItem({
    songId: record.id,
    title: record.meta?.title,
    artist: record.meta?.artist,
    durationSec: record.meta?.durationSec,
    separated: separatedStemSets(record),
    lyrics: lyricsFromRecord(record),
  });
}

// The queue comes back after a restart, waiting to be started again.
function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  if (!hasElectronEngine() || isWebApp()) return;
  keepAwake(false);
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    if (!saved) return;
    const savedParts = saved.settings?.parts || {};
    const parts = Object.fromEntries(QUEUE_PARTS.map((part) => [part, normalizePartSettings(part, savedParts[part])]));
    const items = (saved.items || []).map((item) => ({
      ...newItem(item),
      lengthKnown: Boolean(item.lengthKnown),
      saved: Boolean(item.saved),
      hardwareMode: item.hardwareMode === "cpu" ? "cpu" : "auto",
      partOverrides: normalizePartOverrides(item.partOverrides),
      runs: (item.runs || []).map(restoredRun),
    }));
    state = {
      ...state,
      items,
      settings: {
        parts,
        saveWhenDone: Boolean(saved.settings?.saveWhenDone),
      },
      open: items.some((item) => item.runs.some((run) => run.status === "waiting")),
    };
  } catch {
    // A damaged saved queue starts empty.
  }
}

export function subscribeQueue(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// An open project hears when the queue writes to its song outside an engine
// run (lyrics, a take made from timed lyrics, seeded slots), so its page
// doesn't keep, and later save over, what it read before.
const recordListeners = new Set();

export function subscribeQueueRecords(listener) {
  recordListeners.add(listener);
  return () => recordListeners.delete(listener);
}

async function patchRecord(songId, patch) {
  const saved = await updateSongRecord(songId, patch);
  for (const listener of recordListeners) listener(songId);
  return saved;
}

export function getQueue() {
  ensureLoaded();
  return state;
}

export function queuePartGenerator(part, queue = getQueue()) {
  return queue.generators?.[part] || null;
}

// Songs in the queue that would chart with one of these models: their runs
// have the model's files open, so Settings waits for them before removing it.
// A song counts once, and not while it has nothing left to run on that part.
export function queueSongsUsingGenerators(generatorIds, queue = getQueue()) {
  const ids = new Set((Array.isArray(generatorIds) ? generatorIds : [generatorIds]).filter(Boolean));
  if (!ids.size) return 0;
  const parts = QUEUE_PARTS.filter((part) => {
    const cfg = queue.settings.parts[part];
    if (!cfg?.enabled) return false;
    // Vocals made from timed lyrics run no model.
    if (part === "vocals" && cfg.mode === "timed") return false;
    return ids.has(queue.generators[part]?.id || cfg.generatorId || "");
  });
  if (!parts.length) return 0;
  const pending = (run) => run.status === "waiting" || run.status === "running";
  return queue.items.filter((item) => parts.some((part) => {
    if (item.disabledParts.includes(part)) return false;
    const runs = item.runs.filter((run) => run.part === part);
    return runs.length ? runs.some(pending) : true;
  })).length;
}

export function queuePartAvailable(part, queue = getQueue()) {
  const gen = queue.generators?.[part] || null;
  if (!queue.manifestLoaded) return Boolean(queue.settings.parts[part]?.enabled);
  if (part === "vocals" && queue.settings.parts.vocals?.mode === "timed") {
    return true;
  }
  return Boolean(gen?.setup?.ready);
}

export function queuePartStyle(part, queue = getQueue()) {
  const gen = queuePartGenerator(part, queue);
  const style = queue.settings.parts[part]?.style || {};
  return descriptorKnobsForGenerator(gen).map((knob) => ({
    knob,
    value: style[knob.key] ?? "auto",
  }));
}

export function setQueuePartStyle(part, key, value) {
  getQueue();
  if (!QUEUE_PARTS.includes(part)) return;
  const partCfg = state.settings.parts[part];
  const style = { ...partCfg.style };
  if (key == null) {
    for (const { knob } of queuePartStyle(part)) delete style[knob.key];
  } else if (value == null || value === "auto") {
    delete style[key];
  } else {
    style[key] = String(value);
  }
  state.settings = {
    ...state.settings,
    parts: {
      ...state.settings.parts,
      [part]: { ...partCfg, style },
    },
  };
  changed();
}

function vocalsUsesLyricsLookup(queue = state) {
  const vocals = queue.settings.parts.vocals;
  return Boolean(vocals?.enabled && queuePartAvailable("vocals", queue));
}

// Rebuilds waiting runs for one song from the recipe and per-song overrides.
// Within a song, parts needing an uncached separation run first so later parts
// reuse it; otherwise guitar, drums, bass, vocals.
function plan(item) {
  const kept = item.runs.filter((run) => run.status !== "waiting");
  const overrides = normalizePartOverrides(item.partOverrides);
  const activeParts = QUEUE_PARTS.filter((part) => {
    if (item.disabledParts.includes(part)) return false;
    if (overrides[part]?.difficulties?.length) return queuePartAvailable(part, state);
    return Boolean(state.settings.parts[part]?.enabled) && queuePartAvailable(part, state);
  });
  const stemSetsReady = new Set(item.separated);
  for (const run of kept) {
    if (run.status === "running") {
      const gen = state.generators[run.part];
      if (gen && readsStems(gen) && !(run.part === "vocals" && state.settings.parts.vocals.mode === "timed")) {
        stemSetsReady.add(generatorStemSetId(gen));
      }
    }
  }
  const partNeedsSep = (part) => {
    if (part === "vocals" && state.settings.parts.vocals.mode === "timed") return false;
    const gen = state.generators[part];
    return Boolean(gen && readsStems(gen) && !stemSetsReady.has(generatorStemSetId(gen)));
  };
  const orderedParts = [
    ...activeParts.filter((part) => partNeedsSep(part)),
    ...activeParts.filter((part) => !partNeedsSep(part)),
  ];
  const waiting = [];
  const plannedStems = new Set(stemSetsReady);
  for (const part of orderedParts) {
    const baseCfg = state.settings.parts[part];
    const cfg = overrides[part]?.difficulties?.length
      ? { ...baseCfg, difficulties: overrides[part].difficulties }
      : baseCfg;
    const gen = state.generators[part];
    const supported = gen ? generatorDifficultyIds(gen) : FINAL_SLOT_ORDER;
    const diffs = part === "vocals"
      ? ["expert"]
      : FINAL_SLOT_ORDER.filter((d) => cfg.difficulties.includes(d) && supported.includes(d));
    const effectiveDiffs = diffs.length ? diffs : [supported.includes("expert") ? "expert" : supported[supported.length - 1]];
    for (const difficulty of effectiveDiffs) {
      if (kept.some((run) => run.part === part && run.difficulty === difficulty)) continue;
      const run = item.runs.find((r) => r.status === "waiting" && r.part === part && r.difficulty === difficulty)
        || newRun(part, difficulty);
      const usesStems = !(part === "vocals" && state.settings.parts.vocals.mode === "timed")
        && (!gen || readsStems(gen));
      const stemSet = generatorStemSetId(gen);
      if (usesStems && !plannedStems.has(stemSet)) {
        run.separates = true;
        plannedStems.add(stemSet);
      } else {
        run.separates = false;
      }
      waiting.push(run);
    }
  }
  item.runs = [...kept, ...waiting];
}

function runWork(item, run) {
  if (run.part === "vocals" && state.settings.parts.vocals.mode === "timed") {
    return item.durationSec * 0.05;
  }
  return item.durationSec * (WORK.beats + WORK.chart + (run.separates ? WORK.sep : 0));
}

function runWorkDone(item, run) {
  if (run.status === "done" || run.status === "skipped") return runWork(item, run);
  if (run.status !== "running") return 0;
  return item.durationSec * (WORK.beats * run.beats + WORK.chart * run.chart + (run.separates ? WORK.sep * run.sep : 0));
}

export function runPercent(item, run) {
  const total = runWork(item, run);
  if (!total) return 0;
  return Math.min(99, Math.round((runWorkDone(item, run) / total) * 100));
}

export function itemPercent(item) {
  let total = 0;
  let done = 0;
  for (const run of item.runs) {
    if (run.status === "failed") continue;
    total += runWork(item, run);
    done += runWorkDone(item, run);
  }
  return total ? Math.round((done / total) * 100) : 0;
}

// Summarizes one part's state on a song row: "na", "off", "waiting", "running",
// "done", "skipped", or "failed", plus its progress percent when running.
export function partRunState(item, part, queue = getQueue()) {
  const overridden = Boolean(item.partOverrides?.[part]?.difficulties?.length);
  if ((!overridden && !queue.settings.parts[part]?.enabled) || !queuePartAvailable(part, queue)) {
    return { status: "na", percent: 0 };
  }
  if (item.disabledParts.includes(part)) {
    return { status: "off", percent: 0 };
  }
  const runs = item.runs.filter((run) => run.part === part);
  if (!runs.length) return { status: "waiting", percent: 0 };
  const running = runs.find((run) => run.status === "running");
  if (running) {
    let total = 0;
    let done = 0;
    for (const run of runs) {
      if (run.status === "failed") continue;
      total += runWork(item, run);
      done += runWorkDone(item, run);
    }
    return { status: "running", percent: total ? Math.min(99, Math.round((done / total) * 100)) : 0 };
  }
  if (runs.some((run) => run.status === "failed")) return { status: "failed", percent: 0 };
  if (runs.some((run) => run.status === "waiting")) return { status: "waiting", percent: 0 };
  if (runs.every((run) => run.status === "skipped")) return { status: "skipped", percent: 100 };
  return { status: "done", percent: 100 };
}

export function queueSummary(queue = getQueue()) {
  const summary = { songs: queue.items.length, charts: 0, done: 0, waiting: 0, running: 0, failed: 0, skipped: 0, toSave: 0, percent: 0 };
  let total = 0;
  let done = 0;
  for (const item of queue.items) {
    for (const run of item.runs) {
      summary.charts += 1;
      if (run.status === "waiting") summary.waiting += 1;
      else if (run.status === "running") summary.running += 1;
      else if (run.status === "done") summary.done += 1;
      else if (run.status === "skipped") summary.skipped += 1;
      else summary.failed += 1;
      if (run.status === "failed") continue;
      total += runWork(item, run);
      done += runWorkDone(item, run);
    }
    if (!item.saved && item.runs.some((run) => run.status === "done")) summary.toSave += 1;
  }
  const finished = !summary.waiting && !summary.running && (summary.done > 0 || summary.skipped > 0);
  summary.percent = finished ? 100 : total ? Math.min(99, Math.round((done / total) * 100)) : 0;
  return summary;
}

// What a song's tile shows in the Library: "waiting:3", "running:42", "done" or "failed".
export function queueMarks(queue = getQueue()) {
  const marks = new Map();
  queue.items.forEach((item, index) => {
    const statuses = item.runs.map((run) => run.status);
    marks.set(item.songId, statuses.includes("running")
      ? `running:${itemPercent(item)}`
      : statuses.includes("waiting")
        ? `waiting:${index + 1}`
        : statuses.includes("failed")
          ? "failed"
          // A song with every part turned off has nothing made yet.
          : statuses.length ? "done" : `waiting:${index + 1}`);
  });
  return marks;
}

// Songs are weighed by length, and most projects don't have theirs saved.
let readingLengths = false;
async function readLengths() {
  if (readingLengths) return;
  readingLengths = true;
  for (let item; (item = state.items.find((candidate) => !candidate.lengthKnown));) {
    item.lengthKnown = true;
    try {
      const seconds = await readSongAudioSeconds(await getSongRecord(item.songId));
      if (seconds > 0) {
        item.durationSec = seconds;
        changed();
      }
    } catch {
      // Keeps the typical length.
    }
  }
  readingLengths = false;
}

// ---------- lyrics lookup and persistence ----------

function countLines(text) {
  return String(text || "").split(/\r?\n/).filter((line) => line.trim()).length;
}

function summarizeResult(record) {
  return {
    id: record.id,
    title: record.title,
    artist: record.artist,
    album: record.album,
    durationSec: record.durationSec,
    timed: Boolean(record.timed),
    instrumental: Boolean(record.instrumental),
    text: record.text,
    plain: record.plain,
    lineCount: countLines(record.plain || record.text),
  };
}

async function saveLyricsSetToRecord(songId, text, name) {
  let stored = text;
  let extra = null;
  if (isJapaneseText(text)) {
    try {
      const result = await toRomajiLyrics(text);
      stored = result.text;
      extra = { original: text, readings: result.readings };
    } catch {
      extra = { original: text };
    }
  }
  // Read after the romaji step, so takes saved meanwhile aren't written over.
  const record = await getSongRecord(songId);
  if (!record) return { setId: "", timed: false };
  const savedVocals = record.parts?.vocals || {};
  const patch = lyricSetPatch(savedVocals, stored, name, extra, "lookup");
  if (patch.lyricSets || patch.lyricsPick) {
    await patchRecord(songId, { parts: { vocals: { ...savedVocals, ...patch } } });
  }
  let timed = false;
  try {
    timed = Boolean(parseLyrics(stored).timed);
  } catch {
    timed = false;
  }
  return { setId: patch.lyricsPick || savedVocals.lyricsPick || "", timed };
}

function itemNeedsLyricsLookup(item) {
  if (!vocalsUsesLyricsLookup(state)) return false;
  if (item.disabledParts.includes("vocals")) return false;
  return item.lyrics.status === "idle";
}

async function lookupItemLyrics(item) {
  if (lyricsInFlight.has(item.songId)) return lyricsInFlight.get(item.songId);
  const run = doLookupItemLyrics(item);
  lyricsInFlight.set(item.songId, run);
  try {
    await run;
  } finally {
    if (lyricsInFlight.get(item.songId) === run) lyricsInFlight.delete(item.songId);
  }
}

async function doLookupItemLyrics(item) {
  item.lyrics = { ...item.lyrics, status: "loading", error: "" };
  emit();
  try {
    // Respect lyrics already picked on the song record.
    const record = await getSongRecord(item.songId);
    const existing = lyricsFromRecord(record);
    if (existing.hasLyrics) {
      item.lyrics = existing;
      changed();
      return;
    }
    if (!item.lengthKnown && record) {
      try {
        const seconds = await readSongAudioSeconds(record);
        if (seconds > 0) {
          item.durationSec = seconds;
          item.lengthKnown = true;
        }
      } catch {
        // Proceed with fallback length.
      }
    }
    const query = lookupSong({ title: item.title, artist: item.artist });
    const { results, match } = await findSongLyrics({
      title: query.title || item.title,
      artist: query.artist,
      durationSec: item.lengthKnown ? item.durationSec : 0,
    });
    const usable = results.filter((r) => !r.instrumental && r.text).map(summarizeResult);
    const exact = match && !match.instrumental && match.text ? summarizeResult(match) : null;
    if (exact || usable.length === 1) {
      const picked = exact || usable[0];
      const saved = await saveLyricsSetToRecord(item.songId, picked.text, "LRCLIB");
      item.lyrics = {
        status: "found",
        results: usable,
        pickedId: picked.id,
        setId: saved.setId,
        timed: saved.timed,
        hasLyrics: true,
        error: "",
      };
    } else if (usable.length > 1) {
      // Pick the closest match as the default so unattended runs still have
      // lyrics, while flagging multiple matches for review.
      const best = usable[0];
      const saved = await saveLyricsSetToRecord(item.songId, best.text, "LRCLIB");
      item.lyrics = {
        status: "multiple",
        results: usable,
        pickedId: best.id,
        setId: saved.setId,
        timed: saved.timed,
        hasLyrics: true,
        error: "",
      };
    } else {
      item.lyrics = {
        status: "none",
        results: [],
        pickedId: "",
        setId: "",
        timed: false,
        hasLyrics: false,
        error: "",
      };
    }
    changed();
  } catch (error) {
    if (error?.code === "busy") {
      const waitMs = Math.max(1, Number(error.retryAfter) || 30) * 1000;
      lyricsRetryUntil = Date.now() + waitMs;
      item.lyrics = { ...item.lyrics, status: "idle", error: "" };
      emit();
      clearTimeout(lyricsRetryTimer);
      lyricsRetryTimer = setTimeout(() => {
        lyricsRetryTimer = null;
        scheduleLyricsLookup();
      }, waitMs);
      return;
    }
    item.lyrics = {
      ...item.lyrics,
      status: "error",
      error: error?.message || t("LRCLIB didn't answer."),
    };
    changed();
  }
}

function scheduleLyricsLookup() {
  if (lyricsLoopActive || !vocalsUsesLyricsLookup(state)) return;
  if (Date.now() < lyricsRetryUntil) {
    if (!lyricsRetryTimer) {
      lyricsRetryTimer = setTimeout(() => {
        lyricsRetryTimer = null;
        scheduleLyricsLookup();
      }, Math.max(100, lyricsRetryUntil - Date.now()));
    }
    return;
  }
  const next = state.items.find(itemNeedsLyricsLookup);
  if (!next) return;
  lyricsLoopActive = true;
  (async () => {
    try {
      while (Date.now() >= lyricsRetryUntil) {
        const target = state.items.find(itemNeedsLyricsLookup);
        if (!target) break;
        await lookupItemLyrics(target);
      }
    } finally {
      lyricsLoopActive = false;
    }
  })();
}

export async function pickQueueLyrics(songId, resultId) {
  const item = getQueue().items.find((candidate) => candidate.songId === songId);
  if (!item) return;
  const picked = item.lyrics.results.find((result) => result.id === resultId);
  if (!picked?.text) return;
  const saved = await saveLyricsSetToRecord(songId, picked.text, "LRCLIB");
  item.lyrics = {
    ...item.lyrics,
    status: "found",
    pickedId: picked.id,
    setId: saved.setId,
    timed: saved.timed,
    hasLyrics: true,
    error: "",
  };
  changed();
}

export async function searchQueueLyrics(songId, queryText = "") {
  const item = getQueue().items.find((candidate) => candidate.songId === songId);
  if (!item) return;
  item.lyrics = { ...item.lyrics, status: "loading", error: "" };
  emit();
  try {
    const trimmed = String(queryText || "").trim();
    let results;
    let match = null;
    if (trimmed) {
      results = await searchLyrics(trimmed, item.lengthKnown ? item.durationSec : 0);
    } else {
      const q = lookupSong({ title: item.title, artist: item.artist });
      const found = await findSongLyrics({
        title: q.title || item.title,
        artist: q.artist,
        durationSec: item.lengthKnown ? item.durationSec : 0,
      });
      results = found.results;
      match = found.match;
    }
    const usable = results.filter((r) => !r.instrumental && r.text).map(summarizeResult);
    const exact = match && !match.instrumental && match.text ? summarizeResult(match) : null;
    if (exact || usable.length === 1) {
      const picked = exact || usable[0];
      const saved = await saveLyricsSetToRecord(songId, picked.text, "LRCLIB");
      item.lyrics = {
        status: "found",
        results: usable,
        pickedId: picked.id,
        setId: saved.setId,
        timed: saved.timed,
        hasLyrics: true,
        error: "",
      };
    } else if (usable.length > 1) {
      const best = usable[0];
      const saved = await saveLyricsSetToRecord(songId, best.text, "LRCLIB");
      item.lyrics = {
        status: "multiple",
        results: usable,
        pickedId: best.id,
        setId: saved.setId,
        timed: saved.timed,
        hasLyrics: true,
        error: "",
      };
    } else {
      item.lyrics = {
        status: "none",
        results: [],
        pickedId: "",
        setId: "",
        timed: false,
        hasLyrics: false,
        error: "",
      };
    }
    changed();
  } catch (error) {
    item.lyrics = {
      ...item.lyrics,
      status: "error",
      error: error?.message || t("LRCLIB didn't answer."),
    };
    changed();
  }
}

export async function pasteQueueLyrics(songId, text) {
  const item = getQueue().items.find((candidate) => candidate.songId === songId);
  if (!item || !String(text || "").trim()) return;
  const saved = await saveLyricsSetToRecord(songId, text, t("Pasted lyrics"));
  item.lyrics = {
    ...item.lyrics,
    status: "found",
    pickedId: "manual",
    setId: saved.setId,
    timed: saved.timed,
    hasLyrics: true,
    error: "",
  };
  changed();
}

export async function clearQueueLyrics(songId) {
  const item = getQueue().items.find((candidate) => candidate.songId === songId);
  if (!item) return;
  try {
    const record = await getSongRecord(songId);
    if (record) {
      const savedVocals = record.parts?.vocals || {};
      await patchRecord(songId, { parts: { vocals: { ...savedVocals, lyricsPick: "" } } });
    }
  } catch {
    // Clearing locally still proceeds.
  }
  item.lyrics = {
    ...item.lyrics,
    status: "none",
    pickedId: "",
    setId: "",
    timed: false,
    hasLyrics: false,
    error: "",
  };
  changed();
}

// ---------- queue mutations ----------

export function setQueueManifest(manifest) {
  getQueue();
  const generators = manifest?.generators || [];
  const preferences = manifest?.preferences || {};
  const nextChoices = {
    guitar: selectableGeneratorsFrom(generators, preferences),
    drums: partGeneratorChoices(generators, "drums"),
    bass: partGeneratorChoices(generators, "bass"),
    vocals: partGeneratorChoices(generators, "vocals"),
  };
  const nextParts = { ...state.settings.parts };
  const nextGenerators = {};
  for (const part of QUEUE_PARTS) {
    const cfg = nextParts[part];
    const choices = nextChoices[part];
    let gen = null;
    if (part === "guitar") {
      gen = choices.find((c) => c.id === cfg.generatorId)
        || choices.find((c) => c.id === defaultGeneratorIdFrom(generators, preferences))
        || choices[0]
        || null;
    } else {
      const preferred = cfg.generatorId || (part === "vocals" ? preferences.defaultVocalsGeneratorId : "");
      gen = partGeneratorFrom(generators, part, preferred);
    }
    nextGenerators[part] = gen;
    const supported = gen ? generatorDifficultyIds(gen) : FINAL_SLOT_ORDER;
    const difficulties = cfg.difficulties.filter((d) => supported.includes(d));
    const available = part === "vocals" && cfg.mode === "timed" ? true : Boolean(gen?.setup?.ready);
    nextParts[part] = {
      ...cfg,
      generatorId: gen?.id || "",
      enabled: cfg.enabled && available,
      difficulties: difficulties.length ? difficulties : [supported.includes("expert") ? "expert" : supported[supported.length - 1]],
    };
  }
  state.choices = nextChoices;
  state.generators = nextGenerators;
  state.manifestLoaded = true;
  state.settings = { ...state.settings, parts: nextParts };
  if (!state.running) state.items.forEach(plan);
  changed();
  readLengths();
  scheduleLyricsLookup();
}

export function setQueuePartSettings(part, patch) {
  getQueue();
  if (!QUEUE_PARTS.includes(part)) return;
  const currentPart = state.settings.parts[part];
  const nextPart = { ...currentPart, ...patch };
  if (patch.generatorId && state.choices[part]?.length) {
    const picked = state.choices[part].find((c) => c.id === patch.generatorId);
    if (picked) {
      state.generators = { ...state.generators, [part]: picked };
      const supported = generatorDifficultyIds(picked);
      const filtered = nextPart.difficulties.filter((d) => supported.includes(d));
      nextPart.difficulties = filtered.length ? filtered : [supported.includes("expert") ? "expert" : supported[supported.length - 1]];
    }
  }
  if (part === "vocals" && nextPart.mode !== "timed" && state.manifestLoaded && !state.generators.vocals?.setup?.ready) {
    nextPart.enabled = false;
  }
  state.settings = {
    ...state.settings,
    parts: {
      ...state.settings.parts,
      [part]: nextPart,
    },
  };
  if (!state.running) state.items.forEach(plan);
  changed();
  if (part === "vocals") scheduleLyricsLookup();
}

export function setQueueSettings(patch) {
  getQueue();
  state.settings = { ...state.settings, ...patch };
  if (!state.running) state.items.forEach(plan);
  changed();
}

export function setQueueOpen(open) {
  getQueue();
  if (state.open === Boolean(open)) return;
  state.open = Boolean(open);
  emit();
}

export function addToQueue(records) {
  getQueue();
  const fresh = records
    .filter((record) => record && !state.items.some((item) => item.songId === record.id))
    .map(itemFromRecord);
  if (!fresh.length) return;
  fresh.forEach(plan);
  state.items = [...state.items, ...fresh];
  state.note = "";
  changed();
  readLengths();
  scheduleLyricsLookup();
}

function isRunning(item) {
  return item.runs.some((run) => run.status === "running");
}

// A song being charted stays until it's finished or stopped.
export function removeFromQueue(songIds) {
  getQueue();
  const ids = new Set(songIds);
  const next = state.items.filter((item) => !ids.has(item.songId) || isRunning(item));
  if (next.length === state.items.length) return;
  state.items = next;
  state.note = "";
  changed();
}

export function toggleInQueue(record) {
  if (getQueue().items.some((item) => item.songId === record?.id)) removeFromQueue([record.id]);
  else addToQueue([record]);
}

// Queues the missing Rock Band 3 difficulties for one or more songs and
// starts the queue. Loads the model list first when the queue panel has not
// been opened yet. Keys-only requests are skipped (no generator writes keys).
export async function queueMissingDifficultiesBatch(entries = []) {
  getQueue();
  if (!state.manifestLoaded) {
    const manifest = await listGenerators();
    if (manifest?.generators) setQueueManifest(manifest);
  }
  const records = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry?.songId) continue;
    const record = await getSongRecord(entry.songId);
    if (!record) throw new Error(t("This project is gone from the library."));
    records.push({ entry, record });
  }
  const { plans, unavailable } = rbMissingQueuePlan(
    records.map(({ entry }) => entry),
    {
      queueParts: QUEUE_PARTS,
      supportedByPart: (part) => {
        if (!queuePartAvailable(part, state)) return { available: false };
        const generator = state.generators[part];
        return {
          available: true,
          difficulties: generator ? generatorDifficultyIds(generator) : FINAL_SLOT_ORDER,
        };
      },
    },
  );
  if (unavailable.length) {
    throw new Error(t("A model for {part} isn't ready yet.", {
      part: t(PART_BY_ID[unavailable[0]]?.label || unavailable[0]),
    }));
  }
  if (!plans.length) return { queued: false, queuedCount: 0 };
  const recordFor = new Map(records.map(({ entry, record }) => [entry, record]));
  for (const { entry, overrides } of plans) {
    const record = recordFor.get(entry);
    let item = state.items.find((candidate) => candidate.songId === record.id);
    if (!item) {
      item = itemFromRecord(record);
      item.partOverrides = overrides;
      item.disabledParts = QUEUE_PARTS.filter((part) => !overrides[part]);
      state.items = [...state.items, item];
    } else {
      item.partOverrides = mergeMissingOverrides(item.partOverrides, overrides);
      item.disabledParts = item.disabledParts.filter((part) => !overrides[part]);
      resetRequestedRuns(item.runs, overrides, newRun);
    }
    item.saved = false;
    item.saveError = "";
    plan(item);
  }
  state.open = true;
  state.note = "";
  changed();
  void startQueue();
  return { queued: true, queuedCount: plans.length };
}

export async function queueMissingDifficulties(songId, missing = {}) {
  return queueMissingDifficultiesBatch([{ songId, missing }]);
}

// Turns a part off or on for one waiting song only.
export function toggleQueueItemPart(songId, part) {
  const item = getQueue().items.find((candidate) => candidate.songId === songId);
  if (!item || !QUEUE_PARTS.includes(part)) return;
  const overridden = Boolean(item.partOverrides?.[part]?.difficulties?.length);
  if ((!overridden && !state.settings.parts[part]?.enabled) || !queuePartAvailable(part, state)) return;
  const partRuns = item.runs.filter((run) => run.part === part);
  if (partRuns.some((run) => run.status === "running" || run.status === "done")) return;
  const disabled = item.disabledParts.includes(part);
  item.disabledParts = disabled
    ? item.disabledParts.filter((value) => value !== part)
    : [...item.disabledParts, part];
  plan(item);
  changed();
  if (part === "vocals" && disabled) scheduleLyricsLookup();
}

export function clearFinishedQueue() {
  getQueue();
  const next = state.items.filter((item) =>
    !item.runs.length
    || item.runs.some((run) => run.status === "waiting" || run.status === "running" || run.status === "failed")
  );
  if (next.length === state.items.length) return;
  state.items = next;
  state.note = "";
  changed();
}

// Empties the queue. A song being charted is stopped first, then goes too.
export function clearQueue() {
  getQueue();
  if (state.running) {
    for (const item of state.items) if (isRunning(item)) clearWhenStopped.add(item.songId);
    stopQueue();
  }
  const next = state.items.filter(isRunning);
  if (next.length === state.items.length && !state.note) return;
  state.items = next;
  state.note = "";
  changed();
}

export function togglePauseAfterSong() {
  if (!getQueue().running) return;
  state.pauseAfterSong = !state.pauseAfterSong;
  emit();
}

// ---------- project page handoff (useGenerateProject.js) ----------

const WATCHED_EVENTS = new Set(["stage", "log", "partial_chart", "analysis_audio", "runtime_fallback", "song_map"]);

export function queueJobIdFor(songId) {
  return current && current.item.songId === songId ? current.run.jobId : "";
}

export function queueJobFor(songId) {
  if (!queueJobIdFor(songId)) return null;
  const { item, run, seen, startedAt } = current;
  const part = run.part || "guitar";
  const gen = state.generators[part];
  const cfg = state.settings.parts[part];
  return {
    jobId: run.jobId,
    startedAt,
    part,
    difficulty: run.difficulty,
    hardwareMode: item.hardwareMode,
    generatorId: gen?.id || "",
    generatorLabel: gen?.label || "",
    presetName: GENERATION_PRESETS.find((preset) => preset.id === cfg?.presetId)?.name || "",
    style: queuePartStyle(part).filter(({ value }) => value !== "auto").map(({ knob, value }) => ({ name: knob.name, value })),
    title: item.title,
    artist: item.artist,
    events: [...seen.values()],
  };
}

export function queueRunByJob(jobId) {
  return state.items.flatMap((item) => item.runs).find((run) => run.jobId === jobId) || null;
}

// ---------- execution ----------

function handleEvent(event) {
  if (!current || event?.jobId !== current.run.jobId) return;
  const { item, run, seen } = current;
  if (WATCHED_EVENTS.has(event.type)) {
    const key = event.type === "song_map"
      ? `song_map:${event.kind}:${event.final ? "final" : event.from || 0}`
      : `${event.type}:${event.stage || ""}`;
    const earlier = seen.get(key);
    // A step's own event ends what a download said about it; a download on a
    // step nothing else had reported yet goes when the download ends.
    const download = event.type === "stage"
      ? event.downloading ? { downloadOnly: earlier ? Boolean(earlier.downloadOnly) : true } : { downloading: false, downloadOnly: false }
      : {};
    seen.set(key, { ...earlier, ...event, ...download, ...(earlier?.time ? { since: earlier.since || earlier.time } : {}) });
  } else if (event.type === "download_done") {
    const key = `stage:${event.stage || ""}`;
    const step = seen.get(key);
    if (step?.downloadOnly) seen.delete(key);
    else if (step?.downloading) seen.set(key, { ...step, downloading: false });
  }
  const before = `${itemPercent(item)}:${runPercent(item, run)}:${item.stage}:${item.onCpu}`;
  if (event.type === "stage") {
    const label = STAGE_LABELS[event.stage];
    if (label && event.status !== "completed") item.stage = label;
    const finished = event.status === "completed" || event.cache === "hit";
    if (event.stage === "demucs") {
      if (finished) run.sep = 1;
      else if (Number.isFinite(event.progress)) run.sep = Math.max(run.sep, Math.min(1, event.progress));
    } else if (event.stage === "timing" || event.stage === "smoothing") {
      run.sep = 1;
      if (finished) run.beats = 1;
    } else if (event.stage === "transcription" && finished) {
      run.chart = 1;
    }
  } else if (event.type === "partial_chart") {
    const total = Number(event.totalBeats) || 0;
    if (total > 0) {
      run.beats = 1;
      run.chart = Math.max(run.chart, Math.min(1, (Number(event.committedBeats) || 0) / total));
    }
  } else if (event.type === "runtime_fallback") {
    item.onCpu = true;
    // The GPU brought the run down and it starts over: only the song's own
    // facts still hold.
    if (event.restarted) {
      for (const key of [...seen.keys()]) {
        if (/^(?:stage|partial_chart|log):/.test(key)) seen.delete(key);
      }
      Object.assign(run, { sep: 0, beats: 0, chart: 0 });
    }
  }
  if (before !== `${itemPercent(item)}:${runPercent(item, run)}:${item.stage}:${item.onCpu}`) emit();
}

function cleanError(error) {
  const message = engineFailureMessage(error, t("Generation failed."));
  return /\bENOENT\b/.test(message) ? t("This project's song file is missing.") : message;
}

// A project's run goes first; the queue carries on once it's over.
async function waitForProjects(item) {
  while (projectRunsActive() && !stopRequested) {
    item.stage = msg("Waiting for your project");
    emit();
    await Promise.race([whenProjectsIdle(), stopSignal]);
  }
}

function pickedLyricSetFromRecord(record, item) {
  const vocals = record?.parts?.vocals;
  const sets = Array.isArray(vocals?.lyricSets) ? vocals.lyricSets : [];
  const id = item.lyrics.setId || vocals?.lyricsPick || "";
  if (!id) return null;
  return sets.find((set) => set.id === id) || null;
}

async function ensureLyricsReady(item) {
  if (lyricsInFlight.has(item.songId)) {
    await lyricsInFlight.get(item.songId);
    return;
  }
  if (item.lyrics.status === "idle") {
    await lookupItemLyrics(item);
  }
}

async function runTimedLyricsVocals(item, run) {
  Object.assign(run, { status: "running", sep: 0, beats: 0, chart: 0, error: "", canUseCpu: false, skipReason: "", jobId: "" });
  item.stage = msg("Building timed lyrics");
  item.saved = false;
  item.saveError = "";
  emit();
  try {
    await ensureLyricsReady(item);
    if (stopRequested) {
      run.status = "waiting";
      return;
    }
    const record = await getSongRecord(item.songId);
    if (!record) throw new Error(t("This project is gone from the library."));
    const lyricSet = pickedLyricSetFromRecord(record, item);
    const take = buildTimedLyricsTake({
      record,
      lyricSet,
      language: record.parts?.vocals?.lyricsLang || "",
    });
    if (!take) {
      run.status = "skipped";
      run.skipReason = msg("Lyrics have no times");
      return;
    }
    // The take was made, so its lyrics count: where they came from and what
    // language they're in (the words themselves never leave the device).
    count("vocals_lyrics", {
      kind: "timed",
      language: languageCode(record.parts?.vocals?.lyricsLang || guessLanguage(lyricSet?.original || lyricSet?.text || "")),
      lyrics: LYRICS_ORIGINS.has(lyricSet?.origin) ? lyricSet.origin : "pasted",
    });
    const savedVocals = record.parts?.vocals || {};
    const takes = Array.isArray(savedVocals.takes) ? savedVocals.takes : [];
    const baseSlots = savedVocals.slots || initialPartSlots(record, "vocals") || {};
    const nextSlots = Object.fromEntries(
      FINAL_SLOT_ORDER.map((difficulty) => [difficulty, baseSlots[difficulty] || take.id])
    );
    await patchRecord(item.songId, {
      parts: {
        vocals: {
          ...savedVocals,
          takes: [...takes, take],
          slots: nextSlots,
        },
      },
    });
    run.status = "done";
  } catch (error) {
    run.status = "failed";
    run.error = cleanError(error);
  } finally {
    item.stage = "";
    plan(item);
    changed();
  }
}

async function buildJobForRun(item, run) {
  const part = run.part;
  const generator = state.generators[part];
  if (!generator) throw new Error(t(PART_BY_ID[part].noModelInstalled || "No model is installed."));
  const record = await getSongRecord(item.songId);
  if (!record) throw new Error(t("This project is gone from the library."));
  const audioSource = await getStoredAssetSource(item.songId, record.assets?.audio);
  if (audioSource?.kind !== "project-asset") throw new Error(t("This project has no saved song file."));

  // Preserve imported difficulties in part slots before the first generated run.
  const seedSlots = initialPartSlots(record, part);
  if (seedSlots) {
    await patchRecord(item.songId, {
      parts: {
        [part]: {
          ...(record.parts?.[part] || {}),
          slots: seedSlots,
        },
      },
    });
  }

  let lyrics = null;
  if (part === "vocals" && generator.capabilities?.lyrics) {
    const lyricSet = pickedLyricSetFromRecord(record, item);
    if (lyricSet?.text) {
      const language = record.parts?.vocals?.lyricsLang || guessLanguage(lyricSet.original || lyricSet.text);
      lyrics = { text: lyricSet.text, language, origin: lyricSet.origin || "" };
    } else {
      lyrics = { text: "", language: "" };
    }
  }

  const partCfg = state.settings.parts[part];
  const styleEntries = queuePartStyle(part).map(({ knob, value }) => [knob.key, value]);
  const controls = controlsForGenerationPreset(partCfg.presetId, {
    ...DEFAULT_GENERATION_CONTROLS,
    ...Object.fromEntries(styleEntries),
    difficulty: run.difficulty,
  });

  return buildPartJobInput({
    record,
    audioSource,
    generator,
    controls,
    part,
    lyrics,
    jobId: run.jobId,
    hardwareMode: item.hardwareMode,
    // Guitar keeps queue replacement behavior; drums/bass/vocals fill empty slots.
    replaceFinal: part === "guitar",
  });
}

async function runPartJob(item, run) {
  if (run.part === "vocals" && state.settings.parts.vocals.mode === "timed") {
    await runTimedLyricsVocals(item, run);
    return;
  }
  Object.assign(run, { status: "running", sep: 0, beats: 0, chart: 0, error: "", canUseCpu: false, skipReason: "", jobId: crypto.randomUUID() });
  item.stage = STAGE_LABELS.audio;
  item.onCpu = false;
  item.saved = false;
  item.saveError = "";
  current = { item, run, seen: new Map(), startedAt: Date.now() };
  emit();
  try {
    if (run.part === "vocals" && state.settings.parts.vocals.mode === "sing") {
      await ensureLyricsReady(item);
    }
    const input = await buildJobForRun(item, run);
    await waitForProjects(item);
    if (stopRequested) {
      run.status = "waiting";
      return;
    }
    item.stage = STAGE_LABELS.audio;
    emit();
    const result = await generateQueueChart(input);
    if (result?.status === "canceled") {
      run.status = "waiting";
    } else if (result?.savedVersion) {
      run.status = "done";
      const gen = state.generators[run.part];
      if (gen && readsStems(gen)) {
        const stemSet = generatorStemSetId(gen);
        if (!item.separated.includes(stemSet)) item.separated.push(stemSet);
      }
    } else {
      throw new Error(t("The engine didn't return a chart."));
    }
  } catch (error) {
    run.status = "failed";
    run.error = cleanError(error);
    run.canUseCpu = canRetryUsingCpu({
      finishedAt: 1,
      ok: false,
      canceled: false,
      hardwareMode: item.hardwareMode,
      runtimeFallback: item.onCpu ? {} : null,
      error: run.error,
    });
  } finally {
    current = null;
    item.stage = "";
    plan(item);
    changed();
  }
}

async function saveItem(item) {
  const record = await getSongRecord(item.songId);
  if (!record) throw new Error(t("This project is gone from the library."));
  const finalVersion = await ensureFinalVersionSaved(record);
  await saveChartToGameLibrary(item.songId, finalVersion.id);
  item.saved = true;
  item.saveError = "";
}

// Each song saves after its last part ends, with every part it got.
async function autoSave(item) {
  if (!state.settings.saveWhenDone || item.saved) return;
  if (item.runs.some((run) => run.status === "waiting" || run.status === "running")) return;
  if (!item.runs.some((run) => run.status === "done")) return;
  try {
    await saveItem(item);
  } catch (error) {
    item.saveError = cleanError(error);
  }
  changed();
}

export async function startQueue() {
  getQueue();
  if (state.running) return;
  // Nothing starts before the model list is in: the runs would pick the
  // stand-in models the panel shows while it loads.
  if (!state.manifestLoaded) return;
  const anyEnabled = QUEUE_PARTS.some((part) => state.settings.parts[part]?.enabled && queuePartAvailable(part, state));
  const anyOverride = state.items.some((item) => QUEUE_PARTS.some((part) =>
    !item.disabledParts.includes(part)
    && item.partOverrides?.[part]?.difficulties?.length
    && queuePartAvailable(part, state)));
  if (!anyEnabled && !anyOverride) return;
  stopRequested = false;
  clearWhenStopped = new Set();
  stopSignal = new Promise((resolve) => {
    wakeStop = resolve;
  });
  state.running = true;
  state.stopping = false;
  state.pauseAfterSong = false;
  state.note = "";
  emit();
  keepAwake(true);
  const unsubscribe = subscribeGenerationEvents(handleEvent);
  try {
    while (!stopRequested) {
      const item = state.items.find((candidate) => candidate.runs.some((run) => run.status === "waiting"));
      if (!item) break;
      // Finish every enabled part of this song before moving to the next song.
      while (!stopRequested) {
        const nextRun = item.runs.find((run) => run.status === "waiting");
        if (!nextRun) break;
        await runPartJob(item, nextRun);
      }
      await autoSave(item);
      if (state.pauseAfterSong && !stopRequested) {
        state.pauseAfterSong = false;
        break;
      }
    }
  } finally {
    unsubscribe();
    keepAwake(false);
    if (clearWhenStopped.size) {
      const cleared = clearWhenStopped;
      clearWhenStopped = new Set();
      state.items = state.items.filter((item) => !cleared.has(item.songId));
      state.note = "";
    }
    state.running = false;
    state.stopping = false;
    state.pauseAfterSong = false;
    changed();
  }
}

// Stops the job being charted; unfinished parts stay waiting.
export function stopQueue() {
  if (!state.running || state.stopping) return;
  stopRequested = true;
  state.stopping = true;
  state.pauseAfterSong = false;
  emit();
  wakeStop?.();
  if (current?.run.jobId) cancelGeneration(current.run.jobId).catch(() => {});
}

export function retryQueueItem(songId, { cpu = false } = {}) {
  const queue = getQueue();
  // The same hold as Start: no retry before the model list is in.
  if (!queue.manifestLoaded) return;
  const item = queue.items.find((candidate) => candidate.songId === songId);
  if (!item) return;
  if (cpu) item.hardwareMode = "cpu";
  for (const run of item.runs) {
    if (run.status === "failed") Object.assign(run, newRun(run.part, run.difficulty));
  }
  plan(item);
  changed();
  startQueue();
}

// Saving and exporting take whatever has finished, and can run while the queue does.
export async function saveQueueToGame() {
  const targets = getQueue().items.filter((item) => !item.saved && item.runs.some((run) => run.status === "done"));
  if (!targets.length || state.saving) return;
  state.note = "";
  let done = 0;
  state.saving = { kind: "save", done, total: targets.length };
  emit();
  try {
    for (const item of targets) {
      try {
        await saveItem(item);
      } catch (error) {
        if (isMissingLibraryFolderError(error)) throw error;
        item.saveError = cleanError(error);
      }
      done += 1;
      state.saving = { kind: "save", done, total: targets.length };
      changed();
    }
  } finally {
    state.saving = null;
    changed();
  }
}

function rb3QueueFormat(formatId) {
  return formatId === "rb3-pack" || formatId === "rb3-con-each" || formatId === "rb3-ps3-pack";
}

function rb3PackQueueFormat(formatId) {
  return formatId === "rb3-pack" || formatId === "rb3-ps3-pack";
}

function gridDiffList(difficulties) {
  const order = ["easy", "medium", "hard", "expert"];
  return order.filter((difficulty) => difficulties.includes(difficulty));
}

let exportQueueLock = false;

// Export all queued songs that aren't generating now and have a chart. RB3
// formats pre-flight missing difficulties first; filling copies them in the
// exported file only. One batch at a time, including the early returns.
export async function exportQueue(formatId = "folder", options = {}) {
  getQueue();
  if (state.saving || exportQueueLock) return { skipped: true };
  exportQueueLock = true;
  try {
    return await runExportQueue(formatId, options);
  } finally {
    exportQueueLock = false;
  }
}

async function runExportQueue(formatId = "folder", options = {}) {
  const format = rb3QueueFormat(formatId) ? formatId : "folder";
  const fillMissing = options.fillMissing === true;
  const targets = [];
  for (const item of getQueue().items) {
    if (item.runs.some((run) => run.status === "running")) continue;
    let record = null;
    try {
      record = await getSongRecord(item.songId);
    } catch {
      record = null;
    }
    if (!record) continue;
    const hasChart = Boolean(record.chart?.text
      || (record.versions || []).some((version) => version.chart?.text)
      || Object.values(partFinalSlots(record)).some((slots) => Object.values(slots).some(Boolean)));
    if (!hasChart) continue;
    targets.push({ item, record, versionId: null, resolveError: null });
  }
  if (!targets.length) return { skipped: true, exported: 0, failed: 0 };
  if (rb3QueueFormat(format)) {
    for (const target of targets) {
      try {
        const finalVersion = await ensureFinalVersionSaved(target.record);
        target.versionId = finalVersion?.id || null;
        target.record = (await getSongRecord(target.item.songId)) || target.record;
      } catch (error) {
        target.resolveError = error;
        target.versionId = null;
      }
    }
    if (!fillMissing) {
      const entries = [];
      const readySongIds = [];
      for (const target of targets) {
        if (target.resolveError) {
          readySongIds.push(target.item.songId);
          continue;
        }
        const { missing, parts } = rbMissingForRecord(target.record, target.versionId);
        if (Object.keys(missing).length) {
          entries.push({
            songId: target.item.songId,
            versionId: target.versionId,
            title: target.record.meta?.title || target.item.title || "",
            artist: target.record.meta?.artist || target.item.artist || "",
            missing,
            parts,
          });
        } else {
          readySongIds.push(target.item.songId);
        }
      }
      if (entries.length) {
        return { needsDifficulties: true, entries, readySongIds, readyCount: readySongIds.length, formatId: format };
      }
    }
  }
  let folder = null;
  if (!rb3PackQueueFormat(format)) {
    folder = await chooseExportFolder();
    if (folder?.canceled || !folder?.grant) return { canceled: true, exported: 0, failed: 0 };
  }
  state.note = "";
  emit();
  let done = 0;
  let exported = 0;
  let failed = 0;
  let filledTotal = 0;
  const total = targets.length;
  state.saving = { kind: "export", mode: rb3PackQueueFormat(format) ? "pack" : "folder", done: 0, total };
  emit();
  let unsubscribeProgress = () => {};
  if (rb3PackQueueFormat(format)) {
    unsubscribeProgress = subscribeRb3PackProgress((event) => {
      if (!state.saving) return;
      if (event.phase === "preparing") {
        state.saving = { ...state.saving, phase: "preparing", done: event.done, total: event.total };
        emit();
      } else if (event.phase === "packing") {
        state.saving = { ...state.saving, phase: "packing", done: event.done, total: event.total };
        emit();
      }
    });
  }
  try {
    if (rb3PackQueueFormat(format)) {
      const result = await exportRb3Pack(
        targets.map((target) => ({ songId: target.item.songId, versionId: target.versionId })),
        { fillMissing, format: format === "rb3-ps3-pack" ? "rb3-ps3" : undefined },
      );
      if (result?.canceled) {
        return { canceled: true, exported: 0, failed: 0 };
      }
      const exportedIds = new Set((result.exported || []).map((song) => song.songId));
      for (const target of targets) {
        if (exportedIds.has(target.item.songId)) {
          target.item.saveError = "";
          exported += 1;
        } else {
          const failure = (result.failed || []).find((song) => song.songId === target.item.songId);
          target.item.saveError = failure?.message || t("The export didn't finish.");
          failed += 1;
        }
      }
      for (const song of result.exported || []) filledTotal += Array.isArray(song.filled) ? song.filled.length : 0;
      const base = tn(exported, "Packed {count} song to {path}", "Packed {count} songs to {path}", { count: exported, path: result.path });
      const fillSuffix = filledTotal
        ? ` · ${tn(filledTotal, "Filled {count} difficulty by copying", "Filled {count} difficulties by copying", { count: filledTotal })}`
        : "";
      const failSuffix = failed ? ` · ${t("{count} skipped", { count: failed })}` : "";
      const nameWarning = format === "rb3-ps3-pack" ? "" : rbFatxWarning(result.path);
      const nameSuffix = nameWarning ? ` · ${nameWarning}` : "";
      state.note = `${base}${fillSuffix}${failSuffix}${nameSuffix}`;
      done = total;
    } else {
      for (const target of targets) {
        try {
          if (target.resolveError) throw target.resolveError;
          if (!target.versionId) {
            const finalVersion = await ensureFinalVersionSaved(target.record);
            target.versionId = finalVersion?.id || null;
          }
          if (format === "rb3-con-each") {
            const out = await exportChartToChosenFolder(target.item.songId, target.versionId, folder.grant, "rb3-con", { fillMissing });
            filledTotal += Array.isArray(out?.filled) ? out.filled.length : 0;
          } else {
            await exportChartToChosenFolder(target.item.songId, target.versionId, folder.grant);
          }
          target.item.saveError = "";
          exported += 1;
        } catch (error) {
          target.item.saveError = cleanError(error);
          failed += 1;
        }
        done += 1;
        state.saving = { ...state.saving, done, total };
        emit();
      }
      const base = tn(exported, "Exported {count} song to {path}", "Exported {count} songs to {path}", { count: exported, path: folder.path });
      const fillSuffix = filledTotal
        ? ` · ${tn(filledTotal, "Filled {count} difficulty by copying", "Filled {count} difficulties by copying", { count: filledTotal })}`
        : "";
      const failSuffix = failed ? ` · ${t("{count} failed", { count: failed })}` : "";
      state.note = `${base}${fillSuffix}${failSuffix}`;
    }
  } finally {
    unsubscribeProgress();
    state.saving = null;
    changed();
  }
  return { exported, failed, filled: filledTotal, path: rb3PackQueueFormat(format) ? "" : folder?.path || "" };
}
