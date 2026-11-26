import { chartProvenance } from "../../../../shared/chartProvenance.js";
// Editor-specific chart helpers. The existing parseChart() collapses chord
// sustains to a single max value and ignores track-local `E` events, which the
// note editor needs to round-trip. These helpers parse one difficulty track
// into a richer, editable document and write it back without disturbing the
// other sections of the .chart text.
//
// Solo sections use Clone Hero / Moonscraper track-local events: a `E solo`
// marker opens a solo and `E soloend` closes it (Moonscraper writes them
// unquoted; we tolerate quotes when reading). Star power uses `S 2 <ticks>`.

import { parseChart } from "../../../lib/chart/parseChart.js";
import { buildTempoMap } from "../../../lib/chart/tempoMap.js";
import { newVersionId, sourceVariantMeta } from "../../../services/songSchema.js";
import { findSection, partSectionName, PART_INFO } from "../../../../shared/partTracks.js";
import { cleanStarPower } from "../../../../shared/chartWriter.js";

const FRET_FORCE = 5;
const FRET_TAP = 6;
const FRET_OPEN = 7;

// A range's ends as whole ticks, the earlier first and none before 0, or null
// when they aren't numbers or the range would be empty.
export function wholeSpan(a, b) {
  const x = Math.round(Number(a));
  const y = Math.round(Number(b));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const startTick = Math.max(0, Math.min(x, y));
  const endTick = Math.max(0, Math.max(x, y));
  return endTick > startTick ? { startTick, endTick } : null;
}

function bodyLinesFor(chartText, sectionName) {
  const lines = String(chartText || "").split(/\r?\n/);
  const section = findSection(lines, sectionName);
  if (!section) return [];
  return lines.slice(section.bodyStart, section.bodyEnd);
}

function detectIndent(bodyLines) {
  for (const line of bodyLines) {
    const m = line.match(/^(\s+)\S/);
    if (m) return m[1];
  }
  return "  ";
}

// Parses a `tick = TYPE rest` line into structured pieces.
function parseBodyLine(line) {
  const m = line.match(/^(\s*)(\d+)\s*=\s*(\S+)\s*(.*?)\s*$/);
  if (!m) return null;
  return { indent: m[1], tick: Number(m[2]), type: m[3], rest: m[4] || "", raw: line };
}

function soloMarkerKind(rest) {
  // `E solo` / `E "solo"` / `E soloend`. Strip the leading `E` and quotes.
  const value = String(rest || "")
    .replace(/^E\s*/i, "")
    .replace(/^"(.*)"$/, "$1")
    .trim()
    .toLowerCase();
  if (value === "solo") return "start";
  if (value === "soloend" || value === "solo_end") return "end";
  return null;
}

function makeNoteId(tick) {
  return `note_${tick}_${Math.random().toString(36).slice(2, 7)}`;
}

