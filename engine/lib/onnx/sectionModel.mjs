// The section model: a small model that writes a song's structure (sections,
// solos, star power) as a short event list, read from the note model's audio
// encoder output plus per-beat hints about the song's form. It takes the
// structure writer's place before the notes are drafted: several takes are
// sampled together and the one the others agree with most is kept. The notes
// are charted in its lane with consecutive sections of one type merged (what
// the note model trained on); the chart's markers keep them apart.
//
// Port of the reference section model (generate, Grammar, bar_inputs), its
// form hints (structure_hints), and events_lane, v2_lane and most_agreed_take.
// Three graphs: an encoder (memory, pointer keys, cross-attention keys and
// values), one decoder step for every take at once with a self-attention
// cache, and the pointer to an event's beat.

import { createGraphSession, tensor, runSession } from "./runtime.mjs";
import { sampleRow, encodeAudioOutputs } from "./beatDiffusion.mjs";
import { disposeGpuTensor } from "./transcribe.mjs";
import { windowSchedule, windowParams, sliceBeatMel, shiftBarStarts, MAX_LONG_SONG_BEATS } from "./slidingWindow.mjs";
import {
  LANE_SECTION_NONE,
  LANE_SECTION_BASE,
  LANE_SECTION_START,
  LANE_SOLO_IN,
  LANE_SOLO_START,
  LANE_STAR_IN,
  LANE_STAR_START,
  LANE_STAR_END_SKIP,
} from "./beatLanes.mjs";

export const SECTION_MODEL_FORMAT = "section_model_v1";
export const SECTION_ROLES = {
  encoder: "section-encoder",
  step: "section-step",
  pointer: "section-pointer",
};

// Event tokens (structure_events.py).
export const EV_PAD = 0;
export const EV_BOS = 1;
export const EV_EOS = 2;
export const EV_SECTION = 3; // 3..13, the section types in order
export const EV_SOLO_START = 14;
export const EV_SOLO_END = 15;
export const EV_STAR_START = 16; // 16..23: a phrase starts k notes into the beat
export const EV_STAR_END = 24; // 24..31: the open phrase ends, its last j notes left out
export const EV_VOCAB = 32;
const OTHER_SECTION = EV_SECTION + 10; // SECTION_TYPES.index("other")
const DIFFICULTIES = ["expert", "hard", "medium", "easy"];
const BEAT_IN_BAR = 8;

export function sectionModelStage(manifest) {
  const stage = manifest?.stages?.transcriber?.sectionModel;
  return stage && stage.format === SECTION_MODEL_FORMAT ? stage : null;
}

// ---------------------------------------------------------------------------
// Grammar

function eventRank(token) {
  if (token === EV_SOLO_END) return 0;
  if (token >= EV_SECTION && token < EV_SOLO_START) return 1;
  if (token === EV_SOLO_START) return 2;
  return 3;
}

function isStar(token) {
  return token >= EV_STAR_START && token < EV_VOCAB;
}

// The event list's state while it is written: what may come next.
export class Grammar {
  constructor(nBeats, star = true) {
    this.n = nBeats;
    this.star = star;
    this.prevToken = EV_BOS;
    this.prevBeat = 0;
    this.soloOpen = false;
    this.starOpen = false;
  }

  // Beats [lo, hi] the pointer of `token` may take. Only a solo end takes the
  // song-end slot, and only with no phrase open.
  bounds(token) {
    let lo;
    if (this.prevToken === EV_BOS) lo = 0;
    else if (eventRank(token) > eventRank(this.prevToken) || (isStar(token) && isStar(this.prevToken))) lo = this.prevBeat;
    else lo = this.prevBeat + 1;
    return [lo, token === EV_SOLO_END && !this.starOpen ? this.n : this.n - 1];
  }

  allowed() {
    const out = new Array(EV_VOCAB).fill(false);
    for (let token = EV_EOS; token < EV_VOCAB; token += 1) {
      let ok;
      if (token === EV_EOS) ok = !(this.soloOpen || this.starOpen);
      else if (token === EV_SOLO_START) ok = !this.soloOpen;
      else if (token === EV_SOLO_END) ok = this.soloOpen;
      else if (token >= EV_STAR_START && token < EV_STAR_END) ok = this.star && !this.starOpen;
      else if (token >= EV_STAR_END) ok = this.star && this.starOpen;
      else ok = true;
      if (ok && token !== EV_EOS) {
        const [lo, hi] = this.bounds(token);
        ok = lo <= hi;
      }
      out[token] = ok;
    }
    return out;
  }

  step(token, beat) {
    if (token === EV_SOLO_START) this.soloOpen = true;
    else if (token === EV_SOLO_END) this.soloOpen = false;
    else if (token >= EV_STAR_START && token < EV_STAR_END) this.starOpen = true;
    else if (token >= EV_STAR_END && token < EV_VOCAB) this.starOpen = false;
    this.prevToken = token;
    this.prevBeat = beat;
  }
}

// Bar-line flag and beats since the last bar line (clipped) per beat.
export function barInputs(bars, nBeats) {
  const flag = new Array(nBeats).fill(0);
  const inBar = new Array(nBeats).fill(0);
  flag[0] = 1;
  for (const b of bars) if (b >= 0 && b < nBeats) flag[Math.trunc(b)] = 1;
  let last = 0;
  for (let b = 0; b < nBeats; b += 1) {
    if (flag[b]) last = b;
    inBar[b] = Math.min(b - last, BEAT_IN_BAR - 1);
  }
  return { flag, inBar };
}

// ---------------------------------------------------------------------------
// Form hints (structure_hints.py): novelty for 3 window sizes, repeat
// strength (best earlier / later match, share of the song alike), and the song
// cut into 4 and 8 kinds of part as one-hot letters. float32 where the
// reference stays float32 (the encoder output, its running sums), float64
// where numpy promotes.

