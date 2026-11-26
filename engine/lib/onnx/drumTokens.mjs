// Pro drums tokens (model token format drum_combo_v0, or drum_combo_v3): a
// beat is POS DRUM [DYN] [LANE] POS DRUM ..., one DRUM token per instant
// naming every pad hit there. Ids 0..55 mean the same as in the guitar models
// (specials, difficulty, positions on 48 ticks per beat); DRUM_BASE + combo id
// for the 161 non-empty hits: kick 0 none / 1 kick / 2 2x kick, red 0/1,
// yellow, blue, green 0 off / 1 tom / 2 cymbal.
//
// Token format v3 adds, after v0's 217 ids: DYN (the instant's dynamics, red/
// yellow/blue/green each normal 0 / ghost 1 / accent 2, written after the DRUM
// token only when some pad is not normal), LANE (the instant lies in a roll, a
// swell, a fill, or a combination) and FLAG (three prefix tokens after DIFF,
// each off / on / auto: does this part mark dynamics, fills, roll lanes).
// Token format v7 keeps v3's ids below 302 and adds four prefix flags
// (ghost, accent, fill, roll), FILL lengths (half beats), a fill-rate prompt
// token and a per-beat fill lane: FNONE, or FACT POS FILL (the fill's
// activation instant and its length). The lane is written beat by beat after
// the notes and sits after the beat's notes in the stream.
// Free of Node APIs: shared with the browser engine.

import { writeChartText } from "../../../shared/chartWriter.js";
import { BOS_TOKEN, BEAT_TOKEN, EOS_TOKEN, POS_BASE, TICKS_PER_BEAT } from "./chartEventStream.mjs";

export const DRUM_INSTRUMENT = "drums";
export const DRUM_DIFF_BASE = 4;
export const DRUM_BASE = POS_BASE + TICKS_PER_BEAT; // 56
export const DRUM_COMBOS = 3 * 2 * 3 * 3 * 3 - 1; // 161
export const DRUM_VOCAB_SIZE = DRUM_BASE + DRUM_COMBOS; // 217
// token format v3
export const DYN_BASE = DRUM_VOCAB_SIZE; // 217
export const N_DYN = 3 ** 4 - 1; // 80
export const LANE_BASE = DYN_BASE + N_DYN; // 297
// (roll 0 none / 1 single / 2 swell, fill 0/1) -> code
export const LANE_CODES = [[1, 0], [2, 0], [0, 1], [1, 1], [2, 1]];
export const FLAG_BASE = LANE_BASE + LANE_CODES.length; // 302
export const FLAG_NAMES = ["dyn", "fill", "roll"];
export const FLAG_STATES = ["off", "on", "auto"];
export const DRUM_VOCAB_SIZE_V3 = FLAG_BASE + FLAG_NAMES.length * FLAG_STATES.length; // 311
// token format v7
export const FLAG_NAMES_V7 = ["ghost", "accent", "fill", "roll"];
export const FILL_BASE = FLAG_BASE + FLAG_NAMES_V7.length * FLAG_STATES.length; // 314
export const N_FILL_LENGTHS = 17; // 0, 0.5, ..., 8 beats
export const RATE_BASE = FILL_BASE + N_FILL_LENGTHS; // 331
export const FILL_RATE_STATES = ["auto", "r1", "r2", "r3", "r4"];
export const FLANE_BASE = RATE_BASE + FILL_RATE_STATES.length; // 336
export const FL_NONE = FLANE_BASE;
export const FL_ACT = FLANE_BASE + 1;
export const DRUM_VOCAB_SIZE_V7 = FLANE_BASE + 2; // 338
const DEFAULT_FILL_TICKS = 4 * TICKS_PER_BEAT; // a FACT written without its length
export const DRUM_TOKEN_FORMATS = { drum_combo_v0: DRUM_VOCAB_SIZE, drum_combo_v3: DRUM_VOCAB_SIZE_V3, drum_combo_v7: DRUM_VOCAB_SIZE_V7 };
export const DRUM_DIFFICULTIES = ["expert", "hard", "medium", "easy"];
const SECTION_NAMES = { expert: "ExpertDrums", hard: "HardDrums", medium: "MediumDrums", easy: "EasyDrums" };

