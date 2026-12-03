// Beat-diffusion charting (model format beat_diffusion_v1): the chart is
// written a beat at a time but not left to right. A causal writer lays down
// the structure lane (sections, solos, star power), then every beat's notes
// are drafted together by confidence-ordered unmasking, and the weakest bars
// are re-masked and redrawn. Port of the reference decode loop over the same
// six graphs: same steps, same batches, the same float32 rounding (fround),
// stable sorts. Greedy decoding (temperature 0, gumbel 0) is the CPU parity
// bar; sampling uses the app's RNG.
//
// A model without a structure lane (modelConfig.structureLane false: the
// drum model) has only the notes lane: four graphs (no writer), no lane
// content, a head with no lane input, and the draft starts straight on the notes.

import { createGraphSession, createRawSession, tensor, runSession, loadTables, sessionDevice, onSessionReset } from "./runtime.mjs";
import { kvCacheGatherGraph } from "./kvCacheGatherGraph.mjs";
import { PAD_TOKEN, BOS_TOKEN, EOS_TOKEN, POS_BASE, NOTE_BASE, OPEN_TOKEN } from "./chartEventStream.mjs";
import { joinStream, mergeLanes, barSpans, noteContent, roundHalfEven, splitBeatStream } from "./beatLanes.mjs";
import { DRUM_INSTRUMENT, drumNoteLevelFor, mergeFillLane, splitDrumStream, splitFillLane } from "./drumTokens.mjs";
import { disposeGpuTensor } from "./transcribe.mjs";
import { sliceBeatMel, shiftBarStarts } from "./slidingWindow.mjs";

export const BEAT_DIFFUSION_FORMAT = "beat_diffusion_v1";
const BEAT_END_TOKEN = EOS_TOKEN;
const LANE_NOTES = 0;
const LANE_STRUCTURE = 1;
const fround = Math.fround;
// head carry (modelConfig.headCarry): each note row's head state gets the last
// onset before its beat, as the sum of three table rows: its kind (a beat
// between is still hidden, nothing within carryBack beats, or found k beats
// back at 1 + k), plus the note's and its position's rows when found.
const CARRY_HIDDEN = 0;
const CARRY_NONE = 1;

export const BEAT_DIFFUSION_ROLES = {
  audio: "beat-diffusion-audio-encoder",
  content: "beat-diffusion-content-encoder",
  states: "beat-diffusion-beat-transformer",
  head: "beat-diffusion-head-step",
  writerMemory: "beat-diffusion-writer-memory",
  writerStep: "beat-diffusion-writer-step",
};

// On WebGPU the per-song tensors and the self-attention caches stay on the
// device; logits, beat states and content vectors are read on the CPU.
const GPU_OUTPUTS = {
  audio: { audio_states: "gpu-buffer" },
  content: null,
  states: null,
  head: { present_k: "gpu-buffer", present_v: "gpu-buffer" },
  writerMemory: { writer_base: "gpu-buffer", cross_k: "gpu-buffer", cross_v: "gpu-buffer" },
  writerStep: { present_k: "gpu-buffer", present_v: "gpu-buffer" },
};

export const SAMPLER_DEFAULTS = {
  structureOrder: "first",
  draftSteps: 24,
  reviseRounds: 2,
  reviseFraction: 0.1,
  reviseSteps: 8,
  gumbelScale: 1.0,
};

export function beatDiffusionStage(manifest) {
  const stage = manifest?.stages?.transcriber;
  return stage && stage.format === BEAT_DIFFUSION_FORMAT ? stage : null;
}

// The structure writer goes one beat at a time with one or two rows, so each
// call is too small for a GPU: on WebGPU every call costs about the same fixed
// time, and the writer took 3-5x longer than on the CPU. With a GPU it runs on
// CPU sessions of its graphs (writer, writer memory, head), the rest on the GPU.
// Its calls are small enough that two threads beat one per core.
const WRITER_ONLY_KEYS = new Set(["writerMemory", "writerStep"]);
const WRITER_KEYS = ["writerMemory", "writerStep", "head"];
const WRITER_THREADS = 2;

export async function loadBeatDiffusion(manifest, device = "cpu", log = null) {
  const stage = beatDiffusionStage(manifest);
  if (!stage) throw new Error("not a beat-diffusion model manifest");
  const lanes = stage.modelConfig?.structureLane !== false;
  const sessions = {};
  for (const [key, role] of Object.entries(BEAT_DIFFUSION_ROLES)) {
    if (WRITER_ONLY_KEYS.has(key)) continue;
    const options = { device, log };
    if (GPU_OUTPUTS[key]) options.preferredOutputLocation = GPU_OUTPUTS[key];
    sessions[key] = await createGraphSession(manifest, role, options);
  }
  let writerSessions = sessions;
  if (lanes) {
    if (sessionDevice(sessions.head, device) !== "cpu") {
      writerSessions = { ...sessions };
      for (const key of WRITER_KEYS) {
        writerSessions[key] = await createGraphSession(manifest, BEAT_DIFFUSION_ROLES[key], { device: "cpu", threads: WRITER_THREADS, log });
      }
    } else {
      for (const key of WRITER_ONLY_KEYS) {
        sessions[key] = await createGraphSession(manifest, BEAT_DIFFUSION_ROLES[key], { device: "cpu", log });
      }
    }
  }
  const tables = await loadTables(manifest, stage.tables.file);
  return { sessions, writerSessions, tables, config: stage.modelConfig };
}

function isTensorLike(v) {
  return v != null && typeof v === "object" && typeof v.location === "string" && typeof v.getData === "function";
}

async function cpuData(t) {
  return t.location === "cpu" || !t.location ? t.data : t.getData(true);
}

// Rows `rows` of a CPU cache [layers, batch, heads, length, headDim].
function gatherCacheRows(cache, rows) {
  const [layers, batch, heads, length, headDim] = cache.dims;
  const block = heads * length * headDim;
  const data = cache.data;
  const out = new Float32Array(layers * rows.length * block);
  for (let l = 0; l < layers; l += 1) {
    rows.forEach((r, i) => out.set(data.subarray((l * batch + r) * block, (l * batch + r + 1) * block), (l * rows.length + i) * block));
  }
  return tensor("float32", out, [layers, rows.length, heads, length, headDim]);
}

let gpuGatherSession = null;
onSessionReset(() => { gpuGatherSession = null; });
async function gatherGpuRows(k, v, rows) {
  if (!gpuGatherSession) {
    gpuGatherSession = createRawSession(kvCacheGatherGraph(), {
      executionProviders: ["webgpu"],
      preferredOutputLocation: { k_out: "gpu-buffer", v_out: "gpu-buffer" },
    });
  }
  const out = await runSession(await gpuGatherSession, {
    past_k: k,
    past_v: v,
    rows: tensor("int64", BigInt64Array.from(rows, (r) => BigInt(r)), [rows.length]),
  });
  return { k: out.k_out, v: out.v_out };
}

function int64(values, dims) {
  const arr = new BigInt64Array(values.length);
  for (let i = 0; i < values.length; i += 1) arr[i] = BigInt(values[i]);
  return tensor("int64", arr, dims);
}

function tableRow(tables, name) {
  const entry = tables.get(name);
  if (!entry) throw new Error(`beat diffusion tables: ${name} missing`);
  return entry.data;
}

// PAD-filled (n, width) tokens, width = longest (at least 1, at most maxLen), and lengths.
function padRows(beats, maxLen) {
  let width = 1;
  for (const b of beats) width = Math.max(width, b.length);
  width = Math.min(maxLen, width);
  const tokens = new Array(beats.length * width).fill(PAD_TOKEN);
  const lengths = beats.map((b, i) => {
    const n = Math.min(b.length, width);
    for (let j = 0; j < n; j += 1) tokens[i * width + j] = b[j];
    return n;
  });
  return { tokens, lengths, width };
}