const NOVELTY_WINDOWS = [8, 16, 32];
const REPEAT_WINDOW = 16;
const REPEAT_MIN_GAP = 16;
const PART_WINDOW = 8;
const PART_COUNTS = [4, 8];
const KMEANS_ROUNDS = 12;
export const HINT_DIM = NOVELTY_WINDOWS.length + 3 + PART_COUNTS.reduce((a, b) => a + b, 0);
const fround = Math.fround;

// Songs at or under this many beats get the exact full-matrix form hints
// (bit-identical to the reference, and covering every <=1280-beat single-pass
// song); longer songs get the bounded linear-time path below, so a 1-2 hour
// song's section stage finishes in seconds instead of allocating gigabytes.
export const HINT_EXACT_MAX_BEATS = 2048;
// The longest repeat lag the bounded path reads (~10-15 minutes of song, far
// beyond any real chorus repeat horizon).
export const REPEAT_MAX_LAG = 2048;
// Multiply-add budget for one bounded repeat pass: rows and lags are strided
// so the diagonal dot products cost about n * maxLag * d / s^2 <= this, no
// matter how long the song is.
const REPEAT_OPS_BUDGET = 2e8;

// float32 rows scaled to unit length (float32 result).
function unitRows32(f, n, d) {
  const out = new Float32Array(n * d);
  for (let i = 0; i < n; i += 1) {
    let s = 0;
    for (let k = 0; k < d; k += 1) s += f[i * d + k] * f[i * d + k];
    const norm = Math.max(fround(Math.sqrt(s)), 1e-6);
    for (let k = 0; k < d; k += 1) out[i * d + k] = fround(f[i * d + k] / norm);
  }
  return out;
}

function unitRows64(x, n, d) {
  for (let i = 0; i < n; i += 1) {
    let s = 0;
    for (let k = 0; k < d; k += 1) s += x[i * d + k] * x[i * d + k];
    const norm = Math.max(Math.sqrt(s), 1e-6);
    for (let k = 0; k < d; k += 1) x[i * d + k] /= norm;
  }
  return x;
}

// float32 running sums of the rows, with a zero row first.
function cumRows32(f, n, d) {
  const total = new Float32Array((n + 1) * d);
  for (let i = 0; i < n; i += 1) {
    for (let k = 0; k < d; k += 1) total[(i + 1) * d + k] = fround(total[i * d + k] + f[i * d + k]);
  }
  return total;
}

// Means of f over beats [lo[i], hi[i]) (float64), from cumRows32.
function windowMeans(total, d, lo, hi) {
  const n = lo.length;
  const out = new Float64Array(n * d);
  for (let i = 0; i < n; i += 1) {
    const count = Math.max(hi[i] - lo[i], 1);
    for (let k = 0; k < d; k += 1) out[i * d + k] = fround(total[hi[i] * d + k] - total[lo[i] * d + k]) / count;
  }
  return out;
}

function zscore(x) {
  let mean = 0;
  for (const v of x) mean += v;
  mean /= x.length;
  let varSum = 0;
  for (const v of x) varSum += (v - mean) * (v - mean);
  const std = Math.max(Math.sqrt(varSum / x.length), 1e-6);
  return x.map((v) => (v - mean) / std);
}

function novelty(total, n, d, window) {
  if (n > HINT_EXACT_MAX_BEATS) return noveltyRows(total, n, d, window);
  const idx = Array.from({ length: n }, (_, i) => i);
  const before = unitRows64(windowMeans(total, d, idx.map((b) => Math.max(b - window, 0)), idx), n, d);
  const after = unitRows64(windowMeans(total, d, idx, idx.map((b) => Math.min(b + window, n))), n, d);
  const change = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let s = 0;
    for (let k = 0; k < d; k += 1) s += before[i * d + k] * after[i * d + k];
    change[i] = 1 - s;
  }
  return zscore(change);
}

// The same novelty, row by row with O(d) temporaries instead of two n*d
// matrices (every step is per-row independent, so the values are the same).
// For songs over HINT_EXACT_MAX_BEATS only, where the matrices would be huge.
function noveltyRows(total, n, d, window) {
  const change = new Float64Array(n);
  const before = new Float64Array(d);
  const after = new Float64Array(d);
  for (let i = 0; i < n; i += 1) {
    const lo = Math.max(i - window, 0);
    const countA = Math.max(i - lo, 1);
    for (let k = 0; k < d; k += 1) before[k] = fround(total[i * d + k] - total[lo * d + k]) / countA;
    let s = 0;
    for (let k = 0; k < d; k += 1) s += before[k] * before[k];
    const norm = Math.max(Math.sqrt(s), 1e-6);
    for (let k = 0; k < d; k += 1) before[k] /= norm;
    const hi = Math.min(i + window, n);
    const countB = Math.max(hi - i, 1);
    for (let k = 0; k < d; k += 1) after[k] = fround(total[hi * d + k] - total[i * d + k]) / countB;
    s = 0;
    for (let k = 0; k < d; k += 1) s += after[k] * after[k];
    const normB = Math.max(Math.sqrt(s), 1e-6);
    for (let k = 0; k < d; k += 1) after[k] /= normB;
    let dot = 0;
    for (let k = 0; k < d; k += 1) dot += before[k] * after[k];
    change[i] = 1 - dot;
  }
  return zscore(change);
}

// numpy's percentile (linear).
function percentile(values, q) {
  const sorted = Float64Array.from(values).sort();
  const pos = (q / 100) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, sorted.length - 1);
  const t = pos - lo;
  const a = sorted[lo];
  const b = sorted[hi];
  return t >= 0.5 ? b - (b - a) * (1 - t) : a + (b - a) * t;
}

// (n, 3): best earlier match, best later match, share of the song that matches.
// At or under HINT_EXACT_MAX_BEATS the exact full-matrix computation runs
// (bit-identical to the reference); longer songs take the bounded path, which
// caps the lag at REPEAT_MAX_LAG and strides rows and lags so the work stays
// within REPEAT_OPS_BUDGET multiply-adds instead of growing as n^2 * d.
function repeatStrength(f, n, d) {
  if (n <= HINT_EXACT_MAX_BEATS) return repeatStrengthExact(f, n, d);
  return repeatStrengthBounded(f, n, d);
}

