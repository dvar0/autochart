// Re-placing a vocals take's syllables at the times they are sung: a CTC
// character aligner hears each segment's vocal, the take's own words are
// force-aligned to it (Viterbi over the characters, as torchaudio's
// forced_align), and an edit path over the segment's notes puts every syllable
// on the note nearest its time. A note left without a syllable becomes a
// slide (a held continuation), a syllable on a slide makes it a sung note, and
// a syllable with no note near gets a new one, pitched like its nearest note.
// Phrase starts travel with their syllable.
// Words a segment's written lines end with but its notes left out (the
// tail) are aligned after its own syllables and kept where the aligner hears
// them clearly: mostly they land on a note the model wrote without a word.
// Free of Node APIs: shared with the browser engine.

import { createGraphSession, runSession, tensor } from "./runtime.mjs";
import { LM_SAMPLE_RATE } from "./vocalLmAudio.mjs";

// The aligner's characters (blank 0).
const ALIGN_CHARS = "-aienoutsrmkldghybpwcvjzf'qx";
const CHAR_ID = new Map(Array.from(ALIGN_CHARS, (c, i) => [c, i]));
const TICKS_PER_BEAT = 48;
const CAP = 1.0;
// Edit path costs: a slide left as a continuation, a sung note left as one,
// a syllable on a slide, a syllable given a new note.
const COSTS = { slide: 0.05, sung: 0.3, onSlide: 0.15, insert: 0.8 };
// How far past each segment the aligner hears.
const MARGIN_S = 0.3;
// A tail word is kept when the mean probability of its letters is at least this.
export const TAIL_CONFIDENCE = 0.4;
const TAG = /<[^>]*>/g;

// A syllable's letters as the aligner spells them.
export function letters(piece) {
  const s = String(piece).toLowerCase().replaceAll("’", "'").normalize("NFKD");
  let out = "";
  for (const c of s) if ((c >= "a" && c <= "z") || c === "'") out += c;
  return out;
}

// The matching blocks of a and b (Python's difflib.SequenceMatcher with
// autojunk off): [[i, j, size]] in order, ending with [a.length, b.length, 0].
export function matchingBlocks(a, b) {
  const b2j = new Map();
  for (let j = 0; j < b.length; j += 1) {
    if (!b2j.has(b[j])) b2j.set(b[j], []);
    b2j.get(b[j]).push(j);
  }
  const longest = (alo, ahi, blo, bhi) => {
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map();
    for (let i = alo; i < ahi; i += 1) {
      const next = new Map();
      for (const j of b2j.get(a[i]) || []) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) || 0) + 1;
        next.set(j, k);
        if (k > bestsize) { besti = i - k + 1; bestj = j - k + 1; bestsize = k; }
      }
      j2len = next;
    }
    return [besti, bestj, bestsize];
  };
  const found = [];
  const queue = [[0, a.length, 0, b.length]];
  while (queue.length) {
    const [alo, ahi, blo, bhi] = queue.pop();
    const [i, j, k] = longest(alo, ahi, blo, bhi);
    if (!k) continue;
    found.push([i, j, k]);
    if (alo < i && blo < j) queue.push([alo, i, blo, j]);
    if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
  }
  found.sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
  const blocks = [];
  let [i1, j1, k1] = [0, 0, 0];
  for (const [i2, j2, k2] of found) {
    if (i1 + k1 === i2 && j1 + k1 === j2) k1 += k2;
    else {
      if (k1) blocks.push([i1, j1, k1]);
      [i1, j1, k1] = [i2, j2, k2];
    }
  }
  if (k1) blocks.push([i1, j1, k1]);
  blocks.push([a.length, b.length, 0]);
  return blocks;
}

