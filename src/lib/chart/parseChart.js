// Parser for the Clone Hero / Moonscraper `.chart` text format.
//
// The format is a series of `[SectionName]` blocks wrapped in `{ ... }`, each
// line of the form `tick = TYPE params...`. See the notes in
// memory/highway-design-decisions for the gotchas this handles:
//   - BPM is stored x1000 (`B 130000` => 130.000 BPM)
//   - note "fret" values: 0-4 = G/R/Y/B/O, 5 = force, 6 = tap, 7 = open
//   - chords are multiple `N` lines sharing a tick
//   - `S` lines are star-power phrases interleaved in the note track
//   - lines may carry trailing whitespace

import { BASS_TRACK_BY_DIFFICULTY, DRUM_TRACK_BY_DIFFICULTY, TRACK_BY_DIFFICULTY } from "../../../shared/partTracks.js";
import { convertFiveLaneToProDrums, isFiveLaneDrumChart } from "../../../shared/fiveLaneDrums.js";

export { BASS_TRACK_BY_DIFFICULTY, DRUM_TRACK_BY_DIFFICULTY, TRACK_BY_DIFFICULTY };

// Special "fret" numbers that are modifier flags rather than playable lanes.
const FRET_FORCE = 5;
const FRET_TAP = 6;
const FRET_OPEN = 7;

// Splits the raw text into `{ [sectionName]: string[] }` of body lines,
// stripping the surrounding braces and blank lines.
function splitSections(text) {
  const sections = {};
  // Normalize newlines and a possible UTF-8 BOM.
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);

  let current = null;
  let body = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (current === null) {
      const header = line.match(/^\[(.+)\]$/);
      if (header) {
        current = header[1];
        body = [];
      }
      continue;
    }

    if (line === "{") continue;
    if (line === "}") {
      sections[current] = body;
      current = null;
      body = null;
      continue;
    }
    body.push(line);
  }
  return sections;
}

// Parses a `key = value` body line. Values that look like `"quoted"` are
// unquoted; the rest is returned verbatim (callers split on whitespace).
function parseKeyValue(line) {
  const eq = line.indexOf("=");
  if (eq === -1) return null;
  const key = line.slice(0, eq).trim();
  let value = line.slice(eq + 1).trim();
  const quoted = value.match(/^"(.*)"$/);
  if (quoted) value = quoted[1];
  return { key, value };
}

function unquoteValue(value) {
  const quoted = String(value || "").match(/^"(.*)"$/);
  return quoted ? quoted[1] : value;
}

// [Song] -> metadata object. Resolution (ticks per quarter note) and Offset
// are coerced to numbers; everything else stays a string.
function parseSong(body) {
  const meta = {};
  for (const line of body || []) {
    const kv = parseKeyValue(line);
    if (!kv) continue;
    meta[kv.key] = kv.value;
  }
  return {
    name: meta.Name || "",
    artist: meta.Artist || "",
    charter: meta.Charter || "",
    genre: meta.Genre || "",
    // Ticks per quarter note. Defaults to the Moonscraper standard of 192.
    resolution: Number(meta.Resolution) || 192,
    // Chart-level offset in seconds, applied to audio (positive = audio late).
    offset: Number(meta.Offset) || 0,
    musicStream: meta.MusicStream || "",
    raw: meta,
  };
}

// [SyncTrack] -> sorted lists of tempo (BPM) and time-signature events.
// `B <bpm*1000>` and `TS <numerator> [denominatorExp]`.
function parseSyncTrack(body) {
  const bpms = [];
  const timeSignatures = [];
  for (const line of body || []) {
    const kv = parseKeyValue(line);
    if (!kv) continue;
    const tick = Number(kv.key);
    const parts = kv.value.split(/\s+/);
    const type = parts[0];
    if (type === "B") {
      bpms.push({ tick, bpm: Number(parts[1]) / 1000 });
    } else if (type === "TS") {
      timeSignatures.push({
        tick,
        numerator: Number(parts[1]),
        // Denominator is stored as a power of two; absent means 4.
        denominator: parts[2] !== undefined ? 2 ** Number(parts[2]) : 4,
      });
    }
  }
  bpms.sort((a, b) => a.tick - b.tick);
  timeSignatures.sort((a, b) => a.tick - b.tick);
  return { bpms, timeSignatures };
}