// The engine's vocab constants; a model manifest that disagrees is refused.
export const DRUM_VOCAB_KEYS = { DIFF_BASE: DRUM_DIFF_BASE, POS_BASE, DRUM_BASE, N_COMBOS: DRUM_COMBOS, DRUM_VOCAB_SIZE, TICKS_PER_BEAT };
export const DRUM_VOCAB_KEYS_V3 = {
  DIFF_BASE: DRUM_DIFF_BASE, POS_BASE, DRUM_BASE, N_COMBOS: DRUM_COMBOS, DYN_BASE, N_DYN, LANE_BASE, FLAG_BASE,
  DRUM_VOCAB_SIZE: DRUM_VOCAB_SIZE_V3, TICKS_PER_BEAT,
};

export const DRUM_VOCAB_KEYS_V7 = {
  DIFF_BASE: DRUM_DIFF_BASE, POS_BASE, DRUM_BASE, N_COMBOS: DRUM_COMBOS, DYN_BASE, N_DYN, LANE_BASE, FLAG_BASE,
  FILL_BASE, N_FILL_LENGTHS, RATE_BASE, FLANE_BASE, FL_NONE, FL_ACT, DRUM_VOCAB_SIZE: DRUM_VOCAB_SIZE_V7, TICKS_PER_BEAT,
};

// The vocab keys a drum model manifest must agree on for its token format.
export function drumVocabKeys(tokenFormat = "drum_combo_v0") {
  if (tokenFormat === "drum_combo_v7") return DRUM_VOCAB_KEYS_V7;
  return tokenFormat === "drum_combo_v3" ? DRUM_VOCAB_KEYS_V3 : DRUM_VOCAB_KEYS;
}

// Instants with extras (dynamics, lanes) in the chart: v3 and v7.
export function drumHasMarks(tokenFormat) {
  return tokenFormat === "drum_combo_v3" || tokenFormat === "drum_combo_v7";
}

export function drumDifficultyToken(difficulty) {
  const index = DRUM_DIFFICULTIES.indexOf(String(difficulty || "expert").toLowerCase());
  return DRUM_DIFF_BASE + (index < 0 ? 0 : index);
}

// POS and DRUM tokens: everything a v0 drum beat holds (the repeats check
// reads these).
export function isDrumNoteLevel(t) {
  return t >= POS_BASE && t < DRUM_VOCAB_SIZE;
}

// v3: POS, DRUM, DYN and LANE tokens (the FLAG tokens are prefix only).
export function isDrumNoteLevelV3(t) {
  return t >= POS_BASE && t < FLAG_BASE;
}

export function drumNoteLevelFor(tokenFormat = "drum_combo_v0") {
  // v7: POS and DRUM only (as the reference's repeats check reads it)
  return tokenFormat === "drum_combo_v3" ? isDrumNoteLevelV3 : isDrumNoteLevel;
}

// The prompt flags as prefix tokens: [dyn, fill, roll], each off / on / auto.
export function drumFlagToken(name, state) {
  const i = FLAG_NAMES.indexOf(String(name));
  const s = FLAG_STATES.indexOf(String(state));
  if (i < 0 || s < 0) throw new Error(`drum flag ${name}=${state} is not a flag this model reads`);
  return FLAG_BASE + i * FLAG_STATES.length + s;
}

export function drumFlagTokens(flags = {}) {
  return FLAG_NAMES.map((name) => drumFlagToken(name, flags[name] || "auto"));
}