function repeatStrengthExact(f, n, d) {
  const out = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
  if (n <= REPEAT_MIN_GAP + 1) return out;
  // only lags >= REPEAT_MIN_GAP are read: similar[i][i + lag]
  const sim = new Float32Array(n * n);
  for (let i = 0; i < n; i += 1) {
    const fi = i * d;
    for (let j = i + REPEAT_MIN_GAP; j < n; j += 1) {
      const fj = j * d;
      let s = 0;
      for (let k = 0; k < d; k += 1) s += f[fi + k] * f[fj + k];
      sim[i * n + j] = s;
    }
  }
  const bestEarlier = new Float32Array(n).fill(-1);
  const bestLater = new Float32Array(n).fill(-1);
  const half = REPEAT_WINDOW / 2;
  const count = ((n - REPEAT_MIN_GAP) * (n - REPEAT_MIN_GAP + 1)) / 2;
  const values = new Float64Array(count);
  const rows = new Int32Array(count);
  const lagOf = new Int32Array(count);
  let at = 0;
  const totalDiag = new Float32Array(n + 1);
  for (let lag = REPEAT_MIN_GAP; lag < n; lag += 1) {
    const m = n - lag;
    for (let i = 0; i < m; i += 1) totalDiag[i + 1] = fround(totalDiag[i] + sim[i * n + i + lag]);
    for (let i = 0; i < m; i += 1) {
      const lo = Math.max(i - half, 0);
      const hi = Math.min(i + half, m);
      const smooth = (totalDiag[hi] - totalDiag[lo]) / (hi - lo);
      if (smooth > bestLater[i]) bestLater[i] = smooth;
      if (smooth > bestEarlier[i + lag]) bestEarlier[i + lag] = smooth;
      values[at] = smooth;
      rows[at] = i;
      lagOf[at] = lag;
      at += 1;
    }
  }
  const threshold = percentile(values, 85);
  const counts = new Float64Array(n);
  let level = 0;
  for (let k = 0; k < count; k += 1) {
    level += values[k];
    if (values[k] > threshold) {
      counts[rows[k]] += 1;
      counts[rows[k] + lagOf[k]] += 1;
    }
  }
  level /= count;
  const earlier = new Float32Array(n);
  const later = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    earlier[i] = i >= REPEAT_MIN_GAP ? bestEarlier[i] : level;
    later[i] = i < n - REPEAT_MIN_GAP ? bestLater[i] : level;
  }
  out[0] = zscore(Float64Array.from(earlier));
  out[1] = zscore(Float64Array.from(later));
  for (let i = 0; i < n; i += 1) out[2][i] = counts[i] / n;
  return out;
}

// The bounded repeat pass for songs over HINT_EXACT_MAX_BEATS: no n*n matrix.
// Rows and lags are strided by s so the diagonal dot products stay within
// REPEAT_OPS_BUDGET ops, lags never exceed REPEAT_MAX_LAG, and each strided
// row's scores are spread over its s-beat block of the song. The 85th
// percentile and the match counts run over the compact strided score list
// (bounded by REPEAT_OPS_BUDGET / d entries), not over n^2/2 of them. A
// strided row's match share divides its match count by the pairs that row
// was actually tested in (edge rows are only tested on one side), so the
// share stays on the exact path's [0, 1] scale with mean ~0.15 instead of
// collapsing toward 0 as n grows.
function repeatStrengthBounded(f, n, d) {
  const out = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
  if (n <= REPEAT_MIN_GAP + 1) return out;
  const maxLag = Math.min(n - 1, REPEAT_MAX_LAG);
  const s = Math.max(1, Math.ceil(Math.sqrt((n * maxLag * d) / REPEAT_OPS_BUDGET)));
  const m = Math.ceil(n / s);
  const minLagS = Math.max(1, Math.ceil(REPEAT_MIN_GAP / s));
  const maxLagS = Math.max(minLagS, Math.floor(maxLag / s));
  const half = Math.max(1, Math.round((REPEAT_WINDOW / 2) / s));
  const bestEarlier = new Float32Array(m).fill(-1);
  const bestLater = new Float32Array(m).fill(-1);
  const pairCap = m * maxLagS + 8; // >= sum over lags of (m - lagS)
  const values = new Float32Array(pairCap);
  const rows = new Int32Array(pairCap);
  const lagOf = new Int32Array(pairCap);
  const totalDiag = new Float32Array(m + 1);
  let at = 0;
  for (let lagS = minLagS; lagS <= maxLagS; lagS += 1) {
    const mm = m - lagS;
    for (let i = 0; i < mm; i += 1) {
      const fi = i * s * d;
      const fj = (i + lagS) * s * d;
      let dot = 0;
      for (let k = 0; k < d; k += 1) dot += f[fi + k] * f[fj + k];
      totalDiag[i + 1] = fround(totalDiag[i] + dot);
    }
    for (let i = 0; i < mm; i += 1) {
      const lo = Math.max(i - half, 0);
      const hi = Math.min(i + half, mm);
      const smooth = (totalDiag[hi] - totalDiag[lo]) / (hi - lo);
      if (smooth > bestLater[i]) bestLater[i] = smooth;
      if (smooth > bestEarlier[i + lagS]) bestEarlier[i + lagS] = smooth;
      values[at] = smooth;
      rows[at] = i;
      lagOf[at] = lagS;
      at += 1;
    }
  }
  const count = at;
  if (count === 0) return out;
  const threshold = percentile(values.subarray(0, count), 85);
  const counts = new Float64Array(m);
  const tested = new Float64Array(m);
  let level = 0;
  for (let k = 0; k < count; k += 1) {
    level += values[k];
    tested[rows[k]] += 1;
    tested[rows[k] + lagOf[k]] += 1;
    if (values[k] > threshold) {
      counts[rows[k]] += 1;
      counts[rows[k] + lagOf[k]] += 1;
    }
  }
  level /= count;
  const earlier = new Float32Array(n);
  const later = new Float32Array(n);
  for (let b = 0; b < n; b += 1) {
    const i = Math.min((b / s) | 0, m - 1);
    const be = bestEarlier[i];
    const bl = bestLater[i];
    earlier[b] = b >= REPEAT_MIN_GAP && be > -1 ? be : level;
    later[b] = b < n - REPEAT_MIN_GAP && bl > -1 ? bl : level;
    out[2][b] = tested[i] > 0 ? counts[i] / tested[i] : 0;
  }
  out[0] = zscore(Float64Array.from(earlier));
  out[1] = zscore(Float64Array.from(later));
  return out;
}

