// Masked-diffusion Beat This (md_beat_this): beats and downbeats found by
// unmasking. Every frame of a 30 s chunk starts masked; each step the model
// sees the frames committed so far, and the most confident frames are
// committed, events and non-events at the same rate, with each new event's
// neighbours (within `tolerance` frames) committed as non-events. Chunks
// overlap by 500 frames and each is conditioned on the previous one's
// predictions there, except its last `discard` frames. A port of
// md_beat_this/diffusion.py (unmask) and inference.py (Spect2Frames,
// Audio2Beats) on three graphs: the log-mel, the audio frontend (once a chunk)
// and the token transformer (once a step). A graph may hold several ensemble
// members (`members` in the stage); their logits are averaged.

import { createGraphSession, tensor, runSession, sessionDevice } from "./runtime.mjs";
import { fusedAttentionGraph } from "./fusedAttention.mjs";
import { runChunkedMelGraph } from "./buildBeatMel.mjs";

export const MD_FORMAT = "md_beat_this_v1";

const DEFAULTS = Object.freeze({
  sampleRate: 22050, fps: 50, chunkSize: 1500, overlap: 500, border: 6, discard: 100, steps: 8, tolerance: 3,
  trim: { threshold: 1.5e-3, window: 0.1, hop: 0.05 },
  tokens: { MASK: 0, PAD: 1, NO_EVENT: 2, EVENT: 3 },
});

export function mdStage(manifest) {
  const md = manifest?.stages?.beat?.md;
  return md && md.format === MD_FORMAT ? md : null;
}

export function mdRecipe(manifest) {
  const md = mdStage(manifest);
  if (!md) throw new Error("This model has no masked-diffusion beat stage.");
  return {
    ...DEFAULTS,
    ...Object.fromEntries(Object.entries(md).filter(([, v]) => typeof v === "number")),
    trim: { ...DEFAULTS.trim, ...(md.trim || {}) },
    tokens: { ...DEFAULTS.tokens, ...(md.tokens || {}) },
  };
}

// On the CPU the frontend and the token transformer run with fused attention
// (most of their time went to the [chunk, chunk] score matrices).
export async function loadMdBeatSessions(manifest, device = "cpu", log = null) {
  const fused = { name: "fused-attention", rewrite: fusedAttentionGraph };
  const [mel, frontend, core] = await Promise.all(
    ["md-beat-mel", "md-beat-frontend", "md-beat-core"].map((role) => createGraphSession(manifest, role, {
      device, log, ...(role === "md-beat-mel" ? {} : { cpuGraph: fused }),
    })),
  );
  const devices = [frontend, core].map((session) => sessionDevice(session, device));
  return { mel, frontend, core, device: devices.includes("cpu") ? "cpu" : devices[0] || device };
}

// md_beat_this.preprocessing.rms_trim_bounds: from the first to the last
// window (`window` s every `hop` s) with an RMS of at least `threshold`.
export function rmsTrimBounds(signal, sampleRate, { threshold, window, hop }) {
  const windowSize = Math.trunc(window * sampleRate);
  const hopSize = Math.trunc(hop * sampleRate);
  if (signal.length < windowSize) return [0, signal.length];
  const limit = threshold * threshold;
  const active = (i) => {
    let sum = 0;
    const from = i * hopSize;
    for (let t = from; t < from + windowSize; t += 1) sum += signal[t] * signal[t];
    return sum / windowSize >= limit;
  };
  const count = Math.floor((signal.length - windowSize) / hopSize) + 1;
  let first = -1;
  for (let i = 0; i < count; i += 1) if (active(i)) { first = i; break; }
  if (first < 0) return [0, signal.length];
  let last = first;
  for (let i = count - 1; i > first; i -= 1) if (active(i)) { last = i; break; }
  return [first * hopSize, Math.min(last * hopSize + windowSize, signal.length)];
}

// inference.split_piece: `border` zero frames in front; chunks of chunkSize
// frames overlapping by `overlap`, the last shifted left to end with the piece.
export function mdChunkStarts(frames, { chunkSize, overlap, border }) {
  const padded = frames + border;
  if (padded <= chunkSize) return [0];
  const starts = [];
  for (let s = 0; s < padded - chunkSize; s += chunkSize - overlap) starts.push(s);
  starts.push(padded - chunkSize);
  return starts;
}

function chunkSpect(spect, frames, bins, start, { chunkSize, border }) {
  const out = new Float32Array(chunkSize * bins);
  for (let t = 0; t < chunkSize; t += 1) {
    const src = start + t - border;
    if (src >= 0 && src < frames) out.set(spect.subarray(src * bins, (src + 1) * bins), t * bins);
  }
  return out;
}

