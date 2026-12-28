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
import { barTicksFromSyncLines, placeInstrumentStarPower } from "../../../shared/starPowerRules.js";
import { BOS_TOKEN, BEAT_TOKEN, EOS_TOKEN, POS_BASE, TICKS_PER_BEAT } from "./chartEventStream.mjs";
import { parseChartSections, chartResolution } from "../chartTiming.mjs";
import { joinStream } from "./beatLanes.mjs";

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
export const DRUM_DIFFICULTIES = ["expert", "hard", "medium", "easy"];
const SECTION_NAMES = { expert: "ExpertDrums", hard: "HardDrums", medium: "MediumDrums", easy: "EasyDrums" };

// Python's round(): halves go to the even neighbor (as chartTokens.mjs).
function pyRound(x) {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

const CHART_LINE = /^\s*(\d+)\s*=\s*(\S+)\s*(.*?)\s*$/;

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

// One hit with its blue and green cymbals swapped, for kits with the ride on
// the right: [hit, dyn], dynamics following their pads. Toms stay, except one
// a swapped cymbal lands on, which takes the pad the cymbal left (a pad can't
// be a tom and a cymbal at once). Swapping twice gives the hit back. This is
// for written notes only; the model always reads and writes the usual layout.
export function swapHitCymbals(hit, dyn = null) {
  const [k, r, y, b, g] = hit;
  if (b !== 2 && g !== 2) return [hit, dyn];
  return [[k, r, y, g, b], dyn && [dyn[0], dyn[1], dyn[3], dyn[2]]];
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
export function drumNoteLines(beats, resolution, { swapCymbals = false } = {}) {
  const lines = [];
  beats.forEach((beat, b) => {
    for (const [pos, hit] of drumBeatHits(beat)) {
      const tick = Math.round(((b * TICKS_PER_BEAT + pos) * resolution) / TICKS_PER_BEAT);
      for (const n of hitNoteNumbers(swapCymbals ? swapHitCymbals(hit)[0] : hit)) lines.push([tick, n, 0]);
    }
  });
  return lines;
}

// A v3 beat's extra .chart lines: accents (N 34..37) and ghosts (N 40..43)
// per pad, and the lanes as special phrases (S 64 fill, S 65 roll, S 66
// swell). Returned as track events [tick, order, text], sorted after the
// tick's notes like the reference writer does. The lanes are read from the
// instants as the model wrote them, whether or not the cymbals are swapped.
function drumV3TrackEvents(instants, resolution, swapCymbals = false) {
  const scale = resolution / TICKS_PER_BEAT;
  const events = [];
  for (const [beat, pos, hit, written] of instants) {
    const tick = Math.round((beat * TICKS_PER_BEAT + pos) * scale);
    const dyn = swapCymbals ? swapHitCymbals(hit, written)[1] : written;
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

// Star power (S 2) for the drum part, as track events beside the notes: the
// rule-based placement over the part's hits, with the fills (S 64) a phrase
// will not open in or just after, and the rolls and swells (S 65/66) avoided
// where a better start exists. `noteLines` are the part's [tick, note number,
// sustain] lines.
export function drumStarPowerEvents(noteLines, trackEvents, syncLines, resolution) {
  const res = Math.max(1, Math.round(Number(resolution) || 192));
  const ticks = new Set();
  for (const [tick, note] of noteLines) {
    // a hit's own note numbers: kick 0, red 1 to green 4; cymbal flags (66 to
    // 68), the double kick (32) and dynamics (34 to 44) are no hits of their own
    if (note >= 0 && note <= 5) ticks.add(tick);
  }
  const hitTicks = [...ticks].sort((a, b) => a - b);
  if (!hitTicks.length) return [];
  const avoidRanges = [];
  const penalizeRanges = [];
  for (const event of trackEvents || []) {
    const m = String(event?.text ?? "").match(/^S\s+(64|65|66)\s+(\d+)$/);
    if (!m) continue;
    const range = [event.tick, event.tick + Math.max(1, Number(m[2]))];
    if (m[1] === "64") avoidRanges.push(range);
    else penalizeRanges.push(range);
  }
  const barTicks = barTicksFromSyncLines(syncLines, res, hitTicks[hitTicks.length - 1]);
  const phrases = placeInstrumentStarPower(
    hitTicks.map((tick) => [tick, 0]),
    barTicks,
    res,
    { instrument: DRUM_INSTRUMENT, style: "hybrid", avoidRanges, penalizeRanges },
  );
  return phrases.map(([tick, length]) => ({ tick, order: 1.5, text: `S 2 ${length}` }));
}

// A playable pro drums .chart: [Song], the tempo map, and the one drum part.
// Token format v3 also writes the instants' accents and ghosts (N 34..43)
// and their lanes (S 64/65/66); every format gets the part's star power (S 2).
// swapCymbals writes blue cymbals on green and green ones on blue.
export function drumChartText(beats, { difficulty = "expert", resolution = 192, syncLines = [], offset = 0, title, artist, charter, tokenFormat = "drum_combo_v0", swapCymbals = false } = {}) {
  const lines = drumNoteLines(beats, resolution, { swapCymbals });
  const track = SECTION_NAMES[difficulty] || SECTION_NAMES.expert;
  let trackEvents = null;
  if (tokenFormat === "drum_combo_v3") {
    const instants = beats.flatMap((beat, b) => drumBeatInstantsV3(beat).map(([pos, hit, dyn, lane]) => [b, pos, hit, dyn, lane]));
    trackEvents = drumV3TrackEvents(instants, resolution, swapCymbals);
  } else if (tokenFormat === "drum_combo_v7") {
    trackEvents = drumV3TrackEvents(drumInstantsV7(beats), resolution, swapCymbals);
  }
  trackEvents = trackEvents ? [...trackEvents] : [];
  trackEvents.push(...drumStarPowerEvents(lines, trackEvents, syncLines, resolution));
  const { text, noteLineCount } = writeChartText(lines, { title, artist, charter, resolution, offset, syncLines, difficulty, track, trackEvents });
  return { text, noteLineCount, hitCount: drumHitCount(beats) };
}

// One beat's hits for the live board's drum mode: [position, pads, 0, flags].
// Pads: bit 0 red, 1 yellow, 2 blue, 3 green, 4 kick. Flags: 1 yellow cymbal,
// 2 blue cymbal, 4 green cymbal, 8 2x kick.
export function drumBoardNotes(beat, { swapCymbals = false } = {}) {
  return drumBeatHits(beat).map(([pos, hit]) => {
    const [k, r, y, b, g] = swapCymbals ? swapHitCymbals(hit)[0] : hit;
    const pads = (r ? 1 : 0) | (y ? 2 : 0) | (b ? 4 : 0) | (g ? 8 : 0) | (k ? 16 : 0);
    const flags = (y === 2 ? 1 : 0) | (b === 2 ? 2 : 0) | (g === 2 ? 4 : 0) | (k === 2 ? 8 : 0);
    return [pos, pads, 0, flags];
  });
}

// ---- reading a drum chart back as tokens, and splicing inpaint results ----

// One drum difficulty of a .chart as a beat-diffusion stream: per-beat note
// tokens (POS DRUM [DYN] [LANE] per instant) plus, for v7, each beat's fill
// lane, merged into the stream after the beat's notes. `prefix` is the model
// prefix without BOS (difficulty, flags, fill rate). Hits quantize onto the
// 48-ticks-per-beat grid (pyRound, nudged past an occupied tick, beats past
// nBeats dropped). Cymbal flags (N 66..68) and accents/ghosts (N 34..37 /
// 40..43) attach to the pad hit at the same tick and are dropped when that
// pad isn't hit there, as drumEdit.js reads them; N 5 (5-lane orange) folds
// into green. Rolls (S 65) and swells (S 66) flag their instants' LANE token;
// for v3, fills (S 64) flag theirs too, while for v7 each fill's activation
// (tick + length) becomes its beat's FL_ACT lane. swapCymbals: the chart was
// written with its cymbals swapped, so the model gets them swapped back.
export function readDrumBeatDiffusionStream(chartText, difficulty, { nBeats, prefix = [], tokenFormat = "drum_combo_v7", swapCymbals = false } = {}) {
  const sections = parseChartSections(chartText);
  const resolution = chartResolution(sections.Song);
  const track = sections[SECTION_NAMES[difficulty] || SECTION_NAMES.expert] || [];
  const n = Math.max(1, Math.trunc(Number(nBeats) || 0));
  const noteValues = [];
  const spans = { fill: [], roll: [], swell: [] };
  for (const line of track) {
    const m = line.match(CHART_LINE);
    if (!m) continue;
    const tick = Number(m[1]);
    const type = m[2];
    const rest = m[3];
    if (type === "N") {
      const value = Number(rest.split(/\s+/)[0]);
      if (Number.isFinite(value)) noteValues.push([tick, value]);
    } else if (type === "S") {
      const parts = rest.split(/\s+/);
      const code = Number(parts[0]);
      const length = Number(parts[1]) || 0;
      if (code === 64) spans.fill.push([tick, length]);
      else if (code === 65) spans.roll.push([tick, length]);
      else if (code === 66) spans.swell.push([tick, length]);
    }
  }
  // pad hits per chart tick: [kick, red, yellow, blue, green]
  const byTick = new Map();
  const entryOf = (tick) => {
    let entry = byTick.get(tick);
    if (!entry) {
      entry = { hit: [0, 0, 0, 0, 0], dyn: [0, 0, 0, 0] };
      byTick.set(tick, entry);
    }
    return entry;
  };
  for (const [tick, value] of noteValues) {
    if (value === 0) entryOf(tick).hit[0] = Math.max(entryOf(tick).hit[0], 1);
    else if (value === 32) entryOf(tick).hit[0] = 2;
    else if (value >= 1 && value <= 5) entryOf(tick).hit[Math.min(value, 4)] = 1; // 5-lane orange folds into green
  }
  // cymbal flags and dynamics attach to the pad hit at that tick
  for (const [tick, value] of noteValues) {
    const entry = byTick.get(tick);
    if (!entry) continue;
    if (value >= 66 && value <= 68) {
      const lane = value - 64; // hit[2] yellow, hit[3] blue, hit[4] green
      if (entry.hit[lane]) entry.hit[lane] = 2;
    } else if (value >= 34 && value <= 37) {
      const lane = value - 34;
      if (entry.hit[lane + 1]) entry.dyn[lane] = 2; // accent
    } else if (value >= 40 && value <= 43) {
      const lane = value - 40;
      if (entry.hit[lane + 1]) entry.dyn[lane] = 1; // ghost
    }
  }
  const res = Math.max(1, resolution);
  const occupied = new Set();
  const notes = Array.from({ length: n }, () => []);
  const inSpan = (kind, tick) => spans[kind].some(([s, len]) => tick >= s && tick <= s + len);
  for (const tick of [...byTick.keys()].sort((a, b) => a - b)) {
    let gridTick = pyRound((tick * TICKS_PER_BEAT) / res);
    // simultaneous-but-distinct source ticks never merge after quantization
    while (occupied.has(gridTick)) gridTick += 1;
    occupied.add(gridTick);
    const beat = Math.floor(gridTick / TICKS_PER_BEAT);
    if (beat >= n) continue;
    const entry = byTick.get(tick);
    const [hit, dyn] = swapCymbals ? swapHitCymbals(entry.hit, entry.dyn) : [entry.hit, entry.dyn];
    const tokens = notes[beat];
    tokens.push(POS_BASE + (gridTick % TICKS_PER_BEAT), DRUM_BASE + comboId(hit));
    if (drumHasMarks(tokenFormat)) {
      const dynTok = dynToken(dyn);
      if (dynTok != null) tokens.push(dynTok);
      // v7 never writes a fill lane token in the notes (only 297 roll and 298
      // swell are allowed); v3 flags fill instants too
      const rollSwell = inSpan("swell", tick) ? 2 : inSpan("roll", tick) ? 1 : 0;
      const fill = tokenFormat === "drum_combo_v3" && inSpan("fill", tick) ? 1 : 0;
      const code = LANE_CODES.findIndex(([r, f]) => r === rollSwell && f === fill);
      if (code >= 0) tokens.push(LANE_BASE + code);
    }
  }
  // v7: each fill's activation instant (tick + length) lands on its beat as
  // the beat's FL_ACT lane; every other beat holds FL_NONE
  const lanes = Array.from({ length: n }, () => [FL_NONE]);
  if (tokenFormat === "drum_combo_v7") {
    for (const [tick, len] of spans.fill) {
      const actGrid = pyRound(((tick + len) * TICKS_PER_BEAT) / res);
      const actBeat = Math.floor(actGrid / TICKS_PER_BEAT);
      const halfBeats = Math.max(0, Math.min(N_FILL_LENGTHS - 1, pyRound((len * 2) / res)));
      if (actBeat >= 0 && actBeat < n) lanes[actBeat] = [FL_ACT, POS_BASE + (actGrid % TICKS_PER_BEAT), FILL_BASE + halfBeats];
    }
  }
  const beats = tokenFormat === "drum_combo_v7" ? notes.map((beat, i) => mergeFillLane(beat, lanes[i])) : notes;
  return { tokens: joinStream(prefix, beats), notes, lanes: tokenFormat === "drum_combo_v7" ? lanes : null };
}

// A hole's [startBeat, endBeat) as .chart lines: the instants inside it as
// note lines [tick, note number, 0] (hits, accents N 34..37 and ghosts
// N 40..43 alike), and for v3/v7 its roll and swell spans as phrase lines
// [tick, code, length] (65 roll, 66 swell) starting inside the hole, with the
// end clamped to endTick - 1 so the phrase stays inside it. swapCymbals as in
// drumChartText.
export function drumRegionLines(beats, startBeat, endBeat, resolution, tokenFormat = "drum_combo_v7", { swapCymbals = false } = {}) {
  let instants;
  if (tokenFormat === "drum_combo_v7") {
    instants = drumInstantsV7(beats);
  } else if (tokenFormat === "drum_combo_v3") {
    instants = beats.flatMap((beat, b) => drumBeatInstantsV3(beat).map(([pos, hit, dyn, lane]) => [b, pos, hit, dyn, lane]));
  } else {
    instants = beats.flatMap((beat, b) => drumBeatHits(beat).map(([pos, hit]) => [b, pos, hit, null, null]));
  }
  const res = Math.max(1, resolution);
  const scale = res / TICKS_PER_BEAT;
  const startTick = startBeat * res;
  const endTick = endBeat * res;
  const noteLines = [];
  for (const [beat, pos, writtenHit, writtenDyn] of instants) {
    if (beat < startBeat || beat >= endBeat) continue;
    const [hit, dyn] = swapCymbals ? swapHitCymbals(writtenHit, writtenDyn) : [writtenHit, writtenDyn];
    const tick = Math.round((beat * TICKS_PER_BEAT + pos) * scale);
    for (const n of hitNoteNumbers(hit)) noteLines.push([tick, n, 0]);
    if (dyn) {
      for (let i = 0; i < 4; i += 1) {
        if (dyn[i]) noteLines.push([tick, (dyn[i] === 2 ? 34 : 40) + i, 0]);
      }
    }
  }
  const phraseLines = [];
  if (tokenFormat === "drum_combo_v3" || tokenFormat === "drum_combo_v7") {
    for (const [a, b, kind] of drumLaneSpansV3(instants)) {
      if (kind !== "roll" && kind !== "swell") continue;
      const ta = Math.round(a * scale);
      if (ta < startTick || ta >= endTick) continue;
      const tb = Math.min(Math.round(b * scale), endTick - 1);
      phraseLines.push([ta, kind === "roll" ? 65 : 66, Math.max(tb - ta, 1)]);
    }
  }
  noteLines.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  phraseLines.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { noteLines, phraseLines };
}

// Replaces one drum difficulty's notes and roll/swell phrases inside each span
// [startTick, endTick) with that span's noteLines and phraseLines. Star power
// (S 2), fills (S 64), solo markers and everything outside the spans stay.
// Within a tick: E solo, then notes, then phrases, then E soloend.
export function spliceDrumTrackNotes(chartText, difficulty, spans) {
  const lines = String(chartText).split(/\r?\n/);
  const header = `[${SECTION_NAMES[difficulty] || SECTION_NAMES.expert}]`;
  const at = lines.findIndex((line) => line.trim() === header);
  if (at < 0) throw new Error(`The chart has no ${header} track.`);
  const open = at + 1;
  if (lines[open]?.trim() !== "{") throw new Error(`The chart's ${header} track is malformed.`);
  let close = open + 1;
  while (close < lines.length && lines[close].trim() !== "}") close += 1;
  const body = lines.slice(open + 1, close);
  const indent = (body.find((line) => line.trim()) || "  ").match(/^\s*/)[0];
  const inSpan = (tick) => spans.some((span) => tick >= span.startTick && tick < span.endTick);
  const rank = (type, rest) => {
    if (type === "E") {
      if (/^"?solo"?$/i.test(rest)) return 0;
      if (/^"?soloend"?$/i.test(rest)) return 3;
      return 4;
    }
    if (type === "N") return 1;
    if (type === "S") return 2;
    return 4;
  };
  const rows = [];
  for (const line of body) {
    const m = line.match(CHART_LINE);
    if (!m) continue;
    const tick = Number(m[1]);
    const type = m[2];
    const rest = m[3];
    if (inSpan(tick)) {
      if (type === "N") continue;
      if (type === "S") {
        const code = Number(rest.split(/\s+/)[0]);
        if (code === 65 || code === 66) continue; // rolls and swells are rewritten
      }
    }
    rows.push({ tick, rank: rank(type, rest), text: line });
  }
  for (const span of spans) {
    for (const [tick, n, sustain] of span.noteLines || []) rows.push({ tick, rank: 1, text: `${indent}${tick} = N ${n} ${sustain}` });
    for (const [tick, code, length] of span.phraseLines || []) rows.push({ tick, rank: 2, text: `${indent}${tick} = S ${code} ${length}` });
  }
  rows.sort((a, b) => a.tick - b.tick || a.rank - b.rank);
  return [...lines.slice(0, open + 1), ...rows.map((row) => row.text), ...lines.slice(close)].join("\n");
}
