// The highway's stem look, made in a worker (stemLook.worker.js): a pick's
// graph, the chips' meters, the separation cards' lanes, the Separation
// stage's stack graphs and the stem's waveform. Everything here is cached,
// so going back to a stem already seen shows it at once, and the stage, the
// piano roll and the compare view share one of each.
import StemLookWorker from "./stemLook.worker.js?worker&inline";
import { readEngineCacheFile } from "../../services/generation.js";
import { decodeSongPcm } from "./stemLivePlayer.js";
import { songFingerprint } from "./songFingerprint.js";
import { stemParts } from "../../../shared/stemTables.js";

const SONG_RATE = 44100;
// The song goes to the worker in parts this long, one per idle moment, so
// copying it never holds up a frame.
const SONG_PART = 1 << 20;

let worker = null;
let nextId = 1;
const graphJobs = new Map(); // id -> { resolve, reject }
const levelJobs = new Map(); // path -> { resolve, reject }
const stackJobs = new Map(); // id -> { resolve, reject }
const laneJobs = new Map(); // id -> { resolve, reject }
const gainJobs = new Map(); // id -> { resolve, reject }
const waveJobs = new Map(); // key -> { resolve, reject }
let sentTables = new Map(); // path -> Promise (posted)
let sentSong = { key: "", ready: null };

const graphs = new Map(); // `${path}|${ids}|${color}` -> Promise<graph>
const levels = new Map(); // path -> Promise<levels>
const stacks = new Map(); // `${path}|${mixColor}` -> Promise<stack>
const laneLevels = new Map(); // `${path}|${rowIds}` -> Promise<levels>
const gainSets = new Map(); // `${path}|${ids}` -> Promise<{ nMels, nFrames, gains }>
const waves = new Map(); // key -> Promise<{ peaks, rate }>
const doneWaves = new Map(); // key -> { peaks, rate }, for a look ready at once

function remember(map, key, value, size) {
  map.delete(key);
  map.set(key, value);
  while (map.size > size) map.delete(map.keys().next().value);
}

function failAll(message) {
  const err = new Error(message);
  for (const jobs of [graphJobs, levelJobs, stackJobs, laneJobs, gainJobs, waveJobs]) {
    for (const job of jobs.values()) job.reject(err);
    jobs.clear();
  }
}

function lookWorker() {
  if (!worker) {
    worker = new StemLookWorker();
    worker.onmessage = ({ data }) => {
      const jobs =
        data.type === "graph" ? graphJobs
        : data.type === "levels" ? levelJobs
        : data.type === "stack" ? stackJobs
        : data.type === "lanes" ? laneJobs
        : data.type === "gains" ? gainJobs
        : waveJobs;
      const id = data.type === "graph" || data.type === "stack" || data.type === "lanes" || data.type === "gains" ? data.id
        : data.type === "levels" ? data.path
        : data.key;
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
      stacks.clear();
      laneLevels.clear();
      gainSets.clear();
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
    const pending = tablesJob(path, rowIds, graphJobs, (id) => ({ type: "graph", id, path, rowIds, ids }))
      .then((data) => ({ ...data.graph, color }));
    pending.catch(() => graphs.delete(key));
    remember(graphs, key, pending, 16);
  }
  return graphs.get(key);
}

// A job on a tables file. The worker keeps only the last two files it was
// sent, so a song with more separations can ask for one it has let go: that
// file is sent again and the job asked once more.
const TABLES_GONE = "The stem tables aren't loaded.";
function tablesJob(path, rowIds, jobs, message, retried = false) {
  return sendTables(path, rowIds)
    .then(() => new Promise((resolve, reject) => {
      const id = nextId++;
      jobs.set(id, { resolve, reject });
      lookWorker().postMessage(message(id));
    }))
    .catch((err) => {
      if (retried || err?.message !== TABLES_GONE) throw err;
      sentTables.delete(path);
      return tablesJob(path, rowIds, jobs, message, true);
    });
}

// The Separation stage's stack graphs (one image per row plus the mix), drawn
// in the worker: resolves to { seconds, channels, images: { [id | "mix"]: url } }.
export function stemLookStack(path, rows, mixColor) {
  const key = `${path}|${mixColor}`;
  if (!stacks.has(key)) {
    const pending = tablesJob(path, rows.map((row) => row.id), stackJobs, (id) => (
      { type: "stack", id, path, rows: rows.map((row) => ({ id: row.id, color: row.color })), mixColor }
    )).then((data) => {
      const images = {};
      for (const [name, blob] of Object.entries(data.images || {})) images[name] = URL.createObjectURL(blob);
      return { seconds: data.seconds, channels: data.channels, images };
    });
    pending.catch(() => stacks.delete(key));
    stacks.set(key, pending);
    while (stacks.size > 4) {
      const [oldKey, old] = stacks.entries().next().value;
      stacks.delete(oldKey);
      old.then((graphs) => Object.values(graphs.images).forEach((url) => URL.revokeObjectURL(url)), () => {});
    }
  }
  return stacks.get(key);
}

// A separation card's lanes: each stem's loudness over the song in 64 steps,
// 0..1 against the loudest stem. Resolves to { [row id]: Float32Array }.
export function stemLookLanes(path, rowIds) {
  const key = `${path}|${rowIds.join(",")}`;
  if (!laneLevels.has(key)) {
    const pending = tablesJob(path, rowIds, laneJobs, (id) => ({ type: "lanes", id, path, rowIds }))
      .then((data) => data.levels);
    pending.catch(() => laneLevels.delete(key));
    remember(laneLevels, key, pending, 8);
  }
  return laneLevels.get(key);
}

// The mask a live stem stream applies, for hearing `ids` together:
// { nMels, nFrames, data: Uint16Array } (gain * 65535 per band and frame),
// computed in the worker in one streaming pass over the tables, so a long
// song never holds its full powers on any thread. slot: the view asking (a
// newer ask from the same view supersedes its last one, which rejects with
// GAINS_SUPERSEDED).
export const GAINS_SUPERSEDED = "Superseded.";
export function stemLookGains(path, rowIds, ids, slot = "") {
  const key = `${path}|${ids.join("+")}`;
  if (!gainSets.has(key)) {
    const pending = tablesJob(path, rowIds, gainJobs, (id) => ({ type: "gains", id, path, rowIds, ids, slot }))
      .then((data) => ({ nMels: data.nMels, nFrames: data.nFrames, data: data.gains }));
    pending.catch(() => gainSets.delete(key));
    remember(gainSets, key, pending, 2);
  }
  return gainSets.get(key);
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