// inference.aggregate_prediction: each chunk gives the central
// chunkSize - overlap frames of its regular position.
export function mdAggregate(chunks, starts, frames, { chunkSize, overlap, border }) {
  const hop = chunkSize - overlap;
  const context = Math.floor((chunkSize - 1) / 2) - Math.floor((hop - 1) / 2) - border;
  const out = new Uint8Array(frames);
  chunks.forEach((chunk, i) => {
    const begin = i === 0 ? 0 : i * hop + context;
    const end = Math.min(frames, i === chunks.length - 1 ? frames : (i + 1) * hop + context);
    const shift = border - starts[i];
    for (let t = begin; t < end; t += 1) {
      const src = t + shift;
      if (src >= 0 && src < chunk.length) out[t] = chunk[src];
    }
  });
  return out;
}

// Python's round(): halves go to the even neighbour.
function roundHalfEven(x) {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

// near_events: candidates within `tolerance` frames of an event, not the events themselves.
function nearEvents(events, candidates, tolerance) {
  const n = events.length;
  const out = new Uint8Array(n);
  let last = -Infinity;
  const next = new Int32Array(n);
  let upcoming = Infinity;
  for (let i = n - 1; i >= 0; i -= 1) {
    if (events[i]) upcoming = i;
    next[i] = upcoming === Infinity ? -1 : upcoming;
  }
  for (let i = 0; i < n; i += 1) {
    if (events[i]) last = i;
    if (events[i] || !candidates[i]) continue;
    const ahead = next[i];
    if (i - last <= tolerance || (ahead >= 0 && ahead - i <= tolerance)) out[i] = 1;
  }
  return out;
}

// The `k` candidates with the highest values (largest = false: the lowest).
function topK(values, candidates, k, largest = true) {
  const picked = new Uint8Array(values.length);
  const idx = [];
  for (let i = 0; i < values.length; i += 1) if (candidates[i]) idx.push(i);
  const take = Math.min(k, idx.length);
  if (take <= 0) return picked;
  idx.sort((a, b) => (largest ? values[b] - values[a] : values[a] - values[b]) || a - b);
  for (let j = 0; j < take; j += 1) picked[idx[j]] = 1;
  return picked;
}

// predict_tokens: beat events are positive local maxima of the beat logits
// (within `tolerance`), downbeat events beat events with a positive downbeat logit.
function predictTokens(beatLogits, downLogits, tolerance, { EVENT, NO_EVENT }) {
  const n = beatLogits.length;
  const beat = new Uint8Array(n);
  const down = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    const v = beatLogits[i];
    if (!(v > 0)) continue;
    let max = -Infinity;
    for (let j = Math.max(0, i - tolerance); j <= Math.min(n - 1, i + tolerance); j += 1) {
      if (beatLogits[j] > max) max = beatLogits[j];
    }
    if (v === max) {
      beat[i] = EVENT;
      down[i] = downLogits[i] > 0 ? EVENT : NO_EVENT;
    }
  }
  for (let i = 0; i < n; i += 1) {
    if (!beat[i]) { beat[i] = NO_EVENT; down[i] = NO_EVENT; }
  }
  return { beat, down };
}

// select_frames: a budget of ceil(masked / remaining steps) frames, split
// between positive and negative logits by their counts, each the most confident.
function selectFrames(logits, masked, remainingSteps) {
  const n = logits.length;
  const positive = new Uint8Array(n);
  const negative = new Uint8Array(n);
  let nPos = 0, nNeg = 0;
  const confidence = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    confidence[i] = Math.abs(logits[i]);
    if (!masked[i]) continue;
    if (logits[i] > 0) { positive[i] = 1; nPos += 1; } else { negative[i] = 1; nNeg += 1; }
  }
  const ratio = nPos && nNeg ? nNeg / nPos : 1.0;
  const budget = Math.ceil((nPos + nNeg) / remainingSteps);
  const kPos = Math.min(Math.max(1, roundHalfEven(budget / (1 + ratio))), nPos);
  const a = topK(confidence, positive, kPos);
  const b = topK(confidence, negative, budget - kPos);
  for (let i = 0; i < n; i += 1) a[i] |= b[i];
  return a;
}

