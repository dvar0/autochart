import * as chartWriter from "../../../shared/chartWriter.js";

// Faithful JS port of the reference Python event-stream + chart-writer logic.
// Pure logic, no ONNX, no audio. Kept in lock-step spec with the reference:
//
//   PAD=0 BOS=1 EOS=2 BEAT=3 DIFF_BASE=4 (expert/hard/medium/easy)
//   POS_BASE=8 (48 within-beat positions) NOTE_BASE=56 (bitmap 1..31)
//   OPEN_TOKEN=87 MOD_HOPO=88 MOD_TAP=89 SUS_BASE=90 (12 buckets)
//   INTENSITY_BASE=102 DESC_BASE=110 (5 knobs x 8 bins + auto) VOCAB_SIZE=150
//
// decode_tokens is a tolerant state machine; events_to_chart_notes maps the
// 48-tick-per-beat grid to chart ticks at resolution 192 (=48*4): absTick = beat*192
// + round(tick*192/48). Final and streamed charts share the same metadata writer.

const TICKS_PER_BEAT = 48;
const SUSTAIN_BUCKET_TICKS = [12, 24, 36, 48, 72, 96, 144, 192, 288, 384, 576, 768];
const DIFFICULTY_NAMES = ["expert", "hard", "medium", "easy"];
const INTENSITY_NAMES = ["low", "2", "3", "4", "5", "6", "ultra", "unknown"];

const PAD_TOKEN = 0;
const BOS_TOKEN = 1;
const EOS_TOKEN = 2;
const BEAT_TOKEN = 3;
const DIFF_BASE = 4; // 4..7
const POS_BASE = DIFF_BASE + DIFFICULTY_NAMES.length; // 8..55
const NOTE_BASE = POS_BASE + TICKS_PER_BEAT; // 56..86 bitmap 1..31
const OPEN_TOKEN = NOTE_BASE + 31; // 87
const MOD_HOPO_TOKEN = 88;
const MOD_TAP_TOKEN = 89;
const SUS_BASE = 90; // 90..101
const INTENSITY_BASE = SUS_BASE + SUSTAIN_BUCKET_TICKS.length; // 102..109
const N_DESCRIPTORS = 5;
const DESCRIPTOR_BIN_COUNT = 8; // 7 bins + auto (bin index 7)
const DESC_BASE = INTENSITY_BASE + INTENSITY_NAMES.length; // 110..149
const VOCAB_SIZE = DESC_BASE + N_DESCRIPTORS * DESCRIPTOR_BIN_COUNT; // 150
const DESCRIPTOR_NAMES = ["speed", "chords", "technique", "movement", "repetition"];
const DESC_PREFIX_SCAN = 8;
const DESC_AUTO_BIN = DESCRIPTOR_BIN_COUNT - 1;

// Chart format v2 (models whose modelConfig.chartFormat is "v2"), appended
// after every other token block (NPS ends at 805). It states what the player
// sees instead of the .chart N5 flip and rounded sustain buckets:
//   KIND_HOPO     the next note is a HOPO (no token: strum, or tap with MOD_TAP);
//                 the N5 flip is worked out from the natural-HOPO rule when rendering;
//   SUS_NEXT_g    hold until the next onset minus a gap of g/48 beat (capped at 8 beats);
//   SUS_ABS_k     an absolute length from a finer ladder.
// decodeTokens resolves them into plain events (is_hopo = the N5 flip,
// sustain_ticks), so everything after decoding is the same for both formats.
const KIND_HOPO_TOKEN = 806;
const SUS_NEXT_GAPS = [6, 8, 10, 12, 16, 24];
const SUS_NEXT_BASE = KIND_HOPO_TOKEN + 1; // 807..812
const SUS_ABS_TICKS = [12, 18, 24, 30, 36, 42, 48, 60, 72, 84, 96, 120, 144, 168, 192, 240, 288, 336, 384, 480, 576, 672, 768];
const SUS_ABS_BASE = SUS_NEXT_BASE + SUS_NEXT_GAPS.length; // 813..835
const V2_VOCAB_SIZE = SUS_ABS_BASE + SUS_ABS_TICKS.length; // 836
const SUS_NEXT_CAP_TICKS = 8 * TICKS_PER_BEAT;
const SUS_MIN_TICKS = SUS_ABS_TICKS[0];
const HOPO_THRESHOLD_GRID = (65 * TICKS_PER_BEAT) / 192; // Moonscraper / YARG default

