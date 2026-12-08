// Checks for shared/starPowerRules.js: the rule-based Star Power placement for
// Guitar, Bass, Drums and Vocals, and its wiring into the chart writers (the
// drum part, the guitar and bass parts the models write without a star power
// token, and vocals takes).
//
//   node scripts/test-star-power-rules.mjs

import assert from "node:assert/strict";
import {
  INSTRUMENT_CONFIGS, VOCAL_CONFIGS, barTicksFromSyncLines,
  placeInstrumentStarPower, placeVocalStarPower, vocalStarPowerForLine,
} from "../shared/starPowerRules.js";
import { cleanStarPower, sortTrackLines, writeChartText } from "../shared/chartWriter.js";
import { DRUM_BASE, LANE_BASE, comboId, drumChartText } from "../engine/lib/onnx/drumTokens.mjs";
import { vocalsFromGrid } from "../engine/lib/onnx/vocalTokens.mjs";
import { matchedLyricsVocals, timedLyricsVocals } from "../src/lib/chart/lyrics.js";
import { chartFromTokens } from "../engine/lib/onnx/pipeline.mjs";
import { BEAT_TOKEN, EOS_TOKEN, NOTE_BASE, POS_BASE } from "../engine/lib/onnx/chartEventStream.mjs";
import { STAR_END_TOKEN, STAR_START_TOKEN } from "../engine/lib/onnx/beatLanes.mjs";

const RES = 192;
const BEAT = RES;
const BAR = 4 * RES;
const METADATA = { title: "Regression", artist: "Regression", charter: "Regression" };
const SYNC = ["0 = B 120000"];

let checks = 0;
const eq = (actual, expected, label) => {
  checks += 1;
  assert.deepEqual(actual, expected, label);
};
const ok = (value, label) => {
  checks += 1;
  assert.ok(value, label);
};

// A seeded generator, so every fixture is the same on every run.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Bar-start ticks for `bars` bars of 4/4 (the closed end included).
function barsOf(bars) {
  return Array.from({ length: bars + 1 }, (_, k) => k * BAR);
}

// A part: notes on every 8th of `bars` bars, an occasional rest and, with
// `sustainRate`, an occasional beat-long sustain.
function part(bars, { seed = 1, sustainRate = 0 } = {}) {
  const rand = rng(seed);
  const notes = [];
  for (let tick = 0; tick < bars * BAR; tick += RES / 2) {
    if (rand() < 0.12) continue;
    notes.push([tick, sustainRate && rand() < sustainRate ? RES : 0]);
  }
  return notes;
}

// The star power (S 2) lines of a chart: [[tick, length], ...].
function starLines(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(\d+) = S 2 (\d+)$/);
    if (m) out.push([Number(m[1]), Number(m[2])]);
  }
  return out;
}

// A chart's phrase lines of one code (64 fill, 65 roll, 66 swell): [[tick, length], ...].
function phraseLines(text, code) {
  const out = [];
  for (const line of text.split("\n")) {
    const m = line.match(new RegExp(`^\\s*(\\d+) = S ${code} (\\d+)$`));
    if (m) out.push([Number(m[1]), Number(m[2])]);
  }
  return out;
}

const overlaps = (start, end, [from, to]) => start < to && end > from;
const spanOf = ([tick, length]) => [tick, tick + length];

// A chart's text as the games load it: sorted, star power whole and over notes.
function assertClean(text, label) {
  eq(cleanStarPower(sortTrackLines(text), { dropEmpty: true }), text, label);
}

// --- the bar lines of a .chart's sync track ---------------------------------

eq(barTicksFromSyncLines(SYNC, RES, 4 * BAR), [0, BAR, 2 * BAR, 3 * BAR, 4 * BAR, 5 * BAR, 6 * BAR], "4/4 bars from tick 0, eight bars past the last tick");
eq(barTicksFromSyncLines([], RES, 2 * BAR).slice(0, 3), [0, BAR, 2 * BAR], "no signature at all: 4/4 from tick 0");
eq(barTicksFromSyncLines(["0 = TS 3 1", "0 = B 120000"], RES, 4 * BAR).slice(0, 3), [0, 1152, 2304], "3/2: three beats of a half note");
eq(
  barTicksFromSyncLines(["0 = B 120000", "2304 = TS 6 3"], RES, 5 * BAR).filter((tick) => tick >= 2304).slice(0, 3),
  [2304, 2880, 3456],
  "a 6/8 bar after a 4/4 stretch",
);
eq(barTicksFromSyncLines(SYNC, 480, 0), [0, 1920, 3840], "bars hold at another resolution");
eq(barTicksFromSyncLines(["garbage", "0 = B 120000"], RES, BAR), [0, BAR, 2 * BAR, 3 * BAR], "a line that isn't a signature is ignored");

