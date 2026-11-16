// Pro drums tokens (model token format drum_combo_v0): a beat is POS DRUM POS
// DRUM ..., one DRUM token per instant naming every pad hit there. Ids 0..55
// mean the same as in the guitar models (specials, difficulty, positions on
// 48 ticks per beat); DRUM_BASE + combo id for the 161 non-empty hits:
// kick 0 none / 1 kick / 2 2x kick, red 0/1, yellow, blue, green 0 off / 1 tom
// / 2 cymbal. Free of Node APIs: shared with the browser engine.

import { writeChartText } from "../../../shared/chartWriter.js";
import { BOS_TOKEN, BEAT_TOKEN, EOS_TOKEN, POS_BASE, TICKS_PER_BEAT } from "./chartEventStream.mjs";

export const DRUM_INSTRUMENT = "drums";
export const DRUM_DIFF_BASE = 4;
export const DRUM_BASE = POS_BASE + TICKS_PER_BEAT; // 56
export const DRUM_COMBOS = 3 * 2 * 3 * 3 * 3 - 1; // 161
export const DRUM_VOCAB_SIZE = DRUM_BASE + DRUM_COMBOS; // 217
export const DRUM_DIFFICULTIES = ["expert", "hard", "medium", "easy"];
const SECTION_NAMES = { expert: "ExpertDrums", hard: "HardDrums", medium: "MediumDrums", easy: "EasyDrums" };

// The engine's vocab constants; a model manifest that disagrees is refused.
export const DRUM_VOCAB_KEYS = { DIFF_BASE: DRUM_DIFF_BASE, POS_BASE, DRUM_BASE, N_COMBOS: DRUM_COMBOS, DRUM_VOCAB_SIZE, TICKS_PER_BEAT };

export function isDrumModel(manifest) {
  return manifest?.stages?.transcriber?.modelConfig?.instrument === DRUM_INSTRUMENT;
}

export function drumDifficultyToken(difficulty) {
  const index = DRUM_DIFFICULTIES.indexOf(String(difficulty || "expert").toLowerCase());
  return DRUM_DIFF_BASE + (index < 0 ? 0 : index);
}

// POS and DRUM tokens: everything a drum beat holds (the repeats check reads these).
export function isDrumNoteLevel(t) {
  return t >= POS_BASE && t < DRUM_VOCAB_SIZE;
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

export function drumHitCount(beats) {
  return beats.reduce((sum, beat) => sum + drumBeatHits(beat).length, 0);
}

// A playable pro drums .chart: [Song], the tempo map, and the one drum part.
export function drumChartText(beats, { difficulty = "expert", resolution = 192, syncLines = [], offset = 0, title, artist, charter } = {}) {
  const lines = drumNoteLines(beats, resolution);
  const track = SECTION_NAMES[difficulty] || SECTION_NAMES.expert;
  const { text, noteLineCount } = writeChartText(lines, { title, artist, charter, resolution, offset, syncLines, difficulty, track });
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
