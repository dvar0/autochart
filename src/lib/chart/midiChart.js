// A song's notes.mid as .chart text: the reverse of shared/chartMidi.js, read
// the way YARG.Core reads a notes.mid. Many songs ship only a notes.mid, and
// the app's charts are .chart text, so a notes.mid is converted once at import
// and the song then imports as if that notes.chart had been in its folder.
//
// Five-fret tracks (guitar, co-op, rhythm, bass, keys) and drums come over
// with their difficulties, sections, tempo and time signatures. Vocals stay
// with readMidiVocals (vocals.js). Every other track (pro guitar and keys,
// Guitar Hero Live, elite drums, VENUE and any the app doesn't know) comes
// back in `kept` as written, so the song's export can write it back; the
// parts among them are named in `skipped`. The BEAT track isn't kept: an
// export writes its own from the exported tempo map.
//
// Where the formats read the same notes differently, what a player gets from
// the notes.mid is kept:
// - every note's strum, HOPO or tap is the MIDI's (its HOPO threshold from the
//   song.ini, force marks, taps, and the chord HOPO cancellation a MIDI has),
//   written as the .chart's N 5 where that differs from the .chart's own rule;
// - sustains under the song.ini's sustain_cutoff_threshold (a third of a beat
//   by default for a MIDI) are plain notes;
// - a MIDI's pads 2-4 are cymbals unless a tom mark covers them, which a .chart
//   spells as cymbal marks;
// - a MIDI solo stops before its last tick and a .chart's holds its end tick;
// - star power, solos, drum fills and tom marks are written to every difficulty
//   that has notes, as a MIDI keeps them once for all.
// The song.ini's hopo and sustain settings are used up here: the .chart reads
// with the games' default rules, so its song.ini needs neither.

import { parseMidi, pairNotes } from "./midiFile.js";

const DIFFICULTIES = ["Easy", "Medium", "Hard", "Expert"];
const BASE = { Easy: 60, Medium: 72, Hard: 84, Expert: 96 };
// Track names in the order the games prefer them, and the .chart section each fills.
const FIVE_FRET_TRACKS = [
  [["PART GUITAR", "T1 GEMS"], "Single"],
  [["PART GUITAR COOP"], "DoubleGuitar"],
  [["PART RHYTHM"], "DoubleRhythm"],
  [["PART BASS"], "DoubleBass"],
  [["PART KEYS"], "Keyboard"],
];
const DRUM_TRACKS = ["PART DRUMS", "PART DRUM", "PART REAL_DRUMS_PS"];
// Track names that replace an earlier track of the same instrument (YARG's
// TrackOverrides); any other name is dropped once the instrument has a track.
const OVERRIDES = new Set(["PART GUITAR", "PART DRUMS"]);
const UNPLAYED_TRACKS = {
  "PART REAL_GUITAR": "Pro Guitar",
  "PART REAL_GUITAR_22": "Pro Guitar",
  "PART REAL_BASS": "Pro Bass",
  "PART REAL_BASS_22": "Pro Bass",
  "PART REAL_KEYS_X": "Pro Keys",
  "PART REAL_KEYS_H": "Pro Keys",
  "PART REAL_KEYS_M": "Pro Keys",
  "PART REAL_KEYS_E": "Pro Keys",
  "PART ELITE_DRUMS": "Elite Drums",
  "PART TRUE_DRUMS": "True Drums",
  "PART GUITAR GHL": "Guitar Hero Live",
  "PART BASS GHL": "Guitar Hero Live",
  "PART RHYTHM GHL": "Guitar Hero Live",
  "PART GUITAR COOP GHL": "Guitar Hero Live",
};
const KEY = {
  doubleKick: -1, solo: 103, tap: 104, versus: [105, 106], toms: { 110: 2, 111: 3, 112: 4 },
  starPower: 116, fill: [120, 121, 122, 123, 124], kickLane: 125, roll: 126, doubleRoll: 127,
};
// A .chart's special phrase numbers (S n) and the drum lane they hold.
const PHRASE = { starPower: 2, fill: 64, roll: 65, doubleRoll: 66, kickLane: 67 };
const ACCENT = 127;
const GHOST = 1;
// Where a line sorts on its tick: solo starts and phrases, notes, solo ends.
const ORDER = { start: 0, note: 1, end: 2 };

