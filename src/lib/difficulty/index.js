// How hard a take is to play, from its notes: one model of the hands, limbs or
// voice of each part. Runs in a worker (src/services/ratings.js).
import { tempoTiming, tickToMs } from "../../../shared/partTracks.js";
import { LyricSymbolFlags, getLyricFlags } from "../play/yarg/chart/tracks/lyrics/lyricSymbols.js";
import { loadSongChart } from "../play/yarg/chart/loadSongChart.js";
import { Difficulty, Instrument } from "../play/yarg/instrumentEnums.js";
import { rateLoads } from "./core.js";
import { drumLoads } from "./drums.js";
import { fretLoads } from "./frets.js";
import { SLIDE, SUNG, TALKY, vocalsLoads } from "./vocals.js";

const LEVEL = { easy: Difficulty.Easy, medium: Difficulty.Medium, hard: Difficulty.Hard, expert: Difficulty.Expert };
const FIVE_FRET = { guitar: Instrument.FiveFretGuitar, bass: Instrument.FiveFretBass };

function fretNote(note, resolution) {
  const all = [...note.allNotes];
  const mask = all.reduce((sum, one) => sum | one.noteMask, 0);
  // A chord's first note has the whole chord's mask.
  const others = all.slice(1).reduce((sum, one) => sum | one.noteMask, 0);
  return {
    time: note.time,
    beat: note.tick / resolution,
    mask,
    kind: note.isTap ? 2 : note.isHopo ? 1 : 0,
    holds: all.flatMap((one, i) => (one.isExtendedSustain && one.tickLength > 0
      ? [{ mask: i ? one.noteMask : mask & ~others, end: one.time + one.timeLength }] : [])),
  };
}

function drumNote(note, resolution) {
  const lanes = [0, 0, 0, 0];
  let kick = 0;
  for (const { pad, isDoubleKick } of note.allNotes) {
    if (pad > 7) continue; // any pad will do
    if (pad > 4) lanes[pad - 4] = 2;
    else if (pad > 0) lanes[pad - 1] = 1;
    else if (!isDoubleKick) kick = 1; // the second pedal's notes are Expert+
  }
  return { time: note.time, beat: note.tick / resolution, kick, lanes };
}

// A take's imported chart holds every part and difficulty; they're rated one after another.
let loaded = null;
function songChart(text, iniText) {
  if (loaded?.text !== text || loaded.iniText !== iniText) loaded = { text, iniText, chart: loadSongChart({ chartText: text, iniText }).songChart };
  return loaded.chart;
}

function rateChart({ text, iniText = null, part, difficulty }) {
  const chart = songChart(text, iniText);
  const drums = part === "drums";
  const track = drums ? chart.getDrumsTrack(Instrument.ProDrums) : chart.getFiveFretTrack(FIVE_FRET[part]);
  const { resolution } = chart.syncTrack;
  const read = (track.tryGetDifficulty(LEVEL[difficulty])?.notes || []).map((note) => (drums ? drumNote(note, resolution) : fretNote(note, resolution)));
  const notes = read.filter((note, i) => (!i || note.time > read[i - 1].time) && (!drums || note.kick || note.lanes.some(Boolean)));
  if (notes.length < 2) return null;
  return rateLoads(drums ? drumLoads(notes) : fretLoads(notes));
}

function rateVocals({ vocals }) {
  const line = vocals.lines?.[0];
  const { resolution } = vocals;
  const timing = tempoTiming(resolution, (vocals.sync?.bpms || []).filter(({ bpm }) => bpm > 0).map(({ tick, bpm }) => ({ tick, value: bpm * 1000 })));
  const seconds = (tick) => tickToMs(timing, tick) / 1000;
  const phrases = [];
  for (const [tick, length] of [...(line?.phrases || [])].sort((a, b) => a[0] - b[0])) {
    const last = phrases[phrases.length - 1];
    if (!(length > 0)) continue;
    if (last && tick < last[1]) last[1] = Math.max(last[1], tick + length);
    else phrases.push([tick, tick + length]);
  }
  // What's outside a phrase isn't scored.
  const scored = (tick) => !phrases.length || phrases.some(([from, to]) => tick >= from && tick < to);
  const notes = [];
  let end = -Infinity;
  let talking = null;
  for (const [tick, length, pitch, text] of [...(line?.notes || [])].sort((a, b) => a[0] - b[0])) {
    if (!scored(tick)) continue;
    const flags = getLyricFlags(String(text || "").trim());
    const kind = flags & LyricSymbolFlags.PitchSlide ? SLIDE : flags & LyricSymbolFlags.NonPitched ? TALKY : SUNG;
    const start = Math.max(tick, end); // one voice: the earlier note keeps the overlap
    if (tick + length <= start || (kind === SLIDE && talking === null)) continue;
    if (kind !== SLIDE) talking = kind === TALKY;
    end = tick + length;
    notes.push({ start: seconds(start), end: seconds(end), beat: start / resolution, endBeat: end / resolution, pitch: talking || pitch < 0 ? null : pitch, kind });
  }
  if (!notes.length) return null; // lyrics alone have nothing to sing
  const hits = [...new Set(line.percussion || [])].filter(scored).sort((a, b) => a - b).map((tick) => ({ time: seconds(tick), beat: tick / resolution }));
  return rateLoads(vocalsLoads(notes, phrases.map(([from, to]) => ({ start: seconds(from), end: seconds(to) })), hits));
}

/**
 * A take's rating (see src/data/chartDifficulty.js), or null when it has too little to rate.
 *
 * @param {{ part: string, difficulty?: string, text?: string, iniText?: string | null, vocals?: object }} input
 *   a chart's `text`, `part` and `difficulty`, or `vocals` as a song keeps them
 */
export function rate(input) {
  const rating = input.part === "vocals" ? rateVocals(input) : rateChart(input);
  if (!rating || !Number.isFinite(rating.overall)) return null;
  const short = (x) => Math.round(x * 100) / 100;
  return {
    ...rating,
    part: input.part,
    overall: short(rating.overall),
    peak: short(rating.peak),
    axes: Object.fromEntries(Object.entries(rating.axes).map(([id, score]) => [id, short(score)])),
    line: rating.line.map(short),
  };
}