// [DIFF, dyn flag, fill flag, roll flag] for a v3 model; [DIFF] for v0;
// v7: [DIFF, ghost, accent, fill, roll, RATE], every flag and the rate
// "auto" below Expert (as the model was trained).
export function drumPrefixTokens(difficulty, flags = {}, tokenFormat = "drum_combo_v0", fillRate = "auto") {
  const prefix = [drumDifficultyToken(difficulty)];
  if (tokenFormat === "drum_combo_v3") prefix.push(...drumFlagTokens(flags));
  if (tokenFormat === "drum_combo_v7") {
    const expert = String(difficulty || "expert").toLowerCase() === "expert";
    FLAG_NAMES_V7.forEach((name, i) => {
      const state = expert ? String(flags[name] || "auto") : "auto";
      const s = FLAG_STATES.indexOf(state);
      if (s < 0) throw new Error(`drum flag ${name}=${state} is not a flag this model reads`);
      prefix.push(FLAG_BASE + i * FLAG_STATES.length + s);
    });
    const rate = FILL_RATE_STATES.indexOf(expert ? String(fillRate || "auto") : "auto");
    if (rate < 0) throw new Error(`fill rate ${fillRate} is not one this model reads`);
    prefix.push(RATE_BASE + rate);
  }
  return prefix;
}

export function isFillLaneToken(t) {
  return t >= FLANE_BASE && t < DRUM_VOCAB_SIZE_V7;
}

// A generated v7 beat (notes, then its fill lane) -> [notes, lane].
export function splitFillLane(beat) {
  const k = beat.findIndex(isFillLaneToken);
  return k < 0 ? [beat.slice(), []] : [beat.slice(0, k), beat.slice(k)];
}

// A beat's notes plus its fill lane, as the model's stream holds them: a lane
// that doesn't start with a lane token gets FNONE first.
export function mergeFillLane(notes, lane) {
  const l = lane && lane.length ? lane : [FL_NONE];
  return [...notes, ...(isFillLaneToken(l[0]) ? l : [FL_NONE, ...l])];
}

// [activation tick, length in ticks] of each fill in per-beat fill lanes. A
// FACT without its POS sits at position 0, one without its length gets 4
// beats; other tokens out of grammar are dropped.
export function fillActsFromLanes(lanes) {
  const acts = [];
  lanes.forEach((lane, b) => {
    if (!lane.length || lane[0] !== FL_ACT) return;
    const rest = lane.slice(1);
    let pos = 0;
    if (rest.length && rest[0] >= POS_BASE && rest[0] < DRUM_BASE) pos = rest.shift() - POS_BASE;
    let length = DEFAULT_FILL_TICKS;
    if (rest.length && rest[0] >= FILL_BASE && rest[0] < FILL_BASE + N_FILL_LENGTHS) {
      length = (rest.shift() - FILL_BASE) * (TICKS_PER_BEAT / 2);
    }
    acts.push([b * TICKS_PER_BEAT + pos, length]);
  });
  return acts;
}

