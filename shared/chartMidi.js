// notes.mid for a Clone Hero / YARG export: the exported notes.chart written
// as a Rock Band style MIDI, with the vocals as a part to sing (PART VOCALS,
// and HARM1-3 when the take has harmonies). YARG plays vocals only from a
// MIDI, and a folder's notes.mid wins over its notes.chart, so a song with
// sung vocals ships this in place of its notes.chart. Shared by the desktop
// and browser exports.
//
// Where the formats read the same notes differently, the .chart's meaning is
// kept:
// - every guitar, bass and keys note is marked strum or HOPO, as the games
//   read it in the .chart (the natural-HOPO rules differ);
// - a note that isn't a sustain lasts one tick, and the song.ini's
//   sustain_cutoff_threshold (`ini` below) keeps every longer one (a MIDI cuts
//   sustains under a third of a beat, a .chart none);
// - the .chart's Offset becomes the song.ini's delay.
// What a MIDI keeps once for every difficulty (star power, solos, drum fills
// and rolls, tom marks) comes from the hardest difficulty that has it. Taps
// are marked once for all difficulties, or for each when they disagree.

const DIFFICULTIES = ["Easy", "Medium", "Hard", "Expert"];
const HARDEST_FIRST = [...DIFFICULTIES].reverse();
const BASE = { Easy: 60, Medium: 72, Hard: 84, Expert: 96 };
const FIVE_FRET_TRACKS = [
  ["Single", "PART GUITAR"],
  ["DoubleGuitar", "PART GUITAR COOP"],
  ["DoubleRhythm", "PART RHYTHM"],
  ["DoubleBass", "PART BASS"],
  ["Keyboard", "PART KEYS"],
];
// Guitar Hero Live's six frets: the .chart's tracks and the MIDI's.
const SIX_FRET_TRACKS = [
  ["GHLGuitar", "PART GUITAR GHL"],
  ["GHLBass", "PART BASS GHL"],
  ["GHLRhythm", "PART RHYTHM GHL"],
  ["GHLCoop", "PART GUITAR COOP GHL"],
];
// Where each difficulty's notes start, and the key each fret plays: five
// frets from the base (an open note one under it, with [ENHANCED_OPENS]), the
// forced HOPO and strum marks after them; six frets with the open note at the
// base, whites then blacks (a .chart's 0-2 white, 3, 4 and 8 black, 7 open).
const FIVE_FRET = {
  base: BASE, frets: [0, 1, 2, 3, 4, 7], key: (base, fret) => (fret === 7 ? base - 1 : base + fret), hopo: 5, strum: 6,
};
const SIX_FRET = {
  base: { Easy: 58, Medium: 70, Hard: 82, Expert: 94 },
  frets: [0, 1, 2, 3, 4, 7, 8],
  key: (base, fret) => base + { 7: 0, 0: 1, 1: 2, 2: 3, 3: 4, 4: 5, 8: 6 }[fret],
  hopo: 7,
  strum: 8,
};
export const KEY = {
  doubleKick: 95, solo: 103, tap: 104, vocalPhrase: 105, toms: { 2: 110, 3: 111, 4: 112 },
  starPower: 116, fill: 120, roll: 126, doubleRoll: 127, percussion: 96,
};
export const VELOCITY = { normal: 100, accent: 127, ghost: 1, hardLane: 45 };
const PITCH_MIN = 36;
const PITCH_MAX = 84;
export const META = { text: 0x01, trackName: 0x03, lyric: 0x05, tempo: 0x51, timeSignature: 0x58, end: 0x2f };
// Phase Shift's per-difficulty tap mark.
const SYSEX_TAP = 0x04;
// Sustains shorter than this many ticks are cut; one-tick notes aren't sustains.
const SUSTAIN_CUTOFF = 2;

const utf8 = new TextEncoder();

// ---------- reading the .chart ----------