// POS, NOTE, OPEN, modifiers and sustains of either chart format.
function isNoteLevelToken(token) {
  return (POS_BASE <= token && token < INTENSITY_BASE) || (KIND_HOPO_TOKEN <= token && token < V2_VOCAB_SIZE);
}

function fretCount(bitmap) {
  let n = 0;
  for (let b = bitmap; b; b >>= 1) n += b & 1;
  return n;
}

// Moonscraper / YARG natural HOPO: a single note within the threshold after
// a chord or a different note; chords never.
function naturalHopo(prev, event) {
  if (!prev || (!event.is_open && fretCount(event.bitmap) >= 2)) return false;
  const prevChord = !prev.is_open && fretCount(prev.bitmap) >= 2;
  const different = prevChord || prev.is_open !== event.is_open || prev.bitmap !== event.bitmap;
  return different && gridTick(event) - gridTick(prev) <= HOPO_THRESHOLD_GRID;
}

// Decoded v2 events -> plain events: N5 flips from the effective HOPO kind,
// SUS_NEXT lengths against the final notes.
function resolveEventsV2(events) {
  const ordered = events.slice().sort((a, b) => a.beat - b.beat || a.tick - b.tick);
  const ticks = ordered.map(gridTick);
  const out = [];
  let prev = null;
  ordered.forEach((e, i) => {
    let flip = e.is_hopo;
    if (e.hopo_kind != null) flip = Boolean(e.hopo_kind) !== naturalHopo(prev, e) && !e.is_tap;
    prev = e;
    let sustain = e.sustain_ticks;
    if (e.sus_next_gap) {
      const g = ticks[i];
      let next = null;
      for (let j = i + 1; j < ticks.length; j += 1) if (ticks[j] > g) { next = ticks[j]; break; }
      const span = next == null ? SUS_NEXT_CAP_TICKS : Math.min(next - g, SUS_NEXT_CAP_TICKS);
      sustain = span - e.sus_next_gap;
      if (sustain < SUS_MIN_TICKS) sustain = 0;
    }
    out.push({
      beat: e.beat, tick: e.tick, bitmap: e.bitmap, is_open: e.is_open, is_hopo: flip, is_tap: e.is_tap, sustain_ticks: sustain,
    });
  });
  return out;
}

function difficultyToken(name) {
  const idx = DIFFICULTY_NAMES.indexOf(String(name).toLowerCase());
  if (idx < 0) throw new Error(`difficulty_token: unknown difficulty ${name}`);
  return DIFF_BASE + idx;
}

function intensityToken(name) {
  const idx = INTENSITY_NAMES.indexOf(String(name).toLowerCase());
  if (idx < 0) throw new Error(`intensity_token: unknown intensity ${name}`);
  return INTENSITY_BASE + idx;
}

function descriptorToken(knobIndex, binIndex) {
  if (knobIndex < 0 || knobIndex >= N_DESCRIPTORS) {
    throw new Error(`descriptor_token: knob out of range ${knobIndex}`);
  }
  if (binIndex < 0 || binIndex >= DESCRIPTOR_BIN_COUNT) {
    throw new Error(`descriptor_token: bin out of range ${binIndex}`);
  }
  return DESC_BASE + knobIndex * DESCRIPTOR_BIN_COUNT + binIndex;
}

// Port of DecodeIssues dataclass.
function newIssues() {
  return {
    orphan_modifiers: 0,
    orphan_positions: 0,
    notes_without_position: 0,
    duplicate_positions: 0,
    details: [],
  };
}

