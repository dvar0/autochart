import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addHit,
  hitAt,
  hitCount,
  moveHits,
  pasteHits,
  quantize,
  readDrumDoc,
  removeHits,
  setCymbal,
  setDouble,
  setDynamic,
  toggleRange,
  writeDrumDoc,
} from "../../../lib/chart/drumEdit.js";
import { pickPartTake } from "../partTakes.js";
import { duplicateOffset, snapTicks } from "../edit/chartEditor.js";
import useStagePlacing from "../useStagePlacing.js";
import { barEndTick, barIndexAt, buildBarGrid, loopSpanAt, sectionEventsFor, sectionsFromDoc } from "../edit/editRegions.js";
import { versionLeadInMs } from "../../../../shared/projectFile.js";
import { loopMarkIndexAt } from "../edit/rollFrame.js";
import { fitGrid, editShortcut, pushHistory, travelHistory } from "../edit/editFrame.jsx";

// The drum rows, top to bottom: the highway's pads left to right turned on
// their side (red on top, green at the bottom), then the kick. A pad's lane is
// 0 red, 1 yellow, 2 blue, 3 green, the kick is "kick".
export const DRUM_ROWS = Object.freeze([0, 1, 2, 3, "kick"]);
export const rowOfLane = (lane) => (lane === "kick" ? 4 : lane);
export const laneOfRow = (row) => DRUM_ROWS[Math.max(0, Math.min(4, row))];
// Only yellow, blue and green pads have a cymbal.
export const canCymbal = (lane) => typeof lane === "number" && lane >= 1;

// A strip's blocks in one shape: star power, fills, rolls and swells are
// stored with a length, solos with an end.
export function rangesOf(doc) {
  const out = [];
  for (const kind of ["starPower", "fills", "rolls", "swells"]) {
    for (const range of doc?.[kind] || []) out.push({ id: range.id, kind, start: range.tick, end: range.tick + range.length });
  }
  for (const range of doc?.solos || []) out.push({ id: range.id, kind: "solos", start: range.tick, end: range.endTick });
  return out;
}

// The kinds toggleRange (and the rail) know ranges by.
export const RANGE_KINDS = Object.freeze({ starPower: "starPower", fills: "fills", rolls: "rolls", swells: "swells", solo: "solos" });
// What a hit can be besides normal: a ghost note or an accent. Pads only.
export const DYNAMICS = Object.freeze(["normal", "ghost", "accent"]);