// ---------- song.ini ----------

const truthy = (value) => /^(1|true)$/i.test(String(value ?? "").trim());
const integer = (value) => (value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Math.trunc(Number(value)));

// Ticks between two notes that still make a HOPO, as the games read a MIDI:
// hopo_frequency, else eighthnote_hopo or hopofreq, else a third of a beat.
// A MIDI allows one tick more.
function hopoThreshold(ini, resolution) {
  const frequency = integer(ini.hopo_frequency);
  const hopofreq = integer(ini.hopofreq);
  const denominators = [24, 16, 12, 8, 6, 4];
  let ticks = Math.floor(resolution / 3);
  if (frequency > 0) ticks = frequency;
  else if (ini.eighthnote_hopo !== undefined) ticks = Math.floor(resolution / (truthy(ini.eighthnote_hopo) ? 2 : 3));
  else if (denominators[hopofreq]) ticks = Math.floor((4 * resolution) / denominators[hopofreq]);
  return ticks + 1;
}

// Sustains shorter than this are plain notes (a MIDI's default is a third of
// a beat; 0 in the song.ini still cuts one-tick notes).
function sustainCutoff(ini, resolution) {
  const value = integer(ini.sustain_cutoff_threshold);
  if (value === null || value < 0) return Math.floor(resolution / 3);
  return Math.max(1, value);
}

// ---------- reading the tracks ----------

// A text event without its brackets: "[section Verse]" is "section Verse".
function bare(text) {
  const open = text.indexOf("[");
  const close = text.indexOf("]");
  return (open >= 0 && close >= open ? text.slice(open + 1, close) : text).trim();
}

// A MIDI marker's ticks, both ends held: a marker's last tick isn't in it.
const heldTicks = (note) => [note.tick, note.length > 0 ? note.tick + note.length - 1 : note.tick];
const covers = ([from, to], tick) => tick >= from && tick <= to;

// The Phase Shift SysEx marks of a track: [{ code, difficulty (0-3, or 255 for
// all), from, to }], start and end paired. `to` is the end event's own tick.
function sysexMarks(events) {
  const open = new Map();
  const marks = [];
  for (const event of events) {
    const data = event.kind === "sysex" ? event.data : null;
    if (!data || data.length !== 8 || data[0] !== 0x50 || data[1] !== 0x53 || data[2] !== 0 || data[3] !== 0) continue;
    const id = `${data[4]}|${data[5]}`;
    if (data[6] === 1) {
      if (!open.has(id)) open.set(id, event.tick);
    } else if (open.has(id)) {
      marks.push({ code: data[5], difficulty: data[4], from: open.get(id), to: event.tick });
      open.delete(id);
    }
  }
  return marks;
}

// What a MIDI track holds: its notes paired, its Phase Shift marks, and the
// first tick a text event with this name (switching a reading on) appears.
function readTrack(track) {
  const firstText = (name) => track.events.find((event) => event.kind === "text" && event.type !== 0x03 && bare(event.text) === name)?.tick ?? Infinity;
  const texts = track.events.filter((event) => event.kind === "text" && event.type !== 0x03).map((event) => ({ tick: event.tick, text: bare(event.text) }));
  return { notes: pairNotes(track.events), marks: sysexMarks(track.events), firstText, texts };
}

// Whether YARG would find anything in a track: notes, phrases or text events
// (the track's own name doesn't count).
const hasContent = (track) => track.events.some((event) => event.kind === "on" || event.kind === "off" || event.kind === "sysex" || (event.kind === "text" && event.type !== 0x03));