// [Events] -> global events. We surface section markers, lyric markers, and
// other chart text events for consumers such as the highway renderer.
function parseEvents(body) {
  const events = [];
  for (const line of body || []) {
    const kv = parseKeyValue(line);
    if (!kv) continue;
    const tick = Number(kv.key);
    // `E "text"` carries quotes inside the value, so strip those after `E`.
    if (kv.value.startsWith("E ") || kv.value === "E") {
      events.push({ tick, text: unquoteValue(kv.value.replace(/^E\s*/, "")) });
    } else {
      events.push({ tick, text: unquoteValue(kv.value) });
    }
  }
  events.sort((a, b) => a.tick - b.tick);
  return events;
}

// Parses a single instrument difficulty track (e.g. [ExpertSingle]).
// Returns grouped notes plus star-power phrases.
//
// Raw `N <fret> <sustainTicks>` lines are first collected per tick, then
// folded into note objects so a chord becomes one entry with multiple frets.
function parseNoteTrack(body) {
  // tick -> { frets:Set, sustain:Map(fret->ticks), force, tap, open }
  const byTick = new Map();
  const starPower = [];
  const soloMarkers = [];

  const ensure = (tick) => {
    let entry = byTick.get(tick);
    if (!entry) {
      entry = {
        tick,
        frets: new Set(),
        sustain: new Map(),
        force: false,
        tap: false,
        open: false,
      };
      byTick.set(tick, entry);
    }
    return entry;
  };

  for (const line of body || []) {
    const kv = parseKeyValue(line);
    if (!kv) continue;
    const tick = Number(kv.key);
    const parts = kv.value.split(/\s+/);
    const type = parts[0];

    if (type === "N") {
      const fret = Number(parts[1]);
      const sustain = Number(parts[2]) || 0;
      const entry = ensure(tick);
      if (fret === FRET_FORCE) entry.force = true;
      else if (fret === FRET_TAP) entry.tap = true;
      else if (fret === FRET_OPEN) {
        entry.open = true;
        entry.sustain.set("open", sustain);
      } else {
        entry.frets.add(fret);
        entry.sustain.set(fret, sustain);
      }
    } else if (type === "S") {
      // Star power: `S <type> <durationTicks>`. Type 2 is the SP phrase.
      starPower.push({
        tick,
        kind: Number(parts[1]),
        length: Number(parts[2]) || 0,
      });
    } else if (type === "E") {
      // Solo markers: `E solo` / `E "solo"` open, `E soloend` closes (as the
      // chart editor reads them). Other track-local events are ignored.
      const value = parts.slice(1).join(" ").replace(/^"(.*)"$/, "$1").trim().toLowerCase();
      if (value === "solo") soloMarkers.push({ tick, kind: "start" });
      else if (value === "soloend" || value === "solo_end") soloMarkers.push({ tick, kind: "end" });
    }
  }

  // Pair solo markers into ranges; a second start closes the open solo.
  const solos = [];
  // At a shared tick an end closes the previous solo before a start opens the
  // next, so back-to-back solos both survive.
  soloMarkers.sort((a, b) => a.tick - b.tick || (a.kind === b.kind ? 0 : a.kind === "end" ? -1 : 1));
  let openStart = null;
  for (const marker of soloMarkers) {
    if (marker.kind === "start") {
      if (openStart != null) solos.push({ startTick: openStart, endTick: marker.tick });
      openStart = marker.tick;
    } else if (openStart != null) {
      solos.push({ startTick: openStart, endTick: marker.tick });
      openStart = null;
    }
  }

  const notes = [];
  for (const entry of byTick.values()) {
    const frets = entry.open ? [] : [...entry.frets].sort((a, b) => a - b);
    // Longest sustain across the chord drives the note's tail length.
    let sustain = 0;
    for (const s of entry.sustain.values()) sustain = Math.max(sustain, s);
    notes.push({
      tick: entry.tick,
      frets, // empty array means an open note
      open: entry.open,
      sustain,
      force: entry.force,
      tap: entry.tap,
    });
  }
  notes.sort((a, b) => a.tick - b.tick);
  starPower.sort((a, b) => a.tick - b.tick);
  return { notes, starPower, solos };
}

