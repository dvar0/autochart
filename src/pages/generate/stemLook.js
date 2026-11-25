// The highway's stem look, made in a worker (stemLook.worker.js): a pick's
// graph, the chips' meters and the stem's waveform. Everything here is cached,
// so going back to a stem already seen shows it at once, and the stage, the
// piano roll and the compare view share one of each.
import StemLookWorker from "./stemLook.worker.js?worker&inline";
import { readEngineCacheFile } from "../../services/generation.js";
import { decodeSongPcm } from "./stemLivePlayer.js";
import { songFingerprint } from "./songFingerprint.js";
import { stemParts } from "./stemTables.js";

const SONG_RATE = 44100;
// The song goes to the worker in parts this long, one per idle moment, so
// copying it never holds up a frame.
const SONG_PART = 1 << 20;

let worker = null;
let nextId = 1;
const graphJobs = new Map(); // id -> { resolve, reject }
const levelJobs = new Map(); // path -> { resolve, reject }
const waveJobs = new Map(); // key -> { resolve, reject }
let sentTables = new Map(); // path -> Promise (posted)
let sentSong = { key: "", ready: null };

const graphs = new Map(); // `${path}|${ids}|${color}` -> Promise<graph>
const levels = new Map(); // path -> Promise<levels>
const waves = new Map(); // key -> Promise<{ peaks, rate }>
const doneWaves = new Map(); // key -> { peaks, rate }, for a look ready at once

function remember(map, key, value, size) {
  map.delete(key);
  map.set(key, value);
  while (map.size > size) map.delete(map.keys().next().value);
}

function failAll(message) {
  const err = new Error(message);
  for (const jobs of [graphJobs, levelJobs, waveJobs]) {
    for (const job of jobs.values()) job.reject(err);
    jobs.clear();
  }
}

function lookWorker() {
  if (!worker) {
    worker = new StemLookWorker();
    worker.onmessage = ({ data }) => {
      const jobs = data.type === "graph" ? graphJobs : data.type === "levels" ? levelJobs : waveJobs;
      const id = data.type === "graph" ? data.id : data.type === "levels" ? data.path : data.key;
      const job = jobs.get(id);
      if (!job) return;
      jobs.delete(id);
      if (data.error) job.reject(new Error(data.error));
      else job.resolve(data);
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      worker.terminate();
      worker = null;
      sentTables = new Map();
      sentSong = { key: "", ready: null };
      failAll(event.message || "The stem look stopped.");
      graphs.clear();
      levels.clear();
      waves.clear();
    };
  }
  return worker;
}

function sendTables(path, rowIds) {
  if (!sentTables.has(path)) {
    const sent = readEngineCacheFile(path).then((bytes) => {
      lookWorker().postMessage({ type: "tables", path, bytes, rowIds }, [bytes]);
    });
    sent.catch(() => sentTables.delete(path));
    remember(sentTables, path, sent, 2);
  }
  return sentTables.get(path);
}

function songKeyFor(songBytes, leadInSeconds) {
  return `${songFingerprint(songBytes)}:${leadInSeconds}`;
}

const idle = () => new Promise((resolve) => {
  if (typeof requestIdleCallback === "function") requestIdleCallback(() => resolve(), { timeout: 120 });
  else setTimeout(resolve, 0);
});

// The worker keeps one song: the one asked for last.
function sendSong(songBytes, leadInSeconds, key) {
  if (sentSong.key === key) return sentSong.ready;
  const ready = (async () => {
    const { left, right } = await decodeSongPcm(songBytes);
    if (sentSong.key !== key) return;
    const target = lookWorker();
    const leadIn = Math.max(0, Math.round(leadInSeconds * SONG_RATE));
    target.postMessage({ type: "song-start", key, frames: left.length, leadIn });
    for (let at = 0; at < left.length; at += SONG_PART) {
      await idle();
      if (sentSong.key !== key || worker !== target) return;
      const end = Math.min(left.length, at + SONG_PART);
      const l = left.slice(at, end);
      const r = right.slice(at, end);
      target.postMessage({ type: "song-part", key, at, left: l, right: r }, [l.buffer, r.buffer]);
    }
  })();
  sentSong = { key, ready };
  return ready;
}