// --- the presets ------------------------------------------------------------

eq(Object.keys(INSTRUMENT_CONFIGS), ["guitar", "bass", "drums"], "an instrument table per part");
for (const instrument of ["guitar", "bass", "drums"]) {
  eq(Object.keys(INSTRUMENT_CONFIGS[instrument]), ["hybrid", "community", "rb"], `${instrument} has the three styles`);
  for (const style of ["hybrid", "community", "rb"]) {
    const cfg = INSTRUMENT_CONFIGS[instrument][style];
    ok(cfg.minNotes > 1 && cfg.minNotes < cfg.maxNotes, `${instrument}/${style}: a note range`);
    ok(cfg.minLenBeats > 0 && cfg.minLenBeats < cfg.maxLenBeats, `${instrument}/${style}: a length range`);
    ok(cfg.sustainWeight === 0 === (instrument === "drums"), `${instrument}/${style}: drums take no sustain bonus`);
  }
}
eq(Object.keys(VOCAL_CONFIGS), ["rb", "gh"], "two vocal styles");
ok(VOCAL_CONFIGS.gh.targetSec > VOCAL_CONFIGS.rb.targetSec, "the gh style spaces phrases further apart");

// --- Guitar, Bass and Drums placement ---------------------------------------

const song = part(200, { seed: 7, sustainRate: 0.25 });
const songBars = barsOf(200);
const guitar = placeInstrumentStarPower(song, songBars, RES, { instrument: "guitar", style: "hybrid" });

ok(guitar.length >= 8, `a 200-bar guitar part gets phrases (${guitar.length})`);
eq(placeInstrumentStarPower(song, songBars, RES, { instrument: "guitar", style: "hybrid" }), guitar, "the same notes place the same phrases");
eq(guitar.filter(([tick]) => tick % BAR !== 0), [], "every guitar phrase starts on a bar line");
ok(guitar.every(([tick, length]) => length > 0), "every phrase has a length");
ok(guitar.every(([tick], k) => k === 0 || tick >= guitar[k - 1][0] + guitar[k - 1][1]), "phrases come in order, none over another");
ok(
  guitar.every(([tick], k) => k === 0 || tick - (guitar[k - 1][0] + guitar[k - 1][1]) >= 18 * RES),
  "phrases keep the style's end-to-start gap",
);

const bass = placeInstrumentStarPower(song, songBars, RES, { instrument: "bass", style: "hybrid" });
ok(bass.length >= 8, `a 200-bar bass part gets phrases (${bass.length})`);
eq(placeInstrumentStarPower(song, songBars, RES, { instrument: "bass", style: "hybrid" }), bass, "bass is deterministic");
eq(bass.filter(([tick]) => tick % BAR !== 0), [], "every bass phrase starts on a bar line");

const drums = placeInstrumentStarPower(song, songBars, RES, { instrument: "drums", style: "hybrid" });
ok(drums.length >= 8, `a 200-bar drum part gets phrases (${drums.length})`);
eq(placeInstrumentStarPower(song, songBars, RES, { instrument: "drums", style: "hybrid" }), drums, "drums are deterministic");
eq(drums.filter(([tick]) => tick % BAR !== 0), [], "every drum phrase starts on a bar line");
ok(drums.every(([tick, length]) => length >= 2.5 * RES && length <= 9 * RES), "drum phrases stay in the style's length range");