// The words of a segment's written lines after the last one its notes carry:
// [[piece, starts a line]]. Matched on letters (accents and syllable splits
// differ between the lines and the notes); empty when the notes have them
// all, or when the next segment's notes start with them (carried over, not
// dropped).
export function droppedTail(lines, chartWords, nextChartWords = null) {
  const toks = [];
  for (const line of lines || []) {
    let first = true;
    for (const tok of String(line).replace(TAG, " ").split(/\s+/)) {
      const lt = letters(tok);
      if (!lt) continue;
      toks.push([` ${tok.replace(/[^\p{L}\p{N}_'’-]/gu, "")}`, lt, first]);
      first = false;
    }
  }
  if (!toks.length) return [];
  const chart = letters((chartWords || []).join("").replace(TAG, " "));
  let end = 0;
  if (chart) {
    const blocks = matchingBlocks(toks.map((x) => x[1]).join(""), chart)
      .filter(([, , size]) => size >= 3 || (size && size === chart.length));
    if (!blocks.length) return [];
    const [ai, , size] = blocks[blocks.length - 1];
    // the first word starting at or after the match's end
    let at = 0;
    while (end < toks.length && at < ai + size) { at += toks[end][1].length; end += 1; }
  }
  const tail = toks.slice(end);
  if (!tail.length) return [];
  const next = letters((nextChartWords || []).join("").replace(TAG, " "));
  if (next && next.startsWith(tail.map((x) => x[1]).join("").slice(0, Math.min(next.length, 12)))) return [];
  return tail.map(([piece, , start]) => [piece, start]);
}

// Viterbi CTC alignment of targets (char ids, no blanks) to logp [frames x
// classes]: the class at each frame, or null when the frames are too few.
export function forcedAlign(logp, frames, classes, targets, blank = 0) {
  const T = frames;
  const L = targets.length;
  const S = 2 * L + 1;
  let R = 0;
  for (let i = 1; i < L; i += 1) if (targets[i] === targets[i - 1]) R += 1;
  if (T < L + R) return null;
  const at = (t, i) => logp[t * classes + (i % 2 === 0 ? blank : targets[(i - 1) / 2])];
  let prev = new Float64Array(S).fill(-Infinity);
  let cur = new Float64Array(S);
  const back = new Int8Array(T * S).fill(-1);
  let start = T - (L + R) > 0 ? 0 : 1;
  let end = S === 1 ? 1 : 2;
  for (let i = start; i < end; i += 1) prev[i] = at(0, i);
  for (let t = 1; t < T; t += 1) {
    if (T - t <= L + R) {
      if (start % 2 === 1 && targets[(start - 1) / 2] !== targets[(start + 1) / 2]) start += 1;
      start += 1;
    }
    if (t <= L + R) {
      if (end % 2 === 0 && end < 2 * L && targets[end / 2 - 1] !== targets[end / 2]) end += 1;
      end += 1;
    }
    cur.fill(-Infinity);
    let loop = start;
    if (start === 0) {
      cur[0] = prev[0] + logp[t * classes + blank];
      back[t * S] = 0;
      loop += 1;
    }
    for (let i = loop; i < end; i += 1) {
      const x0 = prev[i];
      const x1 = prev[i - 1];
      let x2 = -Infinity;
      if (i % 2 !== 0 && i !== 1 && targets[(i - 1) / 2] !== targets[(i - 1) / 2 - 1]) x2 = prev[i - 2];
      let best;
      if (x2 > x1 && x2 > x0) {
        best = x2;
        back[t * S + i] = 2;
      } else if (x1 > x0 && x1 > x2) {
        best = x1;
        back[t * S + i] = 1;
      } else {
        best = x0;
        back[t * S + i] = 0;
      }
      cur[i] = best + at(t, i);
    }
    [prev, cur] = [cur, prev];
  }
  let state = S > 1 && prev[S - 1] > prev[S - 2] ? S - 1 : S > 1 ? S - 2 : 0;
  const path = new Int32Array(T);
  for (let t = T - 1; t >= 0; t -= 1) {
    path[t] = state % 2 === 0 ? blank : targets[(state - 1) / 2];
    state -= back[t * S + state];
  }
  return path;
}

