// Re-placing a vocals segment's syllables at the times they are sung: a CTC
// character aligner hears the segment's vocal, everything the model wrote for
// it (its lines) is force-aligned to that (Viterbi over the characters, as
// torchaudio's forced_align), with a last catch-all token so singing the text
// doesn't hold lands there instead of stretching the last word. The notes'
// syllables take their letters' times through the lines, and an edit path
// over the segment's notes puts every syllable on the note nearest its time
// (never more than MAX_MATCH_S away). A note left without a syllable becomes
// a slide (a held continuation), a syllable on a slide makes it a sung note,
// and a syllable with no note near gets a new one, pitched like its nearest
// note. Phrase starts travel with their syllable.
// The lines' own word times also say where a segment stopped short of its
// lines (firstUnfinished), so the next one can start there and hear them again.
// Free of Node APIs: shared with the browser engine.

import { createGraphSession, runSession, tensor } from "./runtime.mjs";
import { LM_SAMPLE_RATE } from "./vocalLmAudio.mjs";

// The aligner's characters (blank 0).
const ALIGN_CHARS = "-aienoutsrmkldghybpwcvjzf'qx";
const CHAR_ID = new Map(Array.from(ALIGN_CHARS, (c, i) => [c, i]));
const TICKS_PER_BEAT = 48;
// A match further off than CAP costs the same; one further than MAX_MATCH_S
// never happens (the syllable gets a new note at its time).
const CAP = 1.0;
const MAX_MATCH_S = 1.5;
// Edit path costs: a slide left as a continuation, a sung note left as one,
// a syllable on a slide, a syllable given a new note.
const COSTS = { slide: 0.05, sung: 0.3, onSlide: 0.15, insert: 0.8 };
// How far past each segment the aligner hears.
const MARGIN_S = 0.3;
// The catch-all token's log-probability floor per frame.
const STAR_PENALTY = 2.0;
// Added notes sit at least this far from a kept note and each other, when there's room.
const MIN_GAP_S = 0.06;
const TAG = /<[^>]*>/g;

// A piece's letters with its markup tags left out.
export const pieceLetters = (piece) => letters(String(piece).replace(TAG, " "));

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

// SequenceMatcher(None, a, b).ratio().
export function similarity(a, b) {
  const total = a.length + b.length;
  if (!total) return 1;
  return (2 * matchingBlocks(a, b).reduce((n, [, , size]) => n + size, 0)) / total;
}

// The words of lines that have letters: [[line index, word]].
export function lineWords(lines) {
  const out = [];
  (lines || []).forEach((line, li) => {
    for (const word of String(line).replace(TAG, " ").split(/\s+/)) if (word && letters(word)) out.push([li, word]);
  });
  return out;
}

// The first word of a segment's lines its notes didn't finish: { k (its
// index in lineWords(lines)), at (where its first letter sits in the notes'
// letters, or null when it wasn't started), words }, k null when the notes
// have them all (or don't match the lines at all). Matched on letters, in
// blocks of 3 or more.
export function firstUnfinished(lines, chartPieces) {
  const words = lineWords(lines);
  const none = { k: null, at: null, words };
  if (!words.length) return none;
  const lt = words.map(([, w]) => letters(w));
  const chart = (chartPieces || []).map(pieceLetters).join("");
  if (!chart) return { k: 0, at: null, words };
  const blocks = matchingBlocks(lt.join(""), chart).filter(([, , size]) => size >= 3 || (size && size === chart.length));
  if (!blocks.length) return none;
  const [ai, bi, size] = blocks[blocks.length - 1];
  const endA = ai + size;
  const endC = bi + size;
  let start = 0;
  for (let k = 0; k < words.length; k += 1) {
    const end = start + lt[k].length;
    if (end > endA) return { k, at: start < endA ? endC - (endA - start) : null, words };
    start = end;
  }
  return none;
}