// A phrase ends on a note the player can whammy when the part offers one.
const flat = part(200, { seed: 11 });
const held = flat.map(([tick], k) => [tick, k % 3 === 0 ? RES : 0]);
const heldPhrases = placeInstrumentStarPower(held, barsOf(200), RES, { instrument: "guitar", style: "hybrid" });
const flatPhrases = placeInstrumentStarPower(flat, barsOf(200), RES, { instrument: "guitar", style: "hybrid" });
const endsOnSustain = (notes, phrases) => {
  const sustains = new Map(notes);
  return phrases.filter(([tick, length]) => {
    const last = [...sustains.keys()].filter((note) => note < tick + length).pop();
    return last != null && sustains.get(last) >= RES;
  }).length;
};
ok(endsOnSustain(held, heldPhrases) > endsOnSustain(flat, flatPhrases), "sustained notes pull a phrase's end to them");
ok(endsOnSustain(held, heldPhrases) >= Math.ceil(heldPhrases.length / 2), "most guitar phrases end on a sustain when they can");

// Every phrase holds a note on each lower difficulty it is asked for.
const easy = flat.filter((_, k) => k % 7 === 0).map(([tick]) => tick);
const medium = flat.filter((_, k) => k % 3 === 0).map(([tick]) => tick);
const lowered = placeInstrumentStarPower(flat, barsOf(200), RES, {
  instrument: "guitar", style: "community", lowerDiffTicks: [easy, medium, []],
});
ok(lowered.length >= 5, `lower difficulties still leave phrases (${lowered.length})`);
for (const [tick, length] of lowered) {
  ok(easy.some((note) => note >= tick && note < tick + length), `easy has a note in the phrase at ${tick}`);
  ok(medium.some((note) => note >= tick && note < tick + length), `medium has a note in the phrase at ${tick}`);
}

// A short song still gets phrases, and a part that never lands on a bar line
// still gets a phrase (the window falls back to every note in it).
const short = placeInstrumentStarPower(part(10, { seed: 3 }), barsOf(10), RES, { instrument: "guitar", style: "hybrid" });
ok(short.length >= 2, `a 40-beat song gets phrases (${short.length})`);
ok(short.every(([tick]) => tick >= 0 && tick < 40 * RES), "a short song's phrases stay inside it");

const offbeat = [];
for (let tick = RES / 4; tick < 200 * BAR; tick += RES / 2) offbeat.push([tick, 0]);
const syncopated = placeInstrumentStarPower(offbeat, barsOf(200), RES, { instrument: "guitar", style: "hybrid" });
ok(syncopated.length >= 5, `a part off every bar line still gets phrases (${syncopated.length})`);
eq(syncopated.filter(([tick]) => tick % BAR !== 0), syncopated, "an off-bar part starts its phrases off the bar line");

eq(placeInstrumentStarPower([[0, 0], [RES, 0]], barsOf(1), RES, { instrument: "guitar" }), [], "a part too short to hold a phrase gets none");

// Drum fills and rolls: a phrase never opens in or right after a fill, and
// never covers a roll while it has room to start elsewhere.
// fills across a phrase's own span, and a roll inside another
const fills = [[53 * BEAT, 55 * BEAT], [216 * BEAT, 218 * BEAT]];
const rolls = [[177 * BEAT, 179 * BEAT]];
const drummy = placeInstrumentStarPower(song, songBars, RES, {
  instrument: "drums", style: "hybrid", avoidRanges: fills, penalizeRanges: rolls,
});
ok(drummy.length >= 6, `a drum part with fills still gets phrases (${drummy.length})`);
const crashWindow = (fill) => [fill[0] - RES / 2, fill[1] + RES];
eq(drummy.filter((span) => fills.some((fill) => overlaps(span[0], span[0] + span[1], crashWindow(fill)))), [], "no phrase opens in a fill or on the crash after it");
eq(drummy.filter((span) => rolls.some((roll) => overlaps(span[0], span[0] + span[1] - 1, roll))), [], "phrases leave the rolls alone");
eq(placeInstrumentStarPower(song, songBars, RES, { instrument: "drums", style: "hybrid" }).filter((span) => fills.some((fill) => overlaps(span[0], span[0] + span[1], crashWindow(fill)))).length > 0, true, "a phrase would run into a fill without the avoid ranges");
eq(placeInstrumentStarPower(song, songBars, RES, { instrument: "drums", style: "hybrid", avoidRanges: fills, penalizeRanges: rolls }), drummy, "fills and rolls place the same phrases every time");

// --- Vocal phrases ----------------------------------------------------------

