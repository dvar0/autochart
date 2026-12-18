// Rock Band 3-compliant MIDI compiler and validator. Turns an exported
// Autochart .chart (guitar/bass/drums/keys tracks, vocal line data and kept
// MIDI tracks) into a 480 PPQ zero-offset RB3 MIDI.
// Pure JavaScript, no Node APIs and no dependencies.

import {
  KEY,
  META,
  Track,
  VOCALS_TRACK,
  fileBytes,
  readChart,
  retimeMidiTrack,
  trackEvents,
} from "./chartMidi.js";
import { delayChart } from "./chartDelay.js";
import { chartTiming, msToTick, tickToMs } from "./partTracks.js";
import { exportedVocals, keptMidiTracks } from "./vocalsExport.js";
import { estimateRbTierFromDensity, rbRankToTier, tierToRbRank } from "./rbSong.js";
import { convertFiveLaneToProDrums, isFiveLaneDrumChart } from "./fiveLaneDrums.js";

export class RbExportError extends Error {
  constructor(message, code = "RB_EXPORT_ERROR", details = null) {
    super(message);
    this.name = "RbExportError";
    this.code = code;
    if (details) this.details = details;
  }
}

export const RB_NO_PARTS_MESSAGE = "Add at least one guitar, bass, drums, keys, or vocals part before exporting to Rock Band 3.";
export const RB_BAD_DURATION_MESSAGE = "This song is too short or too long to export for Rock Band 3.";
export const RB_MISSING_DIFFICULTIES_MESSAGE = "Rock Band 3 needs Easy, Medium, Hard, and Expert for each part. Generate the missing difficulties first.";
export const RB_MISSING_LIBVORBIS_MESSAGE = "FFmpeg needs libvorbis to build Rock Band 3 multichannel audio. Repair the Autochart installation.";

const DIFFICULTIES = ["easy", "medium", "hard", "expert"];
const HARDEST_FIRST = ["expert", "hard", "medium", "easy"];
const VELOCITY = 96;
const BASE = { easy: 60, medium: 72, hard: 84, expert: 96 };
const PART_ORDER = ["guitar", "bass", "drums", "keys"];
const FIVE_FRET_PARTS = {
  guitar: { trackName: "PART GUITAR", suffix: "Single", markers: true },
  bass: { trackName: "PART BASS", suffix: "DoubleBass", markers: true },
  keys: { trackName: "PART KEYS", suffix: "Keyboard", markers: false },
};
const DRUM_SECTION_SUFFIX = "Drums";
const RANK_KEYS = ["drum", "guitar", "bass", "vocals", "keys", "real_guitar", "real_bass", "real_keys", "band"];

function cap(difficulty) {
  return difficulty[0].toUpperCase() + difficulty.slice(1);
}

function sectionName(part, difficulty) {
  if (part === "drums") return `${cap(difficulty)}${DRUM_SECTION_SUFFIX}`;
  return `${cap(difficulty)}${FIVE_FRET_PARTS[part].suffix}`;
}

function eventText(rest) {
  let text = String(rest ?? "").trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) text = text.slice(1, -1);
  return text.trim();
}

function numbers(rest) {
  return String(rest ?? "").trim().split(/\s+/).filter(Boolean).map(Number);
}

function hasFiveFretNotes(events) {
  return events.some((event) => {
    if (event.type !== "N") return false;
    const [fret] = numbers(event.rest);
    return [0, 1, 2, 3, 4, 7].includes(fret);
  });
}

function hasDrumNotes(events) {
  return events.some((event) => {
    if (event.type !== "N") return false;
    const [lane] = numbers(event.rest);
    return Number.isInteger(lane) && (lane === 32 || (lane >= 0 && lane <= 5));
  });
}

function vocalsHasNotes(vocals) {
  return Boolean(vocals?.lines?.some((line) => Array.isArray(line.notes) && line.notes.length > 0));
}

/**
 * Present difficulties per part for a chart (plus vocals). Parts absent
 * entirely report present: false and an empty missing list; present parts
 * list the difficulty names they lack.
 */
export function rbPartDifficulties(chartText, { vocals = null } = {}) {
  const chart = readChart(chartText);
  const result = {};
  for (const part of PART_ORDER) {
    const filled = {};
    for (const difficulty of DIFFICULTIES) {
      const events = chart.events(sectionName(part, difficulty));
      filled[difficulty] = part === "drums" ? hasDrumNotes(events) : hasFiveFretNotes(events);
    }
    const present = DIFFICULTIES.some((difficulty) => filled[difficulty]);
    result[part] = {
      present,
      filled,
      missing: present ? DIFFICULTIES.filter((difficulty) => !filled[difficulty]) : [],
    };
  }
  const vocalPresent = vocalsHasNotes(vocals);
  result.vocals = {
    present: vocalPresent,
    filled: Object.fromEntries(DIFFICULTIES.map((difficulty) => [difficulty, vocalPresent])),
    missing: [],
  };
  return result;
}

/** Only the present parts that lack one or more of Easy/Medium/Hard/Expert. */
export function missingRbDifficulties(chartText, options = {}) {
  const info = rbPartDifficulties(chartText, options);
  const missing = {};
  for (const part of PART_ORDER) {
    if (info[part].present && info[part].missing.length) missing[part] = info[part].missing;
  }
  return missing;
}

function rescaleChartText(text, targetResolution = 480) {
  const source = String(text ?? "");
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  let resolution = 192;
  let section = "";
  for (const line of lines) {
    const header = line.trim().match(/^\[(.+)\]$/);
    if (header) {
      section = header[1];
      continue;
    }
    if (section === "Song") {
      const match = line.match(/^\s*Resolution\s*=\s*"?(\d+)"?\s*$/i);
      if (match && Number(match[1]) > 0) resolution = Number(match[1]);
    }
  }
  if (resolution === targetResolution) return source;
  const scale = targetResolution / resolution;
  const scaleLen = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return value;
    return Math.round(n * scale);
  };
  section = "";
  const out = lines.map((line) => {
    const header = line.trim().match(/^\[(.+)\]$/);
    if (header) {
      section = header[1];
      return line;
    }
    if (section === "Song") {
      const res = line.match(/^(\s*Resolution\s*=\s*"?)(\d+)("?\s*)$/i);
      if (res) return `${res[1]}${targetResolution}${res[3]}`;
      return line;
    }
    const event = line.match(/^(\s*)(\d+)(\s*=\s*)([A-Za-z]+)(.*)$/);
    if (!event) return line;
    const [, indent, tickText, eq, type, rest] = event;
    const tick = Math.round(Number(tickText) * scale);
    let value = rest;
    if (type === "N" || type === "S") {
      // N fret length / S kind length: the second number is a tick count.
      value = rest.replace(/^(\s*\d+\s+)(-?\d+)(.*)$/, (_, lead, length, tail) => `${lead}${scaleLen(length)}${tail}`);
    }
    return `${indent}${tick}${eq}${type}${value}`;
  });
  return out.join(eol);
}

function setChartOffsetZero(text) {
  const source = String(text ?? "");
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  let section = "";
  let found = false;
  const out = lines.map((line) => {
    const header = line.trim().match(/^\[(.+)\]$/);
    if (header) {
      section = header[1];
      return line;
    }
    if (section !== "Song") return line;
    const match = line.match(/^(\s*)Offset(\s*=\s*).*$/i);
    if (!match) return line;
    found = true;
    return `${match[1]}Offset${match[2]}0`;
  });
  if (!found) {
    const song = out.findIndex((line) => line.trim() === "[Song]");
    if (song >= 0) {
      let close = song + 1;
      while (close < out.length && out[close].trim() !== "}") close += 1;
      if (close < out.length) out.splice(close, 0, "  Offset = 0");
    }
  }
  return out.join(eol);
}

function clampChartTempos(text, warnings) {
  const source = String(text ?? "");
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  let section = "";
  let warned = false;
  const out = lines.map((line) => {
    const header = line.trim().match(/^\[(.+)\]$/);
    if (header) {
      section = header[1];
      return line;
    }
    if (section !== "SyncTrack") return line;
    const match = line.match(/^(\s*)(\d+)(\s*=\s*B\s+)(\S+)(.*)$/);
    if (!match) return line;
    const raw = Number(match[4]);
    if (!Number.isFinite(raw) || raw <= 0) return line;
    const bpm = raw / 1000;
    const clamped = Math.max(40, Math.min(300, bpm));
    if (Math.abs(clamped - bpm) > 1e-6) {
      if (!warned) {
        warnings.push(`Tempo was clamped to Rock Band 3's 40-300 BPM range.`);
        warned = true;
      }
      return `${match[1]}${match[2]}${match[3]}${Math.round(clamped * 1000)}${match[5]}`;
    }
    return line;
  });
  return out.join(eol);
}