// Each beat's part, 0 = the first to appear. Centers start from the windows
// furthest from each other, in song order, then k-means. Songs over
// HINT_EXACT_MAX_BEATS run the same k-means on strided rows (at most 2048 of
// them) and spread each row's letter over its beats, keeping the pass linear;
// at or under the limit the stride is 1 and the computation is the exact one.
function partLetters(total, n, d, parts) {
  const s = n <= HINT_EXACT_MAX_BEATS ? 1 : Math.max(1, Math.ceil(n / 2048));
  const m = Math.ceil(n / s);
  const idx = Array.from({ length: m }, (_, i) => i * s);
  const half = PART_WINDOW / 2;
  const x = unitRows64(windowMeans(total, d, idx.map((b) => Math.max(b - half, 0)), idx.map((b) => Math.min(b + half, n))), m, d);
  if (m <= parts) return s === 1 ? idx : Array.from({ length: n }, (_, b) => idx[Math.min((b / s) | 0, m - 1)]);
  const dotRow = (i, c, cRow) => {
    let s = 0;
    for (let k = 0; k < d; k += 1) s += x[i * d + k] * c[cRow * d + k];
    return s;
  };
  const centers = [0];
  const nearest = new Float64Array(m);
  for (let i = 0; i < m; i += 1) nearest[i] = dotRow(i, x, 0);
  for (let p = 1; p < parts; p += 1) {
    let far = 0;
    for (let i = 1; i < m; i += 1) if (nearest[i] < nearest[far]) far = i;
    centers.push(far);
    for (let i = 0; i < m; i += 1) nearest[i] = Math.max(nearest[i], dotRow(i, x, far));
  }
  centers.sort((a, b) => a - b);
  const c = new Float64Array(parts * d);
  centers.forEach((row, k) => c.set(x.subarray(row * d, (row + 1) * d), k * d));
  let letters = new Int32Array(m);
  for (let round = 0; round < KMEANS_ROUNDS; round += 1) {
    for (let i = 0; i < m; i += 1) {
      let best = 0;
      let bestVal = -Infinity;
      for (let k = 0; k < parts; k += 1) {
        const v = dotRow(i, c, k);
        if (v > bestVal) {
          bestVal = v;
          best = k;
        }
      }
      letters[i] = best;
    }
    for (let k = 0; k < parts; k += 1) {
      const sum = new Float64Array(d);
      let members = 0;
      for (let i = 0; i < m; i += 1) {
        if (letters[i] !== k) continue;
        members += 1;
        for (let j = 0; j < d; j += 1) sum[j] += x[i * d + j];
      }
      if (!members) continue;
      let s = 0;
      for (let j = 0; j < d; j += 1) {
        sum[j] /= members;
        s += sum[j] * sum[j];
      }
      const norm = Math.max(Math.sqrt(s), 1e-6);
      for (let j = 0; j < d; j += 1) c[k * d + j] = sum[j] / norm;
    }
  }
  const order = new Map();
  for (const letter of letters) if (!order.has(letter)) order.set(letter, order.size);
  const remapped = Array.from(letters, (letter) => order.get(letter));
  if (s === 1) return remapped;
  return Array.from({ length: n }, (_, b) => remapped[Math.min((b / s) | 0, m - 1)]);
}

// feats: float32 (n, d) row-major -> hints Float32Array (n, HINT_DIM).
export function structureHints(feats, n, d) {
  // what the whole song shares says nothing about its form
  // (numpy's float32 mean over rows: a running float32 sum, then the division)
  const mean = new Float32Array(d);
  for (let i = 0; i < n; i += 1) for (let k = 0; k < d; k += 1) mean[k] = fround(mean[k] + feats[i * d + k]);
  let centered = new Float32Array(n * d);
  for (let k = 0; k < d; k += 1) mean[k] = fround(mean[k] / n);
  for (let i = 0; i < n; i += 1) for (let k = 0; k < d; k += 1) centered[i * d + k] = fround(feats[i * d + k] - mean[k]);
  const f = unitRows32(centered, n, d);
  centered = null; // only f and its running sums are read from here on
  const total = cumRows32(f, n, d);
  const columns = NOVELTY_WINDOWS.map((w) => novelty(total, n, d, w));
  columns.push(...repeatStrength(f, n, d));
  for (const parts of PART_COUNTS) {
    const letters = partLetters(total, n, d, parts);
    for (let k = 0; k < parts; k += 1) columns.push(letters.map((l) => (Math.min(l, parts - 1) === k ? 1 : 0)));
  }
  const out = new Float32Array(n * HINT_DIM);
  columns.forEach((col, c) => {
    for (let i = 0; i < n; i += 1) out[i * HINT_DIM + c] = col[i];
  });
  return out;
}

// ---------------------------------------------------------------------------
// Events -> structure lanes, and picking a take