// Phrases a beat or two long, `syllables` words each, `talky` where marked.
function vocalPhrases(count, { seed = 5, start = 0, talkyEvery = 4 } = {}) {
  const rand = rng(seed);
  const phrases = [];
  const seconds = [];
  let tick = start;
  let time = 0;
  for (let i = 0; i < count; i += 1) {
    const beats = [2, 3, 4, 6][Math.floor(rand() * 4)];
    const end = tick + beats * BEAT;
    phrases.push([tick, end, 6 + Math.floor(rand() * 8), talkyEvery > 0 && i % talkyEvery === talkyEvery - 1]);
    seconds.push([time, time + beats * 0.5]);
    time += beats * 0.5 + 0.5;
    tick = end + BEAT / 2;
  }
  return { phrases, seconds };
}

const vocalSet = vocalPhrases(30);
const vocal = placeVocalStarPower(vocalSet.phrases, RES, { phraseTimes: vocalSet.seconds, style: "rb" });
ok(vocal.length >= 3, `a 30-phrase vocal gets phrases (${vocal.length})`);
eq(
  vocal.filter(([tick, length]) => vocalSet.phrases.some(([from, to]) => from === tick && to === tick + length)),
  vocal,
  "every vocal phrase is one of the phrases, whole",
);
eq(vocal.filter(([tick], k) => k === 0 || tick > vocal[k - 1][0]), vocal, "vocal phrases come in order");
eq(placeVocalStarPower(vocalSet.phrases, RES, { phraseTimes: vocalSet.seconds, style: "rb" }), vocal, "vocals are deterministic");
const ghVocal = placeVocalStarPower(vocalSet.phrases, RES, { phraseTimes: vocalSet.seconds, style: "gh" });
ok(ghVocal.length <= vocal.length, "the gh style takes fewer phrases than rb");

// Empty (percussion-only) phrase markers take no part in the spacing.
const withGaps = [];
const spacedTimes = [];
vocalSet.phrases.forEach((phrase, k) => {
  withGaps.push(phrase, [phrase[1], phrase[1] + BEAT, 0, false]);
  spacedTimes.push(vocalSet.seconds[k], [vocalSet.seconds[k][1], vocalSet.seconds[k][1] + 0.5]);
});
eq(placeVocalStarPower(withGaps, RES, { phraseTimes: spacedTimes, style: "rb" }), vocal, "empty phrase markers change nothing");
eq(placeVocalStarPower(vocalSet.phrases.filter((phrase) => phrase[2] > 0).slice(0, 3), RES), [], "fewer than four phrases get none");

// Talky phrases are passed over where there are words to pick instead.
const allWords = vocalSet.phrases.map(([from, to, syllables]) => [from, to, syllables, false]);
const wordPicks = placeVocalStarPower(allWords, RES, { phraseTimes: vocalSet.seconds, style: "rb" });
const talkyAt = new Set(vocalSet.phrases.filter(([, , , talky]) => talky).map(([from]) => from));
ok(vocal.filter(([tick]) => talkyAt.has(tick)).length === 0, "no talky phrase is picked when the song has words");
eq(wordPicks.map(([tick]) => tick), vocal.map(([tick]) => tick), "a song with no talky phrase at all picks the same phrases");
const allTalky = vocalSet.phrases.map(([from, to, syllables]) => [from, to, syllables, true]);
const talkyOnly = placeVocalStarPower(allTalky, RES, { phraseTimes: vocalSet.seconds, style: "rb" });
ok(talkyOnly.length >= 3, `an all-talky song still gets phrases (${talkyOnly.length})`);
eq(talkyOnly.map(([tick]) => tick), vocal.map(([tick]) => tick), "an all-talky song picks the same phrases as one with words");