// The drums Edit tab: the take's hits, edited a step at a time with undo.
// Every change is written back into the take's chart and saved at once (the
// first one makes an "Edit N" copy, as guitar edits do), so the stage always
// shows what's here.
export default function useDrumEditor(project, parts, highwayRef, active) {
  const drums = parts.drums;
  const { take, difficulty } = pickPartTake(drums, parts.editDifficulty);
  // Drums have no Inpaint; the tab is only "regen" for the frame before the
  // part switch moves it to Edit.
  const editable = project.workTab !== "regen";
  const sessionKey = take ? `${take.id}:${difficulty}` : "";

  const [session, setSession] = useState({ key: "", text: "", doc: null, past: [], future: [] });
  const [selected, setSelected] = useState([]);
  const [loopOn, setLoopOn] = useState(false);
  const [loopAnchor, setLoopAnchor] = useState(null);
  // The loop mark: a span of bars dragged on the roll's ruler.
  const [loopMarks, setLoopMarksState] = useState([]);
  const [helpOpen, setHelpOpen] = useState(false);
  const [view, setView] = useState(null);
  const rollApiRef = useRef(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const takeRef = useRef(take);
  takeRef.current = take;

  // A take picked in the deck (or another difficulty or song) starts a new
  // session; our own edited copy taking over from its source keeps ours.
  useEffect(() => {
    if (!take) return;
    const current = sessionRef.current;
    if (current.key === sessionKey) return;
    const text = take.chart?.text || "";
    let doc = null;
    try {
      doc = text ? readDrumDoc(text, difficulty) : null;
    } catch {
      doc = null;
    }
    const fresh = { key: sessionKey, text, doc, past: [], future: [] };
    sessionRef.current = fresh;
    setSession(fresh);
    setSelected([]);
    setLoopOn(false);
    setLoopMarksState([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);

  const current = session.key === sessionKey ? session : null;
  const doc = current?.doc || null;
  const resolution = doc?.resolution || 192;
  const hits = useMemo(() => (doc ? [...doc.hits].sort((a, b) => a.tick - b.tick) : []), [doc]);
  const ranges = useMemo(() => rangesOf(doc), [doc]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const selectedHits = useMemo(() => hits.filter((hit) => selectedSet.has(hit.id)), [hits, selectedSet]);

  const [snapPick, setSnap] = useState("1/16");
  const snap = fitGrid(resolution, snapPick);
  // What a click adds: a tom or a cymbal on yellow, blue and green, a 1x or
  // 2x kick.
  const [newHit, setNewHit] = useState({ cymbal: false, double: false });

  const durationSec = take?.meta?.durationSec || 0;
  const songEndTick = useMemo(() => {
    if (!doc) return 0;
    const lastHit = hits.length ? hits[hits.length - 1].tick : 0;
    return Math.ceil(Math.max(
      doc.endTick || 0,
      lastHit + resolution * 4,
      durationSec ? doc.tempoMap.secondsToTick(durationSec) : 0,
    ));
  }, [doc, hits, resolution, durationSec]);
  const timeSignatures = doc?.tempoMap?.timeSignatures;
  const bars = useMemo(
    () => (doc ? buildBarGrid({ resolution, sync: { timeSignatures } }, songEndTick) : []),
    [doc, resolution, timeSignatures, songEndTick],
  );
  // A generated drum take has no section markers of its own, so the song's
  // show (parts.songSections), on this take's beat map.
  const sections = useMemo(() => {
    if (!doc) return [];
    const own = (doc.sections || []).map((section) => ({ tick: section.tick, text: `section ${section.name}` }));
    return sectionsFromDoc({ events: sectionEventsFor(own, parts.songSections?.list, current?.text, versionLeadInMs(take)) }, songEndTick, bars);
  }, [doc, parts.songSections, current?.text, take, songEndTick, bars]);

  // ── editing ─────────────────────────────────────────────────────────
  const saveChart = drums.saveChart;
  // One step: run `op` on the doc; a change goes in the history and is saved.
  const apply = useCallback((op) => {
    const state = sessionRef.current;
    const source = takeRef.current;
    if (!state.doc || !source || !editable) return false;
    // The edited copy hasn't taken over yet (a second change in the same
    // moment): wait, rather than make another copy.
    if (state.key !== `${source.id}:${difficulty}`) return false;
    let next = null;
    try {
      next = op(state.doc);
    } catch (err) {
      console.error(err);
      return false;
    }
    if (!next || next === state.doc) return false;
    const text = writeDrumDoc(state.text, difficulty, next);
    const id = saveChart(source, text, difficulty);
    const updated = pushHistory(state, next, `${id || source.id}:${difficulty}`);
    sessionRef.current = updated;
    setSession(updated);
    // Hits that are gone leave the selection.
    const alive = new Set(next.hits.map((hit) => hit.id));
    setSelected((ids) => (ids.every((hitId) => alive.has(hitId)) ? ids : ids.filter((hitId) => alive.has(hitId))));
    return true;
  }, [difficulty, editable, saveChart]);

  const travel = useCallback((back) => {
    const state = sessionRef.current;
    const source = takeRef.current;
    const from = back ? state.past : state.future;
    if (!from.length || !source || state.key !== `${source.id}:${difficulty}`) return;
    const target = from[from.length - 1];
    const id = saveChart(source, writeDrumDoc(state.text, difficulty, target), difficulty);
    const updated = travelHistory(state, back, `${id || source.id}:${difficulty}`);
    sessionRef.current = updated;
    setSession(updated);
    const alive = new Set(target.hits.map((hit) => hit.id));
    setSelected((ids) => ids.filter((hitId) => alive.has(hitId)));
  }, [difficulty, saveChart]);

  const snapStep = useCallback(() => snapTicks(resolution, snap), [resolution, snap]);
  // A tick pulled onto the grid ("Free" keeps it).
  const snapTick = useCallback((tick) => {
    const step = snapTicks(resolution, snap);
    if (!step) return Math.max(0, Math.round(tick));
    return Math.max(0, Math.round(tick / step) * step);
  }, [resolution, snap]);

  const select = useCallback((ids, additive = false) => {
    setSelected((now) => {
      if (!additive) return ids;
      const next = new Set(now);
      for (const id of ids) {
        if (next.has(id)) next.delete(id);
        else next.add(id);
      }
      return [...next];
    });
  }, []);
  const clearSelection = useCallback(() => setSelected([]), []);

  // A hit added by a click, as New hit says; `other` (Alt) asks for the
  // other kind for that one click.
  const kindAt = useCallback((lane, tick, other = false) => {
    if (lane === "kick") return { cymbal: false, double: other ? !newHit.double : newHit.double };
    if (!canCymbal(lane)) return { cymbal: false, double: false };
    return { cymbal: other ? !newHit.cymbal : newHit.cymbal, double: false };
  }, [newHit]);

  const add = useCallback((tick, lane, other = false) => apply((d) => {
    const kind = kindAt(lane, tick, other);
    let next = addHit(d, tick, lane, { cymbal: kind.cymbal });
    if (next === d) return d;
    if (kind.double) {
      const made = next.hits.find((hit) => hit.tick === tick && hit.lane === "kick");
      if (made) next = setDouble(next, [made.id], true);
    }
    return next;
  }), [apply, kindAt]);

  const remove = useCallback((ids) => apply((d) => removeHits(d, ids)), [apply]);
  const move = useCallback((ids, deltaTick, deltaLane) => apply((d) => moveHits(d, ids, deltaTick, deltaLane)), [apply]);

  // Copy and paste: the copied hits keep their spacing and land from the
  // playhead, on the grid, as the new selection.
  const clipRef = useRef([]);
  const copy = useCallback(() => {
    if (!selectedHits.length) return false;
    const first = selectedHits[0].tick;
    clipRef.current = selectedHits.map((hit) => ({ ...hit, tick: hit.tick - first }));
    return true;
  }, [selectedHits]);
  const paste = useCallback(() => {
    if (!clipRef.current.length || !doc) return false;
    const at = snapTick(doc.tempoMap.secondsToTick(highwayRef.current?.getTime?.() ?? 0));
    let ids = [];
    const done = apply((d) => {
      const result = pasteHits(d, clipRef.current.map((hit) => ({ ...hit, tick: hit.tick + at })));
      ids = result.ids;
      return result.doc;
    });
    if (done) setSelected(ids);
    return done;
  }, [doc, snapTick, highwayRef, apply]);
  // Duplicate: a copy of the picked hits right after them (their span plus a
  // grid step, on the grid), picked in their place. One undo step.
  const duplicate = useCallback(() => {
    if (!selectedHits.length || !doc) return false;
    const ticks = selectedHits.map((hit) => hit.tick);
    const first = Math.min(...ticks);
    const offset = duplicateOffset(Math.max(...ticks) - first, snapTicks(resolution, snap), resolution);
    let ids = [];
    const done = apply((d) => {
      const result = pasteHits(d, selectedHits.map((hit) => ({ ...hit, tick: hit.tick + offset })));
      ids = result.ids;
      return result.doc;
    });
    if (done) setSelected(ids);
    return done;
  }, [selectedHits, doc, resolution, snap, apply]);
  // The arrows: left and right a grid step, up and down a pad row (a kick
  // stays the kick).
  const nudge = useCallback((dir) => {
    if (!selected.length) return false;
    const step = snapStep() || Math.max(1, Math.round(resolution / 16));
    if (dir === "left" || dir === "right") return move(selected, dir === "left" ? -step : step, 0);
    return move(selected, 0, dir === "up" ? -1 : 1);
  }, [selected, snapStep, resolution, move]);
  const flip = useCallback((id) => {
    const hit = doc?.hits.find((item) => item.id === id);
    if (!hit) return false;
    if (hit.lane === "kick") return apply((d) => setDouble(d, [id], "toggle"));
    if (!canCymbal(hit.lane)) return false;
    return apply((d) => setCymbal(d, [id], "toggle"));
  }, [doc, apply]);

  // A strip's block made, stretched, moved or taken away (the toggle that
  // covers a span puts it in or takes it out).
  const paintRange = useCallback((kind, start, end) => (
    end > start ? apply((d) => toggleRange(d, kind, start, end)) : false
  ), [apply]);
  const reshapeRange = useCallback((range, start, end) => {
    if (end <= start || (start === range.start && end === range.end)) return false;
    return apply((d) => toggleRange(toggleRange(d, range.kind, range.start, range.end), range.kind, start, end));
  }, [apply]);
  // A right-drag's sweep: the hits and the blocks it crossed, in one step.
  const erase = useCallback((ids, blocks = []) => apply((d) => {
    let next = ids.length ? removeHits(d, ids) : d;
    for (const range of blocks) next = toggleRange(next, range.kind, range.start, range.end);
    return next;
  }), [apply]);

  // ── tools ───────────────────────────────────────────────────────────
  const inRange = useCallback((hit, kind) => ranges.some((range) => range.kind === kind && hit.tick >= range.start && hit.tick < range.end), [ranges]);
  // What a tool would do to the picked hits, for the rail: whether it applies
  // and whether it's already on.
  const toolState = useCallback((id) => {
    if (!selectedHits.length) return { ok: false, on: false };
    if (id === "cymbal") {
      const pads = selectedHits.filter((hit) => canCymbal(hit.lane));
      return { ok: pads.length > 0, on: pads.length > 0 && pads.every((hit) => hit.cymbal) };
    }
    if (id === "double") {
      const kicks = selectedHits.filter((hit) => hit.lane === "kick");
      return { ok: kicks.length > 0, on: kicks.length > 0 && kicks.every((hit) => hit.double) };
    }
    if (DYNAMICS.includes(id)) {
      const pads = selectedHits.filter((hit) => hit.lane !== "kick");
      return { ok: pads.length > 0, on: pads.length > 0 && pads.every((hit) => (hit.dynamic || "normal") === id) };
    }
    const kind = RANGE_KINDS[id];
    if (kind) return { ok: true, on: selectedHits.every((hit) => inRange(hit, kind)) };
    return { ok: true, on: false };
  }, [selectedHits, inRange]);

  // The rail's Pads (tom or cymbal) and Kick (1x or 2x) rows: with hits
  // picked they show and change those hits (none lit when they differ, off
  // when none of the picked hits is on that row); with none, what a click
  // adds.
  const kindState = useCallback((row) => {
    if (!selectedHits.length) {
      return { ok: true, value: row === "pads" ? (newHit.cymbal ? "cymbal" : "tom") : (newHit.double ? "double" : "single") };
    }
    const pads = row === "pads";
    const some = selectedHits.filter((hit) => (pads ? canCymbal(hit.lane) : hit.lane === "kick"));
    if (!some.length) return { ok: false, value: null };
    const on = some.map((hit) => (pads ? hit.cymbal : hit.double));
    const value = on.every(Boolean) ? (pads ? "cymbal" : "double") : on.some(Boolean) ? null : (pads ? "tom" : "single");
    return { ok: true, value };
  }, [selectedHits, newHit]);
  const setKind = useCallback((row, value) => {
    const pads = row === "pads";
    const on = value === (pads ? "cymbal" : "double");
    if (!selectedHits.length) {
      setNewHit((now) => (pads ? { ...now, cymbal: on } : { ...now, double: on }));
      return true;
    }
    const ids = selectedHits.filter((hit) => (pads ? canCymbal(hit.lane) : hit.lane === "kick")).map((hit) => hit.id);
    if (!ids.length) return false;
    return apply((d) => (pads ? setCymbal(d, ids, on) : setDouble(d, ids, on)));
  }, [selectedHits, apply]);

  const tool = useCallback((id) => {
    const state = toolState(id);
    if (!state.ok) return false;
    const ids = selectedHits.map((hit) => hit.id);
    if (id === "cymbal") {
      const pads = selectedHits.filter((hit) => canCymbal(hit.lane)).map((hit) => hit.id);
      return apply((d) => setCymbal(d, pads, !state.on));
    }
    if (id === "double") {
      const kicks = selectedHits.filter((hit) => hit.lane === "kick").map((hit) => hit.id);
      return apply((d) => setDouble(d, kicks, !state.on));
    }
    if (DYNAMICS.includes(id)) {
      const pads = selectedHits.filter((hit) => hit.lane !== "kick").map((hit) => hit.id);
      // Off makes the hits normal, whichever mark they had.
      return apply((d) => (id === "normal" ? setDynamic(d, pads, "ghost", false) : setDynamic(d, pads, id)));
    }
    if (id === "quantize") return apply((d) => quantize(d, ids, snapStep() || Math.round(resolution / 4)));
    if (id === "delete") return remove(ids);
    const kind = RANGE_KINDS[id];
    if (kind) {
      const start = selectedHits[0].tick;
      const last = selectedHits[selectedHits.length - 1].tick;
      // Stops short of the next hit that isn't picked.
      const after = hits.find((hit) => hit.tick > last);
      const end = Math.min(last + Math.max(1, Math.round(resolution / 8)), after ? after.tick : Infinity);
      // Covered already, the span comes out; otherwise it goes in.
      return apply((d) => toggleRange(d, kind, start, Math.max(end, last + 1)));
    }
    return false;
  }, [toolState, selectedHits, apply, remove, snapStep, resolution, hits]);

  // ── playback ────────────────────────────────────────────────────────
  const seconds = useCallback((tick) => doc?.tempoMap?.tickToSeconds(tick) ?? 0, [doc]);
  const tickAtTime = useCallback((time) => doc?.tempoMap?.secondsToTick(time) ?? 0, [doc]);
  const seek = useCallback((time) => highwayRef.current?.seek?.(Math.max(0, time)), [highwayRef]);
  const seekTick = useCallback((tick) => seek(seconds(Math.max(0, tick))), [seek, seconds]);
  const togglePlay = useCallback(() => {
    const h = highwayRef.current;
    if (h?.isPlaying?.()) h.pause?.();
    else h?.play?.();
  }, [highwayRef]);

  const scrubResume = useRef(false);
  const scrub = useCallback((tick, phase) => {
    const h = highwayRef.current;
    if (phase === "start") {
      scrubResume.current = Boolean(h?.isPlaying?.());
      if (scrubResume.current) h.pause?.();
    }
    seekTick(tick);
    rollApiRef.current?.scrollToTick(tick);
    if (phase === "end" && scrubResume.current) {
      scrubResume.current = false;
      h?.play?.();
    }
  }, [highwayRef, seekTick]);

  const focusTick = useCallback((tick) => {
    rollApiRef.current?.scrollToTick(tick, "start");
    seekTick(tick);
  }, [seekTick]);

  // [ and ] jump to the start of the previous or next section; a press just
  // after one starts goes back past it, like a music player's back.
  const jumpSection = useCallback((dir) => {
    if (!doc || !sections.length) return;
    const now = tickAtTime(highwayRef.current?.getTime?.() ?? 0);
    const grace = resolution * 2;
    const starts = sections.map((section) => section.startTick);
    const target = dir > 0
      ? starts.find((start) => start > now + 1)
      : [...starts].reverse().find((start) => start < now - grace) ?? 0;
    if (target == null) return;
    focusTick(target);
  }, [doc, sections, tickAtTime, highwayRef, resolution, focusTick]);

  // The loops: each marked span played exactly, else the picked hits' bars (a
  // bar of run-in and run-out), else the section or the four bars the
  // playhead was in when Loop was pressed. The one that plays is the span
  // the playhead is in.
  const loops = useMemo(() => {
    if (!loopOn || !bars.length) return [];
    if (loopMarks.length) return loopMarks;
    if (selectedHits.length) {
      const first = barIndexAt(bars, selectedHits[0].tick);
      const last = barIndexAt(bars, selectedHits[selectedHits.length - 1].tick);
      return [{
        startTick: bars[Math.max(0, first - 1)],
        endTick: barEndTick(bars, Math.min(bars.length - 1, last + 1)),
      }];
    }
    return loopAnchor ? [loopAnchor] : [];
  }, [loopOn, bars, loopMarks, selectedHits, loopAnchor]);
  const loopsRef = useRef([]);
  loopsRef.current = loops;
  useEffect(() => {
    if (!active || !loopOn || !doc) return undefined;
    let raf = 0;
    let before = null;
    const step = () => {
      raf = requestAnimationFrame(step);
      const h = highwayRef.current;
      const time = h?.getTime?.() ?? 0;
      const prev = before;
      before = time;
      if (!loopsRef.current.length || !h?.isPlaying?.() || prev == null) return;
      const span = loopsRef.current[loopMarkIndexAt(loopsRef.current, doc.tempoMap.secondsToTick(prev))];
      if (!span) return;
      const end = doc.tempoMap.tickToSeconds(span.endTick);
      if (prev < end && time >= end && time - prev < 0.75) {
        before = null;
        h.seek(doc.tempoMap.tickToSeconds(span.startTick));
      }
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [active, loopOn, doc, highwayRef]);
  const canLoop = Boolean(doc && bars.length);
  // Spans dragged on the ruler become the mark; Loop comes on with fresh
  // bars, and while it loops a playhead outside them goes to the span that
  // plays. An empty list clears the mark and turns Loop off with it.
  const setLoopMarks = useCallback((spans, turnOn = false) => {
    if (!spans.length) {
      setLoopMarksState([]);
      setLoopOn(false);
      return;
    }
    setLoopMarksState(spans);
    if (turnOn) setLoopOn(true);
    if (!(turnOn || loopOn)) return;
    const now = tickAtTime(highwayRef.current?.getTime?.() ?? 0);
    if (loopMarkIndexAt(spans, now) < 0) seek(seconds(loopSpanAt(spans, now).startTick));
  }, [highwayRef, tickAtTime, seconds, seek, loopOn]);
  const toggleLoop = useCallback(() => {
    if (loopOn) {
      setLoopOn(false);
      return;
    }
    if (!canLoop) return;
    if (loopMarks.length) {
      setLoopOn(true);
      const now = tickAtTime(highwayRef.current?.getTime?.() ?? 0);
      if (loopMarkIndexAt(loopMarks, now) < 0) seek(seconds(loopSpanAt(loopMarks, now).startTick));
      return;
    }
    const tick = tickAtTime(highwayRef.current?.getTime?.() ?? 0);
    const section = sections.find((item) => tick >= item.startTick && tick < item.endTick);
    const index = barIndexAt(bars, tick);
    const anchor = section
      ? { startTick: section.startTick, endTick: section.endTick }
      : { startTick: bars[index], endTick: barEndTick(bars, Math.min(bars.length - 1, index + 3)) };
    setLoopAnchor(anchor);
    setLoopOn(true);
    // Start from the top of it.
    if (!selectedHits.length) {
      const now = highwayRef.current?.getTime?.() ?? 0;
      if (now < seconds(anchor.startTick) || now > seconds(anchor.endTick)) seek(seconds(anchor.startTick));
    }
  }, [loopOn, canLoop, loopMarks, tickAtTime, highwayRef, sections, bars, selectedHits.length, seconds, seek]);

  // ── the stage edits too ─────────────────────────────────────────────
  // On the highway, as on the roll: the pointer shows the hit a click adds,
  // a click on a gem picks it (on the roll too), a drag moves it and a
  // right-click removes it; Ctrl+click adds a kick. Picked hits wear a ring.
  const hitKey = useMemo(() => {
    const map = new Map();
    for (const hit of hits) map.set(`${Math.round(seconds(hit.tick) * 1000)}:${hit.lane}`, hit);
    return map;
  }, [hits, seconds]);
  const hitOf = useCallback((found) => (found ? hitKey.get(`${Math.round(found.time * 1000)}:${found.lane}`) || null : null), [hitKey]);
  const ghostHit = useCallback((tick, lane, cymbal, double) => ({
    time: seconds(tick),
    frets: lane === "kick" ? [] : [lane],
    cymbals: lane !== "kick" && cymbal ? [lane] : [],
    kick: lane === "kick",
    doubleKick: lane === "kick" && double,
    open: false,
    sustain: 0,
  }), [seconds]);
  useStagePlacing(highwayRef, active, {
    selected: selected.length > 0,
    lanes: 4,
    barLane: "kick",
    tempoMap: doc?.tempoMap || null,
    resolution,
    snap,
    ghost: (tick, lane, mods) => {
      if (!doc || !editable || hitAt(doc, tick, lane)) return null;
      const kind = kindAt(lane, tick, mods.other);
      return ghostHit(tick, lane, kind.cymbal, kind.double);
    },
    add: (tick, lane, mods) => {
      if (!editable) return;
      add(tick, lane, mods.other);
      setSelected([]);
    },
    picked: (found) => {
      const hit = hitOf(found);
      return Boolean(hit && selectedSet.has(hit.id));
    },
    pick: (found, mode) => {
      const hit = hitOf(found);
      if (!hit) return;
      if (mode === "toggle") select([hit.id], true);
      else if (mode === "click" && selected.length === 1 && selected[0] === hit.id) setSelected([]);
      else if (mode === "only" || mode === "click" || !selectedSet.has(hit.id)) select([hit.id]);
      rollApiRef.current?.reveal(hit.tick);
    },
    moveGhost: (found, dTick, dLane) => {
      const hit = hitOf(found);
      if (!hit || !editable) return null;
      const lane = hit.lane === "kick" ? "kick" : Math.max(0, Math.min(3, hit.lane + dLane));
      return ghostHit(Math.max(0, hit.tick + dTick), lane, hit.cymbal && canCymbal(lane), hit.double);
    },
    move: (found, dTick, dLane) => {
      const hit = hitOf(found);
      if (!hit || !editable) return;
      move(selectedSet.has(hit.id) ? selected : [hit.id], dTick, dLane);
    },
    erase: (found) => {
      const hit = hitOf(found);
      if (hit && editable) remove([hit.id]);
    },
    clear: clearSelection,
  });
  useEffect(() => {
    const h = highwayRef.current;
    if (!h?.markNotes) return;
    h.markNotes(active ? selectedHits.map((hit) => ({ time: seconds(hit.tick), lane: hit.lane })) : null);
  }, [active, selectedHits, seconds, highwayRef]);
  useEffect(() => () => highwayRef.current?.markNotes?.(null), [highwayRef]);

  // ── keys ────────────────────────────────────────────────────────────
  const keyHandler = useRef(null);
  keyHandler.current = (e) => {
    if (e.defaultPrevented) return;
    if (e.target?.closest?.("input, textarea, select, [contenteditable=true]")) return;
    const key = e.key.toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    if (mod && key === "z") {
      e.preventDefault();
      travel(!e.shiftKey);
      return;
    }
    if (mod && key === "y") {
      e.preventDefault();
      travel(false);
      return;
    }
    const shortcut = editShortcut(e);
    if (shortcut && editable) {
      e.preventDefault();
      if (shortcut === "selectAll") setSelected(hits.map((hit) => hit.id));
      else if (shortcut === "copy") copy();
      else if (shortcut === "cut") {
        if (copy()) tool("delete");
      } else if (shortcut === "paste") paste();
      else if (shortcut === "duplicate") duplicate();
      else nudge(shortcut);
      return;
    }
    if (mod || e.altKey) return;
    if (e.key === " ") {
      e.preventDefault();
      togglePlay();
    } else if (e.key === "Escape") {
      // The loop mark goes first; Esc clears the rest.
      if (loopMarks.length) setLoopMarks([]);
      else clearSelection();
      setHelpOpen(false);
    } else if (e.key === "[" || e.key === "]") {
      e.preventDefault();
      jumpSection(e.key === "]" ? 1 : -1);
    } else if (key === "l") {
      if (canLoop) toggleLoop();
    } else if (e.key === "=" || e.key === "+") {
      rollApiRef.current?.zoom(1.25);
    } else if (e.key === "-") {
      rollApiRef.current?.zoom(0.8);
    } else if (editable) {
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        tool("delete");
      } else if (key === "c") {
        // With nothing picked, C and K change what a click adds.
        if (selected.length) tool("cymbal");
        else setNewHit((now) => ({ ...now, cymbal: !now.cymbal }));
      } else if (key === "k") {
        if (selected.length) tool("double");
        else setNewHit((now) => ({ ...now, double: !now.double }));
      }
      else if (key === "s") tool("starPower");
      else if (key === "f") tool("fills");
      else if (key === "r") tool("rolls");
      else if (key === "w") tool("swells");
      else if (key === "n") tool("normal");
      else if (key === "g") tool("ghost");
      else if (key === "a") tool("accent");
      else if (key === "q") tool("quantize");
    }
  };
  useEffect(() => {
    if (!active) return undefined;
    const onKey = (e) => keyHandler.current?.(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  // The ? closes on a click anywhere else.
  useEffect(() => {
    if (!helpOpen) return undefined;
    const close = (e) => {
      if (!e.target.closest?.(".edit-menu-wrap")) setHelpOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [helpOpen]);

  // Leaving the tab stops the loop and closes the help.
  useEffect(() => {
    if (active) return;
    setLoopOn(false);
    setLoopMarksState([]);
    setHelpOpen(false);
  }, [active]);

  return {
    take,
    difficulty,
    editable,
    doc,
    hits,
    ranges,
    bars,
    sections,
    songEndTick,
    hitCount: doc ? hitCount(doc) : 0,
    selected,
    selectedSet,
    selectedHits,
    select,
    clearSelection,
    snap,
    setSnap,
    snapTick,
    newHit,
    setNewHit,
    kindAt,
    add,
    remove,
    move,
    flip,
    paintRange,
    reshapeRange,
    erase,
    toolState,
    tool,
    kindState,
    setKind,
    seconds,
    tickAtTime,
    seek,
    seekTick,
    scrub,
    focusTick,
    togglePlay,
    loopOn,
    loops,
    loopMarks,
    setLoopMarks,
    canLoop,
    toggleLoop,
    rollApiRef,
    view,
    setView,
    helpOpen,
    setHelpOpen,
    canUndo: Boolean(current && current.past.length),
    canRedo: Boolean(current && current.future.length),
    undo: () => travel(true),
    redo: () => travel(false),
  };
}
