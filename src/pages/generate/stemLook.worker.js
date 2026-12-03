// How a picked stem looks on the highway, made off the main thread so a pick
// never stalls the board: the stem's graph (stemGraph.js buildStemGraph), the
// chips' meters, the separation cards' lanes, the Separation stage's stack
// images, and the stem's waveform peaks. The tables are scanned channel by
// channel (melTables.mjs scanMelTables), so even a long song's meters, lanes
// and graphs never hold its full mel arrays; the full powers are decoded only
// when a graph or a waveform actually needs them. Peaks come from the song
// through the stem's mask (stemStream.js) at the tables' own 22,050 Hz, a few
// seconds at a time, so the pick asked for last is always made first.
import { decodeMelTables, melPowerSteps, scanMelTables } from "../../../engine/lib/onnx/melTables.mjs";
import { buildStemGraph, normalizePeaks, PEAK_SIZE, stemGraphFromPower } from "../../highway/stemGraph.js";
import { createStemStream } from "./stemStream.js";
import { computeStemGains, scanStemPower } from "./stemGains.js";
import { stemParts, stemPowers, tableFolds } from "../../../shared/stemTables.js";

const RATE = 22050;
const SLICE = RATE * 2;
// The tables' frame rate: hop 512 at 22,050 Hz.
const MEL_FRAME_SECONDS = 512 / 22050;
// The stack graphs' columns and the separation cards' lanes, and the dB
// ranges their displays compress (as stemMelGraphs.js always drew them).
const STACK_COLUMNS = 2000;
const LANE_COLUMNS = 64;
const STACK_RANGE_DB = 60;
const LANE_RANGE_DB = 42;

const entries = new Map(); // path -> { bytes, rowIds, scan, powers }
const gainJobs = new Map(); // id -> { cancelled, slot }
let graphScans = Promise.resolve();
// Who waits for the gains jobs to be done (a graph scan, see graph()).
let gainsIdleWaiters = [];
function gainsIdle() {
  if (!gainJobs.size) return Promise.resolve();
  return new Promise((resolve) => gainsIdleWaiters.push(resolve));
}
function noteGainsIdle() {
  if (gainJobs.size) return;
  const waiters = gainsIdleWaiters;
  gainsIdleWaiters = [];
  for (const resolve of waiters) resolve();
}
// The song at RATE with the separation's lead-in in front, filled in as its
// parts arrive (at 44.1 kHz, each pair of samples averaged into one).
let song = null; // { key, left, right, missing, ready, done }
const queue = []; // waveform jobs, the next one first
let working = false;

// A pause that lets new messages in (setTimeout would be clamped to 4 ms).
const channel = new MessageChannel();
let resume = null;
channel.port1.onmessage = () => resume?.();
const yieldNow = () => new Promise((resolve) => { resume = resolve; channel.port2.postMessage(null); });

function entryFor(path) {
  const entry = entries.get(path);
  if (!entry) throw new Error("The stem tables aren't loaded.");
  return entry;
}

// The full-resolution powers, decoded only when a graph or a waveform asks
// for them (never for the meters, lanes or stack images).
function powersFor(path) {
  const entry = entryFor(path);
  if (!entry.powers) {
    entry.powers = decodeMelTables(new Uint8Array(entry.bytes)).then((decoded) => stemPowers(decoded, entry.rowIds));
    entry.powers.catch(() => { entry.powers = null; });
  }
  return entry.powers;
}

// One pass over the tables, per channel: its power summed per frame (the
// meters) and per band per column (the stack graphs at STACK_COLUMNS, the
// cards' lanes at LANE_COLUMNS), so no heavy use holds a mel array.
async function scanTables(bytes) {
  const frameSum = {};
  const colStack = {};
  const colLanes = {};
  let nMels = 0;
  let nFrames = 0;
  const header = await scanMelTables(bytes, (name, mel, mels, frames, head) => {
    nMels = mels;
    nFrames = frames;
    const { lut, floor, step } = melPowerSteps(head.peak);
    const powerAt = (i) => lut[Math.max(0, Math.min(lut.length - 1, Math.round((mel[i] - floor) / step)))];
    const ws = Math.min(frames, STACK_COLUMNS);
    const fs = new Float32Array(frames);
    const cs = new Float32Array(mels * ws);
    const cl = new Float32Array(mels * LANE_COLUMNS);
    for (let m = 0; m < mels; m += 1) {
      const row = m * frames;
      for (let t = 0; t < frames; t += 1) fs[t] += powerAt(row + t);
      for (let x = 0; x < ws; x += 1) {
        const a = Math.floor((x * frames) / ws);
        const b = Math.max(a + 1, Math.floor(((x + 1) * frames) / ws));
        let s = 0;
        for (let t = a; t < b; t += 1) s += powerAt(row + t);
        cs[m * ws + x] = s;
      }
      for (let x = 0; x < LANE_COLUMNS; x += 1) {
        const a = Math.floor((x * frames) / LANE_COLUMNS);
        const b = Math.max(a + 1, Math.floor(((x + 1) * frames) / LANE_COLUMNS));
        let s = 0;
        for (let t = a; t < b; t += 1) s += powerAt(row + t);
        cl[m * LANE_COLUMNS + x] = s;
      }
    }
    frameSum[name] = fs;
    colStack[name] = cs;
    colLanes[name] = cl;
  });
  if (!Object.keys(frameSum).length) throw new Error("This separation has no stem tables.");
  return { header, nMels, nFrames, frameSum, colStack, colLanes };
}