// float32 log-softmax in the reference's recipe: exp and a left-to-right sum
// in float64, the sum and its log rounded to float32. Blocked (-Infinity)
// entries add exact zeros, so they are skipped.
function logSoftmaxInto(row, out) {
  let max = -Infinity;
  for (let i = 0; i < row.length; i += 1) if (row[i] > max) max = row[i];
  let total = 0;
  for (let i = 0; i < row.length; i += 1) {
    const s = fround(row[i] - max);
    out[i] = s;
    if (s !== -Infinity) total += Math.exp(s);
  }
  const lse = fround(Math.log(fround(total)));
  for (let i = 0; i < row.length; i += 1) out[i] = fround(out[i] - lse);
  return out;
}

function argmax(row) {
  let best = 0;
  let bestVal = -Infinity;
  for (let i = 0; i < row.length; i += 1) {
    if (row[i] > bestVal) {
      bestVal = row[i];
      best = i;
    }
  }
  return best;
}

function stableOrder(values, descending) {
  const idx = Array.from(values, (_, i) => i);
  idx.sort((a, b) => {
    if (values[a] !== values[b]) return descending ? values[b] - values[a] : values[a] - values[b];
    return a - b;
  });
  return idx;
}

// The nucleus: the first indices of stableOrder(probs, true) whose
// probabilities reach topP. It is nearly always a handful of tokens, so they
// are picked one at a time (the largest left, the lower index on a tie) and
// the whole row is sorted only when that runs long. Sorting every row took
// about a fifth of a generation's time.
const PICK_LIMIT = 16;

function topPIndices(probs, topP) {
  const n = probs.length;
  const taken = new Uint8Array(n);
  const indices = [];
  let cum = 0;
  let order = null;
  for (let k = 0; k < n; k += 1) {
    let next;
    if (k < PICK_LIMIT) {
      let best = -Infinity;
      next = -1;
      for (let i = 0; i < n; i += 1) {
        if (!taken[i] && probs[i] > best) {
          best = probs[i];
          next = i;
        }
      }
      taken[next] = 1;
    } else {
      if (!order) order = stableOrder(probs, true);
      next = order[k];
    }
    const p = probs[next];
    if (k > 0 && !(cum < topP)) break;
    if (p <= 0 && k > 0) break;
    indices.push(next);
    cum += p;
  }
  return indices;
}

// Temperature + top-p sampling over one row (blocked = -Infinity).
export function sampleRow(row, temperature, topP, rng) {
  const t = Math.max(temperature, 1e-8);
  let max = -Infinity;
  for (let i = 0; i < row.length; i += 1) if (row[i] > max) max = row[i];
  const probs = new Float64Array(row.length);
  let sum = 0;
  for (let i = 0; i < row.length; i += 1) {
    if (row[i] === -Infinity) continue;
    probs[i] = Math.exp((row[i] - max) / t);
    sum += probs[i];
  }
  for (let i = 0; i < probs.length; i += 1) probs[i] /= sum;
  let indices = null;
  if (topP > 0 && topP < 1) {
    indices = topPIndices(probs, topP);
  } else {
    indices = [];
    for (let i = 0; i < probs.length; i += 1) if (probs[i] > 0) indices.push(i);
  }
  let keptSum = 0;
  for (const i of indices) keptSum += probs[i];
  let r = rng.nextFloat() * keptSum;
  for (const i of indices) {
    r -= probs[i];
    if (r < 0) return i;
  }
  return indices[indices.length - 1];
}

export class BeatDiffusionDecoder {
  constructor({ sessions, writerSessions = null, tables, config }) {
    this.s = sessions;
    this.w = writerSessions || sessions;
    this.d = Number(config.dModel);
    this.nhead = Number(config.nhead);
    this.headDim = Number(config.headDim);
    this.headLayers = Number(config.headLayers);
    this.writerLayers = Number(config.writerLayers);
    this.maxBeatTokens = Number(config.maxBeatTokens);
    this.maxLaneTokens = Number(config.maxLaneTokens);
    this.vocab = Number(config.vocabSize);
    this.instrument = String(config.instrument || "guitar");
    this.structureLane = config.structureLane !== false;
    // the writer hears how many beats ago its last lane holding this token
    // was (the drum fill writer: its fill activations)
    this.writerGapToken = config.writerGapToken == null ? null : Number(config.writerGapToken);
    this.writerGapBins = Number(config.writerGapBins || 64);
    // drums: each beat's fill lane goes after its notes
    this.mergeLanes = config.instrument === DRUM_INSTRUMENT
      ? (notes, lanes) => notes.map((beat, b) => mergeFillLane(beat, lanes[b]))
      : mergeLanes;
    // which tokens the repeats check counts as a bar's notes (vocals: every
    // POS and vocal token, as for drums; the drum token format decides which
    // of its tokens a beat holds)
    this.isNoteLevel = config.instrument === DRUM_INSTRUMENT ? drumNoteLevelFor(config.tokenFormat)
      : config.instrument === "vocals" ? (t) => t >= POS_BASE && t < this.vocab : undefined;
    // the drum model's head graph has no lane input
    const headInputs = this.s.head.inputNames;
    this.headLane = Array.isArray(headInputs) ? headInputs.includes("lane") : this.structureLane;
    this.maskEmbedding = tableRow(tables, "mask_embedding");
    const allowedNotes = tableRow(tables, "allowed_notes");
    this.blocked = { [LANE_NOTES]: Uint8Array.from(allowedNotes, (v) => (v > 0 ? 0 : 1)) };
    if (this.structureLane) {
      this.laneMaskEmbedding = tableRow(tables, "lane_mask_embedding");
      this.writerBos = tableRow(tables, "writer_bos");
      this.blocked[LANE_STRUCTURE] = Uint8Array.from(tableRow(tables, "allowed_structure"), (v) => (v > 0 ? 0 : 1));
    }
    this.contentCache = { [LANE_NOTES]: new Map(), [LANE_STRUCTURE]: new Map() };
    this.calls = { content: 0, states: 0, head: 0, writer: 0 };
    this.carryBack = config.headCarry ? Number(config.carryBack || 8) : 0;
    if (this.carryBack) {
      this.carryKind = tableRow(tables, "carry_kind");
      this.carryNote = tableRow(tables, "carry_note");
      this.carryTick = tableRow(tables, "carry_tick");
    }
  }

  // A beat's last onset for the carry: whether it has a note, the note (0-31,
  // 31 = open) and its position (0-47). Read from the beat's first
  // maxBeatTokens tokens, as the model's padded rows hold them.
  onsetOf(beat) {
    const t = beat.length > this.maxBeatTokens ? beat.slice(0, this.maxBeatTokens) : beat;
    let last = -1;
    for (let j = 0; j < t.length; j += 1) if (t[j] >= NOTE_BASE && t[j] <= OPEN_TOKEN) last = j;
    let pos = -1;
    for (let j = 0; j <= last; j += 1) if (t[j] >= POS_BASE && t[j] < NOTE_BASE) pos = j;
    const first = t.length ? t[0] : PAD_TOKEN;
    const clamp = (v, hi) => (v < 0 ? 0 : v > hi ? hi : v);
    return {
      has: last >= 0,
      note: clamp((last >= 0 ? t[last] : first) - NOTE_BASE, OPEN_TOKEN - NOTE_BASE),
      tick: clamp((pos >= 0 ? t[pos] : first) - POS_BASE, NOTE_BASE - POS_BASE - 1),
    };
  }