// Each row's meter level per table frame (stemGraph.js stemLevels).
export function stemLookLevels(path, rowIds) {
  if (!levels.has(path)) {
    const pending = sendTables(path, rowIds).then(() => new Promise((resolve, reject) => {
      levelJobs.set(path, { resolve: (data) => resolve(data.levels), reject });
    }));
    pending.catch(() => levels.delete(path));
    remember(levels, path, pending, 4);
  }
  return levels.get(path);
}

// The graph for stems `ids` heard together, drawn in `color`.
export function stemLookGraph(path, rowIds, ids, color) {
  const key = `${path}|${ids.join("+")}|${color}`;
  if (!graphs.has(key)) {
    const pending = sendTables(path, rowIds).then(() => new Promise((resolve, reject) => {
      const id = nextId++;
      graphJobs.set(id, { resolve: (data) => resolve({ ...data.graph, color }), reject });
      lookWorker().postMessage({ type: "graph", id, path, ids });
    }));
    pending.catch(() => graphs.delete(key));
    remember(graphs, key, pending, 16);
  }
  return graphs.get(key);
}

function waveKey(path, songBytes, leadInSeconds, stem) {
  return `${path}|${songKeyFor(songBytes, leadInSeconds)}|${stem}`;
}

// Waveforms still being made, and who waits on them (the stem view's spinner
// in the highway menu). lastWaveSong is the song the last wave was asked for,
// shownWave the stem (or shift-clicked mix of stems) the stage draws.
const wavePending = new Set(); // wave keys
const waveListeners = new Set();
let lastWaveSong = "";
let shownWave = "";

function noteWavePending(key, on) {
  if (on === wavePending.has(key)) return;
  if (on) wavePending.add(key);
  else wavePending.delete(key);
  for (const listener of waveListeners) listener();
}

// True while `stem`'s waveform for the song on screen still has to be made.
// A mix of stems wears its first stem's style, so for that stem it's the
// mix's waveform that counts.
export function stemLookWavePending(stem) {
  const drawn = stemParts(shownWave)[0] === stem ? shownWave : stem;
  return wavePending.has(`${lastWaveSong}|${drawn}`);
}

// Fires whenever a waveform starts or stops being made.
export function onStemLookWavePending(listener) {
  waveListeners.add(listener);
  return () => waveListeners.delete(listener);
}

// A finished waveform, or null while it's still being made.
export function stemLookWaveNow({ path, songBytes, leadInSeconds, stem }) {
  lastWaveSong = `${path}|${songKeyFor(songBytes, leadInSeconds)}`;
  shownWave = stem;
  return doneWaves.get(waveKey(path, songBytes, leadInSeconds, stem)) || null;
}

// The stem's waveform peaks, 0..1, on the separation's timeline (its lead-in
// in front): { peaks, rate }. urgent: the stem just picked, made before any
// other; the rest wait their turn.
export function stemLookWave({ path, rowIds, songBytes, leadInSeconds, stem, urgent = false }) {
  const songKey = songKeyFor(songBytes, leadInSeconds);
  const key = `${path}|${songKey}|${stem}`;
  lastWaveSong = `${path}|${songKey}`;
  if (doneWaves.has(key)) return Promise.resolve(doneWaves.get(key));
  const post = () => lookWorker().postMessage({ type: "wave", key, path, songKey, stem, urgent });
  if (waves.has(key)) {
    if (urgent) Promise.all([sendTables(path, rowIds), sendSong(songBytes, leadInSeconds, songKey)]).then(post, () => {});
    return waves.get(key);
  }
  const pending = Promise.all([sendTables(path, rowIds), sendSong(songBytes, leadInSeconds, songKey)]).then(() => new Promise((resolve, reject) => {
    waveJobs.set(key, {
      resolve: (data) => {
        noteWavePending(key, false);
        const wave = { peaks: data.peaks, rate: data.rate };
        remember(doneWaves, key, wave, 24);
        resolve(wave);
      },
      reject: (err) => {
        noteWavePending(key, false);
        reject(err);
      },
    });
    post();
  }));
  noteWavePending(key, true);
  pending.catch(() => {
    waves.delete(key);
    noteWavePending(key, false);
  });
  remember(waves, key, pending, 24);
  return pending;
}