// The track an instrument is read from, as YARG chooses among tracks (in file
// order) that fill it: the first one, kept over later ones once it holds
// anything, except that a PART GUITAR or PART DRUMS replaces what came before.
function instrumentTrack(tracks, names) {
  let chosen = null;
  for (const track of tracks) {
    if (!names.includes(track.name)) continue;
    if (chosen && hasContent(chosen) && !OVERRIDES.has(track.name)) continue;
    chosen = track;
  }
  return chosen;
}

// A note chart line: [tick, order, text].
function noteLine(tick, text) {
  return [tick, ORDER.note, text];
}

// Star power and solos, which every difficulty with notes carries.
function sharedLines(notes, { starPower, solo }) {
  const lines = [];
  for (const note of notes) {
    if (note.key === starPower) lines.push([note.tick, ORDER.start, `S ${PHRASE.starPower} ${note.length}`]);
    else if (note.key === solo) {
      // A .chart solo holds its end tick; a MIDI's stops before it.
      lines.push([note.tick, ORDER.start, "E solo"], [heldTicks(note)[1], ORDER.end, "E soloend"]);
    }
  }
  return lines;
}

// ---------- five-fret tracks ----------

// Whether each chord is a HOPO by position alone: a single note near enough
// after another chord or fret.
function naturalHopos(chords, threshold) {
  let previous = null;
  return chords.map(({ tick, frets }) => {
    const single = frets.size === 1;
    const fret = single ? [...frets.keys()][0] : null;
    const natural = single && previous != null && (previous.chord || fret !== previous.fret) && tick - previous.tick <= threshold;
    previous = { tick, chord: !single, fret, frets };
    return natural;
  });
}

// The type the games give each chord of one difficulty read as a MIDI: "tap",
// "hopo" or "strum". The last force mark over a chord wins, a tap wins over
// those, and a HOPO nothing forced doesn't follow a chord holding its fret.
function midiTypes(chords, { marks, taps, threshold }) {
  const natural = naturalHopos(chords, threshold);
  return chords.map(({ tick, frets }, index) => {
    if (taps.some((range) => covers(range, tick))) return "tap";
    const forced = marks.filter((mark) => covers(mark.ticks, tick)).pop();
    if (forced) return forced.type;
    if (!natural[index]) return "strum";
    const [fret] = frets.keys();
    return chords[index - 1].frets.has(fret) ? "strum" : "hopo";
  });
}

// One difficulty of a five-fret track as .chart lines, or null with no notes.
function fiveFretDifficulty(track, difficulty, ctx) {
  const base = BASE[difficulty];
  const chords = new Map();
  const add = (tick, fret, length) => {
    if (!chords.has(tick)) chords.set(tick, new Map());
    chords.get(tick).set(fret, Math.max(chords.get(tick).get(fret) ?? 0, length));
  };
  for (const note of track.notes) {
    // With [ENHANCED_OPENS] the key under green is an open note.
    if (note.key === base - 1 && note.tick + note.length >= track.enhancedOpens) add(note.tick, 7, note.length);
    else if (note.key >= base && note.key <= base + 4) add(note.tick, note.key - base, note.length);
  }
  if (!chords.size) return null;
  const forDifficulty = (mark) => mark.difficulty === 255 || mark.difficulty === DIFFICULTIES.indexOf(difficulty);
  // A Phase Shift open mark turns the notes it holds (not its last tick) into opens.
  for (const mark of track.marks.filter((item) => item.code === 1 && forDifficulty(item))) {
    for (const [tick, frets] of chords) {
      if (!covers([mark.from, Math.max(mark.from, mark.to - 1)], tick)) continue;
      chords.set(tick, new Map([[7, Math.max(...frets.values())]]));
    }
  }
  const list = [...chords].sort((a, b) => a[0] - b[0]).map(([tick, frets]) => ({ tick, frets }));
  const forced = track.notes
    .filter((note) => note.key === base + 5 || note.key === base + 6)
    .map((note) => ({ type: note.key === base + 5 ? "hopo" : "strum", ticks: heldTicks(note), end: note.tick + note.length }))
    .sort((a, b) => a.end - b.end);
  const taps = [
    ...track.notes.filter((note) => note.key === KEY.tap).map(heldTicks),
    ...track.marks.filter((mark) => mark.code === 4 && forDifficulty(mark)).map((mark) => [mark.from, mark.to]),
  ];
  const types = midiTypes(list, { marks: forced, taps, threshold: ctx.hopoThreshold });
  const chartNatural = naturalHopos(list, ctx.chartThreshold);
  const lines = [];
  list.forEach(({ tick, frets }, index) => {
    // The note that ends first is a chord's first, as the games read a MIDI's notes as they end.
    for (const [fret, length] of [...frets].sort((a, b) => a[1] - b[1] || a[0] - b[0])) {
      lines.push(noteLine(tick, `N ${fret} ${length < ctx.cutoff ? 0 : length}`));
    }
    // A .chart's N 5 flips its own HOPO rule; N 6 is a tap.
    if (types[index] === "tap") lines.push(noteLine(tick, "N 6 0"));
    else if ((types[index] === "hopo") !== chartNatural[index]) lines.push(noteLine(tick, "N 5 0"));
  });
  return lines;
}

