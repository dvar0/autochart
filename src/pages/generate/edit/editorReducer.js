// Reducer + history for the piano-roll editor. The editor doc (parsed by
// chartEditor.parseEditableChart) is the source of truth; every committed
// operation snapshots the previous doc for undo. Drag gestures are committed
// as a single action on pointerup, so history stays one-entry-per-gesture.
//
// The Inpaint tab's picked bars (`regions`) share that history: building a
// custom pick takes work, so picking is undoable like an edit. A history entry
// is { doc, regions }; a pick-only entry keeps the same doc.
//
// `doc.touched` lists the ticks changed by hand (sorted). Regenerating bars
// that hold any asks before replacing them; a regenerate clears its bars.

import { cloneEditorDoc, quantizeTick, snapTicks, wholeSpan } from "./chartEditor.js";

const HISTORY_CAP = 100;

export function createEditorState(doc) {
  return {
    doc,
    selectedNoteIds: [],
    selectedRangeIds: [],
    regions: [],
    past: [],
    future: [],
    revision: 0,
  };
}

function clampLane(lane) {
  return Math.max(0, Math.min(4, lane));
}

// Merges notes that share a tick into one chord note, enforcing open/fret
// exclusivity and lane de-duplication.
function mergeNotesAtSameTick(notes) {
  const byTick = new Map();
  for (const note of notes) {
    const existing = byTick.get(note.tick);
    if (!existing) {
      byTick.set(note.tick, { ...note, lanes: [...note.lanes], sustainsByLane: { ...note.sustainsByLane } });
      continue;
    }
    for (const lane of note.lanes) if (!existing.lanes.includes(lane)) existing.lanes.push(lane);
    existing.sustainsByLane = { ...existing.sustainsByLane, ...note.sustainsByLane };
    existing.open = existing.open || note.open;
    existing.tap = existing.tap || note.tap;
    existing.force = existing.force || note.force;
  }
  const out = [];
  for (const note of byTick.values()) {
    if (note.open && note.lanes.length) {
      note.open = false;
      delete note.sustainsByLane.open;
    }
    note.lanes = [...new Set(note.lanes)].sort((a, b) => a - b);
    // Drop stale per-lane sustains for lanes that no longer exist.
    const clean = {};
    if (note.open) clean.open = note.sustainsByLane.open || 0;
    for (const lane of note.lanes) clean[lane] = note.sustainsByLane[lane] || 0;
    note.sustainsByLane = clean;
    out.push(note);
  }
  out.sort((a, b) => a.tick - b.tick);
  return out;
}

function withNotes(doc, notes) {
  return { ...doc, notes: mergeNotesAtSameTick(notes) };
}

function paintGameplayFlag(note, flag, enabled) {
  if (flag === "tap") return { ...note, tap: enabled, force: enabled ? false : note.force };
  if (flag === "force") return { ...note, force: enabled, tap: enabled ? false : note.tap };
  return note;
}