// Each run of one non-blank class (torchaudio's merge_tokens): its first
// frame and the mean probability of its class over the run.
function spans(path, logp, classes, blank = 0) {
  const out = [];
  for (let t = 0; t < path.length; t += 1) {
    if (path[t] === blank) continue;
    const p = Math.exp(logp[t * classes + path[t]]);
    if (t === 0 || path[t] !== path[t - 1]) out.push({ start: t, sum: p, n: 1 });
    else { out[out.length - 1].sum += p; out[out.length - 1].n += 1; }
  }
  return out.map((x) => ({ start: x.start, score: x.sum / x.n }));
}

// The edit path between a segment's notes (times, kinds 0 sung, 1 slide,
// 2 talky) and its syllables (times, weights): ops ["m", k, n] | ["c", n] |
// ["i", k].
export function editPath(noteT, kinds, sylT, w) {
  const K = sylT.length;
  const N = noteT.length;
  const D = new Float64Array((K + 1) * (N + 1)).fill(Infinity);
  const B = new Uint8Array((K + 1) * (N + 1));
  const at = (k, n) => k * (N + 1) + n;
  D[0] = 0;
  for (let k = 0; k <= K; k += 1) {
    for (let n = 0; n <= N; n += 1) {
      if (k && n) {
        const v = D[at(k - 1, n - 1)] + w[k - 1] * Math.min(Math.abs(noteT[n - 1] - sylT[k - 1]), CAP)
          + (kinds[n - 1] === 1 ? COSTS.onSlide : 0);
        if (v < D[at(k, n)]) { D[at(k, n)] = v; B[at(k, n)] = 0; }
      }
      if (n) {
        const v = D[at(k, n - 1)] + (kinds[n - 1] === 1 ? COSTS.slide : COSTS.sung);
        if (v < D[at(k, n)]) { D[at(k, n)] = v; B[at(k, n)] = 1; }
      }
      if (k) {
        const v = D[at(k - 1, n)] + COSTS.insert;
        if (v < D[at(k, n)]) { D[at(k, n)] = v; B[at(k, n)] = 2; }
      }
    }
  }
  const ops = [];
  let k = K;
  let n = N;
  while (k || n) {
    const b = B[at(k, n)];
    if (b === 0) { ops.push(["m", k - 1, n - 1]); k -= 1; n -= 1; }
    else if (b === 1) { ops.push(["c", n - 1]); n -= 1; }
    else { ops.push(["i", k - 1]); k -= 1; }
  }
  return ops.reverse();
}

// np.interp: x on the grid xs -> ys, clamped at the ends.
function interp(x, xs, ys) {
  const n = xs.length;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  return ys[lo] + ((x - xs[lo]) * (ys[hi] - ys[lo])) / (xs[hi] - xs[lo]);
}

export function slotSeconds(slot, beatTimes) {
  const b = slot / TICKS_PER_BEAT;
  const i = Math.min(Math.max(Math.floor(b), 0), beatTimes.length - 2);
  if (b <= 0) return beatTimes[0];
  if (b >= beatTimes.length - 1) return beatTimes[beatTimes.length - 1];
  return beatTimes[i] + (b - i) * (beatTimes[i + 1] - beatTimes[i]);
}

