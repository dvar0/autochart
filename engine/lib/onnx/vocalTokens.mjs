// Rock Band style vocals tokens (model token format vocal_v1): a beat is a run
// of POS [PHRASE] (ONSET | TALKY LEN | NOTE p LEN | SLIDE p LEN). Ids 0..55
// mean the same as in the guitar and drum models (specials, the prefix slots,
// positions on 48 ticks per beat). NOTE / SLIDE carry the pitch (MIDI 36..84),
// LEN a log-spaced length bucket, PHRASE marks a phrase's first note, ONSET a
// syllable start with no pitch. The prefix is the source the model imitates
// (official Rock Band charts for takes). The model writes no words.
// Free of Node APIs: shared with the browser engine.

import { writeChartText } from "../../../shared/chartWriter.js";
import { vocalStarPowerForLine } from "../../../shared/starPowerRules.js";
import { BOS_TOKEN, BEAT_TOKEN, EOS_TOKEN, POS_BASE, TICKS_PER_BEAT } from "./chartEventStream.mjs";

export const VOCAL_INSTRUMENT = "vocals";
export const VOCAL_DIFF_BASE = 4;
export const VOC_BASE = POS_BASE + TICKS_PER_BEAT; // 56
export const PHRASE_TOKEN = VOC_BASE;
export const ONSET_TOKEN = VOC_BASE + 1;
export const TALKY_TOKEN = VOC_BASE + 2;
export const PITCH_LO = 36;
export const PITCH_HI = 84;
const N_PITCH = PITCH_HI - PITCH_LO + 1;
export const NOTE_BASE = VOC_BASE + 3; // 59
export const SLIDE_BASE = NOTE_BASE + N_PITCH; // 108
export const LEN_BASE = SLIDE_BASE + N_PITCH; // 157
export const LEN_TICKS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 14, 16, 20, 24, 28, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 240, 288, 384];
export const VOCAL_VOCAB_SIZE = LEN_BASE + LEN_TICKS.length; // 185
export const VOCAL_SOURCES = ["official", "custom", "timing"];
// The saved vocals form's version (src/lib/chart/vocals.js VOCALS_FORMAT).
const VOCALS_FORMAT = 1;
// A talky note keeps a middle pitch for where it's drawn.
const TALKY_PITCH = 60;
// An onset (no pitch, no length) is shown as a short talky note.
const ONSET_TICKS = 12;

// The engine's vocab constants; a model manifest that disagrees is refused.
export const VOCAL_VOCAB_KEYS = {
  DIFF_BASE: VOCAL_DIFF_BASE, POS_BASE, VOC_BASE, PHRASE_TOKEN, ONSET_TOKEN, TALKY_TOKEN,
  NOTE_BASE, SLIDE_BASE, LEN_BASE, PITCH_LO, PITCH_HI, VOCAL_VOCAB_SIZE, TICKS_PER_BEAT,
};

export function vocalSourceToken(source = "official") {
  const index = VOCAL_SOURCES.indexOf(source);
  return VOCAL_DIFF_BASE + (index < 0 ? 0 : index);
}