function makeRangeId(kind) {
  return `${kind === "solo" ? "solo" : "sp"}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Parse one difficulty track into an editable document. Notes are grouped by
 * tick with per-lane sustain preserved. Returns null pieces that the caller
 * blends with the canonical chart text. `part` picks the track (guitar or
 * bass: both are five frets and open notes).
 */
export function parseEditableChart(chartText, difficulty = "expert", part = "guitar") {
  const text = String(chartText || "");
  const chart = parseChart(text);
  const resolution = chart.song.resolution || 192;
  const tempoMap = buildTempoMap(chart.sync, resolution);

  const tracks = chart[PART_INFO[part].tracksKey] || chart.tracks;
  let chosen = difficulty;
  if (!tracks[chosen]) {
    const order = ["expert", "hard", "medium", "easy"];
    chosen = order.find((d) => tracks[d]) || Object.keys(tracks)[0] || difficulty;
  }

  const sectionName = partSectionName(part, chosen);
  const body = bodyLinesFor(text, sectionName);

  // tick -> editable note
  const byTick = new Map();
  const ensure = (tick) => {
    let note = byTick.get(tick);
    if (!note) {
      note = { id: makeNoteId(tick), tick, lanes: [], open: false, tap: false, force: false, sustainsByLane: {} };
      byTick.set(tick, note);
    }
    return note;
  };

  const starPower = [];
  const soloMarkers = [];

  for (const line of body) {
    const parsed = parseBodyLine(line);
    if (!parsed) continue;
    const { tick, type, rest } = parsed;
    if (type === "N") {
      const parts = rest.split(/\s+/);
      const fret = Number(parts[0]);
      const sustain = Number(parts[1]) || 0;
      const note = ensure(tick);
      if (fret === FRET_FORCE) note.force = true;
      else if (fret === FRET_TAP) note.tap = true;
      else if (fret === FRET_OPEN) {
        note.open = true;
        note.sustainsByLane.open = sustain;
      } else if (fret >= 0 && fret <= 4) {
        if (!note.lanes.includes(fret)) note.lanes.push(fret);
        note.sustainsByLane[fret] = sustain;
      }
    } else if (type === "S") {
      const parts = rest.split(/\s+/);
      const length = Number(parts[1]);
      const span = Number(parts[0]) === 2 && length > 0 ? wholeSpan(tick, tick + length) : null;
      if (span) starPower.push({ id: makeRangeId("starPower"), kind: "starPower", ...span });
    } else if (type === "E") {
      const kind = soloMarkerKind(`E ${rest}`);
      if (kind) soloMarkers.push({ tick, kind });
    }
  }

  // Pair solo start/end markers into ranges.
  const solos = [];
  // At a shared tick an end closes the previous solo before a start opens the
  // next, so back-to-back solos both survive.
  soloMarkers.sort((a, b) => a.tick - b.tick || (a.kind === b.kind ? 0 : a.kind === "end" ? -1 : 1));
  let openStart = null;
  for (const marker of soloMarkers) {
    if (marker.kind === "start") {
      if (openStart != null) solos.push({ id: makeRangeId("solo"), kind: "solo", startTick: openStart, endTick: marker.tick });
      openStart = marker.tick;
    } else if (marker.kind === "end" && openStart != null) {
      solos.push({ id: makeRangeId("solo"), kind: "solo", startTick: openStart, endTick: marker.tick });
      openStart = null;
    }
  }

  const notes = [...byTick.values()]
    .map((note) => ({ ...note, lanes: [...note.lanes].sort((a, b) => a - b) }))
    .sort((a, b) => a.tick - b.tick);

  const lastNote = notes[notes.length - 1];
  const lastTick = lastNote
    ? lastNote.tick + Math.max(0, ...Object.values(lastNote.sustainsByLane), 0)
    : 0;
  const durationSec = tempoMap.tickToSeconds(Math.max(lastTick, 0));

  return {
    difficulty: chosen,
    resolution,
    sectionName,
    chartText: text,
    song: chart.song,
    sync: chart.sync,
    events: chart.events,
    tempoMap,
    notes,
    ranges: [...starPower, ...solos],
    redos: [],
    runs: [],
    durationSec,
  };
}

// Editor notes from [tick, type, sustain] .chart note lines (an engine
// Inpaint result), grouped by tick like parseEditableChart.
export function notesFromNoteLines(noteLines) {
  const byTick = new Map();
  for (const [tick, fret, sustain] of noteLines) {
    let note = byTick.get(tick);
    if (!note) {
      note = { id: makeNoteId(tick), tick, lanes: [], open: false, tap: false, force: false, sustainsByLane: {} };
      byTick.set(tick, note);
    }
    if (fret === FRET_FORCE) note.force = true;
    else if (fret === FRET_TAP) note.tap = true;
    else if (fret === FRET_OPEN) {
      note.open = true;
      note.sustainsByLane.open = sustain;
    } else if (fret >= 0 && fret <= 4 && !note.lanes.includes(fret)) {
      note.lanes.push(fret);
      note.sustainsByLane[fret] = sustain;
    }
  }
  return [...byTick.values()]
    .map((note) => ({ ...note, lanes: [...note.lanes].sort((a, b) => a - b) }))
    .sort((a, b) => a.tick - b.tick);
}

// Inpaint history saved on an edited draft: each area's original and tries
// as compact "tick,fret,sustain" note lines, plus the hand-edited ticks, so a
// draft reopened later still offers every try.
function encodeNotes(notes) {
  return notes
    .flatMap((note) => noteLinesForTick(note, "").map((line) => line.replace(/ = N /, " ").split(" ").join(",")))
    .join(" ");
}

function decodeNotes(text) {
  const lines = String(text || "").split(" ").filter(Boolean).map((item) => item.split(",").map(Number));
  return notesFromNoteLines(lines.filter((line) => line.length === 3 && line.every(Number.isFinite)));
}

export function editHistoryFromDoc(doc) {
  if (!doc?.redos?.length && !doc?.touched?.length) return null;
  return {
    redos: (doc.redos || []).map((redo) => ({
      ...redo,
      original: encodeNotes(redo.original),
      takes: redo.takes.map(encodeNotes),
    })),
    touched: doc.touched || [],
    runs: doc.runs || [],
  };
}

export function restoreEditHistory(doc, history) {
  if (!history || !Array.isArray(history.redos)) return doc;
  const runs = Array.isArray(history.runs) ? history.runs.filter((run) => run?.id) : [];
  // Tries saved before presses were tracked count as one early press.
  const early = { id: "run_early", at: 0 };
  let needsEarly = false;
  const redos = history.redos
    .filter((redo) => redo?.region && Array.isArray(redo.takes))
    .map((redo) => {
      const takes = redo.takes.map(decodeNotes);
      const inRange = (index) => Number.isInteger(index) && index >= -1 && index < takes.length;
      const takeRuns = takes.map((_, i) => {
        const id = redo.takeRuns?.[i];
        if (runs.some((run) => run.id === id)) return id;
        needsEarly = true;
        return early.id;
      });
      return {
        ...redo,
        takeRuns,
        runPicks: redo.runPicks || (inRange(redo.picked) && redo.picked >= 0 ? { [takeRuns[redo.picked]]: { index: redo.picked, matchedWith: redo.matchedWith || null } } : {}),
        original: decodeNotes(redo.original),
        takes,
        seams: Array.isArray(redo.seams) ? redo.seams : [],
        active: inRange(redo.active) ? redo.active : -1,
        picked: inRange(redo.picked) ? redo.picked : 0,
      };
    });
  const touched = Array.isArray(history.touched) ? history.touched.filter(Number.isFinite) : [];
  return { ...doc, redos, runs: needsEarly ? [early, ...runs] : runs, ...(touched.length ? { touched } : {}) };
}

// Deep-clones an editor doc's mutable pieces (notes/ranges). The parsed
// song/sync/events/tempoMap are treated as immutable and shared by reference.
export function cloneEditorDoc(doc) {
  if (!doc) return doc;
  return {
    ...doc,
    notes: doc.notes.map((note) => ({ ...note, lanes: [...note.lanes], sustainsByLane: { ...note.sustainsByLane } })),
    ranges: doc.ranges.map((range) => ({ ...range })),
  };
}

// Snaps a tick to the grid. snap "1/16" etc; "off" returns the tick unchanged.
export function snapTicks(resolution, snap) {
  if (!snap || snap === "off") return 0;
  const denominator = Number(String(snap).split("/")[1]) || 0;
  if (!denominator) return 0;
  return Math.max(1, Math.round((resolution * 4) / denominator));
}

// Whether a grid ("1/64"...) falls on whole ticks at this resolution ("off"
// always does).
export function snapFits(resolution, snap) {
  if (!snap || snap === "off") return true;
  const denominator = Number(String(snap).split("/")[1]) || 0;
  return denominator > 0 && Number.isInteger((resolution * 4) / denominator);
}

// The grid to use for `snap` at this resolution: itself when it fits, else
// the nearest coarser one that does (options run from coarse to fine).
export function fitSnap(resolution, snap, options) {
  if (snapFits(resolution, snap)) return snap;
  const at = options.indexOf(snap);
  for (let i = at - 1; i >= 0; i -= 1) if (options[i] !== "off" && snapFits(resolution, options[i])) return options[i];
  return "off";
}

// How far Duplicate puts a copy of a selection that spans `span` ticks (first
// note to last): past the selection by one grid step, on the grid. With the
// grid off the step is a 1/32 note.
export function duplicateOffset(span, step, resolution) {
  const unit = step || Math.max(1, Math.round(resolution / 8));
  const total = Math.max(0, span) + unit;
  return step ? Math.ceil(total / step) * step : total;
}

export function quantizeTick(tick, resolution, snap) {
  const step = snapTicks(resolution, snap);
  if (!step) return Math.max(0, Math.round(tick));
  return Math.max(0, Math.round(tick / step) * step);
}

// Builds a fresh playback track (parseChart note shape) from the editor doc.
// Notes are cloned each call because HighwayPreview annotates them in place.
export function buildEditorPreviewTrack(doc) {
  if (!doc) return null;
  const notes = doc.notes.map((note) => {
    const sustains = Object.values(note.sustainsByLane);
    const sustain = sustains.length ? Math.max(0, ...sustains) : 0;
    return {
      tick: note.tick,
      frets: note.open ? [] : [...note.lanes].sort((a, b) => a - b),
      open: note.open,
      sustain,
      force: note.force,
      tap: note.tap,
    };
  });
  notes.sort((a, b) => a.tick - b.tick);

  const starPower = doc.ranges
    .filter((range) => range.kind === "starPower")
    .map((range) => ({ tick: range.startTick, kind: 2, length: Math.max(0, range.endTick - range.startTick) }))
    .sort((a, b) => a.tick - b.tick);

  const tempoMap = doc.tempoMap;
  const resolved = notes.map((note) => {
    const time = tempoMap.tickToSeconds(note.tick);
    const endTime = note.sustain > 0 ? tempoMap.tickToSeconds(note.tick + note.sustain) : time;
    return { ...note, time, endTime };
  });

  return {
    song: doc.song,
    tempoMap,
    notes: resolved,
    starPower,
    events: doc.events,
    solos: doc.ranges
      .filter((range) => range.kind === "solo")
      .map((range) => ({
        ...range,
        start: tempoMap.tickToSeconds(range.startTick),
        end: tempoMap.tickToSeconds(range.endTick),
      })),
  };
}

// Renders the editable note lines for one tick, in stable order.
function noteLinesForTick(note, indent) {
  const lines = [];
  if (note.open) {
    lines.push(`${indent}${note.tick} = N ${FRET_OPEN} ${Math.max(0, note.sustainsByLane.open || 0)}`);
  } else {
    for (const lane of [...note.lanes].sort((a, b) => a - b)) {
      lines.push(`${indent}${note.tick} = N ${lane} ${Math.max(0, note.sustainsByLane[lane] || 0)}`);
    }
  }
  if (note.force) lines.push(`${indent}${note.tick} = N ${FRET_FORCE} 0`);
  if (note.tap) lines.push(`${indent}${note.tick} = N ${FRET_TAP} 0`);
  return lines;
}

/**
 * Rewrites only the track section the doc was read from (its part and
 * difficulty) in chartText from the editor doc.
 * Managed lines (N notes, `S 2` star power, `E solo`/`E soloend`) are
 * regenerated; any other body line (non-SP `S`, other `E` events) is preserved
 * at its original tick. Output is sorted by tick with a stable per-tick order.
 */
export function writeEditableChart(chartText, doc) {
  const text = String(chartText || "");
  const { sectionName } = doc;
  const indent = detectIndent(bodyLinesFor(text, sectionName));

  // Preserve unmanaged body lines (keep them attached to their tick).
  const preserved = [];
  for (const line of bodyLinesFor(text, sectionName)) {
    const parsed = parseBodyLine(line);
    if (!parsed) continue;
    if (parsed.type === "N") continue;
    if (parsed.type === "S" && Number(parsed.rest.split(/\s+/)[0]) === 2) continue;
    if (parsed.type === "E" && soloMarkerKind(`E ${parsed.rest}`)) continue;
    preserved.push({ tick: parsed.tick, order: 3, text: `${indent}${parsed.tick} = ${parsed.type} ${parsed.rest}`.replace(/\s+$/, "") });
  }

  const entries = [...preserved];

  // Notes (order 0). Avoid duplicate-lane / clashing data is handled upstream.
  for (const note of doc.notes) {
    if (!note.open && note.lanes.length === 0) continue;
    for (const text of noteLinesForTick(note, indent)) {
      entries.push({ tick: note.tick, order: 0, text });
    }
  }

  // Star power (order 1) and solo markers (order 2).
  for (const range of doc.ranges) {
    if (range.endTick <= range.startTick) continue;
    if (range.kind === "starPower") {
      entries.push({ tick: range.startTick, order: 1, text: `${indent}${range.startTick} = S 2 ${range.endTick - range.startTick}` });
    } else if (range.kind === "solo") {
      entries.push({ tick: range.startTick, order: 2, text: `${indent}${range.startTick} = E solo` });
      entries.push({ tick: range.endTick, order: 2, text: `${indent}${range.endTick} = E soloend` });
    }
  }

  entries.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const bodyOut = entries.map((entry) => entry.text);

  const lines = text.split(/\r?\n/);
  const section = findSection(lines, sectionName);
  if (section) {
    const before = lines.slice(0, section.bodyStart);
    const after = lines.slice(section.bodyEnd);
    return cleanStarPower([...before, ...bodyOut, ...after].join("\n"));
  }
  const trimmed = text.replace(/\s*$/, "");
  return cleanStarPower(`${trimmed}\n[${sectionName}]\n{\n${bodyOut.join("\n")}\n}\n`);
}

function playableNoteCount(doc) {
  return doc.notes.filter((note) => note.open || note.lanes.length > 0).length;
}

// Suggests the next draft name for editing a source take, e.g.
// "Fretformer Edit 1". Existing draft names increment their counter.
export function nextEditName(sourceVersion, existingNames = []) {
  const base = String(sourceVersion?.name || "Take").replace(/\s+Edit\s+\d+$/i, "").trim();
  let n = 1;
  const taken = new Set(existingNames);
  while (taken.has(`${base} Edit ${n}`)) n += 1;
  return `${base} Edit ${n}`;
}

// Builds a non-destructive edited draft version from a source version and the
// edited chart text, preserving timing/provenance metadata.
export function makeEditedVersion(sourceVersion, chartText, name, doc = null, versions = []) {
  const now = Date.now();
  const noteCount = doc ? playableNoteCount(doc) : sourceVersion?.meta?.noteCount || 0;
  return {
    id: newVersionId("edit"),
    name: name || nextEditName(sourceVersion),
    source: "generated",
    status: "draft",
    parentId: sourceVersion?.id || "imported",
    createdAt: now,
    updatedAt: now,
    settings: {
      ...(sourceVersion?.settings || {}),
      model: "Edited",
    },
    meta: {
      ...(sourceVersion?.meta || {}),
      noteCount,
      durationSec: sourceVersion?.meta?.durationSec || doc?.durationSec || 0,
      edited: true,
      chartProvenance: chartProvenance(sourceVersion, versions),
      editedFromId: sourceVersion?.id || null,
      editCount: (Number(sourceVersion?.meta?.editCount) || 0) + 1,
      // Preserve timing / source-audio identity so the draft stays compatible
      // with its siblings for final-chart assembly.
      ...sourceVariantMeta(sourceVersion),
      analysisAudioSha256: sourceVersion?.meta?.analysisAudioSha256,
      analysisAudioPath: sourceVersion?.meta?.analysisAudioPath,
      timingDetector: sourceVersion?.meta?.timingDetector,
      timingRaw: sourceVersion?.meta?.timingRaw,
      timingSmoothing: sourceVersion?.meta?.timingSmoothing,
    },
    provenance: {
      ...(sourceVersion?.provenance || {}),
      editedFromId: sourceVersion?.id || null,
      editCreatedAt: now,
    },
    chart: { text: chartText },
    editHistory: editHistoryFromDoc(doc),
  };
}

// Updates an existing edited draft in place (keeps id/createdAt/edit lineage).
export function updateEditedVersion(draftVersion, chartText, doc = null) {
  return {
    ...draftVersion,
    updatedAt: Date.now(),
    meta: {
      ...(draftVersion.meta || {}),
      noteCount: doc ? playableNoteCount(doc) : draftVersion.meta?.noteCount || 0,
      edited: true,
    },
    chart: { text: chartText },
    editHistory: doc ? editHistoryFromDoc(doc) : draftVersion.editHistory || null,
  };
}