// decode_tokens: tolerant state machine.
// chartFormat "v2" (or any v2 token in the stream) resolves v2 events into
// plain ones (resolveEventsV2); pass it for a v2 model so a take with no HOPO
// or sustain tokens still renders right.
// Returns { events: StreamEvent[], issues }.
function decodeTokens(tokens, { chartFormat = null } = {}) {
  const issues = newIssues();
  const events = [];
  let beat = -1;
  let pendingPos = null;
  let pendingHopo = false;
  let pendingTap = false;
  let pendingV2 = false;
  let sawV2 = false;

  function dropPending(reason) {
    pendingV2 = false;
    if (pendingPos !== null) {
      issues.orphan_positions += 1;
      issues.details.push(reason);
    } else if (pendingHopo || pendingTap) {
      issues.orphan_modifiers += 1;
    }
    pendingPos = null;
    pendingHopo = false;
    pendingTap = false;
  }

  for (const raw of tokens) {
    const token = Number(raw) | 0;
    if (token === PAD_TOKEN || token === BOS_TOKEN || (DIFF_BASE <= token && token < POS_BASE)) {
      continue;
    }
    if (token === KIND_HOPO_TOKEN) {
      pendingHopo = true;
      pendingV2 = true;
      continue;
    }
    if (SUS_NEXT_BASE <= token && token < V2_VOCAB_SIZE) {
      const last = events[events.length - 1];
      if (last && !last.sustain_ticks && !last.sus_next_gap) {
        if (token < SUS_ABS_BASE) last.sus_next_gap = SUS_NEXT_GAPS[token - SUS_NEXT_BASE];
        else last.sustain_ticks = SUS_ABS_TICKS[token - SUS_ABS_BASE];
        sawV2 = true;
      }
      continue;
    }
    if (token >= INTENSITY_BASE) {
      // INT and DESC ranges serve only as conditioning; structure markers
      // (solo/section, tokens >= VOCAB_SIZE) are read by decodeStructure.
      continue;
    }
    if (token === EOS_TOKEN) {
      break;
    }
    if (token === BEAT_TOKEN) {
      dropPending(`position open at beat advance (beat ${beat})`);
      beat += 1;
      continue;
    }
    if (POS_BASE <= token && token < NOTE_BASE) {
      if (pendingPos !== null) {
        issues.duplicate_positions += 1;
      }
      pendingPos = token - POS_BASE;
      continue;
    }
    if (token === MOD_HOPO_TOKEN) {
      pendingHopo = true;
      continue;
    }
    if (token === MOD_TAP_TOKEN) {
      pendingTap = true;
      continue;
    }
    if (NOTE_BASE <= token && token <= OPEN_TOKEN) {
      if (pendingPos === null) {
        issues.notes_without_position += 1;
        continue;
      }
      const isOpen = token === OPEN_TOKEN;
      const event = {
        beat: Math.max(beat, 0),
        tick: pendingPos,
        bitmap: isOpen ? 0 : token - NOTE_BASE + 1,
        is_open: isOpen,
        is_hopo: pendingHopo && !pendingV2,
        is_tap: pendingTap,
        sustain_ticks: 0,
      };
      if (pendingV2) event.hopo_kind = pendingHopo;
      events.push(event);
      sawV2 = sawV2 || pendingV2;
      pendingPos = null;
      pendingHopo = false;
      pendingTap = false;
      pendingV2 = false;
      continue;
    }
    if (SUS_BASE <= token && token < INTENSITY_BASE) {
      if (events.length && !events[events.length - 1].sustain_ticks) {
        events[events.length - 1].sustain_ticks = SUSTAIN_BUCKET_TICKS[token - SUS_BASE];
      }
      continue;
    }
  }
  dropPending("position open at end of stream");
  if (sawV2 || chartFormat === "v2") {
    // a v2 stream: every note's HOPO state is explicit (no KIND_HOPO = strum or tap)
    for (const event of events) if (event.hopo_kind == null) event.hopo_kind = false;
    return { events: resolveEventsV2(events), issues };
  }
  return { events, issues };
}