// (token, beat) events -> beat-format structure lane of nBeats beats. Events
// that don't fit the grammar are dropped; a solo or phrase still open at the
// end runs to the last beat.
export function eventsLane(events, nBeats) {
  const sectionAt = new Map();
  const solos = [];
  const stars = [];
  let soloOpen = null;
  let starOpen = null;
  for (const [token, beat] of events) {
    if (token === EV_EOS) break;
    if (token >= EV_SECTION && token < EV_SOLO_START && beat < nBeats) sectionAt.set(beat, token - EV_SECTION);
    else if (token === EV_SOLO_START && soloOpen == null && beat < nBeats) soloOpen = beat;
    else if (token === EV_SOLO_END && soloOpen != null) {
      if (beat > soloOpen) solos.push([soloOpen, Math.min(beat, nBeats)]);
      soloOpen = null;
    } else if (token >= EV_STAR_START && token < EV_STAR_END && starOpen == null && beat < nBeats) {
      starOpen = [beat, token - EV_STAR_START];
    } else if (token >= EV_STAR_END && token < EV_VOCAB && starOpen != null) {
      stars.push([...starOpen, Math.min(beat, nBeats - 1), token - EV_STAR_END]);
      starOpen = null;
    }
  }
  if (soloOpen != null) solos.push([soloOpen, nBeats]);
  if (starOpen != null) stars.push([...starOpen, nBeats - 1, 0]);
  const soloIn = new Array(nBeats).fill(false);
  const soloFirst = new Set();
  for (const [start, end] of solos) {
    soloFirst.add(start);
    for (let b = start; b < end; b += 1) soloIn[b] = true;
  }
  const starIn = new Array(nBeats).fill(false);
  const starFirst = new Map();
  const starLast = new Map();
  for (const [first, k, last, j] of stars) {
    starFirst.set(first, k);
    if (j) starLast.set(last, j);
    for (let b = first; b <= last; b += 1) starIn[b] = true;
  }
  const lanes = [];
  let label = LANE_SECTION_NONE;
  for (let b = 0; b < nBeats; b += 1) {
    const flags = [];
    if (sectionAt.has(b)) {
      label = LANE_SECTION_BASE + sectionAt.get(b);
      flags.push(LANE_SECTION_START);
    }
    if (soloIn[b]) flags.push(LANE_SOLO_IN);
    if (soloFirst.has(b)) flags.push(LANE_SOLO_START);
    if (starIn[b]) flags.push(LANE_STAR_IN);
    if (starLast.has(b)) flags.push(LANE_STAR_END_SKIP + starLast.get(b));
    if (starFirst.has(b)) flags.push(LANE_STAR_START + starFirst.get(b));
    lanes.push([label, ...flags]);
  }
  return lanes;
}

function laneLabel(lane) {
  return lane && lane.length && lane[0] >= LANE_SECTION_NONE && lane[0] < LANE_SECTION_START ? lane[0] : LANE_SECTION_NONE;
}

// The lane the note model trained on: a section start whose type is the
// previous section's is dropped.
export function v2Lane(lanes) {
  let prev = LANE_SECTION_NONE;
  return lanes.map((lane) => {
    const label = laneLabel(lane);
    const out = lane.includes(LANE_SECTION_START) && label === prev ? lane.filter((t) => t !== LANE_SECTION_START) : [...lane];
    prev = label;
    return out;
  });
}

function sectionStarts(events) {
  return events.filter(([token]) => token >= EV_SECTION && token < EV_SOLO_START).map(([token, beat]) => [beat, token]);
}

function byBeatToken(a, b) {
  return a[0] - b[0] || a[1] - b[1];
}

// F1 between two takes' section starts, matched one to one within tol beats.
function startAgreement(a, b, tol = 2, named = false) {
  if (!a.length || !b.length) return 0;
  const free = [...b].sort(byBeatToken);
  let hits = 0;
  for (const [beat, token] of [...a].sort(byBeatToken)) {
    let pick = -1;
    for (let i = 0; i < free.length; i += 1) {
      const h = free[i];
      if (Math.abs(h[0] - beat) > tol) continue;
      if (named && !(h[1] === token && token !== OTHER_SECTION)) continue;
      if (pick < 0 || Math.abs(h[0] - beat) < Math.abs(free[pick][0] - beat)) pick = i;
    }
    if (pick >= 0) {
      free.splice(pick, 1);
      hits += 1;
    }
  }
  return (2 * hits) / (a.length + b.length);
}

// Index of the take whose sections agree most with the other takes'.
// skipFirst: the first start doesn't count (nearly every take opens at the
// top of the song). A take with nothing to score loses.
export function mostAgreedTake(takes, { floor = 0, skipFirst = false, named = false } = {}) {
  const starts = takes.map(sectionStarts);
  const counts = starts.map((s) => s.length).sort((a, b) => a - b);
  const least = floor * counts[Math.floor(starts.length / 2)];
  const scored = skipFirst ? starts.map((s) => s.slice(1)) : starts;
  const totals = scored.map((a, i) => {
    if (!a.length || starts[i].length < least) return -1;
    let sum = 0;
    scored.forEach((b, j) => {
      if (j !== i) sum += startAgreement(a, b, 2, named);
    });
    return sum;
  });
  let best = 0;
  for (let i = 1; i < totals.length; i += 1) if (totals[i] > totals[best]) best = i;
  return best;
}

// ---------------------------------------------------------------------------
// Running the graphs

const f16round = typeof Math.f16round === "function" ? Math.f16round : (() => {
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  return (x) => {
    // float32 -> nearest float16 (ties to even) -> float32
    f32[0] = x;
    const bits = u32[0];
    const sign = bits & 0x80000000;
    const exp = (bits >>> 23) & 0xff;
    if (exp === 0xff) return x;
    const abs = Math.abs(x);
    if (abs >= 65520) return sign ? -Infinity : Infinity;
    const e = Math.max(Math.floor(Math.log2(abs || 1)), -14);
    const step = 2 ** (e - 10);
    const q = abs / step;
    let r = Math.floor(q);
    const diff = q - r;
    if (diff > 0.5 || (diff === 0.5 && r % 2 === 1)) r += 1;
    const out = r * step;
    return sign ? -out : out;
  };
})();

// The section model's input: the note model's audio encoder output before its
// audio_proj (the encoder graph's audio_encoded, a CPU tensor (1, N, d)), as
// float32 rows rounded to float16 (it trained on them stored that way).
export function audioFeatures(encoded) {
  const [, n, d] = encoded.dims;
  const data = encoded.data;
  const feats = new Float32Array(n * d);
  for (let i = 0; i < feats.length; i += 1) feats[i] = f16round(data[i]);
  return { feats, n, d };
}