// spare_suppressed_frames: new events will also commit their masked
// neighbours, so as many selected non-events away from them are given back,
// the least confident first.
function spareSuppressed(selected, predictions, masked, logits, tolerance, EVENT) {
  const n = selected.length;
  const newEvents = new Uint8Array(n);
  const maskedUnselected = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    newEvents[i] = selected[i] && predictions[i] === EVENT ? 1 : 0;
    maskedUnselected[i] = masked[i] && !selected[i] ? 1 : 0;
  }
  let nSuppressed = 0;
  const suppressed = nearEvents(newEvents, maskedUnselected, tolerance);
  for (let i = 0; i < n; i += 1) nSuppressed += suppressed[i];
  const nearMasked = nearEvents(newEvents, masked, tolerance);
  const removable = new Uint8Array(n);
  let nRemovable = 0;
  for (let i = 0; i < n; i += 1) {
    if (selected[i] && predictions[i] !== EVENT && !nearMasked[i]) { removable[i] = 1; nRemovable += 1; }
  }
  const nRemove = Math.min(nSuppressed, nRemovable);
  if (nRemove === 0) return selected;
  const confidence = Float32Array.from(logits, Math.abs);
  const drop = topK(confidence, removable, nRemove, false);
  const out = Uint8Array.from(selected);
  for (let i = 0; i < n; i += 1) if (drop[i]) out[i] = 0;
  return out;
}

const any = (a) => a.some((v) => v);

// unmask on one chunk. features: the frontend's output for it; spect: the
// chunk's log-mel (trailing all-zero frames are padding); prefix: { beat, down }
// booleans fixing the first frames. Returns { beat, down } as 0/1 per frame.
export async function mdUnmask({ session, features, featureDims, spect, bins, recipe, prefix = null, onStep = null }) {
  const { chunkSize: n, steps, tolerance } = recipe;
  const { MASK, PAD, NO_EVENT, EVENT } = recipe.tokens;
  const tokens = { beat: new Int32Array(n).fill(MASK), down: new Int32Array(n).fill(MASK) };
  const masked = { beat: new Uint8Array(n).fill(1), down: new Uint8Array(n).fill(1) };
  if (prefix) {
    for (const ch of ["beat", "down"]) {
      for (let i = 0; i < prefix[ch].length; i += 1) {
        tokens[ch][i] = prefix[ch][i] ? EVENT : NO_EVENT;
        masked[ch][i] = 0;
      }
    }
  }
  let valid = 0;
  for (let t = 0; t < n; t += 1) {
    for (let b = 0; b < bins; b += 1) if (spect[t * bins + b] !== 0) { valid = t + 1; break; }
  }
  if (valid > 0) {
    for (const ch of ["beat", "down"]) for (let t = valid; t < n; t += 1) { tokens[ch][t] = PAD; masked[ch][t] = 0; }
  }
  const featureTensor = tensor("float32", features, featureDims);
  const int64 = (a) => tensor("int64", BigInt64Array.from(a, (v) => BigInt(v)), [1, n]);
  let predictions = null;
  for (let step = 0; step < steps; step += 1) {
    const out = await runSession(session, { features: featureTensor, beat_tokens: int64(tokens.beat), downbeat_tokens: int64(tokens.down) });
    const logits = { beat: await out.beat_logits.getData(true), down: await out.downbeat_logits.getData(true) };
    predictions = predictTokens(logits.beat, logits.down, tolerance, recipe.tokens);
    const selected = {};
    for (const ch of ["beat", "down"]) {
      selected[ch] = selectFrames(logits[ch], masked[ch], steps - step);
      selected[ch] = spareSuppressed(selected[ch], predictions[ch], masked[ch], logits[ch], tolerance, EVENT);
    }
    for (const ch of ["beat", "down"]) {
      for (let i = 0; i < n; i += 1) {
        if (!selected[ch][i]) continue;
        tokens[ch][i] = predictions[ch][i];
        masked[ch][i] = 0;
      }
    }
    // Downbeats are beats: a committed downbeat forces the beat, which also
    // wins over beats committed near it in the same step.
    const forced = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) forced[i] = selected.down[i] && tokens.down[i] === EVENT && masked.beat[i] ? 1 : 0;
    if (any(forced)) {
      const others = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) {
        if (forced[i]) { tokens.beat[i] = EVENT; masked.beat[i] = 0; selected.beat[i] = 1; }
      }
      for (let i = 0; i < n; i += 1) others[i] = selected.beat[i] && !forced[i] && tokens.beat[i] === EVENT ? 1 : 0;
      const conflict = nearEvents(forced, others, tolerance);
      for (let i = 0; i < n; i += 1) if (conflict[i]) { tokens.beat[i] = NO_EVENT; selected.beat[i] = 0; }
    }
    for (const ch of ["beat", "down"]) {
      const newEvents = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) newEvents[i] = selected[ch][i] && tokens[ch][i] === EVENT ? 1 : 0;
      const suppressed = nearEvents(newEvents, masked[ch], tolerance);
      for (let i = 0; i < n; i += 1) if (suppressed[i]) { tokens[ch][i] = NO_EVENT; masked[ch][i] = 0; }
    }
    if (onStep) onStep(step + 1, tokens);
    const allCommitted = !any(masked.beat) && !any(masked.down);
    const nothingNew = !any(selected.beat) && !any(selected.down);
    if (allCommitted || nothingNew) break;
  }
  for (const ch of ["beat", "down"]) {
    for (let i = 0; i < n; i += 1) if (masked[ch][i]) tokens[ch][i] = predictions[ch][i];
  }
  const down = Uint8Array.from(tokens.down, (v) => (v === EVENT ? 1 : 0));
  const beat = Uint8Array.from(tokens.beat, (v, i) => (v === EVENT || down[i] ? 1 : 0));
  return { beat, down };
}