// The same phrases at two tempos: the seconds between picks stay near the
// style's target, so a faster song reaches further in phrases.
function lineOf(phrases) {
  const notes = [];
  for (const [from, to] of phrases) {
    let tick = from;
    while (tick < to) {
      notes.push([tick, Math.min(BEAT / 2, to - tick), 60, "la"]);
      tick += BEAT;
    }
  }
  return { notes, phrases: phrases.map(([from, to]) => [from, to - from]) };
}
const linePhrases = vocalSet.phrases.map(([from, to]) => [from, to]);
const line = lineOf(linePhrases);
const slowSync = { bpms: [{ tick: 0, bpm: 85 }] };
const fastSync = { bpms: [{ tick: 0, bpm: 185 }] };
const slow = vocalStarPowerForLine(line, RES, slowSync, { style: "rb" });
const fast = vocalStarPowerForLine(line, RES, fastSync, { style: "rb" });
ok(slow.length >= 2 && fast.length >= 2, `both tempos place phrases (${slow.length}, ${fast.length})`);
const stepOf = (placed) => {
  const at = new Map(linePhrases.map(([from], k) => [from, k]));
  return placed.slice(1).map(([tick], k) => at.get(tick) - at.get(placed[k][0]));
};
const gapsOf = (placed, bpm) => placed.slice(1).map(([tick], k) => ((tick - placed[k][0]) * 60) / (bpm * RES));
ok(gapsOf(slow, 85).every((gap) => gap >= 11 && gap <= 27), `85 BPM picks sit the target spacing apart (${gapsOf(slow, 85).map((gap) => Math.round(gap))})`);
ok(gapsOf(fast, 185).every((gap) => gap >= 11 && gap <= 27), `185 BPM picks sit the target spacing apart (${gapsOf(fast, 185).map((gap) => Math.round(gap))})`);
ok(Math.max(...stepOf(fast)) > Math.max(...stepOf(slow)), "a faster song reaches further in phrases for the same spacing");
eq(placeVocalStarPower(linePhrases.map(([from, to]) => [from, to, 6, false]), RES, { phraseTimes: linePhrases.map(([from, to]) => [from / RES / 2, to / RES / 2]) }), placeVocalStarPower(linePhrases.map(([from, to]) => [from, to, 6, false]), RES, { phraseTimes: linePhrases.map(([from, to]) => [from / RES / 2, to / RES / 2]) }), "vocal placement is deterministic");

// vocalStarPowerForLine reads a saved line: its notes counted per phrase,
// talky notes (no pitch, or a talky or percussion marker) seen as talky.
const talkyLine = {
  notes: [],
  phrases: [],
};
for (let k = 0; k < 20; k += 1) {
  const from = k * 4 * BEAT;
  const to = from + 3 * BEAT;
  talkyLine.phrases.push([from, to - from]);
  for (let tick = from; tick < to; tick += BEAT / 2) {
    const talky = k % 4 === 3;
    talkyLine.notes.push([tick, BEAT / 4, talky ? -1 : 60, talky ? "hey#" : "la"]);
  }
}
const talked = vocalStarPowerForLine(talkyLine, RES, { bpms: [{ tick: 0, bpm: 120 }] }, { style: "rb" });
ok(talked.length >= 2, `a sung line gets phrases (${talked.length})`);
eq(talked.filter(([tick]) => (tick / (4 * BEAT)) % 4 === 3), [], "its talky phrases are passed over");
eq(vocalStarPowerForLine({ notes: [], phrases: [] }, RES, null), [], "a line with no notes gets none");
eq(vocalStarPowerForLine({ notes: talkyLine.notes, phrases: [] }, RES, null), [], "a line with no phrases gets none");
eq(vocalStarPowerForLine(talkyLine, RES, null), vocalStarPowerForLine(talkyLine, RES, null, { style: "rb" }), "a line without a beat map reads 120 BPM");

// --- the drum part's chart --------------------------------------------------

// A drum part: a kick and a yellow pad on every beat, a yellow 8th after every
// other one, a fill (lane flag 1 fill) over beats 100 to 103 and a roll (lane 1)
// over 136 to 139.
function drumBeats(count) {
  const beats = [];
  for (let b = 0; b < count; b += 1) {
    const lane = b >= 100 && b <= 103 ? LANE_BASE + 2 : b >= 136 && b <= 139 ? LANE_BASE + 0 : null;
    const tokens = [POS_BASE, DRUM_BASE + comboId([1, 0, 1, 0, 0])];
    if (lane != null) tokens.push(lane);
    if (b % 2 === 1) {
      tokens.push(POS_BASE + 24, DRUM_BASE + comboId([0, 0, 1, 0, 0]));
      if (lane != null) tokens.push(lane);
    }
    beats.push(tokens);
  }
  return beats;
}
const drumText = drumChartText(drumBeats(220), {
  ...METADATA, difficulty: "expert", resolution: RES, syncLines: SYNC, tokenFormat: "drum_combo_v3",
}).text;
const drumStars = starLines(drumText);
const drumFills = phraseLines(drumText, 64);
const drumRolls = phraseLines(drumText, 65);
ok(drumStars.length >= 4, `the drum chart gets star power (${drumStars.length})`);
ok(drumFills.length === 1, "the fill is written");
ok(drumRolls.length === 1, "the roll is written");
eq(drumStars.filter((span) => drumFills.some((fill) => overlaps(span[0], span[0] + span[1], [fill[0] - RES / 2, fill[0] + fill[1] + BEAT]))), [], "no drum star power in a fill or on its crash");
eq(drumStars.filter((span) => drumRolls.some((roll) => overlaps(span[0], span[0] + span[1] - 1, spanOf(roll)))), [], "no drum star power over a roll");
assertClean(drumText, "the drum chart's star power is whole, sorted and over notes");
eq(drumChartText(drumBeats(220), { ...METADATA, resolution: RES, syncLines: SYNC, tokenFormat: "drum_combo_v3" }).text, drumText, "the drum chart comes out the same every time");