// For each char of c (the notes' letters), the index of the equal char of l
// (the lines' letters) it maps to, or -1: edit distance with l's tail free,
// so the notes map onto the first copy of a repeated line. Skipping l's
// letters costs MAP_SKIP_L each so missed repeats don't collapse later lines.
const MAP_SKIP_L = 0.34;
export function mapChars(c, l) {
  const n = c.length;
  const m = l.length;
  if (!n || !m) return new Array(n).fill(-1);
  const D = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  for (let j = 0; j <= m; j += 1) D[0][j] = j * MAP_SKIP_L;
  const cand = new Float64Array(m + 1);
  for (let i = 1; i <= n; i += 1) {
    const prev = D[i - 1];
    const row = D[i];
    cand[0] = prev[0] + 1;
    for (let j = 1; j <= m; j += 1) cand[j] = Math.min(prev[j - 1] + (l[j - 1] === c[i - 1] ? 0 : 1), prev[j] + 1);
    // skips of l's chars (moves left) cost MAP_SKIP_L each
    let best = Infinity;
    for (let j = 0; j <= m; j += 1) {
      const ar = j * MAP_SKIP_L;
      best = Math.min(best, cand[j] - ar);
      row[j] = best + ar;
    }
  }
  const out = new Array(n).fill(-1);
  let i = n;
  let j = 0;
  for (let x = 1; x <= m; x += 1) if (D[n][x] < D[n][j]) j = x;
  while (i > 0 && j > 0) {
    const cost = c[i - 1] === l[j - 1] ? 0 : 1;
    if (Math.abs(D[i][j] - (D[i - 1][j - 1] + cost)) < 1e-9) {
      if (!cost) out[i - 1] = j - 1;
      i -= 1;
      j -= 1;
    } else if (Math.abs(D[i][j] - (D[i - 1][j] + 1)) < 1e-9) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return out;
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
        const d = Math.abs(noteT[n - 1] - sylT[k - 1]);
        let v = D[at(k - 1, n - 1)] + w[k - 1] * Math.min(d, CAP) + (kinds[n - 1] === 1 ? COSTS.onSlide : 0);
        if (w[k - 1] > 0 && d > MAX_MATCH_S) v = Infinity;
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

// A vocal part is one voice: notes in time order, one on the previous one's
// tick moves a tick later, and every note ends by the next one's start.
export function oneVoice(grid) {
  for (let n = 1; n < grid.length; n += 1) if (grid[n][0] <= grid[n - 1][0]) grid[n][0] = grid[n - 1][0] + 1;
  for (let n = 0; n < grid.length - 1; n += 1) grid[n][1] = Math.max(1, Math.min(grid[n][1], grid[n + 1][0] - grid[n][0]));
  return grid;
}

const byKey = (a, b) => a[0][0] - b[0][0] || a[0][1] - b[0][1] || a[0][2] - b[0][2];

// The notes re-placed. grid: [slot, length, pitch, kind, phrase] per note;
// pieces: each note's text (null for slides); segments: [[s0, s1]] seconds;
// sylTimes(si, pieces) -> { tau, w } | null (a segment left as is).
// Letterless pieces ("?") ride on the syllable before; added notes in a run
// are spread between the kept notes around them; an emptied note an added
// one lands on goes. Returns { grid, pieces } in time order, one voice.
export async function placeAll(grid, pieces, beatTimes, segments, sylTimes) {
  const t = grid.map((g) => slotSeconds(g[0], beatTimes));
  const beatIndex = Array.from(beatTimes, (_, i) => i);
  const tickOf = (sec) => roundHalfEven(interp(sec, beatTimes, beatIndex) * TICKS_PER_BEAT);
  const texts = [...pieces];
  const out = grid.map((g, i) => [[...g], texts[i]]);
  // sort key: time, then the edit path's order
  const key = grid.map((_, i) => [t[i], 1e9, i]);
  const add = [];
  const drop = new Set();
  for (let si = 0; si < segments.length; si += 1) {
    const [s0, s1] = segments[si];
    const idx = [];
    for (let i = 0; i < grid.length; i += 1) {
      if (s0 <= t[i] && t[i] < s1 && (grid[i][3] === "sung" || grid[i][3] === "slide" || grid[i][3] === "talky")) idx.push(i);
    }
    let prev = null;
    for (const i of idx) {
      if (texts[i] && !letters(texts[i])) {
        if (prev != null) {
          texts[prev] += texts[i].trim();
          out[prev][1] = texts[prev];
          texts[i] = null;
          out[i][1] = null;
        }
      } else if (texts[i]) {
        prev = i;
      }
    }
    let syl = idx.filter((i) => texts[i]);
    const res = await sylTimes(si, syl.map((i) => texts[i]));
    if (!res || !idx.length) continue;
    let { tau, w } = res;
    let lstart = Array.isArray(res.lstart) && res.lstart.length === syl.length ? res.lstart : null;
    if (syl.length && w.some((v) => v === 0)) {
      const keepK = [];
      for (let k = 0; k < syl.length; k += 1) {
        if (w[k] > 0) keepK.push(k);
        else {
          texts[syl[k]] = null;
          out[syl[k]][1] = null;
        }
      }
      syl = keepK.map((k) => syl[k]);
      tau = keepK.map((k) => tau[k]);
      w = keepK.map((k) => w[k]);
      if (lstart) lstart = keepK.map((k) => lstart[k]);
    }
    const starts = new Set();
    syl.forEach((i, k) => {
      if (lstart != null ? (lstart[k] || (grid[i][4] && String(texts[i] || "").startsWith(" "))) : grid[i][4]) {
        starts.add(k);
      }
    });
    for (const i of idx) out[i][0][4] = false;
    tau = tau.map((x) => Math.min(Math.max(x, s0), s1 - 1e-3));
    const kinds = idx.map((i) => (grid[i][3] === "slide" ? 1 : grid[i][3] === "talky" ? 2 : 0));
    const ops = editPath(idx.map((i) => t[i]), kinds, tau, w);
    const pos = ops.map((op) => (op[0] === "m" ? t[idx[op[2]]] : op[0] === "c" ? t[idx[op[1]]] : null));
    // each run of added notes between two matched notes, placed together
    for (let j = 0; j < ops.length;) {
      if (ops[j][0] !== "i") { j += 1; continue; }
      const run = [j];
      let e = j + 1;
      for (; e < ops.length && ops[e][0] !== "m"; e += 1) if (ops[e][0] === "i") run.push(e);
      let lo = -Infinity;
      let placedBefore = false;
      for (let x = 0; x < j; x += 1) {
        if (ops[x][0] === "m" || ops[x][0] === "i") { lo = Math.max(lo, pos[x]); placedBefore = true; }
      }
      if (!placedBefore) lo = s0;
      const hi = e < ops.length ? pos[e] : s1 - 1e-3;
      const n = run.length;
      const gap = Math.min(MIN_GAP_S, Math.max(hi - lo, 1e-3) / (n + 1));
      const xs = run.map((r) => Math.min(Math.max(tau[ops[r][1]], lo), hi));
      const firstLo = placedBefore ? lo + gap : lo;
      for (let q = 0; q < n; q += 1) xs[q] = Math.max(xs[q], q ? xs[q - 1] + gap : firstLo);
      for (let q = n - 1; q >= 0; q -= 1) xs[q] = Math.min(xs[q], q < n - 1 ? xs[q + 1] - gap : hi - gap);
      run.forEach((r, q) => { pos[r] = xs[q]; });
      j = e;
    }
    let first = true;
    const added = [];
    ops.forEach((op, j) => {
      if (op[0] === "m") {
        const i = idx[op[2]];
        out[i][1] = texts[syl[op[1]]];
        out[i][0][4] = starts.has(op[1]);
        if (out[i][0][3] === "slide") out[i][0][3] = "sung";
        key[i] = [t[i], si, j];
        first = false;
      } else if (op[0] === "c") {
        const i = idx[op[1]];
        out[i][1] = null;
        if (!first && out[i][0][3] === "sung") out[i][0][3] = "slide";
        key[i] = [t[i], si, j];
      } else {
        const k = op[1];
        let near = idx[0];
        let best = Infinity;
        for (const i of idx) {
          const d = Math.abs(t[i] - tau[k]);
          if (d < best) { best = d; near = i; }
        }
        const g = [...grid[near]];
        g[0] = tickOf(pos[j]);
        g[4] = starts.has(k);
        // a talky neighbour has no pitch
        g[3] = grid[near][3] === "talky" ? "talky" : "sung";
        // no longer than the gap to the next heard syllable
        if (k + 1 < tau.length && w[k + 1] > 0) g[1] = Math.max(6, Math.min(g[1], tickOf(Math.max(tau[k + 1], pos[j])) - g[0]));
        add.push([[pos[j], si, j], g, texts[syl[k]]]);
        added.push(pos[j]);
        first = false;
      }
    });
    if (added.length) {
      ops.forEach((op) => {
        if (op[0] !== "c") return;
        const i = idx[op[1]];
        if (added.some((x) => Math.abs(x - t[i]) < MIN_GAP_S)) drop.add(i);
      });
    }
  }
  const all = [...out.flatMap(([g, p], i) => (drop.has(i) ? [] : [[key[i], g, p]])), ...add];
  all.sort(byKey);
  return { grid: oneVoice(all.map((x) => x[1])), pieces: all.map((x) => x[2]) };
}

// The last beat at or before sec (-1 before the first).
export function beatIndex(beatTimes, sec) {
  let n = 0;
  while (n < beatTimes.length && beatTimes[n] <= sec) n += 1;
  return n - 1;
}

// A restart must move on at least this far.
const MIN_ADVANCE_S = 8;
const EPS = 1e-6;

// One written segment [b0, b1) placed and ended: its syllables re-placed
// through its lines (aligner: segmentAligner), and where the next segment
// starts. When its notes stop short of its lines, it ends at the first word
// they didn't finish (where the aligner hears that word start, else at the
// note holding its first letter, else just after the last syllable) and the
// next segment starts on that beat, unless that's under MIN_ADVANCE_S in.
// It keeps its notes from ownFrom (where the one before ended) to its end,
// less the restarted word's syllables. midline: the one before restarted
// inside a line (its first note continues the phrase).
// Returns { grid, pieces (kept), next (beat), why, cutAt (s), lines (the
// lines it finished), midline, alignError }.
export async function endSegment({ aligner, y16, beatTimes, nBeats, b0, b1, lines, grid: g, pieces: p, ownFrom, midline }) {
  const s0 = beatTimes[b0];
  const s1 = beatTimes[b1];
  let onsets = null;
  let placed = { grid: g, pieces: p };
  let alignError = null;
  try {
    if (g.length) {
      placed = await placeAll(g, p, beatTimes, [[s0, s1]], async (_si, pcs) => {
        const r = await aligner.lineTimes(y16, s0, s1, lines, pcs);
        if (r) onsets = r.onsets;
        return r;
      });
    } else if (lines.length) {
      // no notes: the lines' times still say where to start again
      onsets = (await aligner.lineTimes(y16, s0, s1, lines, []))?.onsets || null;
    }
  } catch (err) {
    alignError = err;
    placed = { grid: g, pieces: p };
  }
  const t2 = placed.grid.map((x) => slotSeconds(x[0], beatTimes));

  let next = b1;
  let why = "cut";
  let cutAt = s1;
  const { k, at: cpos, words } = firstUnfinished(lines, p.filter(Boolean));
  if (k != null && b1 < nBeats && onsets && k < onsets.length && Number.isFinite(onsets[k])) {
    // the unfinished word's own time (the aligner heard every line, not only the notes' text)
    const rb = beatIndex(beatTimes, onsets[k] + 1e-3);
    if (rb < b1 && beatTimes[rb] - s0 >= MIN_ADVANCE_S) {
      next = rb;
      cutAt = Math.min(beatTimes[rb], onsets[k] - 0.08);
    }
  } else if (k != null && b1 < nBeats) {
    const filled = placed.pieces.flatMap((q, i) => (q ? [i] : []));
    let rb = null;
    if (cpos != null) {
      let acc = 0;
      for (const i of filled) {
        const n = pieceLetters(placed.pieces[i]).length;
        if (acc + n > cpos) { rb = beatIndex(beatTimes, t2[i] + 1e-3); break; }
        acc += n;
      }
    } else if (filled.length) {
      rb = beatIndex(beatTimes, t2[filled[filled.length - 1]] + 1e-3) + 1;
    }
    if (rb != null && rb < b1 && beatTimes[rb] - s0 >= MIN_ADVANCE_S) {
      next = rb;
      cutAt = beatTimes[rb];
    }
  }
  if (next < b1) why = `restart at "${words[k][1]}"`;
  let keep = placed.grid.flatMap((_, i) => (ownFrom - EPS <= t2[i] && t2[i] < cutAt - EPS ? [i] : []));
  if (next < b1 && cpos != null) {
    // the restarted word's syllables go too, wherever they were placed
    let acc = 0;
    const late = new Set();
    placed.pieces.forEach((q, i) => {
      if (!q) return;
      if (acc >= cpos) late.add(i);
      acc += pieceLetters(q).length;
    });
    keep = keep.filter((i) => !late.has(i));
  }
  let kDone = k;
  if (next < b1 && k != null) {
    // words before the restarted one whose notes fell past the cut went too:
    // Previous must not claim them, and a word cut in half loses its kept syllables
    const { k: k2, at: c2 } = firstUnfinished(lines, keep.map((i) => placed.pieces[i]).filter(Boolean));
    if (k2 != null && k - 3 <= k2 && k2 <= k) {
      kDone = k2;
      if (c2 != null) {
        let acc = 0;
        const late2 = new Set();
        for (const i of keep) {
          const q = placed.pieces[i];
          if (!q) continue;
          if (acc >= c2) late2.add(i);
          acc += pieceLetters(q).length;
        }
        keep = keep.filter((i) => !late2.has(i));
      }
    }
  }
  if (midline && keep.length) placed.grid[keep[0]][4] = false;
  let finished = lines;
  if (next < b1) {
    // the lines up to the unfinished word
    const done = words.slice(0, kDone);
    finished = [...new Set(done.map(([li]) => li))].sort((a, b) => a - b)
      .map((li) => done.filter(([l]) => l === li).map(([, w]) => w).join(" "));
  }
  return {
    grid: keep.map((i) => placed.grid[i]),
    pieces: keep.map((i) => placed.pieces[i]),
    next,
    why,
    cutAt,
    lines: finished,
    midline: next < b1 && kDone != null && kDone > 0 && words[kDone][0] === words[kDone - 1][0],
    alignError,
  };
}

export async function loadAligner(manifest, device, log = null) {
  return createGraphSession(manifest, "lm-aligner", { device, log });
}

// The aligner on one segment of y16 (the vocal at 16 kHz): each line's
// letters, and the notes' syllables through them.
export function segmentAligner(session) {
  let calls = 0;
  // Each char's start time (s) in the clip [s0 - margin, s1 + margin], or
  // null; a last catch-all token takes the singing after the last char.
  const charTimes = async (y16, s0, s1, chars) => {
    if (!chars.length) return [];
    const a = Math.trunc(Math.max(0, s0 - MARGIN_S) * LM_SAMPLE_RATE);
    const b = Math.trunc(Math.min(y16.length, (s1 + MARGIN_S) * LM_SAMPLE_RATE));
    const clip = y16.slice(a, b);
    const out = await runSession(session, { wav: tensor("float32", clip, [1, clip.length]) });
    calls += 1;
    const logp = await out.logp.getData();
    const [, frames, classes] = out.logp.dims;
    // + the catch-all class: max(blank, -penalty) each frame
    const wide = classes + 1;
    const lp = new Float32Array(frames * wide);
    for (let f = 0; f < frames; f += 1) {
      lp.set(logp.subarray(f * classes, (f + 1) * classes), f * wide);
      lp[f * wide + classes] = Math.max(logp[f * classes], -STAR_PENALTY);
    }
    const targets = [...chars.map((c) => CHAR_ID.get(c)), classes];
    if (targets.length > frames) return null;
    const path = forcedAlign(lp, frames, wide, targets);
    if (!path) return null;
    const fr = clip.length / LM_SAMPLE_RATE / frames;
    const times = [];
    for (let f = 0; f < frames; f += 1) {
      if (path[f] !== 0 && (f === 0 || path[f] !== path[f - 1])) times.push(a / LM_SAMPLE_RATE + f * fr);
    }
    return times.slice(0, chars.length);
  };

  // { tau, w, onsets, lstart } for a segment's note syllables (pcs), aligned through
  // the lines the model wrote for it; onsets: each lineWords(lines) word's
  // time (NaN when unknown); lstart: whether each piece begins a line.
  // Falls back to the syllables' own letters when fewer than 60% of them map
  // onto the lines'. null when the clip is too short.
  const lineTimes = async (y16, s0, s1, lines, pcs) => {
    const chars = [];
    const owner = [];
    pcs.forEach((p, k) => { for (const c of letters(p)) { chars.push(c); owner.push(k); } });
    const words = lineWords(lines);
    const lineChars = [];
    const lineOwner = [];
    words.forEach(([, word], wi) => { for (const c of letters(word)) { lineChars.push(c); lineOwner.push(wi); } });
    const onsets = new Array(words.length).fill(NaN);
    let ct = null;
    const mapped = lineChars.length ? mapChars(chars.join(""), lineChars.join("")) : chars.map(() => -1);
    const lfirst = new Set();
    for (let wi = 0; wi < words.length; wi += 1) {
      if (wi === 0 || words[wi][0] !== words[wi - 1][0]) lfirst.add(lineOwner.indexOf(wi));
    }
    let lstart = new Array(pcs.length).fill(false);
    const seen = new Set();
    for (let j = 0; j < mapped.length; j += 1) {
      const k = owner[j];
      if (seen.has(k)) continue;
      const x = mapped[j];
      if (x >= 0) {
        seen.add(k);
        lstart[k] = lfirst.has(x);
      }
    }
    if (lineChars.length && (!chars.length || mapped.filter((x) => x >= 0).length >= 0.6 * chars.length)) {
      const lt = await charTimes(y16, s0, s1, lineChars);
      if (lt) {
        for (let x = lt.length - 1; x >= 0; x -= 1) onsets[lineOwner[x]] = lt[x];
        ct = mapped.map((x) => (x >= 0 ? lt[x] : NaN));
      }
    }
    if (!ct) {
      lstart = null;
      if (!chars.length) return { tau: [], w: [], onsets, lstart: null };
      ct = await charTimes(y16, s0, s1, chars);
      if (!ct) return null;
    }
    const tau = new Array(pcs.length).fill(NaN);
    ct.forEach((x, j) => { if (Number.isNaN(tau[owner[j]]) && !Number.isNaN(x)) tau[owner[j]] = x; });
    const w = tau.map((x) => (Number.isNaN(x) ? 0 : 1));
    let last = s0;
    for (let k = 0; k < tau.length; k += 1) {
      if (Number.isNaN(tau[k])) tau[k] = last;
      last = tau[k];
    }
    return { tau, w, onsets, lstart };
  };
  return { lineTimes, get calls() { return calls; } };
}