// Audio2Beats: the song (mono, recipe.sampleRate) -> raw beat and downbeat
// times in seconds. onChunk({ index, total, window, beats, downbeats }) after
// each chunk, with the times it settles in window ([from, to] s, the stretch
// of the song that chunk decides; the windows tile the song). Inside a chunk
// it also reports each unmasking step ({ ..., partial: true, step, steps }),
// with the beats committed so far there, so a run can be shown as it goes:
// the chunks go left to right, but each step commits frames anywhere in its
// window, the surest first.
export async function detectMdBeats(signal, manifest, sessions, { log = null, onChunk = null } = {}) {
  const recipe = mdRecipe(manifest);
  const [start, end] = rmsTrimBounds(signal, recipe.sampleRate, recipe.trim);
  const wav = signal.subarray(start, end);
  const { mel: spect, nFrames: frames, nMels: bins } = await runChunkedMelGraph(sessions.mel, wav, {
    outName: "logmel",
    layout: "TM",
    hop: Math.round(recipe.sampleRate / recipe.fps),
  });
  const starts = mdChunkStarts(frames, recipe);
  if (log) log(`beat (md): ${frames} frames from ${(start / recipe.sampleRate).toFixed(2)}s, ${starts.length} chunks`);
  const hop = recipe.chunkSize - recipe.overlap;
  const context = Math.floor((recipe.chunkSize - 1) / 2) - Math.floor((hop - 1) / 2) - recipe.border;
  const at = (t) => (t / recipe.fps) + start / recipe.sampleRate;
  const { EVENT } = recipe.tokens;
  const chunks = [];
  for (let i = 0; i < starts.length; i += 1) {
    const chunk = chunkSpect(spect, frames, bins, starts[i], recipe);
    const fOut = await runSession(sessions.frontend, { spect: tensor("float32", chunk, [1, recipe.chunkSize, bins]) });
    const features = await fOut.features.getData(true);
    let prefix = null;
    if (i > 0) {
      const from = starts[i] - starts[i - 1];
      const to = recipe.chunkSize - recipe.discard;
      prefix = { beat: chunks[i - 1].beat.subarray(from, to), down: chunks[i - 1].down.subarray(from, to) };
    }
    // The frames this chunk decides, in song frames, and its offset into them.
    const begin = i === 0 ? 0 : i * hop + context;
    const finish = Math.min(frames, i === starts.length - 1 ? frames : (i + 1) * hop + context);
    const shift = recipe.border - starts[i];
    const window = [at(begin), at(finish)];
    const report = (isBeat, isDown, extra) => {
      const beats = [];
      const downbeats = [];
      for (let t = begin; t < finish; t += 1) {
        if (isBeat(t + shift)) beats.push(at(t));
        if (isDown(t + shift)) downbeats.push(at(t));
      }
      onChunk({ index: i + 1, total: starts.length, window, beats, downbeats, ...extra });
    };
    const onStep = onChunk
      ? (step, tokens) => report(
        (k) => tokens.beat[k] === EVENT || tokens.down[k] === EVENT,
        (k) => tokens.down[k] === EVENT,
        { partial: true, step, steps: recipe.steps },
      )
      : null;
    chunks.push(await mdUnmask({ session: sessions.core, features, featureDims: fOut.features.dims, spect: chunk, bins, recipe, prefix, onStep }));
    if (log) log(`beat (md): chunk ${i + 1}/${starts.length}`);
    if (onChunk) {
      const c = chunks[i];
      report((k) => c.beat[k], (k) => c.down[k], {});
    }
  }
  const beat = mdAggregate(chunks.map((c) => c.beat), starts, frames, recipe);
  const down = mdAggregate(chunks.map((c) => c.down), starts, frames, recipe);
  const offset = start / recipe.sampleRate;
  const beatTimes = [];
  const downbeatTimes = [];
  for (let t = 0; t < frames; t += 1) {
    if (!beat[t]) continue;
    const time = Math.fround(Math.fround(t / recipe.fps) + Math.fround(offset)); // float32, as torch adds them
    beatTimes.push(time);
    if (down[t]) downbeatTimes.push(time);
  }
  return { beatTimes: Float64Array.from(beatTimes), downbeatTimes: Float64Array.from(downbeatTimes), beatFrames: beat, downbeatFrames: down, trim: [start, end] };
}