export async function loadSectionModel(manifest, log = null) {
  const stage = sectionModelStage(manifest);
  if (!stage) return null;
  const sessions = {};
  for (const [key, role] of Object.entries(SECTION_ROLES)) {
    sessions[key] = await createGraphSession(manifest, role, { device: "cpu", log });
  }
  return { sessions, stage };
}

function int64(values, dims) {
  return tensor("int64", BigInt64Array.from(values, (v) => BigInt(v)), dims);
}

// The event decode itself: the encoder run, then the step/pointer loop over
// the takes (writeSections), with the windowed writer's continuation controls.
// prefixEvents: [[token, localBeat]] teacher-forced into the KV cache and the
// grammars before the first sampled event (committed events of an earlier
// window, shifted by -offset). minLocal: the pointer's lower bound (new
// events stay past the committed chunk). maskEosBelow: EOS is masked while
// the grammar's beat is below this local beat (a non-final window must not
// stop before its commit point). Returns every take's events (the prefix
// included) and how many of them were prefilled.
async function decodeSectionEvents(model, {
  feats, n, d, bars, hints = null, difficulty = "expert", takes = 32, temperature = 0.8, topP = 1.0, rng = null,
  prefixEvents = [], minLocal = 0, maskEosBelow = -1, onStep = null,
}) {
  const { sessions, stage } = model;
  if (n > Number(stage.maxBeats || 1280)) throw new Error(`section model: ${n} beats is over its ${stage.maxBeats}`);
  const greedy = !(temperature > 0);
  if (greedy) takes = 1;
  if (!greedy && !rng) throw new Error("section model: sampling needs an rng");
  const { flag, inBar } = barInputs(bars, n);
  const hintDim = Number(stage.hintDim || 0);
  const hintData = hints != null && hintDim ? hints : (hintDim ? structureHints(feats, n, d) : new Float32Array(n));
  const diff = Math.max(0, DIFFICULTIES.indexOf(difficulty));
  const enc = await runSession(sessions.encoder, {
    feats: tensor("float32", feats, [1, n, d]),
    hints: tensor("float32", hintData, [1, n, hintDim || 1]),
    bar_flag: int64(flag, [1, n]),
    in_bar: int64(inBar, [1, n]),
    difficulty: int64([diff], [1]),
  });
  const { memory, keys } = enc;
  const crossK = enc.cross_k;
  const crossV = enc.cross_v;
  const [layers, , heads, , headDim] = crossK.dims;
  const B = takes;
  const grammars = Array.from({ length: B }, () => new Grammar(n, stage.star !== false));
  const events = Array.from({ length: B }, () => []);
  const done = new Array(B).fill(false);
  let tokens = new Array(B).fill(EV_BOS);
  let beats = new Array(B).fill(0);
  let pastK = tensor("float32", new Float32Array(0), [layers, B, heads, 0, headDim]);
  let pastV = tensor("float32", new Float32Array(0), [layers, B, heads, 0, headDim]);
  const maxEvents = Number(stage.maxEvents || 512);
  const V = EV_VOCAB;
  const M = n + 1;
  let t = 0;
  // Teacher-forced prefill: every row walks the same committed events.
  for (const [tok, beat] of prefixEvents) {
    if (t >= maxEvents) break;
    const out = await runSession(sessions.step, {
      token: int64(tokens, [B]),
      beat: int64(beats, [B]),
      step: int64([t], []),
      memory,
      past_k: pastK,
      past_v: pastV,
      cross_k: crossK,
      cross_v: crossV,
    });
    pastK = out.present_k;
    pastV = out.present_v;
    for (let r = 0; r < B; r += 1) {
      grammars[r].step(tok, beat);
      events[r].push([tok, beat]);
    }
    tokens = new Array(B).fill(tok);
    beats = new Array(B).fill(beat);
    t += 1;
  }
  const prefillLen = t;
  for (; t < maxEvents && done.includes(false); t += 1) {
    const out = await runSession(sessions.step, {
      token: int64(tokens, [B]),
      beat: int64(beats, [B]),
      step: int64([t], []),
      memory,
      past_k: pastK,
      past_v: pastV,
      cross_k: crossK,
      cross_v: crossV,
    });
    pastK = out.present_k;
    pastV = out.present_v;
    const logits = out.logits.data;
    const chosen = tokens.slice();
    for (let r = 0; r < B; r += 1) {
      if (done[r]) {
        chosen[r] = EV_EOS;
        continue;
      }
      const allowed = grammars[r].allowed();
      if (maskEosBelow >= 0 && grammars[r].prevBeat < maskEosBelow) allowed[EV_EOS] = false;
      const row = new Float32Array(V);
      for (let i = 0; i < V; i += 1) row[i] = allowed[i] ? logits[r * V + i] : -Infinity;
      const token = greedy ? argmaxRow(row) : sampleRow(row, temperature, topP, rng);
      if (token === EV_EOS) done[r] = true;
      chosen[r] = token;
    }
    const pointing = chosen.map((tok, r) => !done[r] && tok !== EV_EOS);
    if (pointing.includes(true)) {
      const p = await runSession(sessions.pointer, { state: out.state, token: int64(chosen, [B]), keys });
      const pointer = p.pointer.data;
      for (let r = 0; r < B; r += 1) {
        if (!pointing[r]) continue;
        const [glo, ghi] = grammars[r].bounds(chosen[r]);
        const lo = Math.max(glo, minLocal);
        if (lo > ghi) {
          done[r] = true;
          chosen[r] = EV_EOS;
          continue;
        }
        const row = new Float32Array(M).fill(-Infinity);
        for (let j = lo; j <= ghi; j += 1) row[j] = pointer[r * M + j];
        const beat = greedy ? argmaxRow(row) : sampleRow(row, temperature, topP, rng);
        grammars[r].step(chosen[r], beat);
        events[r].push([chosen[r], beat]);
        beats[r] = beat;
      }
    }
    tokens = chosen;
    if (onStep) onStep(t, events);
  }
  return { events, prefillLen, maxEventsHit: done.includes(false) };
}