// A part whose notes stop short of a bar line still gets phrases.
const quiet = drumChartText(drumBeats(30), { ...METADATA, resolution: RES, syncLines: SYNC }).text;
ok(starLines(quiet).length >= 1, `a short drum part gets a phrase (${starLines(quiet).length})`);
assertClean(quiet, "its star power is whole");

// --- the guitar and bass parts the models write -----------------------------

// A note stream: a note on every beat, plus an 8th-note after every other one.
function noteStream(count, { eighthEvery = 2 } = {}) {
  const tokens = [];
  for (let b = 0; b < count; b += 1) {
    tokens.push(BEAT_TOKEN, POS_BASE, NOTE_BASE);
    if (eighthEvery > 0 && b % eighthEvery === 1) tokens.push(POS_BASE + 24, NOTE_BASE);
  }
  tokens.push(EOS_TOKEN);
  return tokens;
}

const tokens = noteStream(320);
const bassChart = chartFromTokens({
  tokens, structure: null, nBeats: 320, resolution: RES, syncLines: SYNC, offset: 0,
  metadata: METADATA, difficulty: "expert", chartFormat: "v1", instrument: "bass",
});
ok(starLines(bassChart.text).length >= 4, `a bass model's chart gets star power (${starLines(bassChart.text).length})`);
ok(bassChart.text.includes("[ExpertDoubleBass]"), "its notes stay in the bass track");
eq(bassChart.structureMarks.starPower, undefined, "the bass chart marks no star power of its own");
assertClean(bassChart.text, "the bass chart's star power is whole, sorted and over notes");
eq(
  chartFromTokens({ tokens, structure: null, nBeats: 320, resolution: RES, syncLines: SYNC, metadata: METADATA, difficulty: "expert", chartFormat: "v1", instrument: "bass" }).text,
  bassChart.text,
  "the bass chart comes out the same every time",
);

const guitarChart = chartFromTokens({
  tokens, structure: null, nBeats: 320, resolution: RES, syncLines: SYNC, metadata: METADATA, difficulty: "expert", chartFormat: "v1",
});
ok(starLines(guitarChart.text).length >= 4, `a guitar model without star power tokens gets star power (${starLines(guitarChart.text).length})`);
assertClean(guitarChart.text, "the guitar chart's star power is whole");

// A model that writes star power tokens keeps its own round trip.
const marked = [4, STAR_START_TOKEN, BEAT_TOKEN, POS_BASE, NOTE_BASE, STAR_END_TOKEN, BEAT_TOKEN, POS_BASE, NOTE_BASE];
const markedChart = chartFromTokens({
  tokens: [...marked, ...noteStream(40).slice(1)],
  structure: { STAR_START_TOKEN },
  nBeats: 40,
  resolution: RES,
  syncLines: SYNC,
  metadata: METADATA,
  difficulty: "expert",
  chartFormat: "v1",
});
eq(markedChart.structureMarks.starPower, [[0, 0]], "the token's star power is read");
ok(markedChart.text.includes("0 = S 2 1"), "the token's star power is the chart's star power");
ok(starLines(markedChart.text).length === 1, "a token model's chart takes no rules-placed phrase");

// --- vocals takes -----------------------------------------------------------