// Half to even, as Python's round on a float.
function roundHalfEven(x) {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

// The take re-placed. grid: [slot, length, pitch, kind, phrase] per note;
// pieces: each note's text (null for slides); segments: [[s0, s1]] seconds;
// sylTimes(si, pieces) -> { tau, w, conf } | null (a segment left as is).
// extras[si]: that segment's dropped tail ([[piece, starts a line]]), kept
// where conf >= threshold. onSegment(si, take): after each segment, the take
// so far (that segment and the ones before re-placed), for a live view.
// Returns { grid, pieces, recovered } (recovered: the tail words kept).
export async function placeAll(grid, pieces, beatTimes, segments, sylTimes, { extras = [], threshold = TAIL_CONFIDENCE, onSegment = null } = {}) {
  const t = grid.map((g) => slotSeconds(g[0], beatTimes));
  const beatIndex = Array.from(beatTimes, (_, i) => i);
  const tickOf = (sec) => roundHalfEven(interp(sec, beatTimes, beatIndex) * TICKS_PER_BEAT);
  const out = grid.map((g, i) => [[...g], pieces[i]]);
  const add = [];
  let recovered = 0;
  // The notes in time order (added ones among them) as one voice, as the
  // decoder writes them: an added note can round onto a note's tick (it
  // moves a tick later) and takes its nearest note's length (each note is
  // stopped at the next).
  const assemble = () => {
    const all = [...out.map(([g, p], i) => [t[i], [...g], p]), ...add.map(([at, g, p]) => [at, [...g], p])];
    all.sort((a, b) => a[0] - b[0]);
    const placed = all.map((x) => x[1]);
    for (let k = 1; k < placed.length; k += 1) {
      if (placed[k][0] <= placed[k - 1][0]) placed[k][0] = placed[k - 1][0] + 1;
    }
    for (let k = 0; k < placed.length - 1; k += 1) {
      const [s, len, , kind] = placed[k];
      if (kind !== "onset" && s + len > placed[k + 1][0]) placed[k][1] = Math.max(1, placed[k + 1][0] - s);
    }
    return { grid: placed, pieces: all.map((x) => x[2]), recovered };
  };
  const placeSegment = async (si) => {
    const [s0, s1] = segments[si];
    const idx = [];
    for (let i = 0; i < grid.length; i += 1) {
      if (s0 <= t[i] && t[i] < s1 && (grid[i][3] === "sung" || grid[i][3] === "slide" || grid[i][3] === "talky")) idx.push(i);
    }
    const syl = idx.filter((i) => pieces[i]);
    const ex = extras[si] || [];
    const res = await sylTimes(si, [...syl.map((i) => pieces[i]), ...ex.map((x) => x[0])]);
    if (!res || !(idx.length || ex.length) || !grid.length) return;
    const n0 = syl.length;
    const keep = [];
    ex.forEach((_, j) => {
      const k = n0 + j;
      if (res.w[k] > 0 && res.conf[k] >= threshold && s0 - 0.1 <= res.tau[k] && res.tau[k] <= s1 + MARGIN_S) keep.push(j);
    });
    const sel = [...syl.keys(), ...keep.map((j) => n0 + j)];
    const P = [...syl.map((i) => pieces[i]), ...keep.map((j) => ex[j][0])];
    if (!idx.length && !P.length) return;
    const tau = sel.map((k) => res.tau[k]);
    const w = sel.map((k) => res.w[k]);
    const starts = new Set(syl.map((i, k) => (grid[i][4] ? k : -1)).filter((k) => k >= 0));
    keep.forEach((j, q) => { if (ex[j][1]) starts.add(n0 + q); });
    for (const i of idx) out[i][0][4] = false;
    const kinds = idx.map((i) => (grid[i][3] === "slide" ? 1 : grid[i][3] === "talky" ? 2 : 0));
    const ops = editPath(idx.map((i) => t[i]), kinds, tau, w);
    const pos = ops.map((op) => (op[0] === "m" ? t[idx[op[2]]] : op[0] === "c" ? t[idx[op[1]]] : null));
    ops.forEach((op, j) => {
      if (op[0] !== "i") return;
      let lo = s0;
      let found = false;
      for (let x = 0; x < j; x += 1) if (pos[x] != null) { lo = found ? Math.max(lo, pos[x]) : pos[x]; found = true; }
      let hi = s1 + MARGIN_S;
      found = false;
      for (let x = j + 1; x < pos.length; x += 1) if (pos[x] != null) { hi = found ? Math.min(hi, pos[x]) : pos[x]; found = true; }
      pos[j] = hi > lo ? Math.min(Math.max(tau[op[1]], lo + 1e-3), hi - 1e-3) : lo;
    });
    let first = true;
    ops.forEach((op, j) => {
      if (op[0] === "m") {
        const i = idx[op[2]];
        out[i][1] = P[op[1]];
        out[i][0][4] = starts.has(op[1]);
        if (out[i][0][3] === "slide") out[i][0][3] = "sung";
        if (op[1] >= n0) recovered += 1;
        first = false;
      } else if (op[0] === "c") {
        const i = idx[op[1]];
        out[i][1] = null;
        if (!first && out[i][0][3] === "sung") out[i][0][3] = "slide";
      } else {
        const k = op[1];
        const pool = idx.length ? idx : grid.map((_, i) => i);
        let near = pool[0];
        let best = Infinity;
        for (const i of pool) {
          const d = Math.abs(t[i] - tau[k]);
          if (d < best) { best = d; near = i; }
        }
        const g = [...grid[near]];
        g[0] = tickOf(pos[j]);
        g[3] = "sung";
        g[4] = starts.has(k);
        add.push([pos[j], g, P[k]]);
        if (k >= n0) recovered += 1;
        first = false;
      }
    });
  };
  for (let si = 0; si < segments.length; si += 1) {
    await placeSegment(si);
    if (onSegment) onSegment(si, assemble());
  }
  return assemble();
}

export async function loadAligner(manifest, device, log = null) {
  return createGraphSession(manifest, "lm-aligner", { device, log });
}

// Re-places a take with the aligner on y16 (the vocal at 16 kHz).
// segments: [[s0, s1]] seconds; extras[si]: each segment's dropped tail
// (droppedTail). onSegment(si, take) after each segment.
export async function alignTake({ session, y16, grid, pieces, beatTimes, segments, extras = [], threshold = TAIL_CONFIDENCE, onSegment = null }) {
  let calls = 0;
  const sylTimes = async (si, pcs) => {
    const [s0, s1] = segments[si];
    const chars = [];
    const owner = [];
    pcs.forEach((p, k) => {
      for (const c of letters(p)) {
        chars.push(CHAR_ID.get(c));
        owner.push(k);
      }
    });
    let found = [];
    if (chars.length) {
      const a = Math.trunc(Math.max(0, s0 - MARGIN_S) * LM_SAMPLE_RATE);
      const b = Math.trunc(Math.min(y16.length, (s1 + MARGIN_S) * LM_SAMPLE_RATE));
      const clip = y16.slice(a, b);
      const out = await runSession(session, { wav: tensor("float32", clip, [1, clip.length]) });
      calls += 1;
      const logp = await out.logp.getData();
      const [, frames, classes] = out.logp.dims;
      if (chars.length > frames) return null;
      const path = forcedAlign(logp, frames, classes, chars);
      if (!path) return null;
      const fr = clip.length / LM_SAMPLE_RATE / frames;
      found = spans(path, logp, classes).map((x) => ({ at: a / LM_SAMPLE_RATE + x.start * fr, score: x.score }));
    }
    const tau = new Array(pcs.length).fill(NaN);
    const scores = pcs.map(() => []);
    found.forEach(({ at, score }, j) => {
      const k = owner[j];
      if (k == null) return;
      if (Number.isNaN(tau[k])) tau[k] = at;
      scores[k].push(score);
    });
    const w = tau.map((x) => (Number.isNaN(x) ? 0 : 1));
    const conf = scores.map((xs) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : 0));
    let last = s0;
    for (let k = 0; k < tau.length; k += 1) {
      if (Number.isNaN(tau[k])) tau[k] = last;
      last = tau[k];
    }
    return { tau, w, conf };
  };
  const placed = await placeAll(grid, pieces, beatTimes, segments, sylTimes, { extras, threshold, onSegment });
  return { ...placed, calls };
}