// Writes the structure: `takes` sampled event lists (all decoded together),
// the one the others agree with most kept. Greedy (temperature 0) decodes one.
// Returns { events, takes, picked, lanes (for the markers), noteLanes (v2) }.
// dropSolos: the solos are left out of the kept take (the user turned solos off).
export async function writeSections(model, { feats, n, d, bars, difficulty = "expert", takes = 32, temperature = 0.8, topP = 1.0, rng = null, dropSolos = false, onStep = null }) {
  if (n > Number(model.stage.maxBeats || 1280)) throw new Error(`section model: ${n} beats is over its ${model.stage.maxBeats}`);
  const greedy = !(temperature > 0);
  if (greedy) takes = 1;
  if (!greedy && !rng) throw new Error("section model: sampling needs an rng");
  const { events } = await decodeSectionEvents(model, {
    feats, n, d, bars, difficulty, takes, temperature, topP, rng, onStep,
  });
  const picked = takes > 1 ? mostAgreedTake(events, { skipFirst: true }) : 0;
  const kept = dropSolos ? events[picked].filter(([t]) => t !== EV_SOLO_START && t !== EV_SOLO_END) : events[picked];
  const lanes = eventsLane(kept, n);
  return { events: kept, takes: events, picked, lanes, noteLanes: v2Lane(lanes) };
}

// ---- windowed writing for songs longer than the model reads (S3) ----

// The structure state at `offset` from the events committed before it: the
// section still running, a solo still open, the star phrase still open. A
// window continues them at its local beat 0 so a seam never drops or
// duplicates a marker.
export function sectionStateAt(committed, offset) {
  let lastSection = null;
  let soloOpen = false;
  let starToken = null;
  for (const [token, beat] of committed) {
    if (beat >= offset) break;
    if (token >= EV_SECTION && token < EV_SOLO_START) lastSection = token;
    else if (token === EV_SOLO_START) soloOpen = true;
    else if (token === EV_SOLO_END) soloOpen = false;
    else if (token >= EV_STAR_START && token < EV_STAR_END) starToken = token;
    else if (token >= EV_STAR_END && token < EV_VOCAB) starToken = null;
  }
  return { section: lastSection, soloOpen, starToken };
}

// The teacher-forced prefix of window [offset, cutPrev): the state carried
// across the offset (an open section / solo / star phrase re-stated at local
// beat 0, unless the window re-states it itself), then the committed events
// of [offset, cutPrev) shifted by -offset, in grammar order. Returns the
// prefix, what was injected at local 0 and the carried state.
export function windowPrefix(committed, offset, cutPrev) {
  const state = sectionStateAt(committed, offset);
  const shifted = [];
  let sectionAtZero = false;
  let soloAtZero = false;
  let starAtZero = false;
  for (const [token, beat] of committed) {
    if (beat < offset) continue;
    if (beat >= cutPrev) break;
    const local = beat - offset;
    if (local === 0) {
      if (token >= EV_SECTION && token < EV_SOLO_START) sectionAtZero = true;
      else if (token === EV_SOLO_START) soloAtZero = true;
      else if (token >= EV_STAR_START && token < EV_STAR_END) starAtZero = true;
    }
    shifted.push([token, local]);
  }
  const injected = [];
  if (state.section != null && !sectionAtZero) injected.push([state.section, 0]);
  if (state.soloOpen && !soloAtZero) injected.push([EV_SOLO_START, 0]);
  if (state.starToken != null && !starAtZero) injected.push([state.starToken, 0]);
  const prefix = [...injected, ...shifted].sort((a, b) => a[1] - b[1] || eventRank(a[0]) - eventRank(b[0]));
  return { prefix, injected, state };
}

// The default window shape for windowed section writing: wide windows, a
// quarter of one committed to context, a quarter looked ahead, so each
// continuation window advances 512 beats and a long song needs half as many
// windows (and half as many Pass-1 audio-encoder runs) as a 256-beat step,
// while still keeping 256 beats of teacher-forced history and 256 of lookahead.
export function sectionWindowParams(modelMaxBeats) {
  return windowParams(0, { windowSize: 1024, overlap: 256, lookahead: 256 }, modelMaxBeats);
}

// The per-window take count of a windowed run: sampling many takes per window
// is wasted once a song needs many windows, so the cap drops as the window
// count grows (<=4 windows, ~7-20 min: 16; <=12 windows, ~20-50 min: 8;
// beyond, 50+ min / full albums: 4). Greedy (takes 1) is never scaled, and an
// explicitly small request always wins.
export function windowedSectionTakes(requestedTakes, windowCount) {
  const takes = Math.max(1, Math.trunc(Number(requestedTakes) || 1));
  if (takes <= 1) return 1;
  const windows = Math.max(0, Math.trunc(Number(windowCount) || 0));
  const cap = windows <= 4 ? 16 : windows <= 12 ? 8 : 4;
  return Math.min(takes, cap);
}