// A model's vocal grid: eight 8th notes a phrase, a beat between phrases.
function vocalGrid(count, notesPerPhrase = 8) {
  const grid = [];
  let slot = 0;
  for (let p = 0; p < count; p += 1) {
    for (let k = 0; k < notesPerPhrase; k += 1) {
      grid.push([slot, 24, 60 + (k % 5), "sung", k === 0]);
      slot += 24;
    }
    slot += 48;
  }
  return grid;
}

const take = vocalsFromGrid(vocalGrid(40), { resolution: RES, syncLines: SYNC });
const takeStar = take.lines[0].star;
ok(takeStar.length >= 3, `a model's vocals take gets star power (${takeStar.length})`);
eq(takeStar.filter(([tick], k) => k === 0 || tick >= takeStar[k - 1][0] + takeStar[k - 1][1]), takeStar, "its phrases come in order, none over another");
for (const [tick, length] of takeStar) {
  ok(take.lines[0].phrases.some(([from, len]) => from === tick && len === length), `the phrase at ${tick} is one of the take's`);
  ok(take.lines[0].notes.some(([note]) => note >= tick && note < tick + length), `a note sits in the phrase at ${tick}`);
}
const takeChart = writeChartText(
  take.lines[0].notes.map(([tick, length, pitch]) => [tick, pitch, length]),
  {
    ...METADATA,
    resolution: RES,
    syncLines: SYNC,
    trackEvents: takeStar.map(([tick, length]) => ({ tick, order: 1.5, text: `S 2 ${length}` })),
  },
).text;
assertClean(takeChart, "the vocals take's star power is whole, sorted and over notes");

// Timed lyrics, and lyrics matched to the singing: their phrases space the
// take's star power too.
const lrc = Array.from({ length: 24 }, (_, k) => `[00:${String(k * 4).padStart(2, "0")}.00]la la la la`).join("\n");
const timed = timedLyricsVocals(lrc, { resolution: RES });
ok(timed && timed.vocals.lines[0].star.length >= 2, `timed lyrics get star power (${timed?.vocals.lines[0].star.length})`);
for (const [tick, length] of timed.vocals.lines[0].star) {
  ok(timed.vocals.lines[0].phrases.some(([from, len]) => from === tick && len === length), `a timed line's phrase at ${tick} is whole`);
}
const timedChart = writeChartText(timed.vocals.lines[0].notes.map(([tick, length, pitch]) => [tick, pitch, length]), {
  ...METADATA,
  resolution: RES,
  syncLines: SYNC,
  trackEvents: timed.vocals.lines[0].star.map(([tick, length]) => ({ tick, order: 1.5, text: `S 2 ${length}` })),
}).text;
assertClean(timedChart, "the timed lyrics' star power is whole");

const lyricLines = Array.from({ length: 20 }, (_, k) => ({ start: k * 4, end: k * 4 + 3, syllables: ["la", "la", "la", "la"] }));
const matchedTimes = Array.from({ length: 20 }, (_, k) => ({ times: [k * 4, k * 4 + 1, k * 4 + 2, k * 4 + 3], end: k * 4 + 3.5 }));
const matched = matchedLyricsVocals(lyricLines, matchedTimes, { resolution: RES });
ok(matched && matched.vocals.lines[0].star.length >= 2, `matched lyrics get star power (${matched?.vocals.lines[0].star.length})`);
for (const [tick, length] of matched.vocals.lines[0].star) {
  ok(matched.vocals.lines[0].phrases.some(([from, len]) => from === tick && len === length), `a matched line's phrase at ${tick} is whole`);
}
const matchedChart = writeChartText(matched.vocals.lines[0].notes.map(([tick, length, pitch]) => [tick, pitch, length]), {
  ...METADATA,
  resolution: RES,
  syncLines: SYNC,
  trackEvents: matched.vocals.lines[0].star.map(([tick, length]) => ({ tick, order: 1.5, text: `S 2 ${length}` })),
}).text;
assertClean(matchedChart, "the matched lyrics' star power is whole");

// A take too short to place anything keeps an empty list, as before.
const tiny = timedLyricsVocals("[00:01.00]la la\n[00:03.00]la la", { resolution: RES });
eq(tiny.vocals.lines[0].star, [], "a two-line take gets no star power");

console.log(`${checks} checks`);
console.log("star power rules: passed");