// Parses a drum difficulty track (e.g. [ExpertDrums]) as 4-lane pro drums.
//
// `N` values: 0 kick, 1 red, 2 yellow, 3 blue, 4 green (5, a 5-lane chart's
// orange, folds into green), 32 the second kick (Expert+), 66/67/68 mark the
// yellow/blue/green hit at that tick as a cymbal; unmarked, they're toms.
// 34-37 accent the red/yellow/blue/green hit at that tick and 40-43 make it
// a ghost note (where a pad gets both, the last one wins; a kick has
// neither). Pads come out as lanes 0-3 (red, yellow, blue, green). `S 2` is
// star power, `S 64` a drum fill, `S 65` a roll and `S 66` a swell (a roll
// over two lanes). Each note's `dynamics` maps a lane to its "ghost" or
// "accent"; a lane not in it is a normal hit.
function parseDrumTrack(body) {
  const byTick = new Map();
  const starPower = [];
  const fills = [];
  const rolls = [];
  const soloMarkers = [];
  const ensure = (tick) => {
    let entry = byTick.get(tick);
    if (!entry) {
      entry = { tick, pads: new Set(), cymbalFlags: new Set(), dynamics: new Map(), kick: false, doubleKick: false };
      byTick.set(tick, entry);
    }
    return entry;
  };
  for (const line of body || []) {
    const kv = parseKeyValue(line);
    if (!kv) continue;
    const tick = Number(kv.key);
    const parts = kv.value.split(/\s+/);
    const type = parts[0];
    if (type === "N") {
      const value = Number(parts[1]);
      if (value === 0) ensure(tick).kick = true;
      else if (value === 32) {
        const entry = ensure(tick);
        entry.kick = true;
        entry.doubleKick = true;
      } else if (value >= 1 && value <= 5) ensure(tick).pads.add(Math.min(value, 4) - 1);
      else if (value >= 66 && value <= 68) ensure(tick).cymbalFlags.add(value - 65);
      else if (value >= 34 && value <= 37) ensure(tick).dynamics.set(value - 34, "accent");
      else if (value >= 40 && value <= 43) ensure(tick).dynamics.set(value - 40, "ghost");
    } else if (type === "S") {
      const kind = Number(parts[1]);
      const length = Number(parts[2]) || 0;
      if (kind === 2) starPower.push({ tick, kind, length });
      else if (kind === 64) fills.push({ tick, length });
      else if (kind === 65 || kind === 66) rolls.push({ tick, length, kind: kind === 65 ? "roll" : "swell" });
    } else if (type === "E") {
      const value = parts.slice(1).join(" ").replace(/^"(.*)"$/, "$1").trim().toLowerCase();
      if (value === "solo") soloMarkers.push({ tick, kind: "start" });
      else if (value === "soloend" || value === "solo_end") soloMarkers.push({ tick, kind: "end" });
    }
  }

  const solos = [];
  soloMarkers.sort((a, b) => a.tick - b.tick || (a.kind === b.kind ? 0 : a.kind === "end" ? -1 : 1));
  let openStart = null;
  for (const marker of soloMarkers) {
    if (marker.kind === "start") {
      if (openStart != null) solos.push({ startTick: openStart, endTick: marker.tick });
      openStart = marker.tick;
    } else if (openStart != null) {
      solos.push({ startTick: openStart, endTick: marker.tick });
      openStart = null;
    }
  }

  const notes = [];
  for (const entry of byTick.values()) {
    // A cymbal flag with no pad hit at its tick marks nothing.
    if (!entry.pads.size && !entry.kick) continue;
    const frets = [...entry.pads].sort((a, b) => a - b);
    const dynamics = {};
    for (const lane of frets) {
      const dynamic = entry.dynamics.get(lane);
      if (dynamic) dynamics[lane] = dynamic;
    }
    notes.push({
      tick: entry.tick,
      frets,
      cymbals: frets.filter((lane) => entry.cymbalFlags.has(lane)),
      dynamics,
      kick: entry.kick,
      doubleKick: entry.doubleKick,
      open: false,
      sustain: 0,
      force: false,
      tap: false,
    });
  }
  notes.sort((a, b) => a.tick - b.tick);
  starPower.sort((a, b) => a.tick - b.tick);
  fills.sort((a, b) => a.tick - b.tick);
  rolls.sort((a, b) => a.tick - b.tick);
  return { notes, starPower, fills, rolls, solos };
}