// The channels' aggregates combined like stemPowers does: a folded channel has
// its folded stems taken out, the mix sums the row ids that aren't folded
// into another. `cols` is the scan's frameSum, colStack or colLanes; `length`
// is the length of its arrays.
function combined(scan, rowIds, id, cols, length) {
  const { header } = scan;
  const folded = tableFolds({ recipe: header.recipe });
  const pick = (name) => cols[name] || null;
  const combine = (own, within) => {
    if (!within.length) return own;
    const out = new Float32Array(own.length);
    for (let i = 0; i < own.length; i += 1) {
      let v = own[i];
      for (const w of within) v -= w[i];
      out[i] = Math.max(v, own[i] * 1e-4);
    }
    return out;
  };
  if (id === "mix") {
    const inside = new Set(Object.values(folded).flat());
    const out = new Float32Array(length);
    for (const rid of rowIds) {
      if (inside.has(rid) || !cols[rid]) continue;
      const s = cols[rid];
      for (let i = 0; i < s.length; i += 1) out[i] += s[i];
    }
    return out;
  }
  const own = pick(id);
  if (!own) return null;
  return combine(own, (folded[id] || []).map(pick).filter(Boolean));
}

// Each row's meter level per table frame (what stemGraph.js stemLevels makes),
// from the scan's per-frame sums.
function levelsFromScan(scan, rowIds) {
  const { nFrames } = scan;
  const dbs = {};
  let top = -Infinity;
  for (const id of ["mix", ...rowIds]) {
    const sum = combined(scan, rowIds, id, scan.frameSum, nFrames);
    if (!sum) continue;
    const db = new Float32Array(nFrames);
    for (let f = 0; f < nFrames; f += 1) {
      db[f] = 10 * Math.log10(sum[f] + 1e-12);
      if (db[f] > top) top = db[f];
    }
    dbs[id] = db;
  }
  for (const db of Object.values(dbs)) {
    for (let f = 0; f < db.length; f += 1) db[f] = Math.max(0, Math.min(1, (db[f] - (top - 40)) / 40));
  }
  return dbs;
}

// Each stem's loudness over the song in LANE_COLUMNS steps, 0..1 against the
// loudest stem, for a separation card's small lanes.
function lanesFromScan(scan, rowIds) {
  const { nMels, nFrames } = scan;
  const out = {};
  let top = -Infinity;
  for (const id of rowIds) {
    const col = combined(scan, rowIds, id, scan.colLanes, nMels * LANE_COLUMNS);
    if (!col) continue;
    const db = new Float32Array(LANE_COLUMNS);
    for (let x = 0; x < LANE_COLUMNS; x += 1) {
      const a = Math.floor((x * nFrames) / LANE_COLUMNS);
      const b = Math.max(a + 1, Math.floor(((x + 1) * nFrames) / LANE_COLUMNS));
      let sum = 0;
      for (let m = 0; m < nMels; m += 1) sum += col[m * LANE_COLUMNS + x];
      db[x] = 10 * Math.log10(sum / (b - a) + 1e-12);
      if (db[x] > top) top = db[x];
    }
    out[id] = db;
  }
  for (const db of Object.values(out)) {
    for (let x = 0; x < LANE_COLUMNS; x += 1) db[x] = Math.max(0, Math.min(1, (db[x] - (top - LANE_RANGE_DB)) / LANE_RANGE_DB));
  }
  return out;
}