function lowerBound(xs, v) {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(xs, v) {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// A time-sorted grid [beat, pos, hit, dyn, lane] with its fill flags set from
// acts [activation instant index, length in ticks]: the instants up to the
// length before each activation are fill. A fill never reaches back past the
// previous activation; one that would touch it starts two instants after it,
// and one right after it (no room for a separate span) is dropped.
function placeFills(grid, acts) {
  const qs = grid.map(([b, p]) => b * TICKS_PER_BEAT + p);
  const fillAt = new Array(grid.length).fill(0);
  let prevAct = null;
  for (const [iAct, length] of [...acts].sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    let i0 = lowerBound(qs, qs[iAct] - length);
    if (prevAct != null && i0 <= prevAct + 1) {
      const close = qs[prevAct + 1] - qs[prevAct] <= LANE_MAX_GAP.fill;
      if (close && iAct <= prevAct + 1) continue;
      const minI0 = close ? prevAct + 2 : prevAct + 1;
      if (i0 < minI0) i0 = minI0;
    }
    for (let i = i0; i <= iAct; i += 1) fillAt[i] = 1;
    prevAct = iAct;
  }
  return grid.map(([b, p, h, d, lf], i) => [b, p, h, d, [lf[0], fillAt[i]]]);
}

// Generated v7 beats (each = notes + fill lane) -> time-sorted instants
// [beat, pos, hit, dyn, lane]. Each fill's activation goes on the instant of
// its beat nearest the FACT position (an empty beat: the nearest instant
// within half a beat, else the fill is dropped), then placeFills' rules.
export function drumInstantsV7(beats) {
  const split = beats.map(splitFillLane);
  const raw = split.flatMap(([notes], b) => drumBeatInstantsV3(notes).map(([pos, hit, dyn, lane]) => [b, pos, hit, dyn, lane]));
  const grid = raw.map((x, i) => [x, i]).sort((a, c) => a[0][0] - c[0][0] || a[0][1] - c[0][1] || a[1] - c[1]).map(([x]) => x);
  const qs = grid.map(([b, p]) => b * TICKS_PER_BEAT + p);
  const acts = [];
  const used = new Set();
  for (const [a, length] of fillActsFromLanes(split.map(([, lane]) => lane))) {
    const beat = Math.floor(a / TICKS_PER_BEAT);
    let lo = lowerBound(qs, beat * TICKS_PER_BEAT);
    let hi = lowerBound(qs, (beat + 1) * TICKS_PER_BEAT);
    if (lo === hi) {
      lo = lowerBound(qs, a - TICKS_PER_BEAT / 2);
      hi = upperBound(qs, a + TICKS_PER_BEAT / 2);
      if (lo === hi) continue;
    }
    let iAct = lo;
    for (let i = lo + 1; i < hi; i += 1) {
      const da = Math.abs(qs[i] - a);
      const db = Math.abs(qs[iAct] - a);
      if (da < db || (da === db && qs[i] < qs[iAct])) iAct = i;
    }
    if (used.has(iAct)) continue;
    used.add(iAct);
    acts.push([iAct, length]);
  }
  return placeFills(grid, acts);
}

// The fill lane of each beat (the notes' own tokens removed).
export function drumFillLanes(beats) {
  return beats.map((beat) => splitFillLane(beat)[1]);
}

// [red, yellow, blue, green] dynamics (0 normal, 1 ghost, 2 accent) -> DYN
// token, null when all normal.
export function dynToken(d) {
  const code = d[0] + 3 * d[1] + 9 * d[2] + 27 * d[3];
  return code === 0 ? null : DYN_BASE + code - 1;
}

export function dynOfToken(t) {
  const v = t - DYN_BASE + 1;
  return [v % 3, Math.floor(v / 3) % 3, Math.floor(v / 9) % 3, Math.floor(v / 27) % 3];
}

// combo id -> [kick, red, yellow, blue, green]
export function comboHit(id) {
  let v = id + 1;
  const g = v % 3; v = Math.floor(v / 3);
  const b = v % 3; v = Math.floor(v / 3);
  const y = v % 3; v = Math.floor(v / 3);
  const r = v % 2; v = Math.floor(v / 2);
  return [v, r, y, b, g];
}

export function comboId([k, r, y, b, g]) {
  return ((((k * 2 + r) * 3 + y) * 3 + b) * 3 + g) - 1;
}

// One beat's hits: [position (48ths of the beat), [kick, red, yellow, blue, green]].
// A DRUM token without a POS before it is dropped, as the reference does.
export function drumBeatHits(beat) {
  const out = [];
  let pos = null;
  for (const t of beat) {
    if (t >= POS_BASE && t < DRUM_BASE) pos = t - POS_BASE;
    else if (t >= DRUM_BASE && t < DRUM_VOCAB_SIZE && pos != null) {
      out.push([pos, comboHit(t - DRUM_BASE)]);
      pos = null;
    }
  }
  return out;
}

// [BOS, prefix..., (BEAT, tokens...)*, EOS] -> every beat's tokens.
export function splitDrumStream(tokens) {
  const beats = [];
  let current = null;
  for (const t of tokens) {
    if (t === BEAT_TOKEN) {
      current = [];
      beats.push(current);
    } else if (t === EOS_TOKEN) {
      break;
    } else if (current && t !== BOS_TOKEN) {
      current.push(t);
    }
  }
  return beats;
}

// .chart note numbers of one hit: 0 kick, 32 2x kick, 1 red, 2-4 yellow/blue/
// green, 66-68 the cymbal marker of that pad.
export function hitNoteNumbers([k, r, y, b, g]) {
  const out = [];
  if (k === 1) out.push(0);
  else if (k === 2) out.push(32);
  if (r) out.push(1);
  [[2, y, 66], [3, b, 67], [4, g, 68]].forEach(([lane, v, cym]) => {
    if (!v) return;
    out.push(lane);
    if (v === 2) out.push(cym);
  });
  return out;
}

// One beat's instants in token format v3: [position, hit, dynamics, lane].
// A DYN or LANE token attaches to the instant before it (the first of each
// kind wins); one with no instant before it is dropped, and a dynamic on a
// pad that isn't hit there is dropped too, as the reference does.
export function drumBeatInstantsV3(beat) {
  const out = [];
  let pos = null;
  let current = null;
  for (const t of beat) {
    if (t >= POS_BASE && t < DRUM_BASE) {
      pos = t - POS_BASE;
      current = null;
    } else if (t >= DRUM_BASE && t < DYN_BASE && pos != null) {
      current = [pos, comboHit(t - DRUM_BASE), null, null];
      out.push(current);
      pos = null;
    } else if (t >= DYN_BASE && t < LANE_BASE) {
      if (current && current[2] == null) {
        const d = dynOfToken(t);
        current[2] = d.map((v, i) => (current[1][i + 1] ? v : 0));
      }
    } else if (t >= LANE_BASE && t < FLAG_BASE) {
      if (current && current[3] == null) current[3] = LANE_CODES[t - LANE_BASE];
    }
  }
  return out.map(([p, h, d, l]) => [p, h, d || [0, 0, 0, 0], l || [0, 0]]);
}

// Lane spans over runs of flagged instants, in 48-per-beat grid ticks
// [start, end] (end included): a run breaks at an unflagged instant, at a gap
// over the kind's cap between flagged instants, and (rolls) when no hand pad
// is common to the whole run any more. The end is the last flagged instant
// (for a fill, its activation note).
const LANE_MAX_GAP = { roll: 2 * TICKS_PER_BEAT, swell: 2 * TICKS_PER_BEAT, fill: 6 * TICKS_PER_BEAT };

function handPads(hit) {
  const pads = [];
  for (let i = 1; i <= 4; i += 1) if (hit[i]) pads.push(i - 1);
  return pads;
}

export function drumLaneSpansV3(instants) {
  const spans = [];
  const kinds = [
    ["roll", (lf) => lf[0] === 1],
    ["swell", (lf) => lf[0] === 2],
    ["fill", (lf) => lf[1] === 1],
  ];
  for (const [kind, test] of kinds) {
    let start = null;
    let last = null;
    let pads = null;
    for (const [beat, pos, hit, , lane] of instants) {
      const q = beat * TICKS_PER_BEAT + pos;
      if (test(lane)) {
        if (start != null) {
          const common = pads.filter((p) => handPads(hit).includes(p));
          if (q - last > LANE_MAX_GAP[kind] || (kind === "roll" && common.length === 0)) {
            spans.push([start, last, kind]);
            start = null;
          } else {
            pads = common;
          }
        }
        if (start == null) {
          start = q;
          pads = handPads(hit);
        }
        last = q;
      } else if (start != null) {
        spans.push([start, last, kind]);
        start = null;
      }
    }
    if (start != null) spans.push([start, last, kind]);
  }
  return spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

// The drum part's note lines [tick, note number, 0] at the chart's resolution.
export function drumNoteLines(beats, resolution) {
  const lines = [];
  beats.forEach((beat, b) => {
    for (const [pos, hit] of drumBeatHits(beat)) {
      const tick = Math.round(((b * TICKS_PER_BEAT + pos) * resolution) / TICKS_PER_BEAT);
      for (const n of hitNoteNumbers(hit)) lines.push([tick, n, 0]);
    }
  });
  return lines;
}

// A v3 beat's extra .chart lines: accents (N 34..37) and ghosts (N 40..43)
// per pad, and the lanes as special phrases (S 64 fill, S 65 roll, S 66
// swell). Returned as track events [tick, order, text], sorted after the
// tick's notes like the reference writer does.
function drumV3TrackEvents(instants, resolution) {
  const scale = resolution / TICKS_PER_BEAT;
  const events = [];
  for (const [beat, pos, , dyn] of instants) {
    const tick = Math.round((beat * TICKS_PER_BEAT + pos) * scale);
    for (let i = 0; i < 4; i += 1) {
      if (dyn[i]) events.push({ tick, order: 2, text: `N ${(dyn[i] === 2 ? 34 : 40) + i} 0` });
    }
  }
  const ticks = instants.map(([beat, pos]) => beat * TICKS_PER_BEAT + pos);
  for (const [a, b, kind] of drumLaneSpansV3(instants)) {
    let start = a;
    if (kind === "fill" && a === b) {
      // a one-note fill (its activation note only): start it up to a beat
      // before, after the previous note, so start + length lands on the note
      let prev = b - TICKS_PER_BEAT - 1;
      for (const t of ticks) if (t < b && t > prev) prev = t;
      start = Math.max(prev + 1, b - TICKS_PER_BEAT);
    }
    const ta = Math.round(start * scale);
    const tb = Math.round(b * scale);
    const length = kind === "fill" ? tb - ta : Math.max(tb - ta, 1);
    events.push({ tick: ta, order: 2, text: `S ${kind === "fill" ? 64 : kind === "roll" ? 65 : 66} ${length}` });
  }
  return events;
}

export function drumHitCount(beats) {
  return beats.reduce((sum, beat) => sum + drumBeatHits(beat).length, 0);
}

// A playable pro drums .chart: [Song], the tempo map, and the one drum part.
// Token format v3 also writes the instants' accents and ghosts (N 34..43)
// and their lanes (S 64/65/66).
export function drumChartText(beats, { difficulty = "expert", resolution = 192, syncLines = [], offset = 0, title, artist, charter, tokenFormat = "drum_combo_v0" } = {}) {
  const lines = drumNoteLines(beats, resolution);
  const track = SECTION_NAMES[difficulty] || SECTION_NAMES.expert;
  let trackEvents = null;
  if (tokenFormat === "drum_combo_v3") {
    const instants = beats.flatMap((beat, b) => drumBeatInstantsV3(beat).map(([pos, hit, dyn, lane]) => [b, pos, hit, dyn, lane]));
    trackEvents = drumV3TrackEvents(instants, resolution);
  } else if (tokenFormat === "drum_combo_v7") {
    trackEvents = drumV3TrackEvents(drumInstantsV7(beats), resolution);
  }
  const { text, noteLineCount } = writeChartText(lines, { title, artist, charter, resolution, offset, syncLines, difficulty, track, trackEvents });
  return { text, noteLineCount, hitCount: drumHitCount(beats) };
}

// One beat's hits for the live board's drum mode: [position, pads, 0, flags].
// Pads: bit 0 red, 1 yellow, 2 blue, 3 green, 4 kick. Flags: 1 yellow cymbal,
// 2 blue cymbal, 4 green cymbal, 8 2x kick.
export function drumBoardNotes(beat) {
  return drumBeatHits(beat).map(([pos, [k, r, y, b, g]]) => {
    const pads = (r ? 1 : 0) | (y ? 2 : 0) | (b ? 4 : 0) | (g ? 8 : 0) | (k ? 16 : 0);
    const flags = (y === 2 ? 1 : 0) | (b === 2 ? 2 : 0) | (g === 2 ? 4 : 0) | (k === 2 ? 8 : 0);
    return [pos, pads, 0, flags];
  });
}
