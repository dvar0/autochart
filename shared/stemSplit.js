// "Mute a part on a miss" for Clone Hero / YARG exports: the games play every
// audio file in a song folder at once and turn a part's own file down when
// the player misses. An export that opts in writes each charted part's sound
// as its own file and song.ogg as the original minus those stems, so the
// files summed come back to the original: hitting every note sounds the same,
// and only a miss is affected.
//
// A part's sound is its share of a separation's mel tables (the same soft
// mask the Separation tab plays), rendered off the song. Shared by the
// desktop export (electron/stemExport.cjs, in a worker thread) and the web
// export (src/web/cloneHeroExport.js, in a web worker), which both run it off
// their main thread.

import { renderStem } from "../engine/lib/onnx/stemRender.mjs";
import { stemPowers } from "./stemTables.js";

// The split renders the song at twice the tables' rate (the tables are
// 22,050 Hz at hop 512), where the mask's frames line up at hop 1024, the way
// the stem render worker does it (src/pages/generate/stemRender.worker.js).
export const SPLIT_RATE = 44100;
export const TABLE_RATE = 22050;
const HOP = 1024;
const N_FFT = 4096;
const FMAX = TABLE_RATE / 2;
// The song's decoded length against its tables' (melTables samples, at the
// tables' rate) within this many frames: less is decoder and resampler
// rounding, more means this isn't the audio the tables were made from.
const LENGTH_SLACK = Math.round(SPLIT_RATE * 0.1);

// The lead-in silence a separation made its tables with, in ms, from its
// item's transform (its key as backup, as separationLeadInSeconds reads it).
export function separationLeadInMs(item) {
  const ms = Number(item?.sourceTransform?.leadInSilenceMs);
  if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
  return Number(String(item?.sourceVariantKey || item?.sourceTransform?.key || "lead-in:0").match(/^lead-in:(\d+)$/)?.[1] || 0);
}

// Whether the song can be split for these stems from these tables: every stem
// has a row, and the audio (frames at SPLIT_RATE) is the length the tables
// saw, with the same lead-in in front. Anything else writes no stems rather
// than misaligned ones.
export function splitReady(tables, stemNames, audioFrames) {
  if (!tables?.mels || !stemNames.length) return false;
  for (const name of stemNames) if (!tables.mels[name]) return false;
  const expected = (Number(tables.samples) || 0) * 2;
  return expected > 0 && Math.abs(audioFrames - expected) <= LENGTH_SLACK;
}

// The stem set of a separation best for these stems: the first whose tables
// have all of them, else the one with the most (a part whose stem the tables
// lack is skipped). candidates: [{ tables, stemSet }]; null when none has any.
export function pickTables(candidates, stemNames) {
  let best = null;
  for (const candidate of candidates || []) {
    const stems = stemNames.filter((name) => candidate.tables?.mels?.[name]);
    if (stems.length === stemNames.length) return { ...candidate, stems };
    if (stems.length && (!best || stems.length > best.stems.length)) best = { ...candidate, stems };
  }
  return best;
}

// The charted parts of an export, as the stems to split out: the guitar
// difficulties in the chart itself, the drums and bass joined from their
// final slots (withPartTracks), and sung vocals (they ship as a part only in
// a notes.mid, exportNotesFile's sungVocals).
const GUITAR_TRACKS = ["ExpertSingle", "HardSingle", "MediumSingle", "EasySingle"];
const TRACK_NOTE = /^\s*\d+\s*=\s*N\s+\d+/;

function trackHasNotes(chartText, name) {
  const lines = String(chartText || "").split(/\r?\n/);
  const at = lines.findIndex((line) => line.trim() === `[${name}]`);
  if (at < 0) return false;
  let open = at + 1;
  while (open < lines.length && lines[open].trim() !== "{") open += 1;
  for (let i = open + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line === "}") return false;
    if (TRACK_NOTE.test(line)) return true;
  }
  return false;
}

export function chartedStems({ chartText, parts, sungVocals }) {
  const stems = [];
  if (GUITAR_TRACKS.some((name) => trackHasNotes(chartText, name))) stems.push("guitar");
  if (parts?.bass?.difficulties?.length) stems.push("bass");
  if (parts?.drums?.difficulties?.length) stems.push("drums");
  if (sungVocals) stems.push("vocals");
  return stems;
}

/**
 * The split itself: each stem's amplitude share of the mix per mel band and
 * frame (the square root of its power share — what the Separation tab plays —
 * scaled down where the exported stems would add up past 1), rendered off the
 * song with renderStem, and the rest as the song minus the stems.
 *
 * @param {{ left: Float32Array, right: Float32Array }} audio the song at
 *   SPLIT_RATE, the export's lead-in silence included, as the tables saw it
 * @param {object} tables the decoded mel tables
 * @param {string[]} stems the stems to write, all in the tables
 * @returns {{ stems: Record<string, { left: Float32Array, right: Float32Array }>, rest: { left: Float32Array, right: Float32Array } } | null}
 *   null when the audio and tables can't line up
 */
export function splitStems({ left, right, tables, stems }) {
  if (!splitReady(tables, stems, left.length)) return null;
  const { nMels, nFrames, mix, stems: powers } = stemPowers(tables, tables.channels);
  const size = nMels * nFrames;
  const gains = {};
  for (const name of stems) {
    const g = new Float32Array(size);
    const p = powers[name];
    for (let i = 0; i < size; i += 1) g[i] = mix[i] > 0 ? Math.sqrt(p[i] / mix[i]) : 0;
    gains[name] = g;
  }
  for (let i = 0; i < size; i += 1) {
    let sum = 0;
    for (const name of stems) sum += gains[name][i];
    if (sum > 1) for (const name of stems) gains[name][i] /= sum;
  }
  const mixDb = new Float32Array(size); // 0 dB reference: renderStem only reads the difference
  const restL = Float32Array.from(left);
  const restR = Float32Array.from(right);
  const out = {};
  for (const name of stems) {
    const g = gains[name];
    const stemDb = new Float32Array(size);
    for (let i = 0; i < size; i += 1) stemDb[i] = 20 * Math.log10(g[i] + 1e-12);
    const rendered = renderStem({ left, right, mixDb, stemDb, nMels, nFrames, sampleRate: SPLIT_RATE, hop: HOP, nFft: N_FFT, fmax: FMAX });
    for (let i = 0; i < restL.length; i += 1) {
      restL[i] -= rendered.left[i];
      restR[i] -= rendered.right[i];
    }
    out[name] = rendered;
  }
  return { stems: out, rest: { left: restL, right: restR } };
}