export function readChart(text) {
  const sections = new Map();
  let body = null;
  for (const raw of String(text ?? "").replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    const header = line.match(/^\[(.+)\]$/);
    if (header) {
      body = [];
      sections.set(header[1], body);
      continue;
    }
    if (body && line && line !== "{" && line !== "}") body.push(line);
  }
  const song = new Map();
  for (const line of sections.get("Song") || []) {
    const match = line.match(/^(\w+)\s*=\s*(.*)$/);
    if (match) song.set(match[1].toLowerCase(), match[2].trim().replace(/^"(.*)"$/, "$1"));
  }
  const events = (name) => {
    const out = [];
    for (const line of sections.get(name) || []) {
      const match = line.match(/^(\d+)\s*=\s*([A-Za-z]+)\s*(.*)$/);
      if (match) out.push({ tick: Number(match[1]), type: match[2].toUpperCase(), rest: match[3].trim() });
    }
    return out;
  };
  return { sections, song, events };
}

const numbers = (rest) => rest.split(/\s+/).map(Number);
const eventText = (rest) => rest.replace(/^"(.*)"$/, "$1").trim();

// ---------- writing the MIDI ----------

export function vlq(value) {
  let n = Math.max(0, Math.round(value));
  const bytes = [n & 0x7f];
  while ((n >>= 7)) bytes.unshift((n & 0x7f) | 0x80);
  return bytes;
}

export class Track {
  constructor(name) {
    this.events = [];
    this.notes = [];
    if (name) this.meta(0, META.trackName, name);
  }

  meta(tick, type, value, order = 1) {
    const data = typeof value === "string" ? [...utf8.encode(value)] : value;
    this.events.push({ tick, order, bytes: [0xff, type, ...vlq(data.length), ...data] });
  }

  text(tick, value) {
    this.meta(tick, META.text, value);
  }

  note(tick, length, key, velocity = VELOCITY.normal) {
    this.notes.push({ tick, length: Math.max(1, Math.round(length)), key, velocity });
  }

  sysex(tick, data, order) {
    const body = [...data, 0xf7];
    this.events.push({ tick, order, bytes: [0xf0, ...vlq(body.length), ...body] });
  }

  get empty() {
    return this.notes.length === 0;
  }

  encode() {
    // One sounding note per key at a time: a note ends where the next one on
    // its key starts (the same key twice on one tick keeps the longer).
    const byKey = new Map();
    for (const note of this.notes) {
      if (!byKey.has(note.key)) byKey.set(note.key, []);
      byKey.get(note.key).push(note);
    }
    const events = [...this.events];
    for (const [key, list] of byKey) {
      list.sort((a, b) => a.tick - b.tick || b.length - a.length);
      for (let i = 0; i < list.length; i += 1) {
        const note = list[i];
        if (i > 0 && list[i - 1].tick === note.tick) continue;
        let next = i + 1;
        while (next < list.length && list[next].tick === note.tick) next += 1;
        const end = next < list.length ? Math.min(note.tick + note.length, list[next].tick) : note.tick + note.length;
        events.push({ tick: note.tick, order: 2, bytes: [0x90, key, note.velocity] });
        events.push({ tick: end, order: 0, bytes: [0x80, key, 0] });
      }
    }
    events.forEach((event, index) => { event.index = index; });
    events.sort((a, b) => a.tick - b.tick || a.order - b.order || a.index - b.index);
    const out = [];
    let last = 0;
    for (const event of events) {
      out.push(...vlq(event.tick - last), ...event.bytes);
      last = event.tick;
    }
    out.push(...vlq(0), 0xff, META.end, 0);
    return out;
  }
}

export function fileBytes(tracks, resolution) {
  const chunks = [];
  const u32 = (n) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  chunks.push([0x4d, 0x54, 0x68, 0x64, ...u32(6), 0, 1, (tracks.length >> 8) & 0xff, tracks.length & 0xff, (resolution >> 8) & 0xff, resolution & 0xff]);
  for (const track of tracks) {
    const body = track.encode();
    chunks.push([0x4d, 0x54, 0x72, 0x6b, ...u32(body.length)], body);
  }
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

// ---------- tracks ----------

function tempoTrack(chart) {
  const track = new Track(chart.song.get("name") || "");
  for (const event of chart.events("SyncTrack")) {
    const [value, exponent] = numbers(event.rest);
    if (event.type === "B" && value > 0) {
      const us = Math.round(60000000000 / value);
      track.meta(event.tick, META.tempo, [(us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff]);
    } else if (event.type === "TS" && value > 0) {
      track.meta(event.tick, META.timeSignature, [value, Number.isFinite(exponent) ? exponent : 2, 24, 8]);
    }
  }
  return track;
}

const PHRASE_EVENT = /^(?:lyric\s|lyric$|phrase_start|phrase_end)/;

function eventsTrack(chart) {
  const track = new Track("EVENTS");
  for (const event of chart.events("Events")) {
    if (event.type !== "E") continue;
    const text = eventText(event.rest);
    // The words go with the vocals part.
    if (!text || PHRASE_EVENT.test(text)) continue;
    track.text(event.tick, text.startsWith("[") ? text : `[${text}]`);
  }
  return track;
}

// A difficulty's star power, solos and other ranges and its track events.
function readRanges(events, kinds) {
  const ranges = Object.fromEntries(Object.values(kinds).map((name) => [name, []]));
  ranges.solo = [];
  const texts = [];
  let soloStart = null;
  for (const event of events) {
    if (event.type === "S") {
      const [kind, length] = numbers(event.rest);
      if (kinds[kind] && length > 0) ranges[kinds[kind]].push([event.tick, length]);
    } else if (event.type === "E") {
      const text = eventText(event.rest);
      const marker = text.toLowerCase();
      if (marker === "solo") soloStart = event.tick;
      else if ((marker === "soloend" || marker === "solo_end") && soloStart != null) {
        // A .chart solo holds the note on its end tick; a MIDI's stops before it.
        ranges.solo.push([soloStart, event.tick - soloStart + 1]);
        soloStart = null;
      } else if (text) texts.push({ tick: event.tick, text });
    }
  }
  return { ranges, texts };
}

// The ranges of the hardest difficulty that has any of a kind, once for all.
function writeShared(track, perDifficulty, kind, key, velocity) {
  for (const difficulty of HARDEST_FIRST) {
    const list = perDifficulty[difficulty]?.ranges[kind];
    if (!list?.length) continue;
    for (const [tick, length] of list) track.note(tick, length, key, velocity?.(tick, length) ?? VELOCITY.normal);
    return;
  }
}

function writeTexts(track, perDifficulty) {
  const seen = new Set();
  for (const difficulty of HARDEST_FIRST) {
    for (const { tick, text } of perDifficulty[difficulty]?.texts || []) {
      const label = text.startsWith("[") ? text : `[${text}]`;
      if (seen.has(`${tick}|${label}`)) continue;
      seen.add(`${tick}|${label}`);
      track.text(tick, label);
    }
  }
}

// A difficulty's chords: tick -> { frets: Map(fret -> length), forced, tap }.
// Fret 7 is the open note; 5 and 6 mark the chord forced and tap.
function readChords(events, frets) {
  const chords = new Map();
  for (const event of events) {
    if (event.type !== "N") continue;
    const [fret, length] = numbers(event.rest);
    if (!chords.has(event.tick)) chords.set(event.tick, { frets: new Map(), forced: false, tap: false });
    const chord = chords.get(event.tick);
    if (frets.includes(fret)) chord.frets.set(fret, Math.max(chord.frets.get(fret) || 0, length || 0));
    else if (fret === 5) chord.forced = true;
    else if (fret === 6) chord.tap = true;
  }
  return [...chords].filter(([, chord]) => chord.frets.size).sort((a, b) => a[0] - b[0]);
}

// Strum, HOPO or tap, as YARG and Clone Hero read a .chart: a lone note is a
// HOPO when it's close enough after a chord or a different note; the forced
// mark flips that, and a tap mark wins.
function chordTypes(chords, resolution) {
  const threshold = Math.floor(resolution / 3) + Math.floor(resolution / 192);
  let previous = null;
  return chords.map(([tick, chord]) => {
    const frets = [...chord.frets.keys()].sort((a, b) => a - b);
    const isChord = frets.length > 1;
    const natural = !isChord && previous != null &&
      (previous.isChord || frets[0] !== previous.last) && tick - previous.tick <= threshold;
    previous = { tick, isChord, last: frets[frets.length - 1] };
    return chord.tap ? "tap" : natural !== chord.forced ? "hopo" : "strum";
  });
}

function fiveFretTrack(chart, section, name, resolution, layout = FIVE_FRET) {
  const track = new Track(name);
  const perDifficulty = {};
  const taps = new Map();
  let opens = false;
  for (const difficulty of DIFFICULTIES) {
    const events = chart.events(`${difficulty}${section}`);
    if (!events.length) continue;
    perDifficulty[difficulty] = readRanges(events, { 2: "starPower" });
    const base = layout.base[difficulty];
    const chords = readChords(events, layout.frets);
    const types = chordTypes(chords, resolution);
    chords.forEach(([tick, chord], index) => {
      for (const [fret, length] of chord.frets) {
        if (fret === 7) opens = true;
        track.note(tick, length, layout.key(base, fret));
      }
      const type = types[index];
      if (!taps.has(tick)) taps.set(tick, { tap: [], other: 0 });
      if (type === "tap") taps.get(tick).tap.push(difficulty);
      else {
        taps.get(tick).other += 1;
        track.note(tick, 1, base + (type === "hopo" ? layout.hopo : layout.strum));
      }
    });
  }
  if (track.empty) return null;
  if (opens && layout === FIVE_FRET) track.text(0, "[ENHANCED_OPENS]");
  for (const [tick, { tap, other }] of taps) {
    if (!tap.length) continue;
    if (!other) {
      track.note(tick, 1, KEY.tap);
      continue;
    }
    for (const difficulty of tap) {
      const code = DIFFICULTIES.indexOf(difficulty);
      track.sysex(tick, [0x50, 0x53, 0, 0, code, SYSEX_TAP, 1], 2);
      track.sysex(tick + 1, [0x50, 0x53, 0, 0, code, SYSEX_TAP, 0], 0);
    }
  }
  writeShared(track, perDifficulty, "starPower", KEY.starPower);
  writeShared(track, perDifficulty, "solo", KEY.solo);
  writeTexts(track, perDifficulty);
  return track;
}

// .chart drum notes: 0 kick, 1-5 pads (4 is green, or orange on five-lane
// drums, 5 green), 32 the 2x kick, 66-68 cymbal marks for 2-4, 34-38 accents
// and 40-44 ghosts of 1-5 (a kick has neither).
function drumsTrack(chart) {
  const track = new Track("PART DRUMS");
  const perDifficulty = {};
  const pads = new Map();
  let fiveLane = false;
  let dynamics = false;
  for (const difficulty of HARDEST_FIRST) {
    const events = chart.events(`${difficulty}Drums`);
    if (!events.length) continue;
    perDifficulty[difficulty] = readRanges(events, { 2: "starPower", 64: "fill", 65: "roll", 66: "doubleRoll" });
    const notes = new Map();
    for (const event of events) {
      if (event.type !== "N") continue;
      const [lane, length] = numbers(event.rest);
      if (!notes.has(event.tick)) notes.set(event.tick, { lanes: new Map(), doubleKick: 0, cymbals: new Set(), accents: new Set(), ghosts: new Set() });
      const at = notes.get(event.tick);
      if (lane <= 5) at.lanes.set(lane, length || 0);
      else if (lane === 32) at.doubleKick = Math.max(1, length || 0);
      else if (lane >= 66 && lane <= 68) at.cymbals.add(lane - 64);
      else if (lane >= 34 && lane <= 38) at.accents.add(lane - 33);
      else if (lane >= 40 && lane <= 44) at.ghosts.add(lane - 39);
    }
    const base = BASE[difficulty];
    for (const [tick, at] of notes) {
      for (const [lane, length] of at.lanes) {
        if (lane === 5) fiveLane = true;
        const velocity = at.accents.has(lane) ? VELOCITY.accent : at.ghosts.has(lane) ? VELOCITY.ghost : VELOCITY.normal;
        if (velocity !== VELOCITY.normal) dynamics = true;
        track.note(tick, length, base + lane, velocity);
        // Tom or cymbal: the hardest difficulty's says, for all.
        const padKey = `${tick}|${lane}`;
        if (KEY.toms[lane] && !pads.has(padKey)) pads.set(padKey, at.cymbals.has(lane));
      }
      if (at.doubleKick && difficulty === "Expert") track.note(tick, at.doubleKick, KEY.doubleKick);
    }
  }
  if (track.empty) return null;
  if (dynamics) track.text(0, "[ENABLE_CHART_DYNAMICS]");
  // A MIDI's pads 2-4 are cymbals unless marked toms (pro drums).
  if (!fiveLane) {
    for (const [padKey, cymbal] of pads) {
      if (cymbal) continue;
      const [tick, lane] = padKey.split("|").map(Number);
      track.note(tick, 1, KEY.toms[lane]);
    }
  }
  writeShared(track, perDifficulty, "starPower", KEY.starPower);
  writeShared(track, perDifficulty, "solo", KEY.solo);
  writeShared(track, perDifficulty, "fill", KEY.fill);
  // A roll lane is Expert's; one Hard shares plays on Hard too.
  const hardHas = (kind) => (tick) => perDifficulty.Hard?.ranges[kind].some(([start]) => start === tick);
  for (const kind of ["roll", "doubleRoll"]) {
    const onHard = hardHas(kind);
    for (const [tick, length] of perDifficulty.Expert?.ranges[kind] || []) {
      track.note(tick, length, KEY[kind], onHard(tick) ? VELOCITY.hardLane : VELOCITY.normal);
    }
  }
  writeTexts(track, perDifficulty);
  return track;
}

// A pitch in the singable range (an octave at a time).
function singable(pitch) {
  let key = Math.round(pitch);
  while (key < PITCH_MIN) key += 12;
  while (key > PITCH_MAX) key -= 12;
  return key;
}

// A vocals line as a track: each note with its syllable as a lyric (a note
// with no pitch is spoken: "#", drawn at the pitch before it), phrases,
// star power and percussion. `phrases` are the ones to write (the line's own
// unless given).
function vocalsLine(line, name, phrases = line.phrases || []) {
  const track = new Track(name);
  let lastPitch = 60;
  const phraseAt = (tick) => phrases.findIndex(([start, length]) => tick >= start && tick < start + length);
  let previousPhrase = -1;
  for (const [tick, length, pitch, rawLyric] of line.notes) {
    let lyric = String(rawLyric ?? "").trim();
    // A slide ("+") needs a note before it in its phrase to slide from: the
    // games drop one that opens a phrase, so that one is sung plain.
    const phrase = phraseAt(tick);
    if (lyric === "+" && phrase !== previousPhrase) lyric = "";
    previousPhrase = phrase;
    let key;
    if (pitch != null && pitch >= 0) {
      key = singable(pitch);
      lastPitch = key;
    } else {
      key = lastPitch;
      // Without a "#" the games read the note as sung, even with no word.
      if (!/[#^]$/.test(lyric)) lyric += "#";
    }
    track.note(tick, length, key);
    if (lyric) track.meta(tick, META.lyric, lyric);
  }
  for (const [tick, length] of phrases) track.note(tick, length, KEY.vocalPhrase);
  for (const [tick, length] of line.star || []) track.note(tick, length, KEY.starPower);
  for (const tick of line.percussion || []) track.note(tick, 1, KEY.percussion);
  return track;
}

// [tick, length] ranges of every line, overlapping ones merged.
function unionPhrases(lines) {
  const merged = [];
  for (const [tick, length] of lines.flatMap((line) => line.phrases || []).sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && tick < last[0] + last[1]) last[1] = Math.max(last[1], tick + length - last[0]);
    else merged.push([tick, length]);
  }
  return merged;
}

// PART VOCALS, and with harmonies HARM1-3. The games score every harmony part
// by HARM1's phrases and give HARM3 the static lyric phrases of HARM2, so HARM1
// holds the phrases of every line and HARM2 those of itself and HARM3.
function vocalsTracks(vocals) {
  const lines = vocals?.lines || [];
  const lead = lines.find((line) => line.id === "lead") || lines[0];
  if (!lead?.notes?.length) return [];
  const tracks = [vocalsLine(lead, "PART VOCALS")];
  const harmonies = ["harm2", "harm3"].map((id) => lines.find((line) => line.id === id))
    .filter((line) => line?.notes?.length && line !== lead);
  if (harmonies.length) {
    tracks.push(vocalsLine(lead, "HARM1", unionPhrases([lead, ...harmonies])));
    const lower = unionPhrases(harmonies);
    harmonies.forEach((line, index) => tracks.push(vocalsLine(line, `HARM${index + 2}`, lower)));
  }
  return tracks;
}

// The BEAT track, from the chart's tempo map: a note on every beat, the
// first of each measure on 12, the rest on 13, up to the chart's last event.
function beatTrack(chart, resolution, endTick) {
  const track = new Track("BEAT");
  const signatures = chart.events("SyncTrack").filter((event) => event.type === "TS").map((event) => {
    const [numerator, exponent] = numbers(event.rest);
    return { tick: event.tick, numerator: numerator > 0 ? numerator : 4, beat: (resolution * 4) / 2 ** (Number.isFinite(exponent) ? exponent : 2) };
  }).sort((a, b) => a.tick - b.tick);
  if (!signatures.length || signatures[0].tick > 0) signatures.unshift({ tick: 0, numerator: 4, beat: resolution });
  const length = Math.max(1, Math.round(resolution / 4));
  signatures.forEach((signature, index) => {
    const until = index + 1 < signatures.length ? signatures[index + 1].tick : endTick + 1;
    for (let beat = 0, tick = signature.tick; tick < until; beat += 1, tick = signature.tick + beat * signature.beat) {
      track.note(Math.round(tick), length, beat % signature.numerator === 0 ? 12 : 13);
    }
  });
  return track;
}

// ---------- tracks kept as they came ----------

// A track's events as written, each with its status byte (running status
// spelled out): [{ tick, bytes }], the end-of-track left out.
export function trackEvents(body) {
  const events = [];
  let pos = 0;
  let tick = 0;
  let status = 0;
  const vlqAt = () => {
    let value = 0;
    for (let i = 0; i < 4 && pos < body.length; i += 1) {
      const byte = body[pos++];
      value = (value << 7) | (byte & 0x7f);
      if (!(byte & 0x80)) break;
    }
    return value;
  };
  while (pos < body.length) {
    tick += vlqAt();
    if (pos >= body.length) break;
    const start = pos;
    const byte = body[pos];
    if (byte === 0xff) {
      pos += 2;
      const size = vlqAt();
      pos += size;
      if (body[start + 1] === META.end) break;
      events.push({ tick, bytes: body.subarray(start, pos) });
      continue;
    }
    if (byte === 0xf0 || byte === 0xf7) {
      pos += 1;
      const size = vlqAt();
      pos += size;
      events.push({ tick, bytes: body.subarray(start, pos) });
      continue;
    }
    if (byte & 0x80) {
      status = byte;
      pos += 1;
    }
    if (!status) break;
    const command = status & 0xf0;
    const size = command === 0xc0 || command === 0xd0 ? 1 : 2;
    events.push({ tick, bytes: Uint8Array.of(status, ...body.subarray(pos, pos + size)) });
    pos += size;
  }
  return events;
}

/**
 * A MIDI track's body (what follows its MTrk header) with every event's tick
 * moved by `at` (tick -> tick, in order), as written otherwise.
 *
 * @param {Uint8Array} body
 * @param {(tick: number) => number} at
 * @returns {Uint8Array}
 */
export function retimeMidiTrack(body, at) {
  const out = [];
  let last = 0;
  for (const event of trackEvents(body)) {
    // A track name at tick 0 stays at tick 0, or games can't find the track.
    const isName = event.tick === 0 && event.bytes[0] === 0xff && event.bytes[1] === META.trackName;
    const tick = isName ? last : Math.max(last, Math.max(0, Math.round(at(event.tick))));
    for (const byte of vlq(tick - last)) out.push(byte);
    for (const byte of event.bytes) out.push(byte);
    last = tick;
  }
  out.push(...vlq(0), 0xff, META.end, 0);
  return Uint8Array.from(out);
}

// A track's last tick.
export function midiTrackEnd(body) {
  const events = trackEvents(body);
  return events.length ? events[events.length - 1].tick : 0;
}

// Track bodies kept in JSON as base64.
export function bytesToBase64(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

// A notes.mid's vocals tracks: kept as they came only while the song has no
// vocals of its own to write.
export const VOCALS_TRACK = /^(?:PART VOCALS|(?:PART )?HARM[123])$/;

export function base64ToBytes(text) {
  const raw = atob(String(text || ""));
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

// The last tick any of the chart's sections reach.
function chartEnd(chart) {
  let end = 0;
  for (const name of chart.sections.keys()) {
    for (const event of chart.events(name)) {
      const length = event.type === "N" || event.type === "S" ? Number(event.rest.split(/\s+/)[1]) || 0 : 0;
      end = Math.max(end, event.tick + length);
    }
  }
  return end;
}

// Where the vocals' last note or phrase ends, in the chart's ticks.
function vocalsEnd(vocals) {
  let end = 0;
  for (const line of vocals?.lines || []) {
    for (const [tick, length] of [...(line.notes || []), ...(line.phrases || [])]) end = Math.max(end, tick + Math.max(0, length || 0));
  }
  return end;
}

/**
 * The exported chart as a notes.mid.
 *
 * @param {string} chartText the exported notes.chart text
 * @param {object} [options]
 * @param {object} [options.vocals] vocals in the chart's ticks (shared/vocalsExport.js exportedVocals)
 * @param {{ name: string, body: Uint8Array }[]} [options.tracks] tracks to add as they are (a
 *   song's notes.mid tracks the app doesn't open, already on this chart's ticks)
 * @param {boolean} [options.beat] write a BEAT track from the chart's tempo map
 * @returns {{ bytes: Uint8Array, ini: { delay: number, sustainCutoff: number } }} the file, and
 *   what the song.ini must say so the games read it as they read the .chart
 */
export function chartToMidi(chartText, { vocals = null, tracks: kept = [], beat = false } = {}) {
  const chart = readChart(chartText);
  const resolution = Math.min(0x7fff, Math.max(1, Math.round(Number(chart.song.get("resolution")) || 192)));
  const tracks = [tempoTrack(chart), eventsTrack(chart)];
  for (const [section, name] of FIVE_FRET_TRACKS) {
    const track = fiveFretTrack(chart, section, name, resolution);
    if (track) tracks.push(track);
  }
  for (const [section, name] of SIX_FRET_TRACKS) {
    const track = fiveFretTrack(chart, section, name, resolution, SIX_FRET);
    if (track) tracks.push(track);
  }
  const drums = drumsTrack(chart);
  if (drums) tracks.push(drums);
  for (const track of vocalsTracks(vocals)) tracks.push(track);
  for (const { body } of kept) tracks.push({ encode: () => body });
  if (beat) tracks.push(beatTrack(chart, resolution, Math.max(chartEnd(chart), vocalsEnd(vocals), ...kept.map(({ body }) => midiTrackEnd(body)))));
  const offset = Number(chart.song.get("offset")) || 0;
  return { bytes: fileBytes(tracks, resolution), ini: { delay: Math.round(offset * 1000), sustainCutoff: SUSTAIN_CUTOFF } };
}