function rgb(hex) {
  const n = parseInt(hex.replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// Columns of averaged power, in dB, low bands at the bottom row.
function columnsDb(col, nMels, nFrames, width) {
  const out = new Float32Array(nMels * width);
  for (let m = 0; m < nMels; m += 1) {
    for (let x = 0; x < width; x += 1) {
      const a = Math.floor((x * nFrames) / width);
      const b = Math.max(a + 1, Math.floor(((x + 1) * nFrames) / width));
      out[(nMels - 1 - m) * width + x] = 10 * Math.log10(col[m * width + x] / (b - a) + 1e-12);
    }
  }
  return out;
}

// The stem's color fades in with level; the loudest parts lift toward white.
async function paint(db, nMels, width, top, color) {
  const [r, g, b] = rgb(color);
  const canvas = new OffscreenCanvas(width, nMels);
  const ctx = canvas.getContext("2d");
  const image = ctx.createImageData(width, nMels);
  const px = image.data;
  for (let i = 0; i < db.length; i += 1) {
    const v = Math.max(0, Math.min(1, (db[i] - (top - STACK_RANGE_DB)) / STACK_RANGE_DB));
    const lift = Math.max(0, (v - 0.78) / 0.22) * 0.5;
    px[4 * i] = r + (255 - r) * lift;
    px[4 * i + 1] = g + (255 - g) * lift;
    px[4 * i + 2] = b + (255 - b) * lift;
    px[4 * i + 3] = Math.min(1, v ** 1.15 * 1.8) * 255;
  }
  ctx.putImageData(image, 0, 0);
  return canvas.convertToBlob({ type: "image/png" });
}

const handlers = {
  tables({ path, bytes, rowIds }) {
    if (entries.has(path)) return;
    const entry = { bytes, rowIds, scan: null, powers: null };
    entries.set(path, entry);
    while (entries.size > 2) entries.delete(entries.keys().next().value);
    entry.scan = scanTables(bytes);
    entry.scan.catch(() => entries.delete(path));
    entry.scan.then(
      (scan) => {
        const levels = levelsFromScan(scan, rowIds);
        self.postMessage({ type: "levels", path, levels }, Object.values(levels).map((level) => level.buffer));
      },
      (err) => self.postMessage({ type: "levels", path, error: String(err?.message || err) })
    );
  },

  // The Separation stage's stack: each row's graph image plus the mix's, as
  // PNG blobs (the page turns them into object URLs).
  async stack({ id, path, rows, mixColor }) {
    try {
      const entry = entryFor(path);
      const scan = await entry.scan;
      const { nMels, nFrames, header } = scan;
      const width = Math.min(nFrames, STACK_COLUMNS);
      const images = {};
      for (const row of rows) {
        const col = combined(scan, entry.rowIds, row.id, scan.colStack, nMels * width);
        if (col) images[row.id] = await paint(columnsDb(col, nMels, nFrames, width), nMels, width, header.peak, row.color);
      }
      const mix = combined(scan, entry.rowIds, "mix", scan.colStack, nMels * width);
      images.mix = await paint(columnsDb(mix, nMels, nFrames, width), nMels, width, header.peak + 3, mixColor);
      self.postMessage({ type: "stack", id, seconds: nFrames * MEL_FRAME_SECONDS, channels: Object.keys(images), images });
    } catch (err) {
      self.postMessage({ type: "stack", id, error: String(err?.message || err) });
    }
  },

  // A separation card's lanes: each row's loudness in LANE_COLUMNS steps.
  lanes({ id, path, rowIds }) {
    try {
      const entry = entryFor(path);
      entry.scan.then(
        (scan) => {
          const levels = lanesFromScan(scan, rowIds);
          self.postMessage({ type: "lanes", id, levels }, Object.values(levels).map((level) => level.buffer));
        },
        (err) => self.postMessage({ type: "lanes", id, error: String(err?.message || err) })
      );
    } catch (err) {
      self.postMessage({ type: "lanes", id, error: String(err?.message || err) });
    }
  },

  "song-start"({ key, frames, leadIn }) {
    const length = Math.ceil((leadIn + frames) / 2);
    const old = song;
    let done;
    song = { key, leadIn, left: new Float32Array(length), right: new Float32Array(length), missing: frames, ready: new Promise((r) => { done = r; }), done };
    // Jobs for another song can't finish now.
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].songKey !== key) fail(queue.splice(i, 1)[0], "The song changed.");
    }
    // A job waiting on the old song's parts gives up.
    old?.done();
  },

  "song-part"({ key, at, left, right }) {
    if (song?.key !== key) return;
    const base = song.leadIn + at;
    for (let j = 0; j < left.length; j += 1) {
      const i = (base + j) >> 1;
      song.left[i] += 0.5 * left[j];
      song.right[i] += 0.5 * right[j];
    }
    song.missing -= left.length;
    if (song.missing <= 0) song.done();
  },

  // From the full powers when a waveform has already decoded them (a short
  // song); otherwise from one streaming pass that sums only the picked stems,
  // so a long song's graph never holds every stem's powers.
  async graph({ id, path, rowIds, ids }) {
    try {
      const entry = entryFor(path);
      let graph;
      if (entry.powers) {
        graph = buildStemGraph(await entry.powers, ids);
      } else {
        // A pick asks for its graph and its mask together: the mask (what's
        // heard) goes first, and the two passes never hold their arrays at
        // the same time. The yield lets the pick's gains message come in.
        // Graph passes run one at a time too (quick picks queue up).
        const turn = graphScans.then(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
          while (gainJobs.size) await gainsIdle();
          const { nMels, nFrames, heard } = await scanStemPower(new Uint8Array(entry.bytes), rowIds || entry.rowIds, ids);
          return stemGraphFromPower(heard, nMels, nFrames);
        });
        graphScans = turn.catch(() => {});
        graph = await turn;
      }
      if (!graph) throw new Error("This separation has none of those stems.");
      const { level, onset } = graph;
      self.postMessage({ type: "graph", id, graph }, [level.buffer, onset.buffer]);
    } catch (err) {
      self.postMessage({ type: "graph", id, error: String(err?.message || err) });
    }
  },

  // The per-(band, frame) gain a live stem stream needs for hearing `ids`
  // together, computed in one streaming pass over the tables (stemGains.js),
  // as Uint16 so a long song's mask stays ~60 MB instead of ~1 GB of float
  // powers. A newer gains job from the same view (`slot`: the stage, the
  // Separation tab) supersedes this one; other views' jobs carry on.
  async gains({ id, path, rowIds, ids, slot = "" }) {
    try {
      const entry = entryFor(path);
      for (const job of gainJobs.values()) if (job.slot === slot) job.cancelled = true;
      const job = { cancelled: false, slot };
      gainJobs.set(id, job);
      try {
        const result = await computeStemGains(
          new Uint8Array(entry.bytes),
          rowIds,
          ids,
          () => job.cancelled
        );
        if (job.cancelled) throw new Error("Superseded.");
        self.postMessage(
          { type: "gains", id, nMels: result.nMels, nFrames: result.nFrames, gains: result.gains },
          [result.gains.buffer]
        );
      } finally {
        gainJobs.delete(id);
        noteGainsIdle();
      }
    } catch (err) {
      self.postMessage({ type: "gains", id, error: String(err?.message || err) });
    }
  },

  // urgent: the stem just picked; it goes first. Otherwise it waits its turn.
  wave({ key, path, songKey, stem, urgent }) {
    let job = queue.find((item) => item.key === key);
    if (job) queue.splice(queue.indexOf(job), 1);
    else job = { key, path, songKey, stem, stream: null, peaks: null, pos: 0 };
    if (urgent) queue.unshift(job);
    else queue.push(job);
    work();
  },
};

