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
  midiTrackEnd,
  readChart,
  retimeMidiTrack,
  trackEvents,
  vlq,
} from "./chartMidi.js";
import { delayChart } from "./chartDelay.js";
import { chartTiming, msToTick, tickToMs } from "./partTracks.js";
import { exportedVocals, keptMidiTracks } from "./vocalsExport.js";
import { estimateRbTierFromDensity, rbRankToTier, tierToRbRank } from "./rbSong.js";
import { convertFiveLaneToProDrums, isFiveLaneDrumChart } from "./fiveLaneDrums.js";
import { isJapaneseText } from "./jaLyrics.js";
import { generateRbVenue } from "./rbVenue.js";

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

// Rock Band 3 reads MIDI text as Latin-1. Write every string as Latin-1
// bytes after common typographic punctuation is folded and rich-text tags
// are removed; anything else outside Latin-1 becomes "?".
const RB_TEXT_FOLD = [
  [/[\u2018\u2019]/g, "'"],
  [/[\u201c\u201d]/g, '"'],
  [/[\u2013\u2014]/g, "-"],
  [/\u2026/g, "..."],
];

export function rbLatin1Text(value) {
  let text = String(value ?? "").replace(/<[^>]*>/g, "");
  for (const [pattern, replacement] of RB_TEXT_FOLD) text = text.replace(pattern, replacement);
  const bytes = [];
  for (const ch of text) {
    const code = ch.codePointAt(0);
    bytes.push(code <= 0xff ? code : 0x3f);
  }
  return bytes;
}

const rbUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

function rbLatin1MetaBytes(bytes) {
  if (!bytes || bytes.length < 3 || bytes[0] !== 0xff) return bytes;
  if (bytes[1] !== META.text && bytes[1] !== META.trackName && bytes[1] !== META.lyric) return bytes;
  let pos = 2;
  let length = 0;
  for (let i = 0; i < 4 && pos < bytes.length; i += 1) {
    const byte = bytes[pos++];
    length = (length << 7) | (byte & 0x7f);
    if (!(byte & 0x80)) break;
  }
  if (pos + length > bytes.length) return bytes;
  const payload = bytes.subarray(pos, pos + length);
  if (!payload.some((byte) => byte >= 0x80)) return bytes;
  let text;
  try {
    text = rbUtf8Decoder.decode(payload);
  } catch {
    return bytes;
  }
  const converted = rbLatin1Text(text);
  return Uint8Array.of(0xff, bytes[1], ...vlq(converted.length), ...converted);
}

// Tracks kept from a notes.mid can carry UTF-8 text (newer charts) or
// Latin-1 (Rock Band files); convert only valid UTF-8 with non-ASCII bytes.
function transcodeKeptTrackText(body) {
  const events = trackEvents(body);
  let changed = false;
  const rewritten = [];
  let last = 0;
  for (const event of events) {
    const bytes = rbLatin1MetaBytes(event.bytes);
    if (bytes !== event.bytes) changed = true;
    rewritten.push(...vlq(event.tick - last), ...bytes);
    last = event.tick;
  }
  if (!changed) return body;
  rewritten.push(...vlq(0), 0xff, META.end, 0);
  return Uint8Array.from(rewritten);
}

class RbTrack extends Track {
  meta(tick, type, value, order = 1) {
    if (typeof value === "string") return super.meta(tick, type, rbLatin1Text(value), order);
    return super.meta(tick, type, value, order);
  }
}


const DIFFICULTIES = ["easy", "medium", "hard", "expert"];
const HARDEST_FIRST = ["expert", "hard", "medium", "easy"];
const VELOCITY = 96;
// Mood events and [music_start] go no earlier than two quarter notes in.
const TWO_BEATS_TICKS = 960;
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