function fiveFretSections(track, section, ctx) {
  const sections = [];
  for (const difficulty of DIFFICULTIES) {
    const lines = fiveFretDifficulty(track, difficulty, ctx);
    // The range shift events (the easier difficulties' fret windows) are kept as text.
    const shifts = track.texts.filter(({ text }) => text.startsWith("ld_range_shift ")).map(({ tick, text }) => [tick, ORDER.start, `E ${text}`]);
    if (lines) sections.push({ name: `${difficulty}${section}`, lines: [...lines, ...shifts, ...sharedLines(track.notes, ctx.keys)] });
  }
  return sections;
}

// ---------- drums ----------

// A drum roll or trill lane is Expert's, and the notes' velocity says which
// easier difficulties play it too: 21-30 all, up to 40 Medium and Hard, up to
// 50 Hard.
function laneDifficulties(velocity) {
  const out = ["Expert"];
  if (velocity >= 21 && velocity <= 30) out.push("Easy");
  if (velocity >= 21 && velocity <= 40) out.push("Medium");
  if (velocity >= 21 && velocity <= 50) out.push("Hard");
  return out;
}

// Whether the drums are five-lane. The song.ini's five_lane_drums says so
// when it's set; unset, the first note that tells decides as YARG reads them
// (a green pad is five-lane, a tom-marked pad four-lane), else four-lane.
function isFiveLane(ini, notes, isTom) {
  if (String(ini.five_lane_drums ?? "").trim() !== "") return truthy(ini.five_lane_drums);
  for (const difficulty of DIFFICULTIES) {
    for (const note of notes) {
      const lane = note.key - BASE[difficulty];
      if (lane === 5) return true;
      if (lane >= 2 && lane <= 4 && isTom(note.tick, lane)) return false;
    }
  }
  return false;
}