self.onmessage = ({ data }) => handlers[data.type]?.(data);

function fail(job, message) {
  self.postMessage({ type: "wave", key: job.key, error: message });
}

async function start(job) {
  const powers = await powersFor(job.path);
  if (song?.key !== job.songKey) throw new Error("The song changed.");
  const target = song;
  await target.ready;
  if (song !== target) throw new Error("The song changed.");
  const heard = job.stem === "mix" ? null : stemParts(job.stem);
  for (const part of heard || []) {
    if (!powers.stems[part]) throw new Error(`This separation has no ${part} stem.`);
  }
  job.song = target;
  job.stream = createStemStream({ song: { left: song.left, right: song.right }, powers, heard, rate: RATE });
  job.peaks = new Float32Array(Math.ceil(job.stream.total / PEAK_SIZE));
}

// Renders the queue's first job a slice at a time; between slices a newer
// pick can take its place, and the one it pushed back carries on later.
async function work() {
  if (working) return;
  working = true;
  try {
    while (queue.length) {
      const job = queue[0];
      try {
        if (!job.stream) await start(job);
        if (queue[0] !== job) continue;
        if (job.song !== song) throw new Error("The song changed.");
        const count = Math.min(SLICE, job.stream.total - job.pos);
        const { left, right } = job.stream.render(count);
        const { peaks } = job;
        for (let j = 0; j < count; j += 1) {
          const v = Math.max(Math.abs(left[j]), Math.abs(right[j]));
          const i = ((job.pos + j) / PEAK_SIZE) | 0;
          if (v > peaks[i]) peaks[i] = v;
        }
        job.pos += count;
        if (job.pos >= job.stream.total) {
          queue.splice(queue.indexOf(job), 1);
          normalizePeaks(peaks);
          self.postMessage({ type: "wave", key: job.key, peaks, rate: RATE / PEAK_SIZE }, [peaks.buffer]);
        }
      } catch (err) {
        const i = queue.indexOf(job);
        if (i >= 0) queue.splice(i, 1);
        fail(job, String(err?.message || err));
      }
      await yieldNow();
    }
  } finally {
    working = false;
  }
}