function syncTrackParts(text) {
  const chart = readChart(text);
  const tempos = [];
  const signatures = [];
  for (const event of chart.events("SyncTrack")) {
    if (event.type === "B") {
      const value = Number(numbers(event.rest)[0]);
      if (Number.isFinite(value) && value > 0) tempos.push({ tick: Math.max(0, Math.round(event.tick)), value });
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
  if (!tempos.length || tempos[0].tick > 0) tempos.unshift({ tick: 0, value: 120000 });
  if (!signatures.length || signatures[0].tick > 0) signatures.unshift({ tick: 0, numerator: 4, exponent: 2 });
  return { tempos, signatures };
}

function replaceSyncTrack(text, tempos, signatures) {
  const source = String(text ?? "");
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const body = [];
  const events = [
    ...tempos.map((tempo) => ({ tick: tempo.tick, type: "B", value: `${tempo.value}`, order: 0 })),
    ...signatures.map((signature) => ({ tick: signature.tick, type: "TS", value: `${signature.numerator} ${signature.exponent}`, order: 1 })),
  ].sort((a, b) => a.tick - b.tick || a.order - b.order);
  for (const event of events) body.push(`  ${event.tick} = ${event.type} ${event.value}`);
  const start = lines.findIndex((line) => line.trim() === "[SyncTrack]");
  if (start >= 0) {
    let open = start + 1;
    while (open < lines.length && lines[open].trim() !== "{") open += 1;
    let close = open + 1;
    while (close < lines.length && lines[close].trim() !== "}") close += 1;
    if (open < lines.length && close < lines.length) {
      lines.splice(open + 1, close - open - 1, ...body);
      return lines.join(eol);
    }
  }
  const song = lines.findIndex((line) => line.trim() === "[Song]");
  let after = song >= 0 ? song + 1 : lines.length;
  if (song >= 0) {
    while (after < lines.length && lines[after].trim() !== "}") after += 1;
    if (after < lines.length) after += 1;
  }
  lines.splice(after, 0, "[SyncTrack]", "{", ...body, "}");
  return lines.join(eol);
}

function fitTempoMeasures(text, warnings, minEndTick = 0) {
  const source = String(text ?? "");
  const { tempos, signatures } = syncTrackParts(source);
  const chart = readChart(source);
  let maxTick = 0;
  for (const name of chart.sections.keys()) {
    for (const event of chart.events(name)) {
      const length = event.type === "N" || event.type === "S" ? Math.max(0, Number(numbers(event.rest)[1]) || 0) : 0;
      maxTick = Math.max(maxTick, event.tick + length);
    }
  }
  maxTick = Math.max(maxTick, tempos[tempos.length - 1].tick + 1, signatures[signatures.length - 1].tick + 1, Math.max(0, Math.round(minEndTick)));

  const sigAt = (tick) => {
    let active = signatures[0];
    for (const signature of signatures) {
      if (signature.tick > tick) break;
      active = signature;
    }
    return active;
  };
  const activeTempoAt = (tick) => {
    let active = tempos[0];
    for (const tempo of tempos) {
      if (tempo.tick > tick) break;
      active = tempo;
    }
    return active;
  };

  const outTempos = [];
  const outSignatures = [];
  let oldTick = 0;
  let newTick = 0;
  let adjusted = false;
  let guard = 0;
  while (oldTick <= maxTick && guard < 100000) {
    guard += 1;
    const signature = sigAt(oldTick);
    const beatTicks = Math.max(1, Math.round(480 * 4 / 2 ** signature.exponent));
    let measureLength = beatTicks * signature.numerator;
    if (measureLength <= 0) measureLength = 1920;
    const nextSignature = signatures.find((item) => item.tick > oldTick);
    if (nextSignature && nextSignature.tick < oldTick + measureLength) measureLength = nextSignature.tick - oldTick;
    if (measureLength <= 0) break;
    const measureEnd = oldTick + measureLength;
    const inside = tempos.filter((tempo) => tempo.tick >= oldTick && tempo.tick < measureEnd);
    const active = activeTempoAt(oldTick);
    const bpms = [active.value / 1000, ...inside.map((tempo) => tempo.value / 1000)].filter((value) => value > 0);
    const minBpm = Math.min(...bpms);
    const maxBpm = Math.max(...bpms);
    let k = null;
    if (minBpm >= 40 && maxBpm <= 300) k = 0;
    else {
      for (let candidate = 1; candidate <= 20; candidate += 1) {
        const factor = 2 ** candidate;
        if (minBpm * factor >= 40 && maxBpm * factor <= 300) { k = candidate; break; }
        if (minBpm / factor >= 40 && maxBpm / factor <= 300) { k = -candidate; break; }
      }
    }
    const fallback = k === null;
    if (fallback) k = 0;
    const scale = 2 ** k;
    if (scale !== 1 || fallback) adjusted = true;
    const scaledValue = (value) => {
      let bpm = (value / 1000) * scale;
      if (fallback) bpm = Math.max(40, Math.min(300, bpm));
      return Math.round(bpm * 1000);
    };
    const measureTempos = inside.some((tempo) => tempo.tick === oldTick)
      ? inside.map((tempo) => ({ tick: tempo.tick, value: scaledValue(tempo.value) }))
      : [{ tick: oldTick, value: scaledValue(active.value) }, ...inside.map((tempo) => ({ tick: tempo.tick, value: scaledValue(tempo.value) }))];
    for (const tempo of measureTempos) {
      outTempos.push({ tick: Math.round(newTick + (tempo.tick - oldTick) * scale), value: tempo.value });
    }
    let numerator = signature.numerator;
    let exponent = signature.exponent;
    if (!fallback && k > 0) numerator *= 2 ** k;
    else if (!fallback && k < 0) exponent += -k;
    outSignatures.push({ tick: Math.round(newTick), numerator, exponent });
    newTick += measureLength * scale;
    oldTick = measureEnd;
  }
  if (adjusted && !warnings.includes("Tempo was adjusted to fit Rock Band 3's 40-300 BPM range.")) {
    warnings.push("Tempo was adjusted to fit Rock Band 3's 40-300 BPM range.");
  }
  const dedupe = (list, key) => {
    const map = new Map();
    for (const item of list) map.set(key(item), item);
    return [...map.values()].sort((a, b) => a.tick - b.tick);
  };
  // Tempo changes at the same tick: the later measure's start wins.
  const compact = (list, sameValue) => {
    const kept = [];
    for (const item of list) {
      const previous = kept[kept.length - 1];
      if (!previous || !sameValue(previous, item)) kept.push(item);
    }
    return kept;
  };
  const finalTempos = compact(dedupe(outTempos, (item) => item.tick), (a, b) => a.value === b.value);
  const finalSignatures = compact(dedupe(outSignatures, (item) => item.tick), (a, b) => a.numerator === b.numerator && a.exponent === b.exponent);
  return replaceSyncTrack(source, finalTempos, finalSignatures);
}

function remapChartSections(rescaledText, finalText, mapTick) {
  const source = String(rescaledText ?? "");
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const finalLines = String(finalText ?? "").split(/\r?\n/);
  const syncStart = finalLines.findIndex((line) => line.trim() === "[SyncTrack]");
  const syncBlock = [];
  if (syncStart >= 0) {
    let close = syncStart + 1;
    while (close < finalLines.length && finalLines[close].trim() !== "}") close += 1;
    if (close < finalLines.length) syncBlock.push(...finalLines.slice(syncStart, close + 1));
  }
  const lines = source.split(/\r?\n/);
  const out = [];
  let section = "";
  let sawSync = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const header = line.trim().match(/^\[(.+)\]$/);
    if (header) {
      section = header[1].trim();
      if (section === "SyncTrack") {
        sawSync = true;
        if (syncBlock.length) {
          out.push(...syncBlock);
          let j = i + 1;
          while (j < lines.length && lines[j].trim() !== "{") j += 1;
          while (j < lines.length && lines[j].trim() !== "}") j += 1;
          i = j;
          continue;
        }
      }
      out.push(line);
      continue;
    }
    if (section === "SyncTrack") {
      out.push(line);
      continue;
    }
    if (section === "Song") {
      out.push(line);
      continue;
    }
    const event = line.match(/^(\s*)(\d+)(\s*=\s*)(\S+)(.*)$/);
    if (!event) {
      out.push(line);
      continue;
    }
    const [, indent, rawTick, eq, type, rawRest] = event;
    const tick = Number(rawTick);
    const mapped = mapTick(tick);
    let rest = rawRest;
    if (type === "N" || type === "S") {
      const values = rawRest.trim().split(/\s+/).map(Number);
      if (values.length >= 2 && Number.isFinite(values[1]) && values[1] > 0) {
        const length = Math.max(1, mapTick(tick + values[1]) - mapped);
        rest = ` ${values[0]} ${length}`;
      }
    }
    out.push(`${indent}${mapped}${eq}${type}${rest}`);
  }
  if (!sawSync && syncBlock.length) {
    const song = out.findIndex((line) => line.trim() === "[Song]");
    let at = song >= 0 ? song + 1 : out.length;
    if (song >= 0) {
      while (at < out.length && out[at].trim() !== "}") at += 1;
      if (at < out.length) at += 1;
    }
    out.splice(at, 0, ...syncBlock);
  }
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

function sourceDrumAnimation(body) {
  const events = trackEvents(body);
  const active = new Map();
  const out = [];
  for (const event of events) {
    if (!event.bytes || event.bytes.length < 3) continue;
    const status = event.bytes[0] & 0xf0;
    const key = event.bytes[1];
    if (key < 24 || key > 51 || key === 32) continue;
    if (status === 0x90 && event.bytes[2] > 0) {
      if (!active.has(key)) active.set(key, event.tick);
    } else if (status === 0x80 || (status === 0x90 && event.bytes[2] === 0)) {
      if (!active.has(key)) continue;
      const start = active.get(key);
      active.delete(key);
      out.push([start, key, Math.max(1, event.tick - start)]);
    }
  }
  for (const [key, start] of active) out.push([start, key, 60]);
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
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
  const stripTags = (text) => String(text ?? "").replace(/<[^>]*>/g, "").trim();
  const rawNotes = (line.notes || [])
    .filter((note) => Array.isArray(note) && Number.isFinite(Number(note[0])))
    .map((note) => ({
      tick: Math.max(0, Math.round(Number(note[0]))),
      length: Math.max(1, Math.round(Number(note[1]) || 0) || 1),
      pitch: note[2],
      lyric: stripTags(note[3] ?? ""),
      lipsyncText: stripTags(note[4] ?? note[3] ?? ""),
    }))
    .sort((a, b) => a.tick - b.tick);
  if (!rawNotes.length) return { line: null, warnings: linesWarnings };
  // Notes on a track never overlap the next one (after retiming).
  for (let i = 0; i + 1 < rawNotes.length; i += 1) {
    const nextTick = rawNotes[i + 1].tick;
    if (nextTick > rawNotes[i].tick) rawNotes[i].length = Math.min(rawNotes[i].length, nextTick - rawNotes[i].tick);
  }
  let phrases = mergeRanges((line.phrases || []).map((range) => range), 15);
  const covered = (note) => phrases.some(([start, length]) => start <= note.tick && start + length >= note.tick + note.length);
  const attachNote = (note) => {
    if (covered(note)) return;
    let best = -1;
    let bestDistance = Infinity;
    for (let i = 0; i < phrases.length; i += 1) {
      const [start, length] = phrases[i];
      const end = start + length;
      const noteEnd = note.tick + note.length;
      const distance = noteEnd <= start ? start - noteEnd : note.tick >= end ? note.tick - end : 0;
      if (distance < bestDistance) { bestDistance = distance; best = i; }
    }
    if (best >= 0 && bestDistance <= 480) {
      const [start, length] = phrases[best];
      const nextStart = Math.min(start, note.tick);
      const nextEnd = Math.max(start + length, note.tick + note.length);
      phrases[best] = [nextStart, nextEnd - nextStart];
    } else {
      phrases.push([note.tick, note.length]);
    }
  };
  for (const note of rawNotes) attachNote(note);
  phrases = mergeRanges(phrases, 15);
  // Merge a phrase shorter than one beat into its closer neighbour when the
  // gap is under one beat.
  let merging = true;
  while (merging) {
    merging = false;
    phrases = mergeRanges(phrases, 15);
    for (let i = 0; i < phrases.length; i += 1) {
      const [start, length] = phrases[i];
      if (length >= 480) continue;
      const end = start + length;
      const previous = phrases[i - 1];
      const next = phrases[i + 1];
      const previousGap = previous ? start - (previous[0] + previous[1]) : Infinity;
      const nextGap = next ? next[0] - end : Infinity;
      const candidates = [];
      if (previous && previousGap < 480) candidates.push({ index: i - 1, gap: previousGap, range: previous });
      if (next && nextGap < 480) candidates.push({ index: i + 1, gap: nextGap, range: next });
      if (!candidates.length) continue;
      candidates.sort((a, b) => a.gap - b.gap || a.index - b.index);
      const chosen = candidates[0];
      const mergedStart = Math.min(start, chosen.range[0]);
      const mergedEnd = Math.max(end, chosen.range[0] + chosen.range[1]);
      const low = Math.min(i, chosen.index);
      const high = Math.max(i, chosen.index);
      phrases.splice(low, high - low + 1, [mergedStart, mergedEnd - mergedStart]);
      merging = true;
      break;
    }
  }
  // A phrase never ends on the same tick as a lyric: shorten it one tick, or
  // the lyric's own phrase begins there.
  for (let pass = 0; pass < 16; pass += 1) {
    let changed = false;
    const starts = new Set(phrases.map(([start]) => start));
    for (let i = 0; i < phrases.length; i += 1) {
      const [start, length] = phrases[i];
      const end = start + length;
      if (!rawNotes.some((note) => note.tick === end) || starts.has(end)) continue;
      if (length > 1) phrases[i] = [start, length - 1];
      else phrases.splice(i, 1);
      changed = true;
      if (length <= 1) i -= 1;
    }
    if (!changed) break;
    for (const note of rawNotes) attachNote(note);
    phrases = mergeRanges(phrases, 15);
  }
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
    if (isJapaneseText(lyric)) {
      const reading = raw.lipsyncText;
      if (reading && !isJapaneseText(reading) && reading !== lyric) {
        lyric = reading;
      } else if (!linesWarnings.includes("Japanese lyrics have no romaji line, so Rock Band 3 shows them as '?'.")) {
        linesWarnings.push("Japanese lyrics have no romaji line, so Rock Band 3 shows them as '?'.");
      }
    }
    if (!lyric) {
      if (pitched) {
        lyric = "ooh";
        if (!linesWarnings.includes("Empty lyrics were filled with 'ooh'.")) linesWarnings.push("Empty lyrics were filled with 'ooh'.");
      } else {
        lyric = "#";
      }
    }
    if (!pitched && !/[#^]$/.test(lyric)) lyric += "#";
    let lipsyncText = raw.lipsyncText || lyric;
    if (isJapaneseText(lipsyncText)) lipsyncText = lyric;
    noteData.push({ tick: raw.tick, length: raw.length, key, lyric, pitched, lipsyncText });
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
  const track = new RbTrack(name);
  for (const note of line.notes) {
    track.note(note.tick, note.length, note.key, VELOCITY);
    if (note.lyric) track.meta(note.tick, META.lyric, note.lyric);
  }
  for (const [tick, length] of phrases) track.note(tick, length, KEY.vocalPhrase, VELOCITY);
  for (const [tick, length] of star) track.note(tick, length, KEY.starPower, VELOCITY);
  for (const tick of percussion) track.note(tick, 1, KEY.percussion, VELOCITY);
  return track;
}

function filterStarPhrases(starRanges, noteTicksByDifficulty, label, warnings) {
  const out = [];
  const difficulties = Object.keys(noteTicksByDifficulty).filter((difficulty) => noteTicksByDifficulty[difficulty].length);
  let dropped = 0;
  for (const [start, rawLength] of starRanges || []) {
    const length = Math.max(1, Math.round(Number(rawLength) || 0));
    const end = start + length;
    let ok = true;
    for (const difficulty of difficulties) {
      const ticks = noteTicksByDifficulty[difficulty];
      if (!ticks.some((tick) => tick >= start && tick < end)) { ok = false; break; }
      if (out.length) {
        const prevEnd = out[out.length - 1][0] + out[out.length - 1][1];
        if (!ticks.some((tick) => tick >= prevEnd && tick < start)) { ok = false; break; }
      }
    }
    if (ok) out.push([start, length]);
    else dropped += 1;
  }
  if (dropped) warnings.push(`Dropped ${dropped} overdrive ${dropped === 1 ? "phrase" : "phrases"} with no notes on every difficulty on ${label}.`);
  return out;
}

const OVERDRIVE_UNISON_TICKS = 480;

// Unisons are between band instruments. Vocals never join one, and a pro track
// is the same player as its five-lane part.
function unisonPartOf(trackName) {
  if (/^PART (GUITAR|REAL_GUITAR(_22)?)$/.test(trackName)) return "guitar";
  if (/^PART (BASS|REAL_BASS(_22)?)$/.test(trackName)) return "bass";
  if (/^PART DRUMS$/.test(trackName)) return "drums";
  if (/^PART (KEYS|REAL_KEYS_X)$/.test(trackName)) return "keys";
  return null;
}

function coversEveryDifficulty(noteTicksByDifficulty, start, end) {
  const difficulties = Object.keys(noteTicksByDifficulty || {}).filter((difficulty) => noteTicksByDifficulty[difficulty].length);
  if (!difficulties.length) return false;
  return difficulties.every((difficulty) => noteTicksByDifficulty[difficulty].some((tick) => tick >= start && tick < end));
}

function starPhrasesInBody(body) {
  const active = [];
  const out = [];
  for (const event of trackEvents(body)) {
    const { bytes } = event;
    if (!bytes || bytes.length < 3 || bytes[1] !== KEY.starPower) continue;
    const status = bytes[0] & 0xf0;
    if (status === 0x90 && bytes[2] > 0) {
      active.push(event.tick);
    } else if (status === 0x80 || status === 0x90) {
      if (!active.length) continue;
      const start = active.shift();
      out.push([start, Math.max(1, event.tick - start)]);
    }
  }
  for (const start of active) out.push([start, 1]);
  return out.sort((a, b) => a[0] - b[0]);
}

// Overdrive phrases on different parts starting within one beat of the
// earliest start are a unison, and their ends must line up too. Only parts we
// build are changed; kept tracks take part in grouping but keep their phrases.
function alignOverdriveUnisons(sources, warnings) {
  const entries = [];
  const prepared = sources.map((source) => {
    const phrases = (source.phrases || [])
      .map(([start, rawLength]) => [
        Math.max(0, Math.round(Number(start) || 0)),
        Math.max(1, Math.round(Number(rawLength) || 0)),
      ])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return { ...source, phrases };
  });
  for (const source of prepared) {
    for (const phrase of source.phrases) {
      entries.push({ source, phrase, start: phrase[0], end: phrase[0] + phrase[1] });
    }
  }
  entries.sort((a, b) => a.start - b.start || a.end - b.end);
  const droppedPhrases = new Set();
  const statsByLabel = new Map();
  const statFor = (label) => {
    if (!statsByLabel.has(label)) statsByLabel.set(label, { shortened: 0, dropped: 0 });
    return statsByLabel.get(label);
  };
  for (let i = 0; i < entries.length;) {
    const groupStart = entries[i].start;
    let j = i + 1;
    while (j < entries.length && entries[j].start - groupStart <= OVERDRIVE_UNISON_TICKS) j += 1;
    const group = entries.slice(i, j);
    const partLabels = new Set(group.map((entry) => entry.source.unisonPart));
    if (partLabels.size >= 2) {
      const earliestEnd = Math.min(...group.map((entry) => entry.end));
      for (const entry of group) {
        if (entry.end - earliestEnd < OVERDRIVE_UNISON_TICKS) continue;
        if (!entry.source.movable) continue;
        if (coversEveryDifficulty(entry.source.noteTicksByDifficulty, entry.start, earliestEnd)) {
          entry.phrase[1] = earliestEnd - entry.start;
          statFor(entry.source.label).shortened += 1;
        } else {
          droppedPhrases.add(entry.phrase);
          statFor(entry.source.label).dropped += 1;
        }
      }
    }
    i = j;
  }
  for (const source of prepared) {
    if (!source.setPhrases) continue;
    const finalPhrases = source.phrases.filter((phrase) => !droppedPhrases.has(phrase));
    source.setPhrases(finalPhrases);
  }
  const emitted = new Set();
  for (const source of prepared) {
    if (!source.movable) continue;
    const label = source.label;
    if (emitted.has(label)) continue;
    emitted.add(label);
    const stats = statsByLabel.get(label);
    if (!stats) continue;
    if (stats.shortened) {
      warnings.push(`Shortened ${stats.shortened} overdrive ${stats.shortened === 1 ? "phrase" : "phrases"} on ${label} to line up with other parts.`);
    }
    if (stats.dropped) {
      warnings.push(`Dropped ${stats.dropped} overdrive ${stats.dropped === 1 ? "phrase" : "phrases"} on ${label} to line up with other parts.`);
    }
  }
}

function cloneChord(chord) {
  return { tick: chord.tick, frets: new Map(chord.frets), forced: chord.forced, tap: chord.tap };
}

function remapOpenNotes(chords) {
  const list = chords.map(cloneChord);
  const hadOpen = list.some((chord) => chord.frets.has(7));
  if (!hadOpen) return { chords: list, hadOpen: false };
  // An open inside a chord is dropped; the chord keeps its fretted notes.
  for (const chord of list) {
    if (chord.frets.has(7) && chord.frets.size > 1) chord.frets.delete(7);
  }
  const singleFret = (chord) => (chord.frets.size === 1 ? [...chord.frets.keys()][0] : null);
  const shifted = new Set();
  for (let i = 0; i < list.length; i += 1) {
    if (!(list[i].frets.size === 1 && list[i].frets.has(7))) continue;
    list[i].frets = new Map([[0, list[i].frets.get(7)]]);
    shifted.add(i);
    const collectRun = (start, step) => {
      const indices = [];
      let previous = -1;
      let j = start;
      for (; j >= 0 && j < list.length; j += step) {
        if (shifted.has(j)) break;
        const fret = singleFret(list[j]);
        if (fret === null || fret === 7 || fret === 4) break;
        if (previous < 0) {
          if (fret !== 0) break;
        } else if (!(fret === previous || fret === previous + 1)) {
          break;
        }
        indices.push(j);
        previous = fret;
      }
      return { indices, nextIndex: j };
    };
    const shiftRun = (start, step) => {
      let { indices, nextIndex } = collectRun(start, step);
      if (!indices.length) return;
      const lastFret = singleFret(list[indices[indices.length - 1]]);
      const nextFret = nextIndex >= 0 && nextIndex < list.length && !shifted.has(nextIndex)
        ? singleFret(list[nextIndex])
        : null;
      // A run reaching orange would shift fret 3 onto fret 4; swap R and Y
      // inside the run so the neighbors stay distinct.
      if (lastFret === 3 && nextFret === 4) {
        for (const index of indices) {
          const fret = singleFret(list[index]);
          if (fret === 1) list[index].frets = new Map([[2, list[index].frets.get(1)]]);
          else if (fret === 2) list[index].frets = new Map([[1, list[index].frets.get(2)]]);
        }
        indices = collectRun(start, step).indices;
      }
      for (const index of indices) {
        const chord = list[index];
        const fret = singleFret(chord);
        chord.frets = new Map([[fret + 1, chord.frets.get(fret)]]);
        shifted.add(index);
      }
    };
    shiftRun(i + 1, 1);
    shiftRun(i - 1, -1);
  }
  return { chords: list, hadOpen: true };
}

function addPartMoods(track, intervals, timing, endTick) {
  const BEAT_2_TICK = TWO_BEATS_TICKS;
  const sorted = (intervals || [])
    .filter((item) => Number.isFinite(item.tick))
    .map((item) => [Math.max(0, Math.round(item.tick)), Math.max(0, Math.round(item.endTick ?? item.tick))])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, Math.max(start, end)]);
  }
  const events = [];
  const push = (tick, text) => events.push({ tick: Math.max(0, Math.round(tick)), text });
  push(0, "[idle]");
  let playing = false;
  let lastEndMs = null;
  for (const [start, end] of merged) {
    const startMs = tickToMs(timing, start);
    if (!playing) {
      push(start, "[play]");
      playing = true;
    } else if (lastEndMs !== null && startMs - lastEndMs > 2000) {
      const idleTick = Math.max(0, Math.round(msToTick(timing, lastEndMs + 400)));
      if (idleTick < start) {
        push(idleTick, "[idle]");
        push(start, "[play]");
      }
    }
    const endMs = tickToMs(timing, end);
    if (lastEndMs === null || endMs > lastEndMs) lastEndMs = endMs;
  }
  push(Math.max(0, endTick - 1), "[idle_realtime]");
  const early = events.filter((event) => event.tick < BEAT_2_TICK);
  let kept = events.filter((event) => event.tick >= BEAT_2_TICK);
  if (early.length) {
    const last = early[early.length - 1];
    kept.push({ tick: BEAT_2_TICK, text: last.text });
  }
  const moodOrder = (text) => (text === "[idle]" ? 0 : text === "[play]" ? 1 : 2);
  kept = kept.sort((a, b) => a.tick - b.tick || moodOrder(a.text) - moodOrder(b.text));
  // Drop mood events at the same tick except the last one (play wins over idle).
  const deduped = [];
  for (const event of kept) {
    if (deduped.length && deduped[deduped.length - 1].tick === event.tick) deduped[deduped.length - 1] = event;
    else deduped.push(event);
  }
  for (const event of deduped) track.text(event.tick, event.text);
}

function buildFiveFretPart(part, chart, timing, warnings) {
  const spec = FIVE_FRET_PARTS[part];
  const perDifficulty = {};
  const noteTicksByDifficulty = {};
  const intervals = [];
  let first = null;
  let lastEnd = 0;
  let expertNotes = 0;
  let expertFirst = null;
  let expertLast = 0;
  let hasSolo = false;
  let openWarned = false;
  let tapWarned = false;
  let expertHandChords = null;
  const track = new RbTrack(spec.trackName);
  for (const difficulty of DIFFICULTIES) {
    const events = chart.events(sectionName(part, difficulty));
    const chords = parseFiveFretChords(events);
    if (!chords.length) continue;
    const ranges = parseSectionRanges(events);
    perDifficulty[difficulty] = ranges;
    const types = chordTypesAt480(chords, 162);
    const remapped = remapOpenNotes(chords);
    if (remapped.hadOpen && !openWarned) {
      openWarned = true;
      warnings.push(`Open notes on ${spec.trackName} were changed to green.`);
    }
    const outChords = remapped.chords;
    if (difficulty === "expert") expertHandChords = outChords;
    const naturalRb = naturalHoposAt480(outChords, 170);
    const base = BASE[difficulty];
    noteTicksByDifficulty[difficulty] = [];
    let previousFrets = null;
    outChords.forEach((chord, index) => {
      const nextTick = index + 1 < outChords.length ? outChords[index + 1].tick : null;
      let frets = [...chord.frets.entries()];
      if (part !== "keys" && frets.length >= 5) frets = frets.filter(([fret]) => fret !== 2);
      if (!frets.length) return;
      const gems = [];
      if (part === "keys") {
        for (const [fret, rawLength] of frets) {
          gems.push([fret, Math.max(1, rawLength)]);
        }
      } else {
        const rawMax = Math.max(...frets.map(([, length]) => Number(length) || 0));
        let length;
        if (rawMax <= 0) {
          length = nextTick != null ? Math.min(60, Math.max(1, nextTick - chord.tick - 1)) : 60;
        } else {
          length = Math.max(1, rawMax);
          if (nextTick != null && chord.tick + length > nextTick - 60) {
            length = Math.max(1, nextTick - chord.tick - 60);
          }
          if (length < 180) length = nextTick != null ? Math.min(60, Math.max(1, nextTick - chord.tick - 1)) : 60;
        }
        for (const [fret] of frets) gems.push([fret, length]);
      }
      let chordEnd = chord.tick;
      for (const [fret, length] of gems) {
        track.note(chord.tick, length, base + fret, VELOCITY);
        if (first === null || chord.tick < first) first = chord.tick;
        const end = chord.tick + length;
        if (end > chordEnd) chordEnd = end;
        if (end > lastEnd) lastEnd = end;
        if (difficulty === "expert") {
          expertNotes += 1;
          if (expertFirst === null || chord.tick < expertFirst) expertFirst = chord.tick;
          if (end > expertLast) expertLast = end;
        }
      }
      intervals.push({ tick: chord.tick, endTick: chordEnd });
      noteTicksByDifficulty[difficulty].push(chord.tick);
      if (spec.markers) {
        const outFrets = gems.map(([fret]) => fret).sort((a, b) => a - b);
        const sameAsPrevious = Boolean(previousFrets) &&
          previousFrets.length === outFrets.length &&
          previousFrets.every((fret, i) => fret === outFrets[i]);
        let marker = 0;
        if (sameAsPrevious) {
          if (naturalRb[index]) marker = 6;
        } else if (chord.tap) {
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
        previousFrets = outFrets;
      }
    });
  }
  if (first === null) return null;
  if (part !== "keys" && expertHandChords?.length) {
    let currentPitch = null;
    let currentStart = null;
    const closeSegment = (endTick) => {
      if (currentPitch === null || currentStart === null) return;
      const length = Math.max(1, Math.round(endTick) - currentStart);
      track.note(currentStart, length, currentPitch, VELOCITY);
    };
    for (const chord of expertHandChords) {
      const frets = [...chord.frets.keys()].filter((fret) => fret >= 0 && fret <= 4);
      if (!frets.length) continue;
      const position = Math.max(...frets);
      const pitch = 40 + Math.min(19, position);
      if (pitch !== currentPitch) {
        if (currentStart !== null) closeSegment(chord.tick);
        currentPitch = pitch;
        currentStart = chord.tick;
      }
    }
    if (currentStart !== null) closeSegment(Math.max(currentStart + 1, expertLast || lastEnd || currentStart + 60));
  }
  const star = filterStarPhrases(sharedRanges(perDifficulty, "star"), noteTicksByDifficulty, spec.trackName, warnings);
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
    intervals,
    timing,
    star,
    solos,
    noteTicksByDifficulty,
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

const DRUM_ANIM_PITCH = {
  snare: [26, 27],
  hihat: [30, 31],
  ride: [42, 43],
  crash: [38, 39],
  tom1: [46, 47],
  tom2: [48, 49],
  floor: [50, 51],
};

function drumAtPads(at) {
  const pads = [];
  const lanes = at.lanes;
  if (lanes.has(1)) pads.push("snare");
  for (const lane of [2, 3, 4]) {
    if (!lanes.has(lane)) continue;
    const cymbal = at.cymbals.has(lane);
    if (lane === 2) pads.push(cymbal ? "hihat" : "tom1");
    else if (lane === 3) pads.push(cymbal ? "ride" : "tom2");
    else pads.push(cymbal ? "crash" : "floor");
  }
  return pads;
}

function addDrumAnimation(track, groups, timing, sourceAnim) {
  if (sourceAnim.length) {
    for (const [tick, pitch, length] of sourceAnim) track.note(tick, Math.max(1, length || 60), pitch, VELOCITY);
    return;
  }
  let last = null;
  const emit = (tick, pitch) => track.note(tick, 60, pitch, VELOCITY);
  for (const at of groups) {
    if (at.lanes.has(0) || at.doubleKick > 0) emit(at.tick, 24);
    let pads = drumAtPads(at);
    if (pads.includes("snare") && pads.includes("tom1")) {
      emit(at.tick, DRUM_ANIM_PITCH.snare[0]);
      emit(at.tick, DRUM_ANIM_PITCH.snare[1]);
      pads = pads.filter((pad) => pad !== "snare" && pad !== "tom1");
    }
    const cymbals = pads.filter((pad) => pad === "hihat" || pad === "ride" || pad === "crash");
    if (cymbals.length >= 2) {
      emit(at.tick, DRUM_ANIM_PITCH.crash[0]);
      emit(at.tick, DRUM_ANIM_PITCH.crash[1]);
      pads = pads.filter((pad) => pad !== "hihat" && pad !== "ride" && pad !== "crash");
    }
    if (!pads.length) continue;
    const timeMs = tickToMs(timing, at.tick);
    if (pads.length === 1) {
      const pad = pads[0];
      let hand = last ? last.hand : 0;
      if (last) {
        const close = timeMs - last.timeMs < 250;
        if (pad !== last.pad || close) hand = 1 - last.hand;
      }
      emit(at.tick, DRUM_ANIM_PITCH[pad][hand]);
      last = { pad, hand, timeMs };
    } else {
      const order = ["snare", "tom1", "hihat", "tom2", "ride", "floor", "crash"];
      const ordered = [...pads].sort((a, b) => order.indexOf(a) - order.indexOf(b));
      ordered.forEach((pad, index) => {
        const hand = index % 2;
        emit(at.tick, DRUM_ANIM_PITCH[pad][hand]);
        if (index === ordered.length - 1) last = { pad, hand, timeMs };
      });
    }
  }
}

function buildDrumsPart(chart, timing, warnings, sourceAnimation = []) {
  const perDifficulty = {};
  const noteTicksByDifficulty = {};
  const intervals = [];
  let first = null;
  let lastEnd = 0;
  let expertNotes = 0;
  let expertFirst = null;
  let expertLast = 0;
  let hasSolo = false;
  const track = new RbTrack("PART DRUMS");
  const tomMarks = new Map(); // tick|lane -> { cymbal, length }
  const laneTicks = { 2: new Set(), 3: new Set(), 4: new Set() };
  const fills = [];
  let fillMap = new Map();
  const mixEvents = [];
  const expertGroupsForAnim = [];
  for (const difficulty of HARDEST_FIRST) {
    const events = chart.events(sectionName("drums", difficulty));
    const groups = parseDrumEvents(events);
    if (!groups.length) continue;
    const ranges = parseSectionRanges(events);
    perDifficulty[difficulty] = ranges;
    noteTicksByDifficulty[difficulty] = groups.map((at) => at.tick);
    if (difficulty === "expert") expertGroupsForAnim.push(...groups);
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
        intervals.push({ tick: at.tick, endTick: kickEnd });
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
        intervals.push({ tick: at.tick, endTick: end });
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
  addDrumAnimation(track, expertGroupsForAnim, timing, sourceAnimation);
  // Fills are a 5-lane set 120..124 at each S 64 fill; a fill that starts
  // less than 2.5 s after the previous fill ends is dropped.
  const mergedFills = mergeRanges(fills, 0);
  const keptFills = [];
  for (const [tick, length] of mergedFills) {
    const prev = keptFills[keptFills.length - 1];
    if (prev && tickToMs(timing, tick) - tickToMs(timing, prev[0] + prev[1]) < 2500) continue;
    keptFills.push([tick, length]);
  }
  for (const [tick, length] of keptFills) {
    for (let key = KEY.fill; key <= KEY.fill + 4; key += 1) track.note(tick, Math.max(1, length), key, VELOCITY);
  }
  const rolls = sharedRanges(perDifficulty, "roll");
  for (const [tick, length] of rolls) track.note(tick, Math.max(1, length), KEY.roll, VELOCITY);
  const doubleRolls = sharedRanges(perDifficulty, "doubleRoll");
  for (const [tick, length] of doubleRolls) track.note(tick, Math.max(1, length), KEY.doubleRoll, VELOCITY);
  const star = filterStarPhrases(sharedRanges(perDifficulty, "star"), noteTicksByDifficulty, "PART DRUMS", warnings);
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
    intervals,
    timing,
    star,
    solos,
    fills: keptFills,
    expertGroups: expertGroupsForAnim,
    noteTicksByDifficulty,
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
  const intervals = [];
  const allLines = [lead, ...harmonies];
  for (const line of allLines) {
    for (const note of line.notes) {
      if (first === null || note.tick < first) first = note.tick;
      const end = note.tick + note.length;
      if (end > lastEnd) lastEnd = end;
      if (line === lead) intervals.push({ tick: note.tick, endTick: end });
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
    intervals,
    lead,
    lines,
  };
}

function buildTempoTrack(chart, warnings, endTick = Infinity) {
  const track = new RbTrack("TEMPO");
  const sync = chart.events("SyncTrack");
  const tempos = [];
  const signatures = [];
  for (const event of sync) {
    if (event.tick >= endTick) continue;
    if (event.type === "B") {
      const [value] = numbers(event.rest);
      if (!Number.isFinite(value) || value <= 0) continue;
      const bpm = Math.max(40, Math.min(300, value / 1000));
      if (Math.abs(bpm - value / 1000) > 1e-6 && !warnings.includes("Tempo was adjusted to fit Rock Band 3's 40-300 BPM range.")) {
        warnings.push("Tempo was adjusted to fit Rock Band 3's 40-300 BPM range.");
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

function tsMap(chart, endTick = Infinity) {
  const events = chart.events("SyncTrack").filter((event) => event.type === "TS" && event.tick < endTick);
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
  const track = new RbTrack("BEAT");
  const signatures = (tempoData.signatures && tempoData.signatures.length ? tempoData.signatures : tsMap(chart, endTick))
    .filter((signature) => signature.tick < endTick);
  if (!signatures.length || signatures[0].tick > 0) signatures.unshift({ tick: 0, numerator: 4, exponent: 2 });
  const tempos = tempoData.tempos;
  const bpmAt = (tick) => {
    let active = tempos[0];
    for (const tempo of tempos) {
      if (tempo.tick > tick) break;
      active = tempo;
    }
    return active.bpm;
  };
  const limit = Math.max(1, Math.round(endTick));
  const lastAllowed = Math.max(0, limit - 15);
  const beats = [];
  let tick = 0;
  let segment = 0;
  let beatIndex = 0;
  let guard = 0;
  let lastKey = null;
  let skipBeat = false;
  while (tick <= lastAllowed && guard < 1000000) {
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
    if (beats.length < 2) step = Math.min(step, 480);
    while (step < 240) step *= 2;
    let nextSegment = segment;
    let next = tick + step;
    if (segment + 1 < signatures.length && next >= signatures[segment + 1].tick) {
      nextSegment = segment + 1;
      next = signatures[nextSegment].tick;
    }
    const downbeat = beatIndex % signature.numerator === 0;
    let key = downbeat ? 12 : 13;
    if (key === 12 && lastKey === 12) key = 13;
    if (!skipBeat) {
      beats.push({ tick, key });
      lastKey = key;
    }
    skipBeat = false;
    if (tick >= lastAllowed || next > lastAllowed) break;
    if (next - tick < 240) {
      if (nextSegment === segment) break;
      // Skip the too-close boundary beat and keep stepping in the new segment.
      segment = nextSegment;
      beatIndex = 0;
      tick = next;
      skipBeat = true;
      continue;
    }
    beatIndex += Math.max(1, Math.round(step / beatTicks));
    if (next <= tick) break;
    if (nextSegment !== segment) {
      segment = nextSegment;
      beatIndex = 0;
    }
    tick = next;
  }
  // A beat within 480 ticks before [end], and none in the last 15 ticks.
  const target = Math.max(0, limit - 480);
  const lastBeat = beats.length ? beats[beats.length - 1] : null;
  if (!lastBeat || lastBeat.tick < target) {
    const addTick = Math.max(target, lastBeat ? lastBeat.tick + 240 : 0);
    if (addTick <= lastAllowed) beats.push({ tick: Math.max(0, Math.round(addTick)), key: 13 });
  }
  for (let i = 0; i < beats.length; i += 1) {
    const beat = beats[i];
    const next = i + 1 < beats.length ? beats[i + 1].tick : limit;
    const length = Math.max(1, Math.min(120, next - beat.tick - 1));
    track.note(beat.tick, length, beat.key, VELOCITY);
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

function buildEventsTrack(chart, { firstNoteTick, lastNoteEndTick, audioEndTick, minEndTick = 0, tsList, warnings }) {
  const track = new RbTrack("EVENTS");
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
  let maxEventTick = 0;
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
      const name = sectionMatch[1].replace(/<[^>]*>/g, "").trim();
      const token = practiceSectionToken(name);
      text = token || `[section ${name}]`;
      inner = text.slice(1, -1);
    } else if (/^prc_[a-z0-9_]+$/i.test(inner)) {
      text = `[${inner.toLowerCase()}]`;
      inner = text.slice(1, -1);
    }
    if (inner === "music_start") {
      existingMusicStart = event.tick;
      continue;
    }
    if (inner === "music_end") {
      existingMusicEnd = event.tick;
      maxEventTick = Math.max(maxEventTick, event.tick);
    } else if (inner === "end") {
      existingEnd = event.tick;
      continue;
    } else if (inner.startsWith("crowd_")) hasCrowd = true;
    if (inner.startsWith("prc_") || inner.startsWith("section ")) sections.push({ tick: event.tick, text });
    pushEvent(event.tick, text);
    maxEventTick = Math.max(maxEventTick, event.tick);
  }
  if (!hasCrowd) pushEvent(0, "[crowd_normal]");
  const rawMusicStart = existingMusicStart != null ? existingMusicStart : musicStartAuto;
  const musicStart = Math.max(TWO_BEATS_TICKS, rawMusicStart);
  pushEvent(musicStart, "[music_start]");
  const musicEnd = existingMusicEnd != null ? existingMusicEnd : lastNoteTick + 480;
  if (existingMusicEnd == null) pushEvent(musicEnd, "[music_end]");
  maxEventTick = Math.max(maxEventTick, musicStart, musicEnd);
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
      maxEventTick = Math.max(maxEventTick, snapped);
    }
  } else {
    sections.sort((a, b) => a.tick - b.tick);
  }
  for (const section of sections) maxEventTick = Math.max(maxEventTick, section.tick);
  for (const event of chartEvents) {
    if (event.type !== "N") continue;
    const [, length] = numbers(event.rest);
    maxEventTick = Math.max(maxEventTick, event.tick + Math.max(1, Math.round(Number(length) || 1)));
  }
  const min30 = Math.max(0, Math.round(minEndTick || 0));
  const rawEnd = Math.max(0, musicEnd + 1920, (audioEndTick || 0) + 1, min30, lastNoteTick + 1, maxEventTick + 1, existingEnd != null ? existingEnd : 0);
  const endTick = Math.max(480, Math.ceil(rawEnd / 480) * 480);
  pushEvent(endTick, "[end]");
  allEvents.sort((a, b) => a.tick - b.tick || a.order - b.order);
  for (const event of allEvents) track.text(event.tick, event.text);
  // Practice mode's assist sounds: EVENTS backing notes 24 kick, 25 snare,
  // 26 hi-hat when the source has none, from Expert pro drums.
  const hasBacking = chartEvents.some((event) => event.type === "N");
  if (hasBacking) {
    for (const event of chartEvents) {
      if (event.type !== "N") continue;
      const [lane, length] = numbers(event.rest);
      if (!Number.isInteger(lane)) continue;
      track.note(event.tick, Math.max(1, Math.round(Number(length) || 1)), lane, VELOCITY);
    }
  } else {
    const expert = parseDrumEvents(chart.events("ExpertDrums"));
    for (const at of expert) {
      if (at.lanes.has(0) || at.doubleKick > 0) track.note(at.tick, 1, 24, VELOCITY);
      if (at.lanes.has(1)) track.note(at.tick, 1, 25, VELOCITY);
      for (const lane of [2, 3, 4]) {
        if (!at.lanes.has(lane)) continue;
        track.note(at.tick, 1, at.cymbals.has(lane) ? 26 : 24, VELOCITY);
      }
    }
  }
  return { track, endTick, musicStart, musicEnd, sections };
}

function buildKeysAnimTrack(chart) {
  const events = chart.events("ExpertKeyboard");
  const byTick = new Map();
  for (const event of events) {
    if (event.type !== "N") continue;
    const [fret, length] = numbers(event.rest);
    if (!Number.isInteger(fret) || fret < 0 || fret > 4) continue;
    if (!byTick.has(event.tick)) byTick.set(event.tick, new Map());
    const at = byTick.get(event.tick);
    at.set(fret, Math.max(at.get(fret) || 0, Math.max(0, Number(length) || 0)));
  }
  if (!byTick.size) return null;
  const track = new RbTrack("PART KEYS_ANIM_RH");
  const pitches = [60, 62, 64, 65, 67];
  for (const tick of [...byTick.keys()].sort((a, b) => a - b)) {
    for (const [fret, rawLength] of byTick.get(tick)) {
      track.note(tick, rawLength > 0 ? Math.max(1, Math.round(rawLength)) : 60, pitches[fret], VELOCITY);
    }
  }
  return track;
}

function buildVenueTrack(chart, { parts, sections, musicStart, musicEnd, endTick, tsList, tempos, partInfo }) {
  const track = new RbTrack("VENUE");
  const fiveData = (info) => info ? {
    notes: info.noteTicksByDifficulty?.expert || info.intervals?.map((it) => it.tick) || [],
    solos: info.solos || [],
    star: info.star || [],
  } : null;

  let drumsData = null;
  if (partInfo?.drums) {
    const groups = partInfo.drums.expertGroups || [];
    const kicks = [];
    const snares = [];
    const crashes = [];
    const cymbals = [];
    const toms = [];
    const notes = [];
    for (const at of groups) {
      notes.push(at.tick);
      if (at.lanes.has(0) || at.doubleKick > 0) kicks.push(at.tick);
      if (at.lanes.has(1)) snares.push(at.tick);
      for (const lane of [2, 3, 4]) {
        if (!at.lanes.has(lane)) continue;
        if (at.cymbals.has(lane)) {
          cymbals.push(at.tick);
          if (lane === 4) crashes.push(at.tick);
        } else {
          toms.push(at.tick);
        }
      }
    }
    drumsData = {
      notes,
      kicks,
      snares,
      crashes,
      cymbals,
      toms,
      fills: partInfo.drums.fills || [],
      solos: partInfo.drums.solos || [],
      star: partInfo.drums.star || [],
    };
  }

  let vocalsData = null;
  if (partInfo?.vocals?.lead) {
    const lead = partInfo.vocals.lead;
    const harmonyLines = (partInfo.vocals.lines || []).filter((line) => line && line !== lead);
    vocalsData = {
      notes: (lead.notes || []).map((n) => [n.tick, n.length]),
      phrases: lead.phrases || [],
      star: lead.star || [],
      hasHarmonies: harmonyLines.length > 0,
      harmonyPhrases: harmonyLines.flatMap((line) => line.phrases || []),
    };
  }

  const venue = generateRbVenue({
    parts,
    sections,
    musicStart,
    musicEnd,
    endTick,
    tsList,
    tempos,
    partData: {
      guitar: fiveData(partInfo?.guitar),
      bass: fiveData(partInfo?.bass),
      keys: fiveData(partInfo?.keys),
      drums: drumsData,
      vocals: vocalsData,
    },
  });
  for (const event of venue.texts) track.text(event.tick, event.text);
  for (const note of venue.notes) track.note(note.tick, note.length, note.key, VELOCITY);
  void chart;
  return track;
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

  // 480 PPQ, fit out-of-range measures to the tempo grid, eliminate Offset,
  // then pad to a 2600 ms minimum lead-in in whole seconds.
  const rescaledText = rescaleChartText(rawText, 480);
  const rescaledTiming = chartTiming(rescaledText);
  const fitEndMs = hasDuration ? audioDurationSec * 1000 + 5000 : 60000;
  const fitEndTick = Math.round(msToTick(rescaledTiming, fitEndMs));
  let text = fitTempoMeasures(rescaledText, warnings, fitEndTick);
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
  if (Number.isFinite(firstNoteMs) && firstNoteMs < 2600) {
    padMs = Math.ceil((2600 - firstNoteMs) / 1000) * 1000;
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
  // Chart events are placed by their time on the source beat map onto the
  // fitted MIDI timing, so fitted measures keep exact audio times and a
  // fallback clamped measure is retimed onto the grid.
  const mapSourceTick = (tick) => Math.max(0, Math.round(msToTick(finalTiming,
    tickToMs(rescaledTiming, tick) + rescaledTiming.offsetMs + extraAudioLeadInMs)));
  const retimedChartText = remapChartSections(rescaledText, finalText, mapSourceTick);
  // Five-lane drum sources are converted to 4-lane Pro for Rock Band 3.
  // A chart already converted by withPartTracks carries cymbal flags.
  const hasDrumFlags = /(?:^|\r?\n)\s*\d+\s*=\s*N\s+(?:66|67|68)\b/.test(retimedChartText);
  const fiveLaneDrums = !hasDrumFlags && isFiveLaneDrumChart(retimedChartText, {
    fiveLaneDrums: record?.meta?.fiveLaneDrums === true ? true : null,
  });
  const drumChartText = fiveLaneDrums ? convertFiveLaneToProDrums(retimedChartText, { fiveLaneDrums: true }) : retimedChartText;
  if (fiveLaneDrums) warnings.push("Converted 5-lane drums to 4-lane Pro Drums for Rock Band 3.");
  const finalChart = readChart(drumChartText);
  const keptDrumSource = keptList.find((track) => /^(?:PART DRUMS|PART DRUM|PART REAL_DRUMS_PS)$/i.test(track.name));
  const drumSourceAnimation = keptDrumSource
    ? sourceDrumAnimation(retimeMidiTrack(keptDrumSource.body, mapOriginalTick))
    : [];

  const retimedVocals = retimeVocals(vocals, mapOriginalTick);
  const partInfo = { guitar: null, bass: null, drums: null, keys: null, vocals: null };
  const partTracks = [];
  for (const part of ["guitar", "bass", "keys"]) {
    const built = buildFiveFretPart(part, finalChart, finalTiming, warnings);
    if (!built) continue;
    partInfo[part] = built;
    partTracks.push({ part, ...built });
  }
  const drums = buildDrumsPart(finalChart, finalTiming, warnings, drumSourceAnimation);
  if (drums) {
    partInfo.drums = drums;
    partTracks.push({ part: "drums", ...drums });
  }
  const vocalsBuilt = buildVocalsParts(retimedVocals, finalTiming, warnings, Boolean(partTracks.length));
  if (vocalsBuilt) partInfo.vocals = vocalsBuilt;
  if (!partTracks.length && !vocalsBuilt) throw new RbExportError(RB_NO_PARTS_MESSAGE, "RB_NO_PARTS");

  // Retimed kept MIDI tracks (Pro instruments and imported VENUE).
  const keptVenue = keptAllowed.find((track) => /^VENUE$/i.test(track.name)) || null;
  const keptVenueBody = keptVenue
    ? retimeMidiTrack(transcodeKeptTrackText(keptVenue.body), mapOriginalTick)
    : null;
  const hasKeptKeysAnim = keptAllowed.some((track) => /^PART KEYS_ANIM_RH$/i.test(track.name));
  const keysAnimTrack = partInfo.keys && !hasKeptKeysAnim ? buildKeysAnimTrack(finalChart) : null;
  const keptParts = keptAllowed
    .filter((track) => !/^VENUE$/i.test(track.name))
    .map((track) => ({
      name: track.name,
      body: retimeMidiTrack(transcodeKeptTrackText(track.body), mapOriginalTick),
    }));
  const keptPro = { real_guitar: false, real_bass: false, real_keys: false };
  for (const track of keptParts) {
    if (!noteEventsInBody(track.body).length) continue;
    const name = track.name.trim().toUpperCase();
    if (/^PART REAL_GUITAR(?:_22)?$/.test(name)) keptPro.real_guitar = true;
    else if (/^PART REAL_BASS(?:_22)?$/.test(name)) keptPro.real_bass = true;
    else if (/^PART REAL_KEYS_[XHME]$/.test(name)) keptPro.real_keys = true;
  }

  const starSources = [];
  for (const built of partTracks) {
    const label = built.part === "drums" ? "PART DRUMS" : FIVE_FRET_PARTS[built.part].trackName;
    starSources.push({
      label,
      unisonPart: unisonPartOf(label),
      phrases: built.star,
      noteTicksByDifficulty: built.noteTicksByDifficulty,
      movable: true,
      setPhrases(phrases) {
        built.star = phrases;
        built.track.notes = built.track.notes.filter((note) => note.key !== KEY.starPower);
        for (const [tick, length] of phrases) built.track.note(tick, Math.max(1, length), KEY.starPower, VELOCITY);
      },
    });
  }
  for (const kept of keptParts) {
    const phrases = starPhrasesInBody(kept.body);
    if (!phrases.length) continue;
    const label = kept.name.trim().toUpperCase();
    const unisonPart = unisonPartOf(label);
    if (!unisonPart) continue;
    starSources.push({ label, unisonPart, phrases, movable: false });
  }
  alignOverdriveUnisons(starSources, warnings);

  let firstNoteTick = null;
  let lastNoteEndTick = 0;
  const trackLastTick = (track) => {
    let end = 0;
    for (const event of track.events || []) end = Math.max(end, event.tick);
    for (const note of track.notes || []) end = Math.max(end, note.tick + note.length);
    return end;
  };
  for (const built of partTracks) {
    if (built.first !== null && (firstNoteTick === null || built.first < firstNoteTick)) firstNoteTick = built.first;
    if (built.lastEnd > lastNoteEndTick) lastNoteEndTick = built.lastEnd;
    lastNoteEndTick = Math.max(lastNoteEndTick, trackLastTick(built.track));
  }
  if (vocalsBuilt) {
    if (firstNoteTick === null || vocalsBuilt.first < firstNoteTick) firstNoteTick = vocalsBuilt.first;
    if (vocalsBuilt.lastEnd > lastNoteEndTick) lastNoteEndTick = vocalsBuilt.lastEnd;
    for (const track of vocalsBuilt.tracks) lastNoteEndTick = Math.max(lastNoteEndTick, trackLastTick(track));
  }
  let keptEndTick = lastNoteEndTick;
  for (const track of keptParts) {
    for (const tick of noteEventsInBody(track.body)) {
      if (firstNoteTick === null || tick < firstNoteTick) firstNoteTick = tick;
      if (tick > lastNoteEndTick) lastNoteEndTick = tick;
    }
    const last = midiTrackEnd(track.body);
    if (last > keptEndTick) keptEndTick = last;
    if (last > lastNoteEndTick) lastNoteEndTick = last;
  }
  if (keptVenueBody) {
    const last = midiTrackEnd(keptVenueBody);
    if (last > keptEndTick) keptEndTick = last;
    if (last > lastNoteEndTick) lastNoteEndTick = last;
  }
  if (firstNoteTick === null) firstNoteTick = 0;

  const audioMs = hasDuration ? totalLeadInMs + audioDurationSec * 1000 : totalLeadInMs;
  const audioEndTick = Math.round(msToTick(finalTiming, audioMs));
  const min30Tick = Math.ceil(msToTick(finalTiming, 30000));
  const eventsBuilt = buildEventsTrack(finalChart, {
    firstNoteTick,
    lastNoteEndTick,
    audioEndTick,
    minEndTick: Math.max(min30Tick, keptEndTick + 1),
    tsList: tsMap(finalChart),
    warnings,
  });
  const endTick = eventsBuilt.endTick;
  const tempoData = buildTempoTrack(finalChart, warnings, endTick);
  const signatures = (tempoData.signatures || tsMap(finalChart, endTick)).filter((signature) => signature.tick < endTick);
  for (const built of partTracks) addPartMoods(built.track, built.intervals, finalTiming, endTick);
  if (vocalsBuilt) addPartMoods(vocalsBuilt.tracks[0], vocalsBuilt.intervals, finalTiming, endTick);

  const parts = {
    guitar: partInfo.guitar ? partInfo.guitar.parts : { present: false, difficulties: [] },
    bass: partInfo.bass ? partInfo.bass.parts : { present: false, difficulties: [] },
    drums: partInfo.drums ? partInfo.drums.parts : { present: false, difficulties: [] },
    keys: partInfo.keys ? partInfo.keys.parts : { present: false, difficulties: [] },
    vocals: { present: Boolean(vocalsBuilt), parts: vocalsBuilt?.vocalParts || 0 },
  };
  const venueTrack = keptVenueBody
    ? { name: "VENUE", body: keptVenueBody, encode() { return this.body; } }
    : buildVenueTrack(finalChart, {
        parts: {
          guitar: Boolean(partInfo.guitar),
          bass: Boolean(partInfo.bass),
          drums: Boolean(partInfo.drums),
          keys: Boolean(partInfo.keys),
          vocals: Boolean(vocalsBuilt),
        },
        sections: eventsBuilt.sections,
        musicStart: eventsBuilt.musicStart,
        musicEnd: eventsBuilt.musicEnd,
        endTick,
        tsList: signatures,
        tempos: tempoData.tempos,
        partInfo,
      });
  const beatTrack = buildBeatTrack(finalChart, tempoData, endTick);

  const tracks = [tempoData.track, eventsBuilt.track];
  for (const part of ["guitar", "bass", "keys", "drums"]) {
    const built = partTracks.find((item) => item.part === part);
    if (built) tracks.push(built.track);
    if (part === "keys" && keysAnimTrack) tracks.push(keysAnimTrack);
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