// The drums track as .chart lines per difficulty. Pads 2-4 are cymbals unless
// a tom mark covers them (4-lane, pro); five-lane drums have no cymbal marks.
function drumSections(track, ctx, ini) {
  const dynamicsFrom = track.firstText("ENABLE_CHART_DYNAMICS");
  const toms = track.notes.filter((note) => KEY.toms[note.key]).map((note) => ({ pad: KEY.toms[note.key], ticks: heldTicks(note) }));
  const isTom = (tick, pad) => toms.filter((mark) => mark.pad === pad && covers(mark.ticks, tick)).length % 2 === 1;
  const fills = new Map(track.notes.filter((note) => KEY.fill.includes(note.key)).map((note) => [`${note.tick}|${note.length}`, note]));
  const lanePhrases = [["roll", KEY.roll], ["doubleRoll", KEY.doubleRoll], ["kickLane", KEY.kickLane]];
  const cymbals = !isFiveLane(ini, track.notes, isTom);
  const cut = (length) => (length < ctx.cutoff ? 0 : length);
  const sections = [];
  for (const difficulty of DIFFICULTIES) {
    const base = BASE[difficulty];
    const lines = [];
    for (const note of track.notes) {
      const lane = note.key - base;
      if (lane < 0 || lane > 5) continue;
      lines.push(noteLine(note.tick, `N ${lane} ${cut(note.length)}`));
      if (lane === 0) continue;
      if (note.tick + note.length >= dynamicsFrom) {
        if (note.velocity === ACCENT) lines.push(noteLine(note.tick, `N ${lane + 33} 0`));
        else if (note.velocity === GHOST) lines.push(noteLine(note.tick, `N ${lane + 39} 0`));
      }
      if (lane >= 2 && lane <= 4 && cymbals && !isTom(note.tick, lane)) lines.push(noteLine(note.tick, `N ${lane + 64} 0`));
    }
    // The key under the kick is a double kick, a .chart's N 32.
    for (const note of track.notes.filter((item) => item.key === base + KEY.doubleKick)) lines.push(noteLine(note.tick, "N 32 0"));
    if (!lines.length) continue;
    // The mix events for this difficulty (mix 0-3 is Easy to Expert), which hold the disco flip.
    for (const { tick, text } of track.texts) {
      if (/^mix [0-3] drums/.test(text) && Number(text[4]) === DIFFICULTIES.indexOf(difficulty)) lines.push([tick, ORDER.start, `E ${text}`]);
    }
    for (const note of fills.values()) lines.push([note.tick, ORDER.start, `S ${PHRASE.fill} ${note.length}`]);
    for (const [kind, key] of lanePhrases) {
      for (const note of track.notes.filter((item) => item.key === key && laneDifficulties(item.velocity).includes(difficulty))) {
        lines.push([note.tick, ORDER.start, `S ${PHRASE[kind]} ${note.length}`]);
      }
    }
    sections.push({ name: `${difficulty}Drums`, lines: [...lines, ...sharedLines(track.notes, ctx.keys)] });
  }
  return sections;
}

// ---------- the song ----------

// The tempo track's tempo and time signature events: [tick, order, text].
function syncLines(track) {
  const lines = new Map();
  for (const event of track?.events || []) {
    if (event.kind === "tempo" && event.usPerQuarter > 0) {
      lines.set(`${event.tick}|B`, [event.tick, 1, `B ${Math.round(60e9 / event.usPerQuarter)}`]);
    } else if (event.kind === "timeSignature" && event.numerator > 0) {
      const exponent = Math.round(Math.log2(event.denominator));
      lines.set(`${event.tick}|TS`, [event.tick, 0, exponent === 2 ? `TS ${event.numerator}` : `TS ${event.numerator} ${exponent}`]);
    }
  }
  // Every .chart starts with a 4/4 time signature and a tempo (a MIDI's is 120).
  if (!lines.has("0|TS")) lines.set("0|TS", [0, 0, "TS 4"]);
  if (!lines.has("0|B")) lines.set("0|B", [0, 1, "B 120000"]);
  return [...lines.values()];
}

// Sections and the song's other events (the end, music start and end, coda
// marks, crowd and the rest) from the EVENTS track. Lyrics go with the
// vocals.
const SECTION = /^(?:section|prc)(.*)$/;

function eventLines(track) {
  const lines = [];
  for (const event of track?.events || []) {
    if (event.kind !== "text" || event.type === 0x02 || event.type === 0x03 || event.type === 0x05) continue;
    const text = bare(event.text).replace(/[\r\n]+/g, " ").trim();
    const section = text.match(SECTION)?.[1].replace(/^_+/, "").trim();
    if (section) lines.push([event.tick, 0, `E "section ${section}"`]);
    else if (text) lines.push([event.tick, 0, `E "${text}"`]);
  }
  return lines;
}

// Track names an export writes from the chart (shared/chartMidi.js) and BEAT,
// made again: a track with one of these names is never kept as it came.
// Vocals tracks are kept (the import drops them when it reads the vocals).
const WRITTEN_TRACKS = new Set([
  "EVENTS", "BEAT", "PART GUITAR", "PART GUITAR COOP", "PART RHYTHM", "PART BASS", "PART KEYS", "PART DRUMS",
]);