function makeRangeId(kind) {
  return `${kind === "solo" ? "solo" : "sp"}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function normalizeRanges(ranges, preferredId = "") {
  const groups = new Map();
  for (const range of ranges) {
    const span = wholeSpan(range.startTick, range.endTick);
    if (!span) continue;
    const clean = { ...range, ...span };
    const group = groups.get(clean.kind) || [];
    group.push(clean);
    groups.set(clean.kind, group);
  }

  const merged = [];
  for (const [kind, group] of groups) {
    group.sort((a, b) => a.startTick - b.startTick || a.endTick - b.endTick);
    let current = null;
    for (const range of group) {
      if (!current || range.startTick > current.endTick) {
        if (current) merged.push(current);
        current = { ...range, kind };
        continue;
      }
      current.startTick = Math.min(current.startTick, range.startTick);
      current.endTick = Math.max(current.endTick, range.endTick);
      if (range.id === preferredId || (current.id !== preferredId && range.startTick < current.startTick)) {
        current.id = range.id;
      }
    }
    if (current) merged.push(current);
  }
  return merged.sort((a, b) => a.startTick - b.startTick || a.endTick - b.endTick || a.kind.localeCompare(b.kind));
}

function nextFreeTick(tick, usedTicks, step) {
  let next = Math.max(0, tick);
  while (usedTicks.has(next)) next += step;
  usedTicks.add(next);
  return next;
}

const snapshot = (state) => ({ doc: state.doc, regions: state.regions });

const sameRegions = (a, b) =>
  a.length === b.length && a.every((r, i) => r.startTick === b[i].startTick && r.endTick === b[i].endTick);

// Pushes the current doc onto the undo stack and applies a producer.
function commit(state, nextDoc) {
  const past = [...state.past, snapshot(state)];
  if (past.length > HISTORY_CAP) past.shift();
  return { ...state, doc: nextDoc, past, future: [], revision: state.revision + 1 };
}

function applyOperation(state, action) {
  const doc = state.doc;
  switch (action.type) {
    case "moveNotes": {
      const ids = new Set(action.ids);
      const deltaTick = action.deltaTick || 0;
      const deltaLane = action.deltaLane || 0;
      if (!ids.size || (!deltaTick && !deltaLane)) return state;
      const moved = doc.notes.map((note) => {
        if (!ids.has(note.id)) return note;
        const tick = Math.max(0, note.tick + deltaTick);
        if (note.open || !deltaLane) return { ...note, tick };
        const lanes = [];
        const sustainsByLane = {};
        for (const lane of note.lanes) {
          const next = clampLane(lane + deltaLane);
          if (!lanes.includes(next)) {
            lanes.push(next);
            sustainsByLane[next] = note.sustainsByLane[lane] || 0;
          }
        }
        return { ...note, tick, lanes, sustainsByLane };
      });
      return commit(state, withNotes(doc, moved));
    }
    case "deleteNotes": {
      const ids = new Set(action.ids);
      if (!ids.size) return state;
      const notes = doc.notes.filter((note) => !ids.has(note.id));
      return { ...commit(state, withNotes(doc, notes)), selectedNoteIds: [] };
    }
    case "eraseGesture": {
      const ids = new Set(action.ids || []);
      const rangeIds = new Set(action.rangeIds || []);
      const sustainCuts = new Map((action.sustainCuts || []).map((cut) => [cut.id, Math.max(0, Math.round(cut.sustain || 0))]));
      const rangeCuts = new Map((action.rangeCuts || []).map((cut) => [cut.id, Math.max(0, Math.round(cut.endTick || 0))]));
      if (!ids.size && !rangeIds.size && !sustainCuts.size && !rangeCuts.size) return state;
      const notes = doc.notes
        .filter((note) => !ids.has(note.id))
        .map((note) => {
          if (!sustainCuts.has(note.id)) return note;
          const value = sustainCuts.get(note.id);
          const sustainsByLane = {};
          if (note.open) sustainsByLane.open = value;
          for (const lane of note.lanes) sustainsByLane[lane] = value;
          return { ...note, sustainsByLane };
        });
      const ranges = doc.ranges
        .filter((range) => !rangeIds.has(range.id))
        .map((range) => {
          if (!rangeCuts.has(range.id)) return range;
          const endTick = Math.max(range.startTick, Math.min(range.endTick, rangeCuts.get(range.id)));
          return { ...range, endTick };
        })
        .filter((range) => range.endTick > range.startTick);
      const nextDoc = withNotes({ ...doc, ranges }, notes);
      return {
        ...commit(state, nextDoc),
        selectedNoteIds: pruneNoteSelection(state.selectedNoteIds, nextDoc),
        selectedRangeIds: pruneRangeSelection(state.selectedRangeIds, nextDoc),
      };
    }
    case "addNote": {
      const tick = Math.max(0, action.tick);
      const lane = action.lane; // 0-4 or "open"
      const sustain = Math.max(0, action.sustain || 0);
      const existing = doc.notes.find((note) => note.tick === tick);
      let notes;
      if (existing) {
        const note = { ...existing, lanes: [...existing.lanes], sustainsByLane: { ...existing.sustainsByLane } };
        if (lane === "open") {
          note.open = true;
          note.lanes = [];
          note.sustainsByLane = { open: sustain };
        } else {
          note.open = false;
          if (!note.lanes.includes(lane)) note.lanes.push(lane);
          note.sustainsByLane[lane] = sustain;
        }
        notes = doc.notes.map((n) => (n.id === existing.id ? note : n));
      } else {
        const note = {
          id: `note_${tick}_${Math.random().toString(36).slice(2, 7)}`,
          tick,
          lanes: lane === "open" ? [] : [lane],
          open: lane === "open",
          tap: false,
          force: false,
          sustainsByLane: lane === "open" ? { open: sustain } : { [lane]: sustain },
        };
        notes = [...doc.notes, note];
      }
      return commit(state, withNotes(doc, notes));
    }
    case "removeLane": {
      // One fret off a chord (the stage's right-click); the last one, or an
      // open note, takes the note.
      const note = doc.notes.find((n) => n.id === action.id);
      if (!note) return state;
      const keep = action.lane === "open" ? [] : note.lanes.filter((lane) => lane !== action.lane);
      if (keep.length === note.lanes.length && action.lane !== "open") return state;
      let notes;
      if (!keep.length) notes = doc.notes.filter((n) => n.id !== note.id);
      else {
        const sustainsByLane = {};
        for (const lane of keep) sustainsByLane[lane] = note.sustainsByLane[lane] || 0;
        notes = doc.notes.map((n) => (n.id === note.id ? { ...note, lanes: keep, sustainsByLane } : n));
      }
      const nextDoc = withNotes(doc, notes);
      return { ...commit(state, nextDoc), selectedNoteIds: pruneNoteSelection(state.selectedNoteIds, nextDoc) };
    }
    case "toggleTap": {
      const ids = new Set(action.ids);
      if (!ids.size) return state;
      const notes = doc.notes.map((note) => (ids.has(note.id) ? paintGameplayFlag(note, "tap", !note.tap) : note));
      return commit(state, { ...doc, notes });
    }
    case "toggleForce": {
      const ids = new Set(action.ids);
      if (!ids.size) return state;
      const notes = doc.notes.map((note) => (ids.has(note.id) ? paintGameplayFlag(note, "force", !(note.force && !note.tap)) : note));
      return commit(state, { ...doc, notes });
    }
    case "paintNoteFlag": {
      const ids = new Set(action.ids);
      if (!ids.size) return state;
      const notes = doc.notes.map((note) => (ids.has(note.id) ? paintGameplayFlag(note, action.flag, Boolean(action.enabled)) : note));
      return commit(state, { ...doc, notes });
    }
    case "setSustain": {
      // Sets a shared sustain length across the note's lanes (clamped >= 0).
      const value = Math.max(0, Math.round(action.sustain || 0));
      const notes = doc.notes.map((note) => {
        if (note.id !== action.id) return note;
        const sustainsByLane = {};
        if (note.open) sustainsByLane.open = value;
        for (const lane of note.lanes) sustainsByLane[lane] = value;
        return { ...note, sustainsByLane };
      });
      return commit(state, { ...doc, notes });
    }
    case "quantizeSelection": {
      const ids = new Set(action.ids?.length ? action.ids : doc.notes.map((n) => n.id));
      const notes = doc.notes.map((note) =>
        ids.has(note.id) ? { ...note, tick: quantizeTick(note.tick, doc.resolution, action.snap) } : note
      );
      return commit(state, withNotes(doc, notes));
    }
    case "splitChords": {
      const ids = new Set(action.ids || []);
      if (!ids.size) return state;
      const step = snapTicks(doc.resolution, action.snap) || Math.max(1, Math.round(doc.resolution / 4));
      const usedTicks = new Set(doc.notes.filter((note) => !ids.has(note.id)).map((note) => note.tick));
      const notes = [];
      let changed = false;
      for (const note of doc.notes) {
        if (!ids.has(note.id) || note.open || note.lanes.length <= 1) {
          notes.push(note);
          continue;
        }
        changed = true;
        for (const [index, lane] of [...note.lanes].sort((a, b) => a - b).entries()) {
          const tick = nextFreeTick(note.tick + step * index, usedTicks, step);
          notes.push({
            ...note,
            id: `${note.id}_split_${lane}_${Math.random().toString(36).slice(2, 6)}`,
            tick,
            lanes: [lane],
            open: false,
            sustainsByLane: { [lane]: note.sustainsByLane[lane] || 0 },
          });
        }
      }
      if (!changed) return state;
      return { ...commit(state, withNotes(doc, notes)), selectedNoteIds: [] };
    }
    case "addRange": {
      const span = wholeSpan(action.startTick, action.endTick);
      if (!span) return state;
      const range = { id: makeRangeId(action.kind), kind: action.kind, ...span };
      const ranges = normalizeRanges([...doc.ranges, range], range.id);
      return { ...commit(state, { ...doc, ranges }), selectedRangeIds: [range.id] };
    }
    case "updateRange": {
      const ranges = normalizeRanges(doc.ranges.map((range) => {
        if (range.id !== action.id) return range;
        const startTick = Number(action.startTick ?? range.startTick);
        const endTick = Number(action.endTick ?? range.endTick);
        return Number.isFinite(startTick) && Number.isFinite(endTick) ? { ...range, startTick, endTick } : range;
      }), action.id);
      const nextDoc = { ...doc, ranges };
      return { ...commit(state, nextDoc), selectedRangeIds: pruneRangeSelection(state.selectedRangeIds, nextDoc) };
    }
    case "deleteRanges": {
      const ids = new Set(action.ids);
      if (!ids.size) return state;
      const ranges = doc.ranges.filter((range) => !ids.has(range.id));
      return { ...commit(state, { ...doc, ranges }), selectedRangeIds: [] };
    }
    // Redo records live on the doc so undo/redo restores which try is showing.
    // Star power and solo ranges inside an area are left alone.
    // One record per section (or per unsectioned span): { id, label, region,
    // original, takes, seams, takeRuns, runPicks, picked, active, matchedWith }.
    // active -1 is the original. Each press of Inpaint is a run in `doc.runs`
    // ({ id, at }); takeRuns names the run of each try, and runPicks[run] is
    // { index, matchedWith }: the try that run chose (matchedWith: the
    // partners it was matched to, see alike.js). An area is { region, entry, tries, ... }:
    // the bars that were inpainted and the record they join. Its tries are
    // added to that record, each one the record's current notes with the
    // area's bars swapped in, so earlier tries are never lost. A record over
    // other records' bars (older saves) replaces them; its original keeps
    // their originals.
    case "applyRedo": {
      const areas = action.areas || [];
      if (!areas.length) return state;
      let redos = doc.redos || [];
      let notes = doc.notes;
      const run = { id: `run_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, at: Date.now() };
      for (const area of areas) {
        const { region } = area;
        const entry = area.entry || region;
        const inRegion = (note) => note.tick >= region.startTick && note.tick < region.endTick;
        const inEntry = (note) => note.tick >= entry.startTick && note.tick < entry.endTick;
        let record = redos.find((r) => r.region.startTick === entry.startTick && r.region.endTick === entry.endTick);
        if (!record) {
          const older = redos.filter((r) => r.region.startTick < entry.endTick && entry.startTick < r.region.endTick);
          const underOlder = (note) => older.some((r) => note.tick >= r.region.startTick && note.tick < r.region.endTick);
          record = {
            id: `redo_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
            label: area.label || "",
            region: entry,
            original: [...notes.filter((n) => inEntry(n) && !underOlder(n)), ...older.flatMap((r) => r.original.filter(inEntry))],
            takes: [],
            seams: [],
            takeRuns: [],
            runPicks: {},
          };
          redos = [...redos.filter((r) => !older.includes(r)), record];
        }
        const around = notes.filter((n) => inEntry(n) && !inRegion(n));
        const tries = area.tries.map((tryNotes) => [...around, ...tryNotes.filter(inRegion)].sort((a, b) => a.tick - b.tick));
        const at = record.takes.length + area.pick;
        const next = {
          ...record,
          takes: [...record.takes, ...tries],
          seams: [...record.seams, ...area.seams],
          takeRuns: [...(record.takeRuns || []), ...tries.map(() => run.id)],
          runPicks: { ...record.runPicks, [run.id]: { index: at, matchedWith: area.matchedWith || null } },
          picked: at,
          active: at,
          matchedWith: area.matchedWith || null,
        };
        redos = redos.map((r) => (r === record ? next : r));
        notes = [...notes.filter((n) => !inEntry(n)), ...next.takes[at]];
      }
      redos = [...redos].sort((a, b) => a.region.startTick - b.region.startTick);
      const runs = [...(doc.runs || []), run];
      const nextDoc = untouchRegions(withNotes({ ...doc, redos, runs }, notes), areas.map((area) => area.region));
      return { ...commit(state, nextDoc), selectedNoteIds: [] };
    }
    // picks: [{ redoId, index }], applied as one step.
    case "pickRedoTakes": {
      let redos = doc.redos || [];
      let notes = doc.notes;
      const regions = [];
      for (const { redoId, index } of action.picks || []) {
        const redo = redos.find((r) => r.id === redoId);
        if (!redo || redo.active === index) continue;
        const notesFor = index < 0 ? redo.original : redo.takes[index];
        if (!notesFor) continue;
        const inArea = (note) => note.tick >= redo.region.startTick && note.tick < redo.region.endTick;
        notes = [...notes.filter((n) => !inArea(n)), ...notesFor];
        redos = redos.map((r) => (r.id === redo.id ? { ...r, active: index } : r));
        regions.push(redo.region);
      }
      if (!regions.length) return state;
      return { ...commit(state, untouchRegions(withNotes({ ...doc, redos }, notes), regions)), selectedNoteIds: [] };
    }
    default:
      return state;
  }
}

// Note changes made by hand. Star power and solo ranges are left out: a
// regenerate never replaces them.
const HAND_EDITS = new Set([
  "moveNotes", "deleteNotes", "eraseGesture", "addNote", "removeLane", "toggleTap", "toggleForce",
  "paintNoteFlag", "setSustain", "quantizeSelection", "splitChords",
]);

function noteSignature(note) {
  const sustains = Object.entries(note.sustainsByLane).sort().map(([lane, len]) => `${lane}:${len}`).join(",");
  return `${note.tick}|${note.lanes.join("")}|${note.open ? 1 : 0}${note.tap ? 1 : 0}${note.force ? 1 : 0}|${sustains}`;
}

// Adds the ticks whose notes differ between two docs to `touched`.
function withTouched(before, after) {
  const counts = new Map();
  for (const note of before.notes) {
    const key = noteSignature(note);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const ticks = new Set(before.touched || []);
  for (const note of after.notes) {
    const key = noteSignature(note);
    const left = counts.get(key) || 0;
    if (left) counts.set(key, left - 1);
    else ticks.add(note.tick);
  }
  for (const [key, left] of counts) if (left) ticks.add(Number(key.slice(0, key.indexOf("|"))));
  return { ...after, touched: [...ticks].sort((a, b) => a - b) };
}

function untouchRegions(doc, regions) {
  if (!doc.touched?.length) return doc;
  return { ...doc, touched: doc.touched.filter((tick) => !regions.some((r) => tick >= r.startTick && tick < r.endTick)) };
}

// The bars among `regions` that hold hand edits.
export function handEditedRegions(doc, regions) {
  const touched = doc?.touched || [];
  if (!touched.length) return [];
  return regions.filter((r) => touched.some((tick) => tick >= r.startTick && tick < r.endTick));
}

function trackHandEdits(state, next, action) {
  if (next === state || !HAND_EDITS.has(action.type) || next.doc === state.doc) return next;
  return { ...next, doc: withTouched(state.doc, next.doc) };
}

// Action types that mutate the chart and therefore need a draft + dirty flag.
const EDITOR_MUTATING = new Set([
  "moveNotes", "deleteNotes", "addNote", "removeLane", "toggleTap", "toggleForce", "paintNoteFlag", "setSustain",
  "quantizeSelection", "splitChords", "eraseGesture", "addRange", "updateRange", "deleteRanges", "deleteSelection",
  "applyRedo", "pickRedoTakes", "undo", "redo",
]);

// Whether a change alters the chart (not just the selection or a no-op), so
// it needs saving.
export function editorChangeMutates(editorState, change) {
  if (!EDITOR_MUTATING.has(change.type)) return false;
  // Undoing a pick alone leaves the chart as it is: nothing to save.
  if (change.type === "undo") return editorState.past.at(-1)?.doc !== undefined && editorState.past.at(-1).doc !== editorState.doc;
  if (change.type === "redo") return editorState.future[0]?.doc !== undefined && editorState.future[0].doc !== editorState.doc;
  if (change.type === "deleteSelection") {
    return editorState.selectedNoteIds.length > 0 || editorState.selectedRangeIds.length > 0;
  }
  if (change.type === "deleteNotes" || change.type === "toggleTap" || change.type === "toggleForce" || change.type === "paintNoteFlag") {
    return Boolean(change.ids?.length);
  }
  if (change.type === "eraseGesture") return Boolean(change.ids?.length || change.rangeIds?.length || change.sustainCuts?.length || change.rangeCuts?.length);
  if (change.type === "splitChords") {
    const ids = new Set(change.ids || []);
    return Boolean(editorState.doc?.notes.some((note) => ids.has(note.id) && !note.open && note.lanes.length > 1));
  }
  if (change.type === "deleteRanges") return Boolean(change.ids?.length);
  if (change.type === "moveNotes") return Boolean(change.ids?.length && (change.deltaTick || change.deltaLane));
  if (change.type === "setSustain") return Boolean(change.id);
  return true;
}

export function editorReducer(state, action) {
  switch (action.type) {
    case "replaceDoc":
      return createEditorState(action.doc);
    case "setRegions": {
      const regions = action.regions || [];
      if (sameRegions(regions, state.regions)) return state;
      const past = [...state.past, snapshot(state)];
      if (past.length > HISTORY_CAP) past.shift();
      return { ...state, regions, past, future: [] };
    }
    case "select": {
      const notes = action.additive
        ? toggleMembership(state.selectedNoteIds, action.noteIds || [])
        : action.noteIds || [];
      const ranges = action.additive
        ? toggleMembership(state.selectedRangeIds, action.rangeIds || [])
        : action.rangeIds || [];
      return { ...state, selectedNoteIds: notes, selectedRangeIds: ranges };
    }
    case "clearSelection":
      return { ...state, selectedNoteIds: [], selectedRangeIds: [] };
    case "deleteSelection": {
      let next = state;
      if (state.selectedRangeIds.length) {
        next = applyOperation(next, { type: "deleteRanges", ids: state.selectedRangeIds });
      }
      if (state.selectedNoteIds.length) {
        next = trackHandEdits(next, applyOperation(next, { type: "deleteNotes", ids: state.selectedNoteIds }), { type: "deleteNotes" });
      }
      return next;
    }
    case "undo": {
      if (!state.past.length) return state;
      const past = [...state.past];
      const { doc: previous, regions } = past.pop();
      return {
        ...state,
        doc: previous,
        regions,
        past,
        future: [snapshot(state), ...state.future].slice(0, HISTORY_CAP),
        revision: state.revision + 1,
        selectedNoteIds: pruneNoteSelection(state.selectedNoteIds, previous),
        selectedRangeIds: pruneRangeSelection(state.selectedRangeIds, previous),
      };
    }
    case "redo": {
      if (!state.future.length) return state;
      const [{ doc: next, regions }, ...rest] = state.future;
      return {
        ...state,
        doc: next,
        regions,
        past: [...state.past, snapshot(state)].slice(-HISTORY_CAP),
        future: rest,
        revision: state.revision + 1,
        selectedNoteIds: pruneNoteSelection(state.selectedNoteIds, next),
        selectedRangeIds: pruneRangeSelection(state.selectedRangeIds, next),
      };
    }
    default:
      return trackHandEdits(state, applyOperation(state, action), action);
  }
}

function toggleMembership(current, incoming) {
  const set = new Set(current);
  for (const id of incoming) {
    if (set.has(id)) set.delete(id);
    else set.add(id);
  }
  return [...set];
}

function pruneNoteSelection(ids, doc) {
  const present = new Set(doc.notes.map((n) => n.id));
  return ids.filter((id) => present.has(id));
}

function pruneRangeSelection(ids, doc) {
  const present = new Set(doc.ranges.map((r) => r.id));
  return ids.filter((id) => present.has(id));
}

export { cloneEditorDoc };