// Writes the structure of a song longer than the model reads, a window at a
// time (the S3 scheme): every window is encoded on its own (the note model's
// audio encoder, its audio_encoded output on the CPU), the per-window
// committed chunks are stitched into one whole-song feature matrix and one
// global structureHints pass is computed over it, then each window decodes
// teacher-forced on the events committed before it: the pointer never points
// into the committed chunk, EOS stays masked below the commit point in
// non-final windows, and each window's new events are committed up to its
// cut (the final window commits everything). The committed events of all
// windows form one event list, one lane pair, exactly as writeSections
// returns them. Windows advance 512 beats (sectionWindowParams), and the
// per-window take count scales down with the window count
// (windowedSectionTakes). `audio` is the beat-diffusion sessions object (its
// .audio session encodes the windows).
export async function writeSectionsWindowed(model, {
  audio, beatMel, channels, nBeats, barStarts,
  difficulty = "expert", takes = 32, temperature = 0.8, topP = 1.0, rng = null,
  dropSolos = false, log = null, onWindow = null,
}) {
  const { stage } = model;
  const maxBeats = Number(stage.maxBeats || 1280);
  const n = Math.trunc(Number(nBeats) || 0);
  if (n <= maxBeats) {
    throw new Error(`section model: windowed writing is for songs over ${maxBeats} beats (got ${n})`);
  }
  if (n > MAX_LONG_SONG_BEATS) {
    throw new Error(`section model: ${n} beats is over the ${MAX_LONG_SONG_BEATS}-beat limit`);
  }
  const greedy = !(temperature > 0);
  if (greedy) takes = 1;
  if (!greedy && !rng) throw new Error("section model: sampling needs an rng");
  const { windowSize, overlap, lookahead } = sectionWindowParams(maxBeats);
  const windows = windowSchedule(n, { windowSize, overlap, lookahead });
  // Sampling a full set of takes in every window is wasted once a song needs
  // many windows; scale the per-window takes down with the window count.
  const effectiveTakes = windowedSectionTakes(takes, windows.length);
  if (log && takes > 1) {
    log(`section model: ${windows.length} windows (step ${windowSize - overlap - lookahead} beats), ${effectiveTakes} takes per window of ${takes} requested`);
  }
  // Pass 1: encode every window, keep the committed chunk of each.
  const encoded = [];
  for (const w of windows) {
    const slice = sliceBeatMel(beatMel, channels, w.offset, w.winLen);
    const out = await encodeAudioOutputs(audio, slice, w.winLen, channels);
    disposeGpuTensor(out.states);
    if (!out.encoded || (out.encoded.location && out.encoded.location !== "cpu")) {
      throw new Error("section model: the audio encoder gave no audio_encoded on the CPU");
    }
    encoded.push(audioFeatures(out.encoded));
    if (log) log(`section model: window [${w.offset},${w.winEnd}) encoded (${w.winLen} beats)`);
  }
  const dim = encoded[0].d;
  // One whole-song feature matrix stitched from the windows' committed chunks.
  let fullFeats = new Float32Array(n * dim);
  windows.forEach((w, i) => {
    const lo = w.cutPrev - w.offset;
    const hi = (w.isFinal ? w.winEnd : w.cutNext) - w.offset;
    for (let b = lo; b < hi; b += 1) {
      fullFeats.set(encoded[i].feats.subarray(b * dim, (b + 1) * dim), (w.cutPrev + (b - lo)) * dim);
    }
  });
  const hintDim = Number(stage.hintDim || 0);
  const globalHints = hintDim ? structureHints(fullFeats, n, dim) : null;
  fullFeats = null; // the global hints are all the stitched matrix was for
  // Pass 2: decode each window, teacher-forced on the committed events.
  const committed = [];
  const perWindow = [];
  for (let wi = 0; wi < windows.length; wi += 1) {
    const w = windows[wi];
    const commitLocal = (w.isFinal ? w.winEnd : w.cutNext) - w.offset;
    const { prefix, injected } = wi ? windowPrefix(committed, w.offset, w.cutPrev) : { prefix: [], injected: [] };
    const { events, prefillLen, maxEventsHit } = await decodeSectionEvents(model, {
      feats: encoded[wi].feats,
      n: w.winLen,
      d: dim,
      bars: shiftBarStarts(barStarts, w.offset, w.winLen),
      hints: globalHints ? globalHints.subarray(w.offset * hintDim, w.winEnd * hintDim) : null,
      difficulty, takes: effectiveTakes, temperature, topP, rng,
      prefixEvents: prefix,
      minLocal: w.cutPrev - w.offset,
      maskEosBelow: w.isFinal ? -1 : commitLocal,
    });
    encoded[wi] = null; // this window's features are decoded; keep memory lean
    const newEvents = events.map((e) => e.slice(prefillLen));
    const picked = effectiveTakes > 1
      ? mostAgreedTake(prefillLen ? newEvents : events, { skipFirst: prefillLen === 0 })
      : 0;
    const keptNew = (dropSolos ? newEvents[picked].filter(([t]) => t !== EV_SOLO_START && t !== EV_SOLO_END) : newEvents[picked])
      .filter(([, beat]) => beat < commitLocal)
      .map(([token, beat]) => [token, beat + w.offset]);
    committed.push(...keptNew);
    perWindow.push({ offset: w.offset, winEnd: w.winEnd, commitEnd: w.isFinal ? w.winEnd : w.cutNext, takes: effectiveTakes, prefillLen, injected, picked, newEvents: newEvents[picked].length, committed: keptNew.length, maxEventsHit });
    if (onWindow) onWindow(perWindow[perWindow.length - 1]);
    if (log) {
      log(`section model: window [${w.offset},${w.winEnd}) committed [${w.cutPrev},${w.isFinal ? w.winEnd : w.cutNext}) ` +
        `${keptNew.length} events (prefill ${prefillLen}${injected.length ? `, injected ${JSON.stringify(injected)}` : ""}${maxEventsHit ? ", hit maxEvents" : ""})`);
    }
  }
  // Windows commit disjoint beat ranges, so this only settles a window that
  // emitted two events on one beat. Same-beat order is the grammar's, which
  // is not token-id order.
  committed.sort((a, b) => a[1] - b[1] || eventRank(a[0]) - eventRank(b[0]));
  const lanes = eventsLane(committed, n);
  const counts = eventCounts(committed);
  return {
    events: committed,
    // one entry per window, so callers that log "take X of N" still can
    takes: perWindow,
    picked: 0,
    lanes,
    noteLanes: v2Lane(lanes),
    counts,
    windows: perWindow,
  };
}


function argmaxRow(row) {
  let best = 0;
  for (let i = 1; i < row.length; i += 1) if (row[i] > row[best]) best = i;
  return best;
}

export function eventCounts(events) {
  return {
    sections: events.filter(([t]) => t >= EV_SECTION && t < EV_SOLO_START).length,
    solos: events.filter(([t]) => t === EV_SOLO_START).length,
    starPower: events.filter(([t]) => t >= EV_STAR_START && t < EV_STAR_END).length,
  };
}