const sectionText = (name, lines) => {
  const sorted = lines.map((line, index) => ({ line, index })).sort((a, b) => a.line[0] - b.line[0] || a.line[1] - b.line[1] || a.index - b.index);
  return [`[${name}]`, "{", ...sorted.map(({ line }) => `  ${line[0]} = ${line[2]}`), "}"];
};

const iniValue = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

/**
 * A notes.mid as .chart text.
 *
 * @param {Uint8Array} bytes the notes.mid
 * @param {object} [options]
 * @param {object} [options.ini] the song.ini's values, keys lower case
 * @returns {{ chartText: string, skipped: string[], kept: { name: string, body: Uint8Array }[], beat: boolean }}
 *   the .chart, empty when the notes.mid has no five-fret or drum notes; the names of parts it
 *   has that the app doesn't play; the tracks it doesn't read, as written; whether it has a BEAT
 */
export function midiToChart(bytes, { ini = {} } = {}) {
  const midi = parseMidi(bytes);
  const resolution = midi.division;
  const [tempoTrack, ...others] = midi.tracks;
  const events = others.find((track) => track.name === "EVENTS");
  const spKey = Number(ini.multiplier_note ?? ini.star_power_note) === KEY.solo ? KEY.solo : KEY.starPower;
  const ctx = {
    cutoff: sustainCutoff(ini, resolution),
    hopoThreshold: hopoThreshold(ini, resolution),
    // The games' .chart rule: a third of a beat, and a tick more per 192 of resolution.
    chartThreshold: Math.floor(resolution / 3) + Math.floor(resolution / 192),
    // A song.ini that sets the star power note to the solo's leaves no solos.
    keys: { starPower: spKey, solo: spKey === KEY.solo ? -1 : KEY.solo },
  };
  const sections = [];
  const read = new Set([events]);
  for (const [names, section] of FIVE_FRET_TRACKS) {
    const midiTrack = instrumentTrack(others, names);
    if (!midiTrack) continue;
    read.add(midiTrack);
    const track = readTrack(midiTrack);
    track.enhancedOpens = track.firstText("ENHANCED_OPENS");
    sections.push(...fiveFretSections(track, section, ctx));
  }
  const drumsTrack = instrumentTrack(others, DRUM_TRACKS);
  if (drumsTrack) {
    read.add(drumsTrack);
    const track = readTrack(drumsTrack);
    sections.push(...drumSections(track, ctx, ini));
  }
  const skipped = [...new Set(others
    .filter((track) => UNPLAYED_TRACKS[track.name] && track.events.some((event) => event.kind === "on"))
    .map((track) => UNPLAYED_TRACKS[track.name]))];
  // Every other track is kept (an alias the conversion passed over, an empty
  // animation track too); an unnamed one only when it holds something.
  const kept = others
    .filter((track) => !read.has(track) && !WRITTEN_TRACKS.has(track.name) &&
      (track.name || track.events.some((event) => event.kind !== "text" || event.type !== 0x03)))
    .map((track) => ({ name: track.name, body: track.body }));
  const beat = others.some((track) => track.name === "BEAT");
  if (!sections.length) return { chartText: "", skipped, kept, beat };

  const song = [
    ["Name", ini.name], ["Artist", ini.artist], ["Charter", ini.charter], ["Album", ini.album],
    ["Year", ini.year], ["Genre", ini.genre],
  ].filter(([, value]) => iniValue(value)).map(([key, value]) => `  ${key} = "${iniValue(value)}"`);
  const offset = (integer(ini.delay) || 0) / 1000;
  const text = [
    "[Song]", "{", ...song, `  Offset = ${offset}`, `  Resolution = ${resolution}`, "}",
    ...sectionText("SyncTrack", syncLines(tempoTrack)),
    ...sectionText("Events", eventLines(events)),
    ...sections.flatMap(({ name, lines }) => sectionText(name, lines)),
    "",
  ];
  return { chartText: text.join("\n"), skipped, kept, beat };
}