// structurePrefixTokens: the flags a structure-marker model (manifest
// stages.transcriber.structure) takes after the knob tokens, in both CFG
// streams. The section flag is always on: the model was trained almost only
// with it, and turning it off makes the notes worse. Star power models take
// STAR_FLAG_ON last.
function structurePrefixTokens(structure, { solos = true } = {}) {
  if (!structure) return [];
  const tokens = [Number(solos ? structure.SOLO_FLAG_ON : structure.SOLO_FLAG_OFF)];
  if (structure.mode === "solo_sections") tokens.push(Number(structure.SECTION_FLAG_ON));
  if (structure.STAR_FLAG_ON != null) tokens.push(Number(structure.STAR_FLAG_ON));
  return tokens;
}

// decodeStructure: solo spans [startBeat, endBeat|null] and sections
// [beat, type] from a structure-marker model's stream (port of the training
// repo's decode_structure). `structure` is the transcriber manifest's
// structure block. An unmatched solo end is ignored; a solo that never ends
// comes back with endBeat null.
function decodeStructure(tokens, structure) {
  const solos = [];
  const sections = [];
  if (!structure) return { solos, sections };
  const soloStart = Number(structure.SOLO_START_TOKEN);
  const soloEnd = Number(structure.SOLO_END_TOKEN);
  const sectionTypes = Array.isArray(structure.SECTION_TYPES) ? structure.SECTION_TYPES : [];
  const sectionBase = sectionTypes.length ? Number(structure.SECTION_BASE) : Infinity;
  let beat = -1;
  let openStart = null;
  for (const raw of tokens) {
    const token = Number(raw) | 0;
    if (token === EOS_TOKEN) break;
    if (token === BEAT_TOKEN) {
      beat += 1;
    } else if (token === soloStart && openStart === null) {
      openStart = Math.max(beat, 0);
    } else if (token === soloEnd && openStart !== null) {
      solos.push([openStart, Math.max(beat, openStart + 1)]);
      openStart = null;
    } else if (sectionBase <= token && token < sectionBase + sectionTypes.length) {
      sections.push([Math.max(beat, 0), sectionTypes[token - sectionBase]]);
    }
  }
  if (openStart !== null) solos.push([openStart, null]);
  return { solos, sections };
}

// structureChartLines: .chart lines for decodeStructure's output, as in the
// training repo's write_chart. Solo markers go in the difficulty track
// (`E solo` before the notes at its tick, `E soloend` after them); a solo
// with no end runs to endBeat. Sections go in [Events] as
// `E "section Chorus 2"` ("other" is written as "Section").
function structureChartLines({ solos = [], sections = [] } = {}, resolution = 192, endBeat = null) {
  const trackEvents = [];
  for (const [start, end] of solos) {
    const stop = end != null ? end : (endBeat != null ? endBeat : start + 1);
    trackEvents.push({ tick: start * resolution, order: 0, text: "E solo" });
    trackEvents.push({ tick: stop * resolution, order: 2, text: "E soloend" });
  }
  const globalEvents = [];
  const typeCounts = {};
  for (const [beat, type] of sections) {
    typeCounts[type] = (typeCounts[type] || 0) + 1;
    const label = type === "other" ? "Section" : type.charAt(0).toUpperCase() + type.slice(1);
    globalEvents.push({ tick: beat * resolution, text: `E "section ${label} ${typeCounts[type]}"` });
  }
  return { trackEvents, globalEvents };
}

// eventsToChartNotes: maps grid events to chart rows. resolution default 192.
// Returns rows: array of [tick, note_type, sustain_ticks, modifier_types[]].
// Modifier types per .chart: 5 = forced hopo, 6 = tap.
function eventsToChartNotes(events, resolution = 192) {
  const rows = [];
  const sorted = events.slice().sort((a, b) => gridTick(a) - gridTick(b));
  for (const event of sorted) {
    const tick = Math.round((gridTick(event) * resolution) / TICKS_PER_BEAT);
    const sustain = Math.round((event.sustain_ticks * resolution) / TICKS_PER_BEAT);
    const modifiers = [];
    if (event.is_hopo) modifiers.push(5);
    if (event.is_tap) modifiers.push(6);
    if (event.is_open) {
      rows.push([tick, 7, sustain, modifiers]);
    } else {
      for (let fret = 0; fret < 5; fret += 1) {
        if (event.bitmap & (1 << fret)) rows.push([tick, fret, sustain, modifiers]);
      }
    }
  }
  return rows;
}