  // Adds the carry to note-lane head states (cond rows, then uncond rows) of
  // beats `rows`, in place. beats: every beat's tokens, null = hidden; only
  // visible beats are read.
  addCarry(states, beats, rows) {
    if (!this.carryBack) return states;
    const d = this.d;
    const R = rows.length;
    const copies = states.length / (R * d);
    const vec = new Float32Array(d);
    for (let r = 0; r < R; r += 1) {
      const i = rows[r];
      let kind = CARRY_NONE;
      let found = null;
      for (let k = 1; k <= this.carryBack; k += 1) {
        if (i - k < 0) break;
        const prev = beats[i - k];
        if (prev == null) { kind = CARRY_HIDDEN; break; }
        const onset = this.onsetOf(prev);
        if (onset.has) { kind = 1 + k; found = onset; break; }
      }
      for (let j = 0; j < d; j += 1) vec[j] = this.carryKind[kind * d + j];
      if (found) {
        for (let j = 0; j < d; j += 1) {
          vec[j] = fround(vec[j] + fround(this.carryNote[found.note * d + j] + this.carryTick[found.tick * d + j]));
        }
      }
      for (let c = 0; c < copies; c += 1) {
        const base = (c * R + r) * d;
        for (let j = 0; j < d; j += 1) states[base + j] = fround(states[base + j] + vec[j]);
      }
    }
    return states;
  }

  // ----- graph helpers ----------------------------------------------
  async contents(beats, lane) {
    const cache = this.contentCache[lane];
    const missing = [];
    const seen = new Set();
    for (const beat of beats) {
      const key = beat.join(",");
      if (!cache.has(key) && !seen.has(key)) {
        seen.add(key);
        missing.push(beat);
      }
    }
    if (missing.length) {
      const { tokens, width } = padRows(missing, lane === LANE_STRUCTURE ? this.maxLaneTokens : this.maxBeatTokens);
      const out = await runSession(this.s.content, {
        tokens: int64(tokens, [missing.length, width]),
        lane: int64(new Array(missing.length).fill(lane), [missing.length]),
      });
      this.calls.content += 1;
      const data = await cpuData(out.content);
      missing.forEach((beat, i) => cache.set(beat.join(","), data.slice(i * this.d, (i + 1) * this.d)));
    }
    return beats.map((beat) => cache.get(beat.join(",")));
  }

  // (1, N, d): each beat's note content (or the mask) + its lane content (or the lane mask).
  async contentRows(beats, lanes) {
    const n = beats.length;
    const d = this.d;
    const notes = new Float32Array(n * d);
    for (let i = 0; i < n; i += 1) notes.set(this.maskEmbedding, i * d);
    let shown = beats.map((b, i) => (b ? i : -1)).filter((i) => i >= 0);
    let vecs = await this.contents(shown.map((i) => beats[i]), LANE_NOTES);
    shown.forEach((i, k) => notes.set(vecs[k], i * d));
    if (!this.structureLane) return tensor("float32", notes, [1, n, d]);
    const lane = new Float32Array(n * d);
    for (let i = 0; i < n; i += 1) lane.set(this.laneMaskEmbedding, i * d);
    shown = lanes.map((b, i) => (b ? i : -1)).filter((i) => i >= 0);
    vecs = await this.contents(shown.map((i) => lanes[i]), LANE_STRUCTURE);
    shown.forEach((i, k) => lane.set(vecs[k], i * d));
    for (let i = 0; i < notes.length; i += 1) notes[i] = fround(notes[i] + lane[i]);
    return tensor("float32", notes, [1, n, d]);
  }

  // Float32Array (B * R, d): cond rows, then uncond rows.
  async beatStates(audio, beats, lanes, prefixes, rows) {
    const out = await runSession(this.s.states, {
      audio_states: audio,
      content: await this.contentRows(beats, lanes),
      prefix: prefixes,
      rows: int64(rows, [rows.length]),
    });
    this.calls.states += 1;
    return Float32Array.from(await cpuData(out.states));
  }

  headFeeds(feeds) {
    if (!this.headLane) delete feeds.lane;
    return feeds;
  }

  emptyCache(layers, rows) {
    return tensor("float32", new Float32Array(0), [layers, rows, this.nhead, 0, this.headDim]);
  }

  // Row r's logits at one position, guided when there are uncond rows.
  guidedRow(logits, r, nRows, rowsTotal, pos, positions, guidance, out) {
    const V = this.vocab;
    const cond = (r * positions + pos) * V;
    if (rowsTotal === nRows) {
      for (let i = 0; i < V; i += 1) out[i] = logits[cond + i];
    } else {
      const uncond = ((r + nRows) * positions + pos) * V;
      const w = fround(guidance);
      for (let i = 0; i < V; i += 1) {
        const u = logits[uncond + i];
        out[i] = fround(u + fround(w * fround(logits[cond + i] - u)));
      }
    }
    return out;
  }

  // One beat per state row (rows or 2 x rows with guidance), all in `lane`.
  // Returns the token lists and each beat's mean log-prob (END included)
  // under the guided, untempered distribution.
  //
  // Rows are independent, so a row whose beat has ended leaves the batch (its
  // state, lane and cache rows dropped) once a quarter of the batch is done:
  // beats end at very different lengths, and about half of the row-steps were
  // spent on ended beats.
  async sampleBeats(states, rowsTotal, lane, { temperature, topP, rng, guidance }, head = this.s.head) {
    const nRows = guidance === 1.0 ? rowsTotal : rowsTotal / 2;
    const copies = rowsTotal / nRows;
    const rowMax = lane === LANE_STRUCTURE ? this.maxLaneTokens : this.maxBeatTokens;
    const blocked = this.blocked[lane];
    const V = this.vocab;
    const d = this.d;
    // active[k]: the beat in batch row k (cond rows; the uncond copy is k + nActive)
    let active = Array.from({ length: nRows }, (_, r) => r);
    let nActive = nRows;
    let batch = rowsTotal;
    let stateT = tensor("float32", states, [rowsTotal, d]);
    let laneT = int64(new Array(rowsTotal).fill(lane), [rowsTotal]);
    let pastK = this.emptyCache(this.headLayers, rowsTotal);
    let pastV = this.emptyCache(this.headLayers, rowsTotal);
    const beats = Array.from({ length: nRows }, () => []);
    const done = new Uint8Array(nRows);
    const logprob = new Float32Array(nRows);
    const count = new Float32Array(nRows);
    let feed = new BigInt64Array(rowsTotal).fill(BigInt(PAD_TOKEN));
    const row = new Float32Array(V);
    const lp = new Float32Array(V);
    const greedy = !(temperature > 0);
    try {
      for (let step = 0; step <= rowMax; step += 1) {
        const out = await runSession(head, this.headFeeds({
          state: stateT,
          lane: laneT,
          tokens: tensor("int64", feed, [batch, 1]),
          past_k: pastK,
          past_v: pastV,
        }));
        this.calls.head += 1;
        disposeGpuTensor(pastK);
        disposeGpuTensor(pastV);
        pastK = out.present_k;
        pastV = out.present_v;
        const logits = await cpuData(out.logits);
        let allDone = true;
        let nDone = 0;
        for (let k = 0; k < nActive; k += 1) {
          const r = active[k];
          if (done[r]) {
            nDone += 1;
            feed[k] = BigInt(PAD_TOKEN);
            if (copies === 2) feed[k + nActive] = BigInt(PAD_TOKEN);
            continue;
          }
          this.guidedRow(logits, k, nActive, batch, 0, 1, guidance, row);
          for (let i = 0; i < V; i += 1) if (blocked[i]) row[i] = -Infinity;
          if (step >= rowMax) {
            row.fill(-Infinity);
            row[BEAT_END_TOKEN] = 0;
          }
          logSoftmaxInto(row, lp);
          const choice = greedy ? argmax(row) : sampleRow(row, temperature, topP, rng);
          logprob[r] = fround(logprob[r] + lp[choice]);
          count[r] = fround(count[r] + 1);
          if (choice === BEAT_END_TOKEN) {
            done[r] = 1;
            nDone += 1;
          } else {
            beats[r].push(choice);
            allDone = false;
          }
          feed[k] = BigInt(choice);
          if (copies === 2) feed[k + nActive] = BigInt(choice);
        }
        if (allDone) break;
        if (nDone > 0 && nDone * 4 >= nActive && step < rowMax) {
          const keep = [];
          for (let k = 0; k < nActive; k += 1) if (!done[active[k]]) keep.push(k);
          const rows = copies === 2 ? [...keep, ...keep.map((k) => k + nActive)] : keep;
          const kept = await this.keepRows({ state: stateT, lane: laneT, feed, k: pastK, v: pastV }, rows, d);
          disposeGpuTensor(pastK);
          disposeGpuTensor(pastV);
          ({ state: stateT, lane: laneT, feed, k: pastK, v: pastV } = kept);
          active = keep.map((k) => active[k]);
          nActive = active.length;
          batch = rows.length;
        }
      }
    } finally {
      disposeGpuTensor(pastK);
      disposeGpuTensor(pastV);
    }
    const confidence = new Float32Array(nRows);
    for (let r = 0; r < nRows; r += 1) confidence[r] = fround(logprob[r] / Math.max(count[r], 1));
    return { beats, confidence };
  }

  // The batch rows `rows` (in order) of a head step's inputs and caches.
  // Caches [layers, batch, heads, length, headDim] on the CPU are copied; on a
  // GPU they are gathered there.
  async keepRows({ state, lane, feed, k, v }, rows, d) {
    const stateData = state.data;
    const nextState = new Float32Array(rows.length * d);
    rows.forEach((r, i) => nextState.set(stateData.subarray(r * d, (r + 1) * d), i * d));
    const laneData = lane.data;
    const nextFeed = BigInt64Array.from(rows, (r) => feed[r]);
    const out = {
      state: tensor("float32", nextState, [rows.length, d]),
      lane: tensor("int64", BigInt64Array.from(rows, (r) => laneData[r]), [rows.length]),
      feed: nextFeed,
    };
    if (k.location === "gpu-buffer") {
      ({ k: out.k, v: out.v } = await gatherGpuRows(k, v, rows));
      return out;
    }
    out.k = gatherCacheRows(k, rows);
    out.v = gatherCacheRows(v, rows);
    return out;
  }

  // ----- the passes --------------------------------------------------
  async writeStructure(audio, beats, prefixes, batch, kw) {
    const n = beats.length;
    const d = this.d;
    const rows = Array.from({ length: n }, (_, i) => i);
    const states = await this.beatStates(audio, beats, new Array(n).fill(null), prefixes, rows);
    const mem = await runSession(this.w.writerMemory, { states: tensor("float32", states, [batch, n, d]) });
    let pastK = this.emptyCache(this.writerLayers, batch);
    let pastV = this.emptyCache(this.writerLayers, batch);
    let prev = new Float32Array(batch * d);
    for (let b = 0; b < batch; b += 1) prev.set(this.writerBos, b * d);
    const lanes = [];
    const gapToken = this.writerGapToken;
    let last = -1; // the last beat whose lane holds the gap token
    try {
      for (let t = 0; t < n; t += 1) {
        const feeds = {
          writer_base: mem.writer_base,
          prev: tensor("float32", prev, [batch, d]),
          cross_k: mem.cross_k,
          cross_v: mem.cross_v,
          past_k: pastK,
          past_v: pastV,
        };
        if (gapToken != null) {
          const gap = last >= 0 ? Math.min(t - last - 1, this.writerGapBins - 1) : this.writerGapBins;
          feeds.gap = int64(new Array(batch).fill(gap), [batch]);
        }
        const out = await runSession(this.w.writerStep, feeds);
        this.calls.writer += 1;
        disposeGpuTensor(pastK);
        disposeGpuTensor(pastV);
        pastK = out.present_k;
        pastV = out.present_v;
        const ws = Float32Array.from(await cpuData(out.writer_state));
        const { beats: sampled } = await this.sampleBeats(ws, batch, LANE_STRUCTURE, kw, this.w.head);
        lanes.push(sampled[0]);
        if (gapToken != null && sampled[0].includes(gapToken)) last = t;
        const [content] = await this.contents([sampled[0]], LANE_STRUCTURE);
        prev = new Float32Array(batch * d);
        for (let b = 0; b < batch; b += 1) prev.set(content, b * d);
        if (kw.onStep) kw.onStep(t + 1, n, lanes);
      }
    } finally {
      disposeGpuTensor(pastK);
      disposeGpuTensor(pastV);
      disposeGpuTensor(mem.writer_base);
      disposeGpuTensor(mem.cross_k);
      disposeGpuTensor(mem.cross_v);
    }
    return lanes;
  }

  // Head-carry models never commit two neighbouring beats in one step, so a
  // beat's first note is written after the beat before it is final or with
  // that beat still hidden (the carry says which); they keep stepping past
  // `steps` until every beat is filled.
  async fill(audio, beatsIn, lanes, prefixes, batch, { steps, gumbelScale, ...kw }) {
    const beats = beatsIn.slice();
    const total = beats.filter((b) => b == null).length;
    const nSteps = Math.max(1, steps);
    const noAdjacent = this.carryBack > 0;
    for (let step = 0; ; step += 1) {
      const hidden = [];
      beats.forEach((b, i) => { if (b == null) hidden.push(i); });
      if (!hidden.length || (step >= nSteps && !noAdjacent)) break;
      const keepHidden = step >= steps ? 0 : Math.floor(total * Math.cos(Math.PI / 2 * (step + 1) / nSteps));
      const nCommit = Math.max(1, hidden.length - keepHidden);
      const states = this.addCarry(await this.beatStates(audio, beats, lanes, prefixes, hidden), beats, hidden);
      const { beats: sampled, confidence } = await this.sampleBeats(states, hidden.length * batch, LANE_NOTES, kw);
      const raw = kw.onStep ? Float32Array.from(confidence) : null;
      const noiseScale = gumbelScale * Math.max(0, 1.0 - (step + 1) / nSteps);
      if (noiseScale > 0 && nCommit < hidden.length) {
        const w = fround(noiseScale);
        for (let k = 0; k < hidden.length; k += 1) {
          const u = Math.min(Math.max(kw.rng.nextFloat(), 1e-9), 1 - 1e-9);
          confidence[k] = fround(confidence[k] + fround(w * fround(-Math.log(-Math.log(u)))));
        }
      }
      const order = stableOrder(confidence, true);
      let chosen = order.slice(0, nCommit);
      if (noAdjacent) {
        const taken = new Set();
        chosen = [];
        for (const k of order) {
          if (chosen.length === nCommit) break;
          if (taken.has(hidden[k] - 1) || taken.has(hidden[k] + 1)) continue;
          taken.add(hidden[k]);
          chosen.push(k);
        }
      }
      for (const k of chosen) beats[hidden[k]] = sampled[k];
      // detail for the live score: every hidden beat's proposal and its
      // confidence before the noise, and the beats committed this step
      const shownTotal = Math.max(nSteps, step + 1);
      if (kw.onStep) kw.onStep(step + 1, shownTotal, beats, { hidden, sampled, confidence: raw, committed: chosen.map((k) => hidden[k]) });
    }
    return beats.map((b) => (b == null ? [] : b));
  }

  async scoreBeats(audio, beats, lanes, prefixes, batch, guidance, stride = 8) {
    const n = beats.length;
    const V = this.vocab;
    const { tokens: tokensAll, lengths, width } = padRows(beats, this.maxBeatTokens);
    const scores = new Float32Array(n);
    const blocked = this.blocked[LANE_NOTES];
    const row = new Float32Array(V);
    const lp = new Float32Array(V);
    const positions = width + 1;
    for (let offset = 0; offset < stride; offset += 1) {
      const rows = [];
      for (let i = offset; i < n; i += stride) rows.push(i);
      if (!rows.length) continue;
      const shown = beats.map((b, i) => (i % stride === offset ? null : b));
      const states = this.addCarry(await this.beatStates(audio, shown, lanes, prefixes, rows), shown, rows);
      const R = rows.length;
      const rowsTotal = R * batch;
      const feed = new BigInt64Array(rowsTotal * positions).fill(BigInt(PAD_TOKEN));
      for (let copy = 0; copy < batch; copy += 1) {
        rows.forEach((beat, r) => {
          for (let j = 0; j < width; j += 1) feed[(copy * R + r) * positions + 1 + j] = BigInt(tokensAll[beat * width + j]);
        });
      }
      const empty = this.emptyCache(this.headLayers, rowsTotal);
      const out = await runSession(this.s.head, this.headFeeds({
        state: tensor("float32", states, [rowsTotal, this.d]),
        lane: int64(new Array(rowsTotal).fill(LANE_NOTES), [rowsTotal]),
        tokens: tensor("int64", feed, [rowsTotal, positions]),
        past_k: empty,
        past_v: this.emptyCache(this.headLayers, rowsTotal),
      }));
      this.calls.head += 1;
      disposeGpuTensor(out.present_k);
      disposeGpuTensor(out.present_v);
      const logits = await cpuData(out.logits);
      rows.forEach((beat, r) => {
        const len = lengths[beat];
        let sum = 0;
        for (let p = 0; p <= len; p += 1) {
          const target = p < len ? tokensAll[beat * width + p] : BEAT_END_TOKEN;
          this.guidedRow(logits, r, R, rowsTotal, p, positions, guidance, row);
          for (let i = 0; i < V; i += 1) if (blocked[i]) row[i] = -Infinity;
          logSoftmaxInto(row, lp);
          sum = fround(sum + lp[target]);
        }
        scores[beat] = fround(sum / fround(len + 1));
      });
    }
    return scores;
  }

  // prefix: [DIFF, knobs..., flags] without BOS. Returns the chart event stream.
  async generate({
    audioStates, nBeats, prefix, uncondPrefix = null, guidanceScale = 1.0,
    temperature = 0.95, topP = 0.98, rng = null, barStarts = null,
    structureOrder = SAMPLER_DEFAULTS.structureOrder,
    draftSteps = SAMPLER_DEFAULTS.draftSteps,
    reviseRounds = SAMPLER_DEFAULTS.reviseRounds,
    reviseFraction = SAMPLER_DEFAULTS.reviseFraction,
    reviseSteps = SAMPLER_DEFAULTS.reviseSteps,
    gumbelScale = SAMPLER_DEFAULTS.gumbelScale,
    laneTemperature = null, laneTopP = null,
    laneWriter = null, // async () -> { lanes, noteLanes }: writes the structure instead of the writer
    onProgress = null, onDetail = null, trace = null,
  }) {
    const cond = prefix.filter((t) => t !== BOS_TOKEN);
    const guidance = uncondPrefix && guidanceScale !== 1.0 ? Number(guidanceScale) : 1.0;
    const prefixRows = guidance === 1.0 ? [cond] : [cond, uncondPrefix.filter((t) => t !== BOS_TOKEN)];
    if (new Set(prefixRows.map((r) => r.length)).size !== 1) {
      throw new Error("the cond and uncond prefixes must have the same length");
    }
    const batch = prefixRows.length;
    const prefixes = int64(prefixRows.flat(), [batch, cond.length]);
    const greedy = !(temperature > 0) && !(gumbelScale > 0);
    if (!greedy && !rng) throw new Error("beat diffusion: sampling needs an rng");
    const n = nBeats;
    const bars = barSpans(
      barStarts && barStarts.length ? barStarts : Array.from({ length: Math.ceil(n / 4) }, (_, i) => i * 4), n,
    );
    // progress: the writer's beats, the draft steps, each revision's scoring and refill
    // (the section model writes the structure in about a second: counted as a draft step)
    const units = { structure: this.structureLane ? (laneWriter ? Math.max(1, n / 8) : n) : 0, draft: draftSteps * Math.max(1, n / 8), revise: reviseRounds * (8 + reviseSteps) * Math.max(1, n / 16) };
    const totalUnits = units.structure + units.draft + units.revise;
    const report = (phase, before, frac, beats) => {
      if (onProgress) onProgress({ phase, fraction: Math.min(1, (before + frac) / totalUnits), beats });
    };
    // onDetail gets each step as it happens, for the live score:
    // layout {written, lanes}, step {round, step, total, hidden, sampled,
    // confidence, committed}, check {round}, redraw {round, picked, repeats}
    const detail = (event) => { if (onDetail) onDetail(event); };
    const writerStep = (before, beatsNow) => (t, total, lanesNow) => {
      if (t % 16 === 0 || t === n) report("structure", before, t, beatsNow);
      detail({ kind: "layout", written: t, total, lanes: lanesNow });
    };
    const fillStep = (round, onReport) => (s, total, current, info) => {
      onReport(s, total, current);
      detail({ kind: "step", round, step: s, total, ...info });
    };
    const kw = { temperature, topP, rng, guidance };
    const laneKw = {
      ...kw,
      temperature: laneTemperature == null ? temperature : laneTemperature,
      topP: laneTopP == null ? topP : laneTopP,
    };
    const empty = new Array(n).fill(null);
    let beats;
    let lanes;
    let markerLanes = null;
    if (laneWriter && !(this.structureLane && structureOrder === "first")) {
      throw new Error("laneWriter needs a structure-lane model drafting in order first");
    }
    if (!this.structureLane) {
      lanes = empty;
      beats = await this.fill(audioStates, empty, lanes, prefixes, batch, {
        ...kw, steps: draftSteps, gumbelScale,
        onStep: fillStep(0, (s, total, current) => report("draft", 0, (units.draft * s) / total, current)),
      });
    } else if (structureOrder === "first") {
      if (laneWriter) {
        // the section model writes the structure: the notes are charted in
        // its lane with v2 labels, the markers keep its own
        const written = await laneWriter();
        lanes = written.noteLanes;
        markerLanes = written.lanes;
        report("structure", 0, units.structure, null);
        detail({ kind: "layout", written: n, total: n, lanes: markerLanes });
      } else {
        lanes = await this.writeStructure(audioStates, empty, prefixes, batch, {
          ...laneKw, onStep: writerStep(0, null),
        });
      }
      beats = await this.fill(audioStates, empty, lanes, prefixes, batch, {
        ...kw, steps: draftSteps, gumbelScale,
        onStep: fillStep(0, (s, total, current) => report("draft", units.structure, (units.draft * s) / total, current)),
      });
    } else if (structureOrder === "notes_first") {
      beats = await this.fill(audioStates, empty, empty, prefixes, batch, {
        ...kw, steps: draftSteps, gumbelScale,
        onStep: fillStep(0, (s, total, current) => report("draft", 0, (units.draft * s) / total, current)),
      });
      lanes = await this.writeStructure(audioStates, beats, prefixes, batch, {
        ...laneKw, onStep: writerStep(units.draft, beats),
      });
    } else {
      throw new Error("structure-writer models draft in order first or notes_first");
    }
    const stream = (notes) => joinStream(cond, this.structureLane ? this.mergeLanes(notes, markerLanes || lanes) : notes);
    if (trace) {
      trace.draft = stream(beats);
      trace.revisedBars = [];
    }
    const roundUnits = units.revise / Math.max(1, reviseRounds);
    for (let round = 0; round < reviseRounds; round += 1) {
      const before = units.structure + units.draft + round * roundUnits;
      const fraction = reviseFraction / 2 ** round;
      detail({ kind: "check", round: round + 1 });
      const scores = await this.scoreBeats(audioStates, beats, lanes, prefixes, batch, guidance);
      const barScores = new Float32Array(bars.length);
      bars.forEach(([s, e], i) => {
        let sum = 0;
        for (let b = s; b < e; b += 1) sum = fround(sum + scores[b]);
        barScores[i] = fround(sum / fround(e - s));
      });
      report("revise", before, roundUnits / 2, beats);
      const nPick = Math.max(1, roundHalfEven(fraction * bars.length));
      const picked = new Set(stableOrder(barScores, false).slice(0, nPick));
      const weakest = new Set(picked);
      // exact repeats of a picked bar are re-masked with it, so the copies are charted together
      const byContent = new Map();
      bars.forEach(([s, e], i) => {
        const { key, hasNotes } = noteContent(beats, s, e, this.isNoteLevel);
        if (!hasNotes) return;
        if (!byContent.has(key)) byContent.set(key, []);
        byContent.get(key).push(i);
      });
      for (const group of byContent.values()) {
        if (group.some((i) => picked.has(i))) for (const i of group) picked.add(i);
      }
      const hidden = beats.slice();
      for (const i of picked) {
        const [s, e] = bars[i];
        for (let b = s; b < e; b += 1) hidden[b] = null;
      }
      detail({
        kind: "redraw",
        round: round + 1,
        picked: [...weakest].sort((a, b) => a - b).map((i) => bars[i]),
        repeats: [...picked].filter((i) => !weakest.has(i)).sort((a, b) => a - b).map((i) => bars[i]),
      });
      if (trace) trace.revisedBars.push([...picked].map((i) => bars[i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]));
      beats = await this.fill(audioStates, hidden, lanes, prefixes, batch, {
        ...kw, steps: reviseSteps, gumbelScale: 0,
        onStep: fillStep(round + 1, (s, total, current) => report("revise", before + roundUnits / 2, (roundUnits / 2) * (s / total), current)),
      });
    }
    return stream(beats);
  }

  // Inpaint an existing chart: `notes` and `lanes` (splitBeatStream of its
  // tokens) with the beats in `holes` ([start, end) spans) re-charted from the
  // audio, the rest of the chart as context on both sides. The structure is
  // never rewritten: the lanes stay as they are, as context and as the output
  // markers (conditionLanes, v2Lane(lanes) when a section model wrote the
  // markers, is what the notes are charted in). Same draft and revise passes
  // as generate, but only bars that overlap a hole are ever redrawn, and only
  // beats inside a hole are ever re-hidden: nothing outside the holes changes.
  // A model without a structure lane (bass: the markers sit inline in its
  // note tokens) needs only `notes`; its beats are used as they are, as in
  // generate.
  async inpaint({
    audioStates, nBeats, prefix, uncondPrefix = null, guidanceScale = 1.0,
    temperature = 0.95, topP = 0.98, rng = null, barStarts = null,
    notes, lanes, conditionLanes = null, holes = [],
    draftSteps = SAMPLER_DEFAULTS.draftSteps,
    reviseRounds = SAMPLER_DEFAULTS.reviseRounds,
    reviseFraction = SAMPLER_DEFAULTS.reviseFraction,
    reviseSteps = SAMPLER_DEFAULTS.reviseSteps,
    gumbelScale = SAMPLER_DEFAULTS.gumbelScale,
    onProgress = null, onDetail = null, trace = null,
  }) {
    if (!this.structureLane) {
      if (!Array.isArray(notes) || notes.length !== nBeats) {
        throw new Error("beat diffusion: inpainting needs the chart's notes for every beat");
      }
    } else if (!Array.isArray(notes) || !Array.isArray(lanes) || notes.length !== nBeats || lanes.length !== nBeats) {
      throw new Error("beat diffusion: inpainting needs the chart's notes and lanes for every beat");
    }
    const condLanes = this.structureLane ? (conditionLanes || lanes) : new Array(nBeats).fill(null);
    const cond = prefix.filter((t) => t !== BOS_TOKEN);
    const guidance = uncondPrefix && guidanceScale !== 1.0 ? Number(guidanceScale) : 1.0;
    const prefixRows = guidance === 1.0 ? [cond] : [cond, uncondPrefix.filter((t) => t !== BOS_TOKEN)];
    if (new Set(prefixRows.map((r) => r.length)).size !== 1) {
      throw new Error("the cond and uncond prefixes must have the same length");
    }
    const batch = prefixRows.length;
    const prefixes = int64(prefixRows.flat(), [batch, cond.length]);
    const greedy = !(temperature > 0) && !(gumbelScale > 0);
    if (!greedy && !rng) throw new Error("beat diffusion: sampling needs an rng");
    const n = nBeats;
    const bars = barSpans(
      barStarts && barStarts.length ? barStarts : Array.from({ length: Math.ceil(n / 4) }, (_, i) => i * 4), n,
    );
    const spans = [];
    for (const hole of holes) {
      const start = Math.max(0, Math.trunc(Number(hole && hole[0])));
      const end = Math.min(n, Math.trunc(Number(hole && hole[1])));
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) spans.push([start, end]);
    }
    const inHole = new Uint8Array(n);
    for (const [start, end] of spans) for (let b = start; b < end; b += 1) inHole[b] = 1;
    // the bars a redraw may ever touch: those overlapping a hole
    const holeBars = [];
    const holeBarSet = new Set();
    bars.forEach(([s, e], i) => {
      if (spans.some(([hs, he]) => hs < e && s < he)) {
        holeBars.push(i);
        holeBarSet.add(i);
      }
    });
    const units = { draft: draftSteps * Math.max(1, n / 8), revise: reviseRounds * (8 + reviseSteps) * Math.max(1, n / 16) };
    const totalUnits = units.draft + units.revise;
    const report = (phase, before, frac, beats) => {
      if (onProgress) onProgress({ phase, fraction: Math.min(1, (before + frac) / totalUnits), beats });
    };
    const detail = (event) => { if (onDetail) onDetail(event); };
    const fillStep = (round, onReport) => (s, total, current, info) => {
      onReport(s, total, current);
      detail({ kind: "step", round, step: s, total, ...info });
    };
    const kw = { temperature, topP, rng, guidance };
    let hidden = notes.map((beat, b) => (inHole[b] ? null : beat));
    let beats = await this.fill(audioStates, hidden, condLanes, prefixes, batch, {
      ...kw, steps: draftSteps, gumbelScale,
      onStep: fillStep(0, (s, total, current) => report("draft", 0, (units.draft * s) / total, current)),
    });
    const stream = (current) => joinStream(cond, this.structureLane ? this.mergeLanes(current, lanes) : current);
    if (trace) {
      trace.draft = stream(beats);
      trace.revisedBars = [];
    }
    const roundUnits = units.revise / Math.max(1, reviseRounds);
    for (let round = 0; round < reviseRounds && holeBars.length; round += 1) {
      const before = units.draft + round * roundUnits;
      const fraction = reviseFraction / 2 ** round;
      detail({ kind: "check", round: round + 1 });
      const scores = await this.scoreBeats(audioStates, beats, condLanes, prefixes, batch, guidance);
      const holeBarScores = new Float32Array(holeBars.length);
      holeBars.forEach((bar, k) => {
        const [s, e] = bars[bar];
        let sum = 0;
        for (let b = s; b < e; b += 1) sum = fround(sum + scores[b]);
        holeBarScores[k] = fround(sum / fround(e - s));
      });
      report("revise", before, roundUnits / 2, beats);
      const nPick = Math.min(holeBars.length, Math.max(1, roundHalfEven(fraction * holeBars.length)));
      const picked = new Set(stableOrder(holeBarScores, false).slice(0, nPick).map((k) => holeBars[k]));
      const weakest = new Set(picked);
      // exact repeats of a picked bar are re-masked with it, but only bars
      // that overlap a hole are ever added
      const byContent = new Map();
      bars.forEach(([s, e], i) => {
        const { key, hasNotes } = noteContent(beats, s, e, this.isNoteLevel);
        if (!hasNotes) return;
        if (!byContent.has(key)) byContent.set(key, []);
        byContent.get(key).push(i);
      });
      for (const group of byContent.values()) {
        if (group.some((i) => picked.has(i))) for (const i of group) if (holeBarSet.has(i)) picked.add(i);
      }
      hidden = beats.slice();
      for (const i of picked) {
        const [s, e] = bars[i];
        for (let b = s; b < e; b += 1) if (inHole[b]) hidden[b] = null;
      }
      detail({
        kind: "redraw",
        round: round + 1,
        picked: [...weakest].sort((a, b) => a - b).map((i) => bars[i]),
        repeats: [...picked].filter((i) => !weakest.has(i)).sort((a, b) => a - b).map((i) => bars[i]),
      });
      if (trace) trace.revisedBars.push([...picked].map((i) => bars[i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]));
      beats = await this.fill(audioStates, hidden, condLanes, prefixes, batch, {
        ...kw, steps: reviseSteps, gumbelScale: 0,
        onStep: fillStep(round + 1, (s, total, current) => report("revise", before + roundUnits / 2, (roundUnits / 2) * (s / total), current)),
      });
    }
    return stream(beats);
  }

  // The prefix rows a decode with guidance runs, as generate/inpaint build
  // them, for callers that score a decode's result afterwards.
  prefixFeeds(prefix, uncondPrefix, guidanceScale) {
    const cond = prefix.filter((t) => t !== BOS_TOKEN);
    const guidance = uncondPrefix && guidanceScale !== 1.0 ? Number(guidanceScale) : 1.0;
    const prefixRows = guidance === 1.0 ? [cond] : [cond, uncondPrefix.filter((t) => t !== BOS_TOKEN)];
    if (new Set(prefixRows.map((r) => r.length)).size !== 1) {
      throw new Error("the cond and uncond prefixes must have the same length");
    }
    return { prefixes: int64(prefixRows.flat(), [prefixRows.length, cond.length]), batch: prefixRows.length, guidance };
  }

  // One inpaint try with its per-hole score: runs inpaint(), then scores
  // every beat of the refilled chart (scoreBeats under the same prefixes) and
  // averages it over each hole's beats. `seam` in the app's result is that
  // mean; higher is better.
  async inpaintScored(options) {
    const { prefixes, batch, guidance } = this.prefixFeeds(options.prefix, options.uncondPrefix, options.guidanceScale);
    const tokens = await this.inpaint(options);
    // Split the refilled stream back into per-beat notes (and lanes) the way
    // this model's stream lays them out, so scoreBeats scores the exact
    // generated tokens: drums keep each beat's fill lane apart, bass (no
    // structure lane) keeps its inline markers inside the notes, guitar
    // splits the markers into lanes.
    let notes;
    if (this.instrument === DRUM_INSTRUMENT) {
      const beats = splitDrumStream(tokens);
      notes = this.structureLane ? beats.map((b) => splitFillLane(b)[0]) : beats;
    } else if (!this.structureLane) {
      notes = splitDrumStream(tokens);
    } else {
      notes = splitBeatStream(tokens).notes;
    }
    const condLanes = this.structureLane ? (options.conditionLanes || options.lanes) : new Array(notes.length).fill(null);
    const scores = await this.scoreBeats(options.audioStates, notes, condLanes, prefixes, batch, guidance);
    const holeScores = [];
    for (const hole of options.holes || []) {
      const start = Math.max(0, Math.trunc(Number(hole && hole[0])));
      const end = Math.min(notes.length, Math.trunc(Number(hole && hole[1])));
      let sum = 0;
      for (let b = start; b < end; b += 1) sum = fround(sum + scores[b]);
      holeScores.push(fround(sum / fround(Math.max(end - start, 1))));
    }
    return { tokens, holeScores };
  }
}