function parseChartEventsForNotes(sectionEvents, part) {
  let first = null;
  let lastEnd = 0;
  for (const event of sectionEvents) {
    if (event.type !== "N") continue;
    const [value, length] = numbers(event.rest);
    let isNote = false;
    if (part === "drums") isNote = Number.isInteger(value) && (value === 32 || (value >= 0 && value <= 5));
    else isNote = [0, 1, 2, 3, 4, 7].includes(value);
    if (!isNote) continue;
    if (first === null || event.tick < first) first = event.tick;
    const end = event.tick + Math.max(1, Math.round(Number(length) || 0));
    if (end > lastEnd) lastEnd = end;
  }
  return { first, lastEnd };
}

function parseAllChartNotes(text) {
  const chart = readChart(text);
  const timing = chartTiming(text);
  let firstMs = Infinity;
  let lastEndTick = 0;
  let firstTick = null;
  for (const part of PART_ORDER) {
    for (const difficulty of DIFFICULTIES) {
      const events = chart.events(sectionName(part, difficulty));
      const info = parseChartEventsForNotes(events, part);
      if (info.first !== null) {
        const ms = tickToMs(timing, info.first);
        if (ms < firstMs) firstMs = ms;
        if (firstTick === null || info.first < firstTick) firstTick = info.first;
      }
      if (info.lastEnd > lastEndTick) lastEndTick = info.lastEnd;
    }
  }
  return { firstMs, firstTick, lastEndTick };
}

function noteEventsInBody(body) {
  const events = trackEvents(body);
  const notes = [];
  for (const event of events) {
    if (!event.bytes || event.bytes.length < 3) continue;
    const status = event.bytes[0] & 0xf0;
    if (status === 0x90 && event.bytes[2] > 0) notes.push(event.tick);
  }
  return notes;
}

function normalizeKeptTracks(kept) {
  if (!kept) return [];
  const list = Array.isArray(kept) ? kept : Array.isArray(kept.tracks) ? kept.tracks : [];
  return list
    .filter((track) => track && track.name)
    .map((track) => ({
      name: String(track.name),
      body: track.body instanceof Uint8Array ? track.body : track.data instanceof Uint8Array ? track.data : new Uint8Array(track.body || track.data || 0),
    }));
}

const KEPT_ALLOWED = /^(?:VENUE|PART REAL_GUITAR(?:_22)?|PART REAL_BASS(?:_22)?|PART REAL_KEYS_[XHME]|PART KEYS_ANIM_(?:RH|LH))$/i;
const KEPT_PRO = /^(?:PART REAL_GUITAR(?:_22)?|PART REAL_BASS(?:_22)?|PART REAL_KEYS_[XHME]|PART KEYS_ANIM_(?:RH|LH))$/i;

function minMappedTime(notes, timing, mapTick) {
  let min = Infinity;
  for (const tick of notes) {
    if (!Number.isFinite(tick)) continue;
    const mapped = mapTick(tick);
    const ms = tickToMs(timing, mapped);
    if (ms < min) min = ms;
  }
  return min;
}

function mergeRanges(ranges, minGap = 15) {
  const sorted = (ranges || [])
    .map((range) => Array.isArray(range) ? [Math.max(0, Math.round(Number(range[0]) || 0)), Math.max(0, Math.round(Number(range[1]) || 0))] : null)
    .filter((range) => range && range[1] > 0)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [start, length] of sorted) {
    const end = start + length;
    const last = out[out.length - 1];
    if (last && start - (last[0] + last[1]) < minGap) {
      const lastEnd = last[0] + last[1];
      if (end > lastEnd) last[1] = end - last[0];
    } else {
      out.push([start, length]);
    }
  }
  return out;
}

function mapRange(range, mapTick) {
  const start = mapTick(Number(range[0]) || 0);
  const length = Number(range[1]) || 0;
  if (length <= 0) return [start, 0];
  const end = mapTick((Number(range[0]) || 0) + length);
  return [start, Math.max(1, end - start)];
}

function retimeVocals(vocals, mapTick) {
  if (!vocals || !Array.isArray(vocals.lines)) return null;
  const lines = [];
  for (const line of vocals.lines) {
    const notes = [];
    for (const note of line.notes || []) {
      if (!Array.isArray(note)) continue;
      const tick = mapTick(Number(note[0]) || 0);
      const originalLength = Number(note[1]) || 0;
      let length = 1;
      if (originalLength > 0) {
        const end = mapTick((Number(note[0]) || 0) + originalLength);
        length = Math.max(1, end - tick);
      }
      notes.push([tick, length, note[2], note[3] ?? "", note[4] ?? ""]);
    }
    if (!notes.length) continue;
    const phrases = (line.phrases || []).map((range) => mapRange(range, mapTick)).filter((range) => range[1] > 0);
    const star = (line.star || []).map((range) => mapRange(range, mapTick)).filter((range) => range[1] > 0);
    const percussion = (line.percussion || []).map((tick) => mapTick(Number(tick) || 0));
    lines.push({ id: line.id, notes, phrases, star, percussion });
  }
  return lines.length ? { resolution: 480, lines } : null;
}

function naturalHoposAt480(chords, threshold) {
  let previous = null;
  return chords.map((chord) => {
    const frets = [...chord.frets.keys()].sort((a, b) => a - b);
    const isChord = frets.length > 1;
    const natural = !isChord && previous != null &&
      (previous.isChord || frets[0] !== previous.last) && chord.tick - previous.tick <= threshold;
    previous = { tick: chord.tick, isChord, last: frets[frets.length - 1] };
    return natural;
  });
}

function chordTypesAt480(chords, threshold) {
  const naturals = naturalHoposAt480(chords, threshold);
  return chords.map((chord, index) => chord.tap ? "tap" : naturals[index] !== chord.forced ? "hopo" : "strum");
}

function parseFiveFretChords(events) {
  const byTick = new Map();
  for (const event of events) {
    if (event.type !== "N") continue;
    const [fret, length] = numbers(event.rest);
    if (!Number.isFinite(fret)) continue;
    if (!byTick.has(event.tick)) byTick.set(event.tick, { tick: event.tick, frets: new Map(), forced: false, tap: false });
    const chord = byTick.get(event.tick);
    if ([0, 1, 2, 3, 4, 7].includes(fret)) chord.frets.set(fret, Math.max(chord.frets.get(fret) || 0, Math.max(0, Number(length) || 0)));
    else if (fret === 5) chord.forced = true;
    else if (fret === 6) chord.tap = true;
  }
  return [...byTick.values()].filter((chord) => chord.frets.size).sort((a, b) => a.tick - b.tick);
}

function parseSectionRanges(events) {
  const ranges = { star: [], solo: [], fill: [], roll: [], doubleRoll: [] };
  const texts = [];
  let soloStart = null;
  for (const event of events) {
    if (event.type === "S") {
      const [kind, length] = numbers(event.rest);
      const len = Math.max(0, Math.round(length || 0));
      if (len <= 0) continue;
      if (kind === 2) ranges.star.push([event.tick, len]);
      else if (kind === 64) ranges.fill.push([event.tick, len]);
      else if (kind === 65) ranges.roll.push([event.tick, len]);
      else if (kind === 66) ranges.doubleRoll.push([event.tick, len]);
    } else if (event.type === "E") {
      const text = eventText(event.rest);
      const lower = text.toLowerCase();
      if (lower === "solo") soloStart = event.tick;
      else if ((lower === "soloend" || lower === "solo_end") && soloStart != null) {
        ranges.solo.push([soloStart, Math.max(1, event.tick - soloStart + 1)]);
        soloStart = null;
      } else if (text) {
        texts.push({ tick: event.tick, text });
      }
    }
  }
  return { ranges, texts };
}

function sharedRanges(perDifficulty, kind) {
  for (const difficulty of HARDEST_FIRST) {
    const list = perDifficulty[difficulty]?.ranges?.[kind];
    if (list?.length) return list;
  }
  return [];
}