// [BOS, prefix..., (BEAT, tokens...)*, EOS] -> every beat's tokens.
export function splitVocalStream(tokens) {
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

// Every beat's notes: [slot (48ths from the song's start), length in 48ths,
// pitch, kind ("sung" | "slide" | "talky" | "onset"), phrase start]. As the
// reference reads them: a note needs a POS before it, a missing LEN means one
// beat, and a note's length stops at the next note.
export function vocalGrid(beats) {
  const out = [];
  beats.forEach((toks, b) => {
    let pos = null;
    let phrase = false;
    for (let i = 0; i < toks.length; i += 1) {
      const t = toks[i];
      if (t >= POS_BASE && t < VOC_BASE) {
        pos = t - POS_BASE;
        phrase = false;
      } else if (t === PHRASE_TOKEN) {
        phrase = true;
      } else if (pos != null && (t === ONSET_TOKEN || t === TALKY_TOKEN || (t >= NOTE_BASE && t < LEN_BASE))) {
        const kind = t === ONSET_TOKEN ? "onset" : t === TALKY_TOKEN ? "talky" : t >= SLIDE_BASE ? "slide" : "sung";
        const pitch = kind === "slide" ? PITCH_LO + t - SLIDE_BASE : kind === "sung" ? PITCH_LO + t - NOTE_BASE : 0;
        let length = kind === "onset" ? 0 : TICKS_PER_BEAT;
        if (kind !== "onset" && i + 1 < toks.length && toks[i + 1] >= LEN_BASE && toks[i + 1] < VOCAL_VOCAB_SIZE) {
          length = LEN_TICKS[toks[i + 1] - LEN_BASE];
          i += 1;
        }
        out.push([b * TICKS_PER_BEAT + pos, length, pitch, kind, phrase]);
        pos = null;
        phrase = false;
      }
    }
  });
  for (let k = 0; k < out.length - 1; k += 1) {
    const [s, len, , kind] = out[k];
    if (kind !== "onset" && s + len > out[k + 1][0]) out[k][1] = Math.max(1, out[k + 1][0] - s);
  }
  return out;
}

// One beat's notes for the live board's vocal mode: [position 0..47, pitch,
// length in 48ths, kind (0 sung, 1 slide, 2 talky, 3 onset), phrase start (0 or
// 1)]. Read like vocalGrid, but a beat on its own: a note's length stops at the
// next note in the beat only, and a talky or onset note has no pitch (0).
export const VOCAL_BOARD_KINDS = ["sung", "slide", "talky", "onset"];
export function vocalBoardNotes(beat) {
  const out = [];
  let pos = null;
  let phrase = false;
  for (let i = 0; i < beat.length; i += 1) {
    const t = beat[i];
    if (t >= POS_BASE && t < VOC_BASE) {
      pos = t - POS_BASE;
      phrase = false;
    } else if (t === PHRASE_TOKEN) {
      phrase = true;
    } else if (pos != null && (t === ONSET_TOKEN || t === TALKY_TOKEN || (t >= NOTE_BASE && t < LEN_BASE))) {
      const kind = t === ONSET_TOKEN ? 3 : t === TALKY_TOKEN ? 2 : t >= SLIDE_BASE ? 1 : 0;
      const pitch = kind === 1 ? PITCH_LO + t - SLIDE_BASE : kind === 0 ? PITCH_LO + t - NOTE_BASE : 0;
      let length = kind === 3 ? 0 : TICKS_PER_BEAT;
      if (kind !== 3 && i + 1 < beat.length && beat[i + 1] >= LEN_BASE && beat[i + 1] < VOCAL_VOCAB_SIZE) {
        length = LEN_TICKS[beat[i + 1] - LEN_BASE];
        i += 1;
      }
      out.push([pos, pitch, length, kind, phrase ? 1 : 0]);
      pos = null;
      phrase = false;
    }
  }
  for (let k = 0; k < out.length - 1; k += 1) {
    if (out[k][3] !== 3 && out[k][0] + out[k][2] > out[k + 1][0]) out[k][2] = Math.max(1, out[k + 1][0] - out[k][0]);
  }
  return out;
}

export function vocalNoteCount(grid) {
  return grid.filter((note) => note[3] !== "slide").length;
}

function syncFromLines(syncLines = []) {
  const bpms = [];
  const timeSignatures = [];
  for (const line of syncLines) {
    const m = String(line).match(/^\s*(\d+)\s*=\s*(B|TS)\s+(\d+)(?:\s+(\d+))?/);
    if (!m) continue;
    const tick = Number(m[1]);
    if (m[2] === "B") bpms.push({ tick, bpm: Number(m[3]) / 1000 });
    else timeSignatures.push({ tick, numerator: Number(m[3]), denominator: m[4] != null ? 2 ** Number(m[4]) : 4 });
  }
  bpms.sort((a, b) => a.tick - b.tick);
  timeSignatures.sort((a, b) => a.tick - b.tick);
  return { bpms, timeSignatures };
}

// The take's vocals in the song's saved form (src/lib/chart/vocals.js): notes
// [tick, length, pitch, lyric] at the chart's resolution. With no words, a
// slide's lyric is "+" and a talky's "#"; sung notes have none. A phrase runs
// from a phrase's first note to the end of the note before the next phrase,
// and the line's star power (starPowerRules.js) is whole phrases of it.
// lyrics: each note's syllable (Rock Band's "Hel-", "lo", "+", "word#"), from
// a model that writes words; without them sung notes are blank.
const BLANK_LYRIC = { slide: "+", sung: "", talky: "#", onset: "#" };
export function vocalsFromGrid(grid, { resolution = 192, syncLines = [], offset = 0, lyrics = null } = {}) {
  const sync = syncFromLines(syncLines);
  const tick = (slot) => Math.round((slot * resolution) / TICKS_PER_BEAT);
  const notes = grid.map(([slot, length, pitch, kind], k) => {
    const start = tick(slot);
    const end = tick(slot + Math.max(kind === "onset" ? ONSET_TICKS : length, 1));
    let lyric = lyrics?.[k] ?? BLANK_LYRIC[kind];
    if (kind === "onset" && !lyric.endsWith("#")) lyric += "#";
    return [start, Math.max(1, end - start), kind === "sung" || kind === "slide" ? pitch : TALKY_PITCH, lyric];
  });
  const starts = grid.map((note, k) => (note[4] ? k : -1)).filter((k) => k >= 0);
  const phrases = [];
  starts.forEach((a, i) => {
    const b = i + 1 < starts.length ? starts[i + 1] : grid.length;
    const [lastSlot, lastLen, , lastKind] = grid[b - 1];
    const from = tick(grid[a][0]);
    const to = tick(lastSlot + Math.max(lastKind === "onset" ? ONSET_TICKS : lastLen, 1));
    phrases.push([from, Math.max(1, to - from)]);
  });
  return {
    format: VOCALS_FORMAT,
    source: "model",
    resolution,
    offset: Number(offset) || 0,
    sync,
    lines: [{ id: "lead", notes, percussion: [], phrases, star: vocalStarPowerForLine({ notes, phrases }, resolution, sync, { style: "rb" }) }],
  };
}

// The take's .chart: [Song], the tempo map, and the phrases in [Events]
// (Clone Hero's phrase_start / phrase_end). The pitched notes are in the
// saved vocals form; a .chart can't hold them.
export function vocalChartText(grid, { resolution = 192, syncLines = [], offset = 0, title, artist, charter, lyrics = null } = {}) {
  const vocals = vocalsFromGrid(grid, { resolution, syncLines, offset, lyrics });
  const globalEvents = [];
  for (const [start, length] of vocals.lines[0].phrases) {
    globalEvents.push({ tick: start, text: 'E "phrase_start"' }, { tick: start + length, text: 'E "phrase_end"' });
  }
  globalEvents.sort((a, b) => a.tick - b.tick);
  const { text } = writeChartText([], {
    title, artist, charter, resolution, offset, syncLines, globalEvents, track: "ExpertVocals",
  });
  return { text, noteLineCount: 0, noteCount: vocalNoteCount(grid), vocals };
}