function gridTick(event) {
  return event.beat * TICKS_PER_BEAT + event.tick;
}

// flattenNoteLines: collapse rows into unique chart lines.
// Returns unique [tick, note_type, sustain] lines (modifiers become their own
// N lines with sustain=0) and sorts ascending.
function flattenNoteLines(rows) {
  const noteLines = [];
  const seen = new Set();
  for (const [tick, noteType, sustain, modifiers] of rows) {
    const lines = [[tick, noteType, sustain]];
    for (const m of modifiers) lines.push([tick, m, 0]);
    for (const line of lines) {
      const key = line.join(",");
      if (!seen.has(key)) {
        seen.add(key);
        noteLines.push(line);
      }
    }
  }
  noteLines.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  return noteLines;
}

function writeChartText(rows, options = {}) {
  return chartWriter.writeChartText(flattenNoteLines(rows), options);
}

// Tempo / SyncTrack helpers: build the chart SYNC block from the beat grid.
// Used to build the chart SyncTrack from the detected beat grid.
// Each tempo aims at the next beat from where the chart actually is (tick 0 = t 0), so
// bpmRound rounding never accumulates into drift.
function beatsToSyncLines(beatTimes, resolution, bpmRound = 0.5) {
  const lines = ["0 = TS 4"];
  let previousBpm = null;
  let chartTime = 0;
  for (let i = 0; i + 1 < beatTimes.length; i += 1) {
    let duration = beatTimes[i + 1] - chartTime;
    if (!(duration > 0)) duration = beatTimes[i + 1] - beatTimes[i];
    let bpm = Math.round(60.0 / duration / bpmRound) * bpmRound;
    // At very slow tempos (long gaps) one rounding step moves the beat audibly.
    if (bpm < bpmRound || Math.abs(60.0 / bpm - duration) > 0.005) bpm = Math.round(60000.0 / duration) / 1000;
    if (bpm !== previousBpm) {
      lines.push(`${i * resolution} = B ${Math.round(bpm * 1000)}`);
      previousBpm = bpm;
    }
    chartTime += 60.0 / bpm;
  }
  return lines;
}

// trimSustainsFromTokens: drop SUS_* / INT_* tokens.
// Note: per project hard rule, sustains are NEVER stripped at generation; this
// helper exists for completeness / parity only and is not called by the generator.
function stripSustainsFromTokens(tokens) {
  const out = [];
  for (const t of tokens) {
    if (SUS_BASE <= t && t < INTENSITY_BASE) continue;
    out.push(t);
  }
  return out;
}

export {
  TICKS_PER_BEAT,
  SUSTAIN_BUCKET_TICKS,
  DIFFICULTY_NAMES,
  INTENSITY_NAMES,
  PAD_TOKEN,
  BOS_TOKEN,
  EOS_TOKEN,
  BEAT_TOKEN,
  DIFF_BASE,
  POS_BASE,
  NOTE_BASE,
  OPEN_TOKEN,
  MOD_HOPO_TOKEN,
  MOD_TAP_TOKEN,
  SUS_BASE,
  INTENSITY_BASE,
  N_DESCRIPTORS,
  DESCRIPTOR_BIN_COUNT,
  DESC_BASE,
  VOCAB_SIZE,
  DESCRIPTOR_NAMES,
  DESC_PREFIX_SCAN,
  DESC_AUTO_BIN,
  KIND_HOPO_TOKEN,
  SUS_NEXT_BASE,
  SUS_NEXT_GAPS,
  SUS_ABS_BASE,
  SUS_ABS_TICKS,
  V2_VOCAB_SIZE,
  isNoteLevelToken,
  naturalHopo,
  resolveEventsV2,
  difficultyToken,
  intensityToken,
  descriptorToken,
  decodeTokens,
  eventsToChartNotes,
  flattenNoteLines,
  writeChartText,
  beatsToSyncLines,
  stripSustainsFromTokens,
  gridTick,
  newIssues,
  structurePrefixTokens,
  decodeStructure,
  structureChartLines,
};