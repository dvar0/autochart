// How a picked stem looks on the highway, made off the main thread so a pick
// never stalls the board: the stem's graph (stemGraph.js buildStemGraph), the
// chips' meters, and the stem's waveform peaks. Peaks come from the song
// through the stem's mask (stemStream.js) at the tables' own 22,050 Hz, a few
// seconds at a time, so the pick asked for last is always made first.
import { decodeMelTables } from "../../../engine/lib/onnx/melTables.mjs";
import { buildStemGraph, normalizePeaks, PEAK_SIZE, stemLevels } from "../../highway/stemGraph.js";
import { createStemStream } from "./stemStream.js";
import { stemParts, stemPowers } from "./stemTables.js";

const RATE = 22050;
const SLICE = RATE * 2;

const tables = new Map(); // path -> Promise<powers>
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

function powersFor(path) {
  const powers = tables.get(path);
  if (!powers) throw new Error("The stem tables aren't loaded.");
  return powers;
}

const handlers = {
  tables({ path, bytes, rowIds }) {
    if (tables.has(path)) return;
    const powers = decodeMelTables(new Uint8Array(bytes)).then((decoded) => stemPowers(decoded, rowIds));
    powers.catch(() => tables.delete(path));
    tables.set(path, powers);
    while (tables.size > 2) tables.delete(tables.keys().next().value);
    powers.then(
      (p) => {
        const levels = stemLevels(p, ["mix", ...rowIds]);
        self.postMessage({ type: "levels", path, levels }, Object.values(levels).map((level) => level.buffer));
      },
      (err) => self.postMessage({ type: "levels", path, error: String(err?.message || err) })
    );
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

  async graph({ id, path, ids }) {
    try {
      const graph = buildStemGraph(await powersFor(path), ids);
      if (!graph) throw new Error("This separation has none of those stems.");
      const { level, onset } = graph;
      self.postMessage({ type: "graph", id, graph }, [level.buffer, onset.buffer]);
    } catch (err) {
      self.postMessage({ type: "graph", id, error: String(err?.message || err) });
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