// The write front a windowed run reports for window w at its own progress
// `localFraction` (0..1): how many song beats are finished or being written,
// w.newStart + localFraction * (w.winEnd - w.newStart), clamped to [0, nBeats].
export function windowFront(w, localFraction, nBeats) {
  const k = Math.max(0, Math.min(1, Number(localFraction) || 0));
  const start = Math.max(0, Number(w && w.newStart) || 0);
  const end = Math.max(start, Number(w && w.winEnd) || 0);
  const n = Math.max(0, Number(nBeats) || 0);
  return Math.max(0, Math.min(n, start + k * (end - start)));
}

// A song longer than the model reads, decoded a window at a time: every
// window's slice of the beat mel is encoded on its own, the structure lanes
// come either precomputed for the whole song (`lanes`/`conditionLanes`, the
// windowed section model) or from the model's own writer run per window with
// the committed overlap spliced in, and each window inpaints its fresh beats
// with the committed beats before them as context. Window 0 charts its whole
// window; window w > 0 locks [offset, newStart) and charts [newStart, winEnd).
// The committed beats of all windows assemble one chart stream, token-exact
// per window (splitBeatStream is mergeLanes' inverse).
//
// `notes` (per-beat, with `holes` in global beat spans) charts an existing
// chart's holes instead of the whole song (the dev/test inpaint path);
// without it every beat is charted fresh. onProgress gets the song's beats so
// far (notes only, hidden beats null) plus `front`, how many beats from the
// song's start are finished or being written (never going backwards), and a
// `windowDone` flag on the report a finished window sends; onDetail gets the
// writer/draft/revise events with global beat indexes, plus a `window` event
// at each window's start and a finished one after the last, so the live board
// runs unchanged and can show which stretch is being worked on.
export async function generateWindowed(decoder, {
  sessions, beatMel, channels, nBeats, windows,
  prefix, uncondPrefix = null, guidanceScale = 1.0,
  temperature = 0.95, topP = 0.98, rng = null, barStarts = null,
  lanes = null, conditionLanes = null,
  notes = null, holes = null,
  laneTemperature = null, laneTopP = null,
  draftSteps = SAMPLER_DEFAULTS.draftSteps,
  reviseRounds = SAMPLER_DEFAULTS.reviseRounds,
  reviseFraction = SAMPLER_DEFAULTS.reviseFraction,
  reviseSteps = SAMPLER_DEFAULTS.reviseSteps,
  gumbelScale = SAMPLER_DEFAULTS.gumbelScale,
  onProgress = null, onDetail = null, log = null,
}) {
  const cond = prefix.filter((t) => t !== BOS_TOKEN);
  const guidance = uncondPrefix && guidanceScale !== 1.0 ? Number(guidanceScale) : 1.0;
  const prefixRows = guidance === 1.0 ? [cond] : [cond, uncondPrefix.filter((t) => t !== BOS_TOKEN)];
  if (new Set(prefixRows.map((r) => r.length)).size !== 1) {
    throw new Error("the cond and uncond prefixes must have the same length");
  }
  const batch = prefixRows.length;
  const prefixes = int64(prefixRows.flat(), [batch, cond.length]);
  const greedy = !(temperature > 0) && !(gumbelScale > 0);
  if (!greedy && !rng) throw new Error("beat diffusion: sampling needs an rng");
  const n = nBeats;
  const drums = decoder.instrument === DRUM_INSTRUMENT;
  const hasLane = decoder.structureLane;
  const markerLanes = lanes || (hasLane ? new Array(n).fill(null) : null);
  const condLanesAll = conditionLanes || markerLanes;
  // The committed chart so far: per-beat note tokens (and lanes) as inpaint
  // reads them, and the merged per-beat tokens the final stream holds.
  const committedNotes = notes
    ? notes.map((beat) => (beat == null ? null : beat))
    : new Array(n).fill(null);
  const committedLanes = hasLane ? (lanes ? lanes.slice() : new Array(n).fill(null)) : null;
  const finalBeats = notes ? notes.slice() : new Array(n).fill(null);
  // progress: the structure (precomputed lanes) plus every window's draft and revise
  const windowUnits = windows.map((w) =>
    draftSteps * Math.max(1, w.winLen / 8) + reviseRounds * (8 + reviseSteps) * Math.max(1, w.winLen / 16)
    + (hasLane && lanes == null ? w.winLen : 0));
  const structureUnits = lanes ? Math.max(1, n / 8) : 0;
  const totalUnits = structureUnits + windowUnits.reduce((a, b) => a + b, 0);
  // the write front so far: how many song beats are finished or being written
  let maxFront = 0;
  const report = (before, units, phase, fraction, localBeats, w, extra = null) => {
    if (!onProgress) return;
    const beats = new Array(n);
    for (let b = 0; b < n; b += 1) {
      if (b < w.newStart) beats[b] = committedNotes[b];
      else if (b >= w.offset && b < w.winEnd && localBeats) beats[b] = localBeats[b - w.offset];
      else beats[b] = null;
    }
    const want = extra && Number.isFinite(extra.front) ? extra.front : windowFront(w, fraction, n);
    maxFront = Math.max(maxFront, Math.max(0, Math.min(n, want)));
    onProgress({ phase, fraction: Math.min(1, (before + fraction * units) / totalUnits), beats, ...(extra || {}), front: maxFront });
  };
  const detail = (event) => { if (onDetail) onDetail(event); };
  if (lanes) {
    // the windowed section model wrote the structure: say so, as generate does
    if (onProgress && structureUnits) onProgress({ phase: "structure", fraction: structureUnits / totalUnits, beats: null, front: 0 });
    detail({ kind: "layout", written: n, total: n, lanes: markerLanes });
  }
  const laneKw = {
    temperature: laneTemperature == null ? temperature : laneTemperature,
    topP: laneTopP == null ? topP : laneTopP,
    rng, guidance,
  };
  const kw = { temperature, topP, rng, guidance };
  let before = structureUnits;
  for (let wi = 0; wi < windows.length; wi += 1) {
    const w = windows[wi];
    if (windows.length > 1) detail({ kind: "window", index: wi, total: windows.length, from: w.newStart, to: w.winEnd });
    let winPhase = "draft";
    const winLen = w.winLen;
    const ov = w.newStart - w.offset;
    const slice = sliceBeatMel(beatMel, channels, w.offset, winLen);
    const enc = await runSession(sessions.audio, {
      beat_mel: tensor("float32", slice, [1, winLen, channels, 80, 32]),
    });
    decoder.calls.states += 1;
    const audioStates = enc.audio_states;
    let windowLanes = null;
    try {
      if (hasLane) {
        if (lanes != null) {
          windowLanes = markerLanes.slice(w.offset, w.winEnd);
        } else {
          // the model's own writer, on this window; the committed overlap wins
          const written = await decoder.writeStructure(audioStates, new Array(winLen).fill(null), prefixes, batch, {
            ...laneKw,
            onStep: (t, total, lanesNow) => {
              detail({
                kind: "layout",
                written: w.offset + t,
                total: n,
                lanes: (committedLanes.slice(0, w.offset)).concat(lanesNow.slice(0, t)),
              });
            },
          });
          windowLanes = written.map((lane, i) => (i < ov ? committedLanes[w.offset + i] : lane));
          for (let b = w.newStart; b < w.winEnd; b += 1) {
            committedLanes[b] = windowLanes[b - w.offset];
          }
        }
      }
      // this window's fresh beats: the whole window on a full chart, the
      // hole beats of [newStart, winEnd) when refilling one
      const localNotes = new Array(winLen);
      for (let b = w.offset; b < w.winEnd; b += 1) {
        const beat = committedNotes[b];
        localNotes[b - w.offset] = beat == null ? null : beat;
      }
      const localHoles = [];
      if (holes) {
        for (const [start, end] of holes) {
          const lo = Math.max(w.newStart, start);
          const hi = Math.min(w.winEnd, end);
          if (hi > lo) localHoles.push([lo - w.offset, hi - w.offset]);
        }
      } else {
        localHoles.push(wi ? [ov, winLen] : [0, winLen]);
      }
      if (!localHoles.length) {
        // nothing to chart in this window (an inpaint hole elsewhere)
        before += windowUnits[wi];
        report(before, 0, "draft", 0, localNotes, w, { front: w.winEnd, windowDone: true });
        continue;
      }
      const localBars = shiftBarStarts(barStarts, w.offset, winLen);
      // what the notes are charted in: the whole song's conditioning lanes
      // when they were precomputed, else this window's written lanes
      const localCondLanes = hasLane
        ? (conditionLanes || lanes
          ? condLanesAll.slice(w.offset, w.winEnd).map((lane) => (lane == null ? [] : lane))
          : windowLanes)
        : null;
      const tokens = await decoder.inpaint({
        audioStates,
        nBeats: winLen,
        prefix,
        uncondPrefix,
        guidanceScale,
        temperature, topP, rng,
        barStarts: localBars,
        notes: localNotes,
        lanes: hasLane ? (lanes != null ? windowLanes : windowLanes.map((lane) => (lane == null ? [] : lane))) : localNotes.map(() => null),
        conditionLanes: hasLane ? localCondLanes : null,
        holes: localHoles,
        draftSteps, reviseRounds, reviseFraction, reviseSteps,
        gumbelScale: greedy ? 0 : gumbelScale,
        onProgress: (progress) => {
          winPhase = progress.phase;
          report(before, windowUnits[wi], progress.phase, progress.fraction, progress.beats, w);
        },
        onDetail: (event) => {
          if (event.kind === "layout") {
            if (lanes != null) return; // the whole structure was already laid out
            detail({ kind: "layout", written: w.offset + event.written, total: n, lanes: committedLanes.slice(0, w.offset).concat(event.lanes) });
          } else if (event.kind === "step") {
            detail({
              ...event,
              hidden: event.hidden.map((b) => b + w.offset),
              committed: event.committed.map((b) => b + w.offset),
            });
          } else if (event.kind === "redraw") {
            detail({
              ...event,
              picked: event.picked.map(([s, e]) => [s + w.offset, e + w.offset]),
              repeats: event.repeats.map(([s, e]) => [s + w.offset, e + w.offset]),
            });
          } else {
            detail(event);
          }
        },
      });
      // split the window's stream back into notes and lanes, commit the fresh beats
      let winNotes;
      let winLanes = null;
      if (hasLane && !drums) {
        const split = splitBeatStream(tokens);
        winNotes = split.notes;
        winLanes = split.lanes;
      } else if (drums && hasLane) {
        const beats = splitDrumStream(tokens);
        winNotes = beats.map((beat) => splitFillLane(beat)[0]);
        winLanes = beats.map((beat) => splitFillLane(beat)[1]);
      } else {
        winNotes = splitDrumStream(tokens);
      }
      for (let b = w.offset; b < w.winEnd; b += 1) {
        const local = b - w.offset;
        if (b < w.newStart) continue;
        committedNotes[b] = winNotes[local] || [];
        finalBeats[b] = winNotes[local] || [];
        if (hasLane && winLanes) committedLanes[b] = winLanes[local];
      }
      if (hasLane && winLanes) {
        // markers the window wrote for its committed overlap are already ours
        for (let b = w.offset; b < w.newStart; b += 1) {
          committedLanes[b] = committedLanes[b] || winLanes[b - w.offset];
        }
      }
      if (log) log(`beat diffusion: window [${w.offset},${w.winEnd}) charted [${w.newStart},${w.winEnd}) (${tokens.length} tokens)`);
      before += windowUnits[wi];
      // the window is done: report the front at its end, unthrottled, with its final beats
      report(before, 0, winPhase, 0, winNotes, w, { front: w.winEnd, windowDone: true });
    } finally {
      disposeGpuTensor(audioStates);
    }
  }
  if (windows.length > 1) detail({ kind: "window", index: windows.length, total: windows.length, from: n, to: n, finished: true });
  const merged = hasLane && !drums
    ? decoder.mergeLanes(finalBeats, committedLanes)
    : drums && hasLane
      ? finalBeats.map((beat, b) => mergeFillLane(beat, committedLanes[b]))
      : finalBeats;
  return joinStream(cond, merged);
}

// The audio states for a song's beat_mel [1, nBeats, C, 80, 32] (caller disposes).
export async function encodeAudio(sessions, beatMel, nBeats, channels) {
  return (await encodeAudioOutputs(sessions, beatMel, nBeats, channels)).states;
}

// The same, with the encoder output before audio_proj (audio_encoded, on the
// CPU) when the graph has it: the section model reads that. encoded is null
// for a graph without it.
export async function encodeAudioOutputs(sessions, beatMel, nBeats, channels) {
  const out = await runSession(sessions.audio, {
    beat_mel: tensor("float32", beatMel, [1, nBeats, channels, 80, 32]),
  });
  return { states: out.audio_states, encoded: out.audio_encoded || null };
}

export { isTensorLike };