function collectSharedTexts(perDifficulty) {
  const seen = new Set();
  const out = [];
  for (const difficulty of HARDEST_FIRST) {
    for (const { tick, text } of perDifficulty[difficulty]?.texts || []) {
      const label = text.startsWith("[") ? text : `[${text}]`;
      if (/^\[enhanced_opens\]$/i.test(label)) continue;
      if (/^\[?(?:solo|soloend|solo_end)\]?$/i.test(text)) continue;
      const key = `${tick}|${label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ tick, text: label });
    }
  }
  return out;
}

function singable(pitch) {
  let key = Math.round(pitch);
  while (key < 36) key += 12;
  while (key > 84) key -= 12;
  return key;
}

function snapStarToPhrases(starRanges, phrases) {
  const phraseStarts = phrases.map(([start, length]) => [start, start + length]);
  const star = [];
  const seen = new Set();
  for (const range of starRanges || []) {
    const rawStart = Math.max(0, Number(range?.[0]) || 0);
    const rawLength = Math.max(0, Number(range?.[1]) || 0);
    const rawEnd = rawStart + rawLength;
    if (rawLength <= 0) continue;
    for (const [start, end] of phraseStarts) {
      if (rawStart < end && rawEnd > start) {
        const key = `${start}|${end}`;
        if (seen.has(key)) continue;
        seen.add(key);
        star.push([start, end - start]);
      }
    }
  }
  star.sort((a, b) => a[0] - b[0]);
  return star;
}

function sanitizeVocalLine(line) {
  const linesWarnings = [];
  const rawNotes = (line.notes || [])
    .filter((note) => Array.isArray(note) && Number.isFinite(Number(note[0])))
    .map((note) => ({
      tick: Math.max(0, Math.round(Number(note[0]))),
      length: Math.max(1, Math.round(Number(note[1]) || 0) || 1),
      pitch: note[2],
      lyric: String(note[3] ?? "").trim(),
      lipsyncText: String(note[4] ?? note[3] ?? "").trim(),
    }))
    .sort((a, b) => a.tick - b.tick);
  if (!rawNotes.length) return { line: null, warnings: linesWarnings };
  // Notes on a track never overlap the next one (after retiming).
  for (let i = 0; i + 1 < rawNotes.length; i += 1) {
    const nextTick = rawNotes[i + 1].tick;
    if (nextTick > rawNotes[i].tick) rawNotes[i].length = Math.min(rawNotes[i].length, nextTick - rawNotes[i].tick);
  }
  // Phrases: merge close/overlapping given ones, then cover any missing note.
  let phrases = mergeRanges((line.phrases || []).map((range) => range), 15);
  const covers = (tick, end, ranges) => ranges.some(([start, length]) => start <= tick && start + length >= end);
  let changed = true;
  while (changed) {
    changed = false;
    for (const note of rawNotes) {
      if (!covers(note.tick, note.tick + note.length, phrases)) {
        phrases.push([note.tick, note.length]);
        changed = true;
      }
    }
    if (changed) phrases = mergeRanges(phrases, 15);
  }
  // Keep touching/overlapping phrases separated by at least 15 ticks.
  phrases = mergeRanges(phrases, 15);
  const noteData = [];
  let lastPitch = 60;
  const phraseIndexAt = (tick) => phrases.findIndex(([start, length]) => tick >= start && tick < start + length);
  for (const raw of rawNotes) {
    let key;
    let lyric = raw.lyric;
    const pitched = raw.pitch != null && Number.isFinite(Number(raw.pitch)) && Number(raw.pitch) >= 0;
    if (pitched) {
      key = singable(Number(raw.pitch));
      lastPitch = key;
    } else {
      key = lastPitch;
    }
    const phraseIndex = phraseIndexAt(raw.tick);
    const firstInPhrase = phraseIndex >= 0 && !rawNotes.some((other) => other.tick < raw.tick && phraseIndexAt(other.tick) === phraseIndex);
    if (lyric === "+" && firstInPhrase) lyric = "";
    if (!lyric) {
      if (pitched) {
        lyric = "ooh";
        if (!linesWarnings.includes("Empty lyrics were filled with 'ooh'.")) linesWarnings.push("Empty lyrics were filled with 'ooh'.");
      } else {
        lyric = "#";
      }
    }
    if (!pitched && !/[#^]$/.test(lyric)) lyric += "#";
    noteData.push({ tick: raw.tick, length: raw.length, key, lyric, pitched, lipsyncText: raw.lipsyncText || lyric });
  }
  // Overdrive snaps to exact phrase boundaries; it drops when it covers none.
  const star = snapStarToPhrases(line.star, phrases);
  const percussion = (line.percussion || [])
    .map((rawTick) => Math.max(0, Math.round(Number(rawTick) || 0)))
    .sort((a, b) => a - b);
  return {
    line: { id: line.id, notes: noteData, phrases, star, percussion },
    warnings: linesWarnings,
  };
}

function makeVocalsTrack(name, line, phrases, { star = line.star, percussion = line.percussion } = {}) {
  const track = new Track(name);
  for (const note of line.notes) {
    track.note(note.tick, note.length, note.key, VELOCITY);
    if (note.lyric) track.meta(note.tick, META.lyric, note.lyric);
  }
  for (const [tick, length] of phrases) track.note(tick, length, KEY.vocalPhrase, VELOCITY);
  for (const [tick, length] of star) track.note(tick, length, KEY.starPower, VELOCITY);
  for (const tick of percussion) track.note(tick, 1, KEY.percussion, VELOCITY);
  return track;
}

function buildFiveFretPart(part, chart, timing, warnings) {
  const spec = FIVE_FRET_PARTS[part];
  const perDifficulty = {};
  let first = null;
  let lastEnd = 0;
  let expertNotes = 0;
  let expertFirst = null;
  let expertLast = 0;
  let hasSolo = false;
  let openWarned = false;
  let tapWarned = false;
  const track = new Track(spec.trackName);
  for (const difficulty of DIFFICULTIES) {
    const events = chart.events(sectionName(part, difficulty));
    const chords = parseFiveFretChords(events);
    if (!chords.length) continue;
    const ranges = parseSectionRanges(events);
    perDifficulty[difficulty] = ranges;
    const types = chordTypesAt480(chords, 162);
    const naturalRb = naturalHoposAt480(chords, 170);
    const base = BASE[difficulty];
    chords.forEach((chord, index) => {
      const nextTick = index + 1 < chords.length ? chords[index + 1].tick : null;
      for (const fret of chord.frets.keys()) {
        if (fret === 7 && !openWarned) {
          openWarned = true;
          warnings.push(`Open notes on ${spec.trackName} were changed to green.`);
        }
      }
      for (const [fret, rawLength] of chord.frets) {
        const outFret = fret === 7 ? 0 : fret;
        let length;
        if (rawLength <= 0) {
          length = nextTick != null ? Math.min(120, Math.max(1, nextTick - chord.tick - 1)) : 120;
        } else {
          length = Math.max(1, rawLength);
          if (nextTick != null && chord.tick + length >= nextTick) {
            length = Math.max(1, nextTick - chord.tick - 60);
          }
        }
        track.note(chord.tick, length, base + outFret, VELOCITY);
        if (first === null || chord.tick < first) first = chord.tick;
        const end = chord.tick + length;
        if (end > lastEnd) lastEnd = end;
        if (difficulty === "expert") {
          expertNotes += 1;
          if (expertFirst === null || chord.tick < expertFirst) expertFirst = chord.tick;
          if (end > expertLast) expertLast = end;
        }
      }
      if (spec.markers) {
        let marker = 0;
        if (chord.tap) {
          if (!tapWarned) {
            tapWarned = true;
            warnings.push(`Tap notes on ${spec.trackName} were changed to HOPO notes.`);
          }
          marker = 5;
        } else {
          const intended = types[index];
          const rbNatural = naturalRb[index];
          if (intended === "hopo" && !rbNatural) marker = 5;
          else if (intended === "strum" && rbNatural) marker = 6;
        }
        if (marker) track.note(chord.tick, 1, base + marker, VELOCITY);
      }
    });
  }
  if (first === null) return null;
  const star = sharedRanges(perDifficulty, "star");
  for (const [tick, length] of star) track.note(tick, Math.max(1, length), KEY.starPower, VELOCITY);
  const solos = sharedRanges(perDifficulty, "solo");
  for (const [tick, length] of solos) {
    track.note(tick, Math.max(1, length), KEY.solo, VELOCITY);
    hasSolo = true;
  }
  for (const text of collectSharedTexts(perDifficulty)) track.text(text.tick, text.text);
  return {
    track,
    parts: { present: true, difficulties: Object.keys(perDifficulty).sort((a, b) => DIFFICULTIES.indexOf(a) - DIFFICULTIES.indexOf(b)) },
    first,
    lastEnd,
    hasSolo,
    expertNotes,
    expertFirst: expertFirst ?? first,
    expertLast: expertLast || lastEnd,
    timing,
  };
}

function parseDrumEvents(events) {
  const byTick = new Map();
  for (const event of events) {
    if (event.type !== "N") continue;
    const [lane, length] = numbers(event.rest);
    if (!Number.isFinite(lane)) continue;
    if (!byTick.has(event.tick)) byTick.set(event.tick, { tick: event.tick, lanes: new Map(), doubleKick: 0, cymbals: new Set() });
    const at = byTick.get(event.tick);
    if (lane >= 0 && lane <= 5) {
      const outLane = lane === 5 ? 4 : lane;
      at.lanes.set(outLane, Math.max(at.lanes.get(outLane) || 0, Math.max(0, Number(length) || 0)));
    }
    else if (lane === 32) at.doubleKick = Math.max(1, Number(length) || 0);
    else if (lane >= 66 && lane <= 68) at.cymbals.add(lane - 64);
  }
  return [...byTick.values()].filter((at) => at.lanes.size || at.doubleKick).sort((a, b) => a.tick - b.tick);
}

function buildDrumsPart(chart, timing, warnings) {
  const perDifficulty = {};
  let first = null;
  let lastEnd = 0;
  let expertNotes = 0;
  let expertFirst = null;
  let expertLast = 0;
  let hasSolo = false;
  const track = new Track("PART DRUMS");
  const tomMarks = new Map(); // tick|lane -> { cymbal, length }
  const laneTicks = { 2: new Set(), 3: new Set(), 4: new Set() };
  const fills = [];
  let fillMap = new Map();
  const mixEvents = [];
  for (const difficulty of HARDEST_FIRST) {
    const events = chart.events(sectionName("drums", difficulty));
    const groups = parseDrumEvents(events);
    if (!groups.length) continue;
    const ranges = parseSectionRanges(events);
    perDifficulty[difficulty] = ranges;
    const base = BASE[difficulty];
    for (const at of groups) {
      if (difficulty === "expert" && at.doubleKick > 0) {
        const kickLength = Math.max(1, at.doubleKick);
        track.note(at.tick, kickLength, KEY.doubleKick, VELOCITY);
        if (first === null || at.tick < first) first = at.tick;
        const kickEnd = at.tick + kickLength;
        if (kickEnd > lastEnd) lastEnd = kickEnd;
        expertNotes += 1;
        if (expertFirst === null || at.tick < expertFirst) expertFirst = at.tick;
        if (kickEnd > expertLast) expertLast = kickEnd;
      } else if (at.doubleKick > 0 && difficulty !== "expert") {
        // Owner decision: 2x kick stays as note 95 on Expert only.
      }
      for (const [lane, rawLength] of at.lanes) {
        const outLane = lane;
        const length = Math.max(1, rawLength || 1);
        track.note(at.tick, length, base + outLane, VELOCITY);
        if (first === null || at.tick < first) first = at.tick;
        const end = at.tick + length;
        if (end > lastEnd) lastEnd = end;
        if (difficulty === "expert") {
          expertNotes += 1;
          if (expertFirst === null || at.tick < expertFirst) expertFirst = at.tick;
          if (end > expertLast) expertLast = end;
        }
        if (outLane >= 2 && outLane <= 4 && lane <= 4) {
          const key = `${at.tick}|${outLane}`;
          if (!tomMarks.has(key)) {
            tomMarks.set(key, { tick: at.tick, lane: outLane, cymbal: at.cymbals.has(outLane), length });
            laneTicks[outLane].add(at.tick);
          }
        }
      }
    }
    // Fills and rolls: emit one shared set from the hardest difficulty that has each.
    for (const [tick, length] of ranges.ranges.fill) {
      const key = `${tick}|${length}`;
      if (!fillMap.has(key)) {
        fillMap.set(key, true);
        fills.push([tick, length]);
      }
    }
    for (const { tick, text } of ranges.texts) {
      const raw = text.startsWith("[") ? text : `[${text}]`;
      if (/^\[mix\s+\d+\s+drums0d\]$/i.test(raw)) {
        mixEvents.push({ tick, text: raw.toLowerCase().replace(/^\[mix\s+/, "[mix ").replace(/\]$/, "]") });
      }
    }
  }
  if (first === null) return null;
  for (const event of chart.events("Events")) {
    if (event.type !== "E") continue;
    const raw = eventText(event.rest);
    if (/^\[?mix\s+\d+\s+drums0d\]?$/i.test(raw)) {
      const text = (raw.startsWith("[") ? raw : `[${raw}]`).replace(/\s+/g, " ").toLowerCase();
      mixEvents.push({ tick: event.tick, text });
    }
  }
  // Pro tom markers on pads 2-4 that aren't cymbals, spanning the gem/gap up to 120 ticks.
  for (const mark of tomMarks.values()) {
    if (mark.cymbal) continue;
    const ticks = [...laneTicks[mark.lane]].sort((a, b) => a - b);
    const index = ticks.indexOf(mark.tick);
    const nextTick = index >= 0 && index + 1 < ticks.length ? ticks[index + 1] : null;
    const gap = nextTick != null ? nextTick - mark.tick : mark.length || 120;
    const length = nextTick != null ? Math.min(120, Math.max(1, gap - 1)) : Math.min(120, Math.max(1, gap));
    track.note(mark.tick, length, KEY.toms[mark.lane], VELOCITY);
  }
  // Fills are a 5-lane set 120..124 at each S 64 fill.
  const mergedFills = mergeRanges(fills, 0);
  for (const [tick, length] of mergedFills) {
    for (let key = KEY.fill; key <= KEY.fill + 4; key += 1) track.note(tick, Math.max(1, length), key, VELOCITY);
  }
  const rolls = sharedRanges(perDifficulty, "roll");
  for (const [tick, length] of rolls) track.note(tick, Math.max(1, length), KEY.roll, VELOCITY);
  const doubleRolls = sharedRanges(perDifficulty, "doubleRoll");
  for (const [tick, length] of doubleRolls) track.note(tick, Math.max(1, length), KEY.doubleRoll, VELOCITY);
  const star = sharedRanges(perDifficulty, "star");
  for (const [tick, length] of star) track.note(tick, Math.max(1, length), KEY.starPower, VELOCITY);
  const solos = sharedRanges(perDifficulty, "solo");
  for (const [tick, length] of solos) {
    track.note(tick, Math.max(1, length), KEY.solo, VELOCITY);
    hasSolo = true;
  }
  // Required mix events near tick 0, and preserved disco-flip mix events.
  const mixSeen = new Set();
  for (let n = 0; n < 4; n += 1) {
    const tick = 240 + n * 60;
    const text = `[mix ${n} drums0]`;
    if (!mixSeen.has(`${tick}|${text}`)) {
      mixSeen.add(`${tick}|${text}`);
      track.text(tick, text);
    }
  }
  for (const event of mixEvents) {
    const key = `${event.tick}|${event.text}`;
    if (!mixSeen.has(key)) {
      mixSeen.add(key);
      track.text(event.tick, event.text);
    }
  }
  for (const text of collectSharedTexts(perDifficulty)) track.text(text.tick, text.text);
  return {
    track,
    parts: { present: true, difficulties: Object.keys(perDifficulty).sort((a, b) => DIFFICULTIES.indexOf(a) - DIFFICULTIES.indexOf(b)) },
    first,
    lastEnd,
    hasSolo,
    expertNotes,
    expertFirst: expertFirst ?? first,
    expertLast: expertLast || lastEnd,
    timing,
  };
}

function buildVocalsParts(vocals, timing, warnings, hasOtherParts) {
  if (!vocals || !Array.isArray(vocals.lines)) return null;
  const allWarnings = [];
  const lines = [];
  for (const rawLine of vocals.lines) {
    const sanitized = sanitizeVocalLine(rawLine);
    for (const warning of sanitized.warnings) if (!allWarnings.includes(warning)) allWarnings.push(warning);
    if (sanitized.line && sanitized.line.notes.length) lines.push(sanitized.line);
  }
  for (const warning of allWarnings) if (!warnings.includes(warning)) warnings.push(warning);
  const lead = lines.find((line) => line.id === "lead") || lines[0];
  if (!lead) {
    if (!hasOtherParts) throw new RbExportError(RB_NO_PARTS_MESSAGE, "RB_NO_PARTS");
    warnings.push("PART VOCALS was left out because it had no notes.");
    return null;
  }
  const harmonies = ["harm2", "harm3"].map((id) => lines.find((line) => line.id === id)).filter((line) => line && line !== lead && line.notes.length);
  const leadPhrases = lead.phrases;
  const allPhrases = mergeRanges([...lead.phrases, ...harmonies.flatMap((line) => line.phrases)], 15);
  const lowerPhrases = mergeRanges([...harmonies.flatMap((line) => line.phrases)], 15);
  const tracks = [makeVocalsTrack("PART VOCALS", lead, leadPhrases)];
  let vocalParts = 1;
  if (harmonies.length) {
    vocalParts = 1 + harmonies.length;
    tracks.push(makeVocalsTrack("HARM1", lead, allPhrases, {
      star: snapStarToPhrases(lead.star, allPhrases),
      percussion: lead.percussion,
    }));
    harmonies.forEach((line, index) => {
      const name = `HARM${index + 2}`;
      tracks.push(makeVocalsTrack(name, line, name === "HARM3" ? [] : lowerPhrases, { star: [], percussion: [] }));
    });
  }
  let first = null;
  let lastEnd = 0;
  let noteCount = 0;
  let percussion = false;
  const allLines = [lead, ...harmonies];
  for (const line of allLines) {
    for (const note of line.notes) {
      if (first === null || note.tick < first) first = note.tick;
      const end = note.tick + note.length;
      if (end > lastEnd) lastEnd = end;
    }
    if (line.percussion.length) percussion = true;
  }
  noteCount = lead.notes.length;
  return {
    tracks,
    vocalParts,
    first: first ?? 0,
    lastEnd,
    noteCount,
    expertFirst: first ?? 0,
    expertLast: lastEnd,
    percussion,
    lead,
    lines,
  };
}

function buildTempoTrack(chart, warnings) {
  const track = new Track("TEMPO");
  const sync = chart.events("SyncTrack");
  const tempos = [];
  const signatures = [];
  for (const event of sync) {
    if (event.type === "B") {
      const [value] = numbers(event.rest);
      if (!Number.isFinite(value) || value <= 0) continue;
      const bpm = Math.max(40, Math.min(300, value / 1000));
      if (Math.abs(bpm - value / 1000) > 1e-6 && !warnings.includes("Tempo was clamped to Rock Band 3's 40-300 BPM range.")) {
        warnings.push("Tempo was clamped to Rock Band 3's 40-300 BPM range.");
      }
      tempos.push({ tick: Math.max(0, Math.round(event.tick)), bpm });
    } else if (event.type === "TS") {
      const [numerator, exponent] = numbers(event.rest);
      if (!Number.isFinite(numerator) || numerator <= 0) continue;
      signatures.push({
        tick: Math.max(0, Math.round(event.tick)),
        numerator: Math.max(1, Math.round(numerator)),
        exponent: Number.isFinite(exponent) ? Math.max(0, Math.round(exponent)) : 2,
      });
    }
  }
  tempos.sort((a, b) => a.tick - b.tick);
  signatures.sort((a, b) => a.tick - b.tick);
  if (!tempos.length || tempos[0].tick > 0) tempos.unshift({ tick: 0, bpm: 120 });
  if (!signatures.length || signatures[0].tick > 0) signatures.unshift({ tick: 0, numerator: 4, exponent: 2 });
  for (const tempo of tempos) {
    const us = Math.max(1, Math.round(60000000 / tempo.bpm));
    track.meta(tempo.tick, META.tempo, [(us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff]);
  }
  for (const signature of signatures) {
    track.meta(signature.tick, META.timeSignature, [signature.numerator, signature.exponent, 24, 8]);
  }
  return { track, tempos, signatures };
}

function tsMap(chart) {
  const events = chart.events("SyncTrack").filter((event) => event.type === "TS");
  const list = events.map((event) => {
    const [numerator, exponent] = numbers(event.rest);
    return {
      tick: Math.max(0, Math.round(event.tick)),
      numerator: Number.isFinite(numerator) && numerator > 0 ? Math.round(numerator) : 4,
      exponent: Number.isFinite(exponent) ? Math.max(0, Math.round(exponent)) : 2,
    };
  }).sort((a, b) => a.tick - b.tick);
  if (!list.length || list[0].tick > 0) list.unshift({ tick: 0, numerator: 4, exponent: 2 });
  return list;
}

function beatTicksForSignature(signature) {
  return Math.max(1, Math.round(480 * 4 / 2 ** signature.exponent));
}

function tsAt(list, tick) {
  let active = list[0];
  for (const entry of list) {
    if (entry.tick > tick) break;
    active = entry;
  }
  return active;
}

function snapDownbeat(tick, tsList) {
  const value = Math.max(0, Math.round(tick));
  const signature = tsAt(tsList, value);
  const measure = beatTicksForSignature(signature) * signature.numerator;
  return Math.floor(value / measure) * measure;
}

function buildBeatTrack(chart, tempoData, endTick) {
  const track = new Track("BEAT");
  const signatures = tsMap(chart);
  const tempos = tempoData.tempos;
  const bpmAt = (tick) => {
    let active = tempos[0];
    for (const tempo of tempos) {
      if (tempo.tick > tick) break;
      active = tempo;
    }
    return active.bpm;
  };
  const maxTick = Math.max(0, Math.round(endTick));
  let tick = 0;
  let segment = 0;
  let beatIndex = 0;
  let guard = 0;
  while (guard < 1000000) {
    guard += 1;
    while (segment + 1 < signatures.length && signatures[segment + 1].tick <= tick) {
      segment += 1;
      beatIndex = 0;
    }
    const signature = signatures[segment];
    const beatTicks = beatTicksForSignature(signature);
    const bpm = bpmAt(tick);
    let step = beatTicks;
    let spacing = (60000 / bpm) * (step / 480);
    let bounds = 0;
    while (spacing < 200 && bounds < 12) {
      step *= 2;
      spacing *= 2;
      bounds += 1;
    }
    while (spacing > 1500 && step > 1 && bounds < 24) {
      step = Math.max(1, Math.round(step / 2));
      spacing = (60000 / bpm) * (step / 480);
      bounds += 1;
    }
    const downbeat = beatIndex % signature.numerator === 0;
    let nextSegment = segment;
    let next = tick + step;
    if (segment + 1 < signatures.length && next >= signatures[segment + 1].tick) {
      nextSegment = segment + 1;
      next = signatures[nextSegment].tick;
    }
    const length = tick >= maxTick ? 120 : Math.min(120, Math.max(1, next - tick - 1));
    track.note(tick, length, downbeat ? 12 : 13, VELOCITY);
    if (tick >= maxTick) break;
    beatIndex += Math.max(1, Math.round(step / beatTicks));
    if (next <= tick) break;
    if (nextSegment !== segment) {
      segment = nextSegment;
      beatIndex = 0;
    }
    tick = next;
  }
  return track;
}

const STOCK_PRACTICE_SECTION = /^(?:intro(?:_(?:heavy|[a-z]))?|gtr_intro|keyboard_intro|verse(?:_\d+[a-z]?)?|alt_verse(?:_[a-z])?|alt_chorus(?:_[a-z])?|prechorus(?:_\d+[a-z]?)?|chorus(?:_\d+[a-z]?)?|hook(?:_\d+[a-z]?|_[a-z])?|bridge(?:_\d+[a-z]?|_[a-z])?|interlude(?:_[a-z])?|breakdown|break|outro|fade_out(?:_[a-z])?|main_riff(?:_[a-z])?|bass_riff|build_up(?:_\d+[a-z]?)?|gtr_solo(?:_\d+[a-z]?|_[a-z])?|keyboard_solo(?:_\d+[a-z]?|_[a-z])?|perc_solo(?:_\d+[a-z]?|_[a-z])?|spoken_word|chant|ah|trippy_part(?:_[a-z])?)$/;

function practiceSectionToken(name) {
  let norm = String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (norm.startsWith("prc_")) norm = norm.slice(4);
  norm = norm
    .replace(/^guitar_solo/, "gtr_solo")
    .replace(/^gtr_solo/, "gtr_solo")
    .replace(/^(?:keyboard|keys|key)_solo/, "keyboard_solo")
    .replace(/^(?:percussion|perc)_solo/, "perc_solo")
    .replace(/^pre_chorus(?=_|$)/, "prechorus")
    .replace(/^prechorus_/, "prechorus_");
  return STOCK_PRACTICE_SECTION.test(norm) ? `[prc_${norm}]` : null;
}

function buildEventsTrack(chart, { firstNoteTick, lastNoteEndTick, audioEndTick, endTickOverride = null, tsList, warnings }) {
  const track = new Track("EVENTS");
  const allEvents = [];
  const seen = new Set();
  const pushEvent = (tick, text, order = 1) => {
    const safeTick = Math.max(0, Math.round(tick));
    const label = text.startsWith("[") ? text : `[${text}]`;
    const key = `${safeTick}|${label}`;
    if (seen.has(key)) return false;
    seen.add(key);
    allEvents.push({ tick: safeTick, text: label, order });
    return true;
  };
  let existingMusicStart = null;
  let existingMusicEnd = null;
  let existingEnd = null;
  let hasCrowd = false;
  const sections = [];
  const lastNoteTick = Math.max(0, Math.round(lastNoteEndTick || 0));
  const musicStartAuto = Math.max(0, Math.round((firstNoteTick ?? 0) - 1920));
  const chartEvents = chart.events("Events");
  for (const event of chartEvents) {
    if (event.type !== "E") continue;
    const raw = eventText(event.rest);
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (/^(?:lyric|phrase_start|phrase_end)\b/.test(lower)) continue;
    if (/^\[?enhanced_opens\]?$/i.test(lower)) continue;
    if (/^\[?mix\s+\d+\s+drums0d?\]?$/i.test(lower)) continue;
    if (/^\[?(?:solo|soloend|solo_end)\]?$/i.test(lower)) continue;
    let text = raw.startsWith("[") ? raw : `[${raw}]`;
    let inner = text.slice(1, -1).trim();
    const sectionMatch = /^section\s+(.+)$/i.exec(inner);
    if (sectionMatch) {
      const name = sectionMatch[1].trim();
      const token = practiceSectionToken(name);
      text = token || `[section ${name}]`;
      inner = text.slice(1, -1);
    } else if (/^prc_[a-z0-9_]+$/i.test(inner)) {
      text = `[${inner.toLowerCase()}]`;
      inner = text.slice(1, -1);
    }
    if (inner === "music_start") existingMusicStart = event.tick;
    else if (inner === "music_end") existingMusicEnd = event.tick;
    else if (inner === "end") existingEnd = event.tick;
    else if (inner.startsWith("crowd_")) hasCrowd = true;
    if (inner.startsWith("prc_") || inner.startsWith("section ")) sections.push({ tick: event.tick, text });
    pushEvent(event.tick, text);
  }
  if (!hasCrowd) pushEvent(0, "[crowd_normal]");
  const musicStart = existingMusicStart != null ? existingMusicStart : musicStartAuto;
  if (existingMusicStart == null) pushEvent(musicStart, "[music_start]");
  const musicEnd = existingMusicEnd != null ? existingMusicEnd : lastNoteTick + 480;
  if (existingMusicEnd == null) pushEvent(musicEnd, "[music_end]");
  if (!sections.length) {
    const span = Math.max(4 * 480, musicEnd - musicStart);
    const points = [
      ["prc_intro", 0],
      ["prc_verse", 0.25],
      ["prc_chorus", 0.5],
      ["prc_outro", 0.75],
    ];
    let previous = -1;
    for (const [name, fraction] of points) {
      const target = fraction === 0 ? musicStart : musicStart + Math.round(span * fraction);
      let snapped = fraction === 0 ? musicStart : snapDownbeat(target, tsList);
      if (snapped <= previous) snapped = previous + 480;
      if (snapped < 0) snapped = 0;
      previous = snapped;
      const text = `[${name}]`;
      sections.push({ tick: snapped, text });
      pushEvent(snapped, text);
    }
  } else {
    sections.sort((a, b) => a.tick - b.tick);
  }
  const rawEnd = Math.max(musicEnd + 1920, audioEndTick || 0);
  const snappedEnd = Math.ceil(Math.max(0, rawEnd) / 480) * 480;
  const generatedEnd = Math.max(snappedEnd, 480);
  let endTick = generatedEnd;
  if (existingEnd != null) {
    const existing = allEvents.find((event) => event.text === "[end]" && event.tick === existingEnd);
    if (existing && generatedEnd > existing.tick) existing.tick = generatedEnd;
    endTick = Math.max(existingEnd, generatedEnd);
  } else {
    pushEvent(generatedEnd, "[end]");
  }
  allEvents.sort((a, b) => a.tick - b.tick || a.order - b.order);
  for (const event of allEvents) track.text(event.tick, event.text);
  return { track, endTick, musicStart, musicEnd, sections };
}

function buildVenueTrack(chart, { parts, sections, endTick, tsList }) {
  const track = new Track("VENUE");
  const cameras = ["[coop_all_far]", "[coop_front_near]"];
  if (parts.guitar) cameras.push("[coop_g_near]");
  if (parts.bass) cameras.push("[coop_b_near]");
  if (parts.drums) cameras.push("[coop_d_near]");
  if (parts.vocals) cameras.push("[coop_v_near]");
  track.text(0, "[ProFilm_a.pp]");
  track.text(0, "[lighting (intro)]");
  track.text(0, "[coop_all_far]");
  const measure = 1920;
  let index = 1;
  for (let tick = measure * 4; tick <= endTick; tick += measure * 4) {
    track.text(tick, cameras[index % cameras.length]);
    index += 1;
  }
  const lights = ["[lighting (verse)]", "[lighting (chorus)]", "[lighting (silhouettes_spot)]"];
  let lightIndex = 0;
  for (const section of sections) {
    if (section.tick <= 0) continue;
    track.text(section.tick, lights[lightIndex % lights.length]);
    lightIndex += 1;
  }
  void chart;
  void tsList;
  return track;
}

function addAutoPartTexts(track, firstTick, endTick) {
  if (!track) return;
  track.text(0, "[idle]");
  track.text(Math.max(0, Math.round(firstTick || 0)), "[play]");
  track.text(Math.max(0, Math.round(endTick || 0)), "[idle_realtime]");
}

/**
 * Fills missing difficulties in a chart by copying the nearest difficulty
 * that part already has (prefer the next harder one, else the next easier).
 * Returns { chartText, filled: [{ part, difficulty, source }] }. Copies live
 * only in the returned text, never in a project or its takes.
 */
export function fillMissingDifficulties(chartText) {
  const sourceText = String(chartText ?? "");
  const eol = sourceText.includes("\r\n") ? "\r\n" : "\n";
  let lines = sourceText.split(/\r?\n/);
  const hadFinalEol = /\r?\n$/.test(sourceText);
  if (hadFinalEol) lines.pop();
  const info = rbPartDifficulties(sourceText);
  const findRange = (name) => {
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].trim() !== `[${name}]`) continue;
      let open = i + 1;
      while (open < lines.length && lines[open].trim() !== "{") open += 1;
      if (open >= lines.length) return null;
      let close = open + 1;
      while (close < lines.length && lines[close].trim() !== "}") close += 1;
      if (close >= lines.length) return null;
      return { header: i, open, close };
    }
    return null;
  };
  const filled = [];
  for (const part of PART_ORDER) {
    if (!info[part].present || !info[part].missing.length) continue;
    const available = DIFFICULTIES.filter((difficulty) => info[part].filled[difficulty]);
    for (const difficulty of info[part].missing) {
      const index = DIFFICULTIES.indexOf(difficulty);
      const source = DIFFICULTIES.slice(index + 1).find((item) => available.includes(item))
        || DIFFICULTIES.slice(0, index).reverse().find((item) => available.includes(item));
      if (!source) continue;
      const fromRange = findRange(sectionName(part, source));
      if (!fromRange) continue;
      const body = lines.slice(fromRange.open + 1, fromRange.close);
      const targetName = sectionName(part, difficulty);
      const targetRange = findRange(targetName);
      if (targetRange) {
        lines = [
          ...lines.slice(0, targetRange.open + 1),
          ...body,
          ...lines.slice(targetRange.close),
        ];
      } else {
        if (lines.length && lines[lines.length - 1].trim() !== "") lines.push("");
        lines.push(`[${targetName}]`, "{", ...body, "}");
      }
      filled.push({ part, difficulty, source });
    }
  }
  return {
    chartText: lines.join(eol) + (hadFinalEol ? eol : ""),
    filled,
  };
}

function computeRanksHint(partInfo, timing) {
  const ranks = { drum: 0, guitar: 0, bass: 0, vocals: 0, keys: 0, band: 0 };
  const tiers = [];
  const compute = (key, count, firstTick, lastTick) => {
    if (!count) return;
    const spanMs = Math.max(1000, tickToMs(timing, Math.max(lastTick, firstTick)) - tickToMs(timing, firstTick));
    const nps = count / (spanMs / 1000);
    const tier = estimateRbTierFromDensity(key, nps);
    ranks[key] = tierToRbRank(key, tier);
    tiers.push(tier);
  };
  if (partInfo.guitar) compute("guitar", partInfo.guitar.expertNotes, partInfo.guitar.expertFirst, partInfo.guitar.expertLast);
  if (partInfo.bass) compute("bass", partInfo.bass.expertNotes, partInfo.bass.expertFirst, partInfo.bass.expertLast);
  if (partInfo.drums) compute("drum", partInfo.drums.expertNotes, partInfo.drums.expertFirst, partInfo.drums.expertLast);
  if (partInfo.keys) compute("keys", partInfo.keys.expertNotes, partInfo.keys.expertFirst, partInfo.keys.expertLast);
  if (partInfo.vocals) compute("vocals", partInfo.vocals.noteCount, partInfo.vocals.expertFirst, partInfo.vocals.expertLast);
  if (tiers.length) ranks.band = tierToRbRank("band", Math.round(tiers.reduce((a, b) => a + b, 0) / tiers.length));
  return ranks;
}

/**
 * Compiles an exported chart into a Rock Band 3 MIDI.
 * options: { record, vocals, keptTracks, audioDurationSec, leadInMs, drumChannels, options }
 * Returns { midiBytes, parts, ranksHint, vocalParts, endMs, totalLeadInMs, soloParts, warnings }.
 */
export function buildRbMidi(chartText, options = {}) {
  const rawText = String(chartText ?? "");
  if (!rawText.trim()) throw new RbExportError(RB_NO_PARTS_MESSAGE, "RB_NO_PARTS");
  const record = options.record || null;
  const leadInMs = Math.max(0, Number(options.leadInMs) || 0);
  const hasDuration = options.audioDurationSec !== undefined && options.audioDurationSec !== null;
  const audioDurationSec = Number(options.audioDurationSec);
  if (hasDuration && (!Number.isFinite(audioDurationSec) || audioDurationSec <= 0 ||
      audioDurationSec * 1000 < 5000 || audioDurationSec * 1000 > 20 * 60 * 1000)) {
    throw new RbExportError(RB_BAD_DURATION_MESSAGE, "RB_BAD_DURATION");
  }
  let vocals = options.vocals;
  let keptTracks = options.keptTracks;
  if (vocals === undefined && record) vocals = exportedVocals(record, rawText, leadInMs, { keepLipsyncRomaji: true });
  if (keptTracks === undefined && record) keptTracks = keptMidiTracks(record, rawText, leadInMs, Boolean(vocals));
  const warnings = [];
  const originalTiming = chartTiming(rawText);
  const info = rbPartDifficulties(rawText, { vocals });
  const missing = {};
  for (const part of PART_ORDER) {
    if (info[part].present && info[part].missing.length) missing[part] = info[part].missing;
  }
  if (Object.keys(missing).length) {
    throw new RbExportError(RB_MISSING_DIFFICULTIES_MESSAGE, "RB_MISSING_DIFFICULTIES", { missing, parts: info });
  }
  const anyPartPresent = PART_ORDER.some((part) => info[part].present) || info.vocals.present;
  if (!anyPartPresent) throw new RbExportError(RB_NO_PARTS_MESSAGE, "RB_NO_PARTS");

  // 480 PPQ, clamp tempos, eliminate Offset, then pad to a 2450 ms minimum lead-in.
  const rescaledText = rescaleChartText(rawText, 480);
  let text = clampChartTempos(rescaledText, warnings);
  const tempoClamped = text !== rescaledText;
  let delayTicks = 0;
  const offsetMs = Number(originalTiming.offsetMs) || 0;
  const extraNegMs = offsetMs < 0 ? Math.round(-offsetMs) : 0;
  const leadShiftMs = Math.max(0, offsetMs);
  const chartMin = parseAllChartNotes(rawText);
  let firstNoteMs = Number.isFinite(chartMin.firstMs) ? chartMin.firstMs + leadShiftMs : Infinity;
  const prePadFromOriginal = (tick) => tickToMs(originalTiming, tick) + Math.max(0, originalTiming.offsetMs);
  if (vocals) {
    for (const line of vocals.lines || []) {
      for (const note of line.notes || []) {
        if (!Array.isArray(note) || !Number.isFinite(Number(note[0]))) continue;
        const ms = prePadFromOriginal(Number(note[0]));
        if (ms < firstNoteMs) firstNoteMs = ms;
      }
    }
  }
  const keptList = normalizeKeptTracks(keptTracks);
  const keptAllowed = keptList.filter((track) => KEPT_ALLOWED.test(track.name));
  for (const track of keptAllowed) {
    if (!KEPT_PRO.test(track.name)) continue;
    for (const tick of noteEventsInBody(track.body)) {
      const ms = prePadFromOriginal(tick);
      if (ms < firstNoteMs) firstNoteMs = ms;
    }
  }
  let padMs = 0;
  if (Number.isFinite(firstNoteMs) && firstNoteMs < 2450) {
    padMs = Math.ceil((2450 - firstNoteMs) / 500) * 500;
  }
  let totalDelayMs = Math.max(0, Math.round(offsetMs)) + padMs;
  let minDelayPadMs = 0;
  if (totalDelayMs > 0 && totalDelayMs < 500) {
    minDelayPadMs = 500 - totalDelayMs;
    totalDelayMs += minDelayPadMs;
  }
  const extraAudioLeadInMs = extraNegMs + padMs + minDelayPadMs;
  const totalLeadInMs = leadInMs + extraAudioLeadInMs;
  if (totalDelayMs > 0) {
    const delayed = delayChart(text, totalDelayMs);
    text = delayed.chartText;
    delayTicks = delayed.ticks;
    // delayChart's lead-in meter is 1/4; RB3 wants 4/4 at tick 0.
    text = text.split(/\r?\n/).map((line) => line.replace(/^(\s*)0(\s*=\s*TS\s+)1(?:\s+2)?\s*$/, "$10$24 2")).join(text.includes("\r\n") ? "\r\n" : "\n");
  }
  text = setChartOffsetZero(text);

  const finalText = text;
  const finalTiming = chartTiming(finalText);
  const mapOriginalTick = (tick) => {
    const ms = tickToMs(originalTiming, tick) + originalTiming.offsetMs + extraAudioLeadInMs;
    return Math.max(0, Math.round(msToTick(finalTiming, ms)));
  };
  // Clamping an out-of-range source tempo changes the time a chart tick plays
  // at; retime chart events from the unclamped source timing onto the clamped
  // MIDI timing so notes stay on the audio (vocals and kept tracks use
  // mapOriginalTick for the same reason).
  let retimedChartText = finalText;
  if (tempoClamped) {
    const sourceTiming = chartTiming(rescaledText);
    const mapSourceTick = (tick) => Math.max(0, Math.round(msToTick(finalTiming,
      tickToMs(sourceTiming, tick) + sourceTiming.offsetMs + extraAudioLeadInMs)));
    const eol = finalText.includes("\r\n") ? "\r\n" : "\n";
    let section = "";
    retimedChartText = finalText.split(/\r?\n/).map((line) => {
      const header = line.trim().match(/^\[(.+)\]$/);
      if (header) {
        section = header[1];
        return line;
      }
      if (section === "SyncTrack") return line;
      const event = line.match(/^(\s*)(\d+)(\s*=\s*)(\S+)(.*)$/);
      if (!event) return line;
      const [, indent, rawTick, eq, type, rawRest] = event;
      const sourceTick = Number(rawTick) - delayTicks;
      const tick = mapSourceTick(sourceTick);
      let rest = rawRest;
      if (type === "N" || type === "S") {
        const values = rawRest.trim().split(/\s+/).map(Number);
        if (values.length >= 2 && Number.isFinite(values[1]) && values[1] > 0) {
          const sourceLength = values[1];
          const length = Math.max(1, mapSourceTick(sourceTick + sourceLength) - tick);
          rest = ` ${values[0]} ${length}`;
        }
      }
      return `${indent}${tick}${eq}${type}${rest}`;
    }).join(eol);
  }
  // Five-lane drum sources are converted to 4-lane Pro for Rock Band 3.
  // A chart already converted by withPartTracks carries cymbal flags.
  const hasDrumFlags = /(?:^|\r?\n)\s*\d+\s*=\s*N\s+(?:66|67|68)\b/.test(retimedChartText);
  const fiveLaneDrums = !hasDrumFlags && isFiveLaneDrumChart(retimedChartText, {
    fiveLaneDrums: record?.meta?.fiveLaneDrums === true ? true : null,
  });
  const drumChartText = fiveLaneDrums ? convertFiveLaneToProDrums(retimedChartText, { fiveLaneDrums: true }) : retimedChartText;
  if (fiveLaneDrums) warnings.push("Converted 5-lane drums to 4-lane Pro Drums for Rock Band 3.");
  const finalChart = readChart(drumChartText);

  const retimedVocals = retimeVocals(vocals, mapOriginalTick);
  const partInfo = { guitar: null, bass: null, drums: null, keys: null, vocals: null };
  const partTracks = [];
  for (const part of ["guitar", "bass", "keys"]) {
    const built = buildFiveFretPart(part, finalChart, finalTiming, warnings);
    if (!built) continue;
    partInfo[part] = built;
    partTracks.push({ part, ...built });
  }
  const drums = buildDrumsPart(finalChart, finalTiming, warnings);
  if (drums) {
    partInfo.drums = drums;
    partTracks.push({ part: "drums", ...drums });
  }
  const vocalsBuilt = buildVocalsParts(retimedVocals, finalTiming, warnings, Boolean(partTracks.length));
  if (vocalsBuilt) partInfo.vocals = vocalsBuilt;
  if (!partTracks.length && !vocalsBuilt) throw new RbExportError(RB_NO_PARTS_MESSAGE, "RB_NO_PARTS");

  // Retimed kept MIDI tracks (Pro instruments and imported VENUE).
  const keptVenue = keptAllowed.find((track) => /^VENUE$/i.test(track.name)) || null;
  const keptParts = keptAllowed
    .filter((track) => !/^VENUE$/i.test(track.name))
    .map((track) => ({
      name: track.name,
      body: retimeMidiTrack(track.body, mapOriginalTick),
    }));
  const keptPro = { real_guitar: false, real_bass: false, real_keys: false };
  for (const track of keptParts) {
    if (!noteEventsInBody(track.body).length) continue;
    const name = track.name.trim().toUpperCase();
    if (/^PART REAL_GUITAR(?:_22)?$/.test(name)) keptPro.real_guitar = true;
    else if (/^PART REAL_BASS(?:_22)?$/.test(name)) keptPro.real_bass = true;
    else if (/^PART REAL_KEYS_[XHME]$/.test(name)) keptPro.real_keys = true;
  }

  let firstNoteTick = null;
  let lastNoteEndTick = 0;
  for (const built of partTracks) {
    if (built.first !== null && (firstNoteTick === null || built.first < firstNoteTick)) firstNoteTick = built.first;
    if (built.lastEnd > lastNoteEndTick) lastNoteEndTick = built.lastEnd;
  }
  if (vocalsBuilt) {
    if (firstNoteTick === null || vocalsBuilt.first < firstNoteTick) firstNoteTick = vocalsBuilt.first;
    if (vocalsBuilt.lastEnd > lastNoteEndTick) lastNoteEndTick = vocalsBuilt.lastEnd;
  }
  for (const track of keptParts) {
    for (const tick of noteEventsInBody(track.body)) {
      if (firstNoteTick === null || tick < firstNoteTick) firstNoteTick = tick;
      if (tick > lastNoteEndTick) lastNoteEndTick = tick;
    }
  }
  if (firstNoteTick === null) firstNoteTick = 0;

  const tempoData = buildTempoTrack(finalChart, warnings);
  const signatures = tsMap(finalChart);
  const audioMs = hasDuration ? totalLeadInMs + audioDurationSec * 1000 : totalLeadInMs;
  const audioEndTick = Math.round(msToTick(finalTiming, audioMs));
  const eventsBuilt = buildEventsTrack(finalChart, {
    firstNoteTick,
    lastNoteEndTick,
    audioEndTick,
    tsList: signatures,
    warnings,
  });
  const endTick = eventsBuilt.endTick;
  for (const built of partTracks) addAutoPartTexts(built.track, built.first ?? 0, endTick);
  if (vocalsBuilt) for (const track of vocalsBuilt.tracks) addAutoPartTexts(track, vocalsBuilt.first ?? 0, endTick);

  const parts = {
    guitar: partInfo.guitar ? partInfo.guitar.parts : { present: false, difficulties: [] },
    bass: partInfo.bass ? partInfo.bass.parts : { present: false, difficulties: [] },
    drums: partInfo.drums ? partInfo.drums.parts : { present: false, difficulties: [] },
    keys: partInfo.keys ? partInfo.keys.parts : { present: false, difficulties: [] },
    vocals: { present: Boolean(vocalsBuilt), parts: vocalsBuilt?.vocalParts || 0 },
  };
  const venueTrack = keptVenue
    ? { name: "VENUE", body: retimeMidiTrack(keptVenue.body, mapOriginalTick), encode() { return this.body; } }
    : buildVenueTrack(finalChart, {
        parts: {
          guitar: Boolean(partInfo.guitar),
          bass: Boolean(partInfo.bass),
          drums: Boolean(partInfo.drums),
          keys: Boolean(partInfo.keys),
          vocals: Boolean(vocalsBuilt),
        },
        sections: eventsBuilt.sections,
        endTick,
        tsList: signatures,
      });
  const beatTrack = buildBeatTrack(finalChart, tempoData, endTick);

  const tracks = [tempoData.track, eventsBuilt.track];
  for (const part of ["guitar", "bass", "keys", "drums"]) {
    const built = partTracks.find((item) => item.part === part);
    if (built) tracks.push(built.track);
  }
  if (vocalsBuilt) tracks.push(...vocalsBuilt.tracks);
  for (const kept of keptParts) tracks.push({ encode() { return kept.body; } });
  tracks.push(venueTrack, beatTrack);

  const midiBytes = fileBytes(tracks, 480);
  const soloParts = [];
  if (partInfo.guitar?.hasSolo) soloParts.push("guitar");
  if (partInfo.bass?.hasSolo) soloParts.push("bass");
  if (partInfo.drums?.hasSolo) soloParts.push("drum");
  if (partInfo.keys?.hasSolo) soloParts.push("keys");
  if (vocalsBuilt?.percussion) soloParts.push("vocal_percussion");
  const ranksHint = computeRanksHint(partInfo, finalTiming);
  const endMs = Math.round(tickToMs(finalTiming, endTick));
  const lipsyncLines = { lead: [], harm2: [], harm3: [] };
  for (const line of vocalsBuilt?.lines || []) {
    const key = line.id === "lead" ? "lead" : line.id === "harm2" ? "harm2" : line.id === "harm3" ? "harm3" : "";
    if (!key) continue;
    lipsyncLines[key] = line.notes.map((note) => ({
      startMs: Math.round(tickToMs(finalTiming, note.tick)),
      endMs: Math.round(tickToMs(finalTiming, note.tick + note.length)),
      lyric: note.lyric,
      lipsyncText: note.lipsyncText || note.lyric,
    }));
  }
  return {
    midiBytes,
    parts,
    ranksHint,
    keptPro,
    vocalParts: vocalsBuilt?.vocalParts || 0,
    lipsyncLines,
    endMs,
    totalLeadInMs,
    soloParts,
    warnings,
  };
}