// Parses a full `.chart` file into structured data. Note ticks are NOT yet
// converted to seconds — that requires the tempo map (see tempoMap.js).
export function parseChart(text, { fiveLaneDrums: fiveLaneHint = null } = {}) {
  const sections = splitSections(text);
  const song = parseSong(sections.Song);
  const sync = parseSyncTrack(sections.SyncTrack);
  const events = parseEvents(sections.Events);

  // Collect every instrument difficulty track that is present.
  const tracks = {};
  for (const [diff, sectionName] of Object.entries(TRACK_BY_DIFFICULTY)) {
    if (sections[sectionName]) {
      tracks[diff] = parseNoteTrack(sections[sectionName]);
    }
  }

  // Drums, where the chart has them (difficulties with no notes left out).
  // Five-lane sources are shown as four-lane Pro, like Play Mode and RB3.
  const fiveLaneDrums = isFiveLaneDrumChart(text, { fiveLaneDrums: fiveLaneHint });
  const drumSections = fiveLaneDrums
    ? splitSections(convertFiveLaneToProDrums(text, { fiveLaneDrums: fiveLaneHint }))
    : sections;
  const drumTracks = {};
  for (const [diff, sectionName] of Object.entries(DRUM_TRACK_BY_DIFFICULTY)) {
    if (!drumSections[sectionName]) continue;
    const drums = parseDrumTrack(drumSections[sectionName]);
    if (drums.notes.length) drumTracks[diff] = drums;
  }

  // Bass, where the chart has it.
  const bassTracks = {};
  for (const [diff, sectionName] of Object.entries(BASS_TRACK_BY_DIFFICULTY)) {
    if (!sections[sectionName]) continue;
    const bass = parseNoteTrack(sections[sectionName]);
    if (bass.notes.length) bassTracks[diff] = bass;
  }

  return {
    // The text this was parsed from, so a playable track can hand it to play mode.
    sourceText: text,
    song,
    sync,
    events,
    tracks,
    drumTracks,
    fiveLaneDrums,
    bassTracks,
    // Section names that we did not interpret (e.g. GHL tracks), for debugging.
    unknownSections: Object.keys(sections).filter(
      (name) =>
        name !== "Song" &&
        name !== "SyncTrack" &&
        name !== "Events" &&
        !Object.values(TRACK_BY_DIFFICULTY).includes(name) &&
        !Object.values(DRUM_TRACK_BY_DIFFICULTY).includes(name) &&
        !Object.values(BASS_TRACK_BY_DIFFICULTY).includes(name)
    ),
  };
}
