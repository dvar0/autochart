import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { alikeRegenPicks, mostAlikeRecordPicks } from "./alike.js";
import { buildEditorPreviewTrack, duplicateOffset, snapTicks } from "./chartEditor.js";
import { handEditedRegions, noteKinds } from "./editorReducer.js";
import { fitGrid, editShortcut, usePastePlacement } from "./editFrame.jsx";
import useStagePlacing from "../useStagePlacing.js";
import { loopMarkIndexAt } from "./rollFrame.js";
import useHitClap from "./useHitClap.js";
import {
  barEndTick,
  barIndexAt,
  buildBarGrid,
  historyPieces,
  loopSpanAt,
  normalizeRegions,
  redoLabel,
  regionsCover,
  sectionEventsFor,
  sectionsFromDoc,
  subtractSpan,
  tryName,
} from "./editRegions.js";
import { versionLeadInMs } from "../../../../shared/projectFile.js";
import { fmtTime, MAX_COMPARE_CHARTS, MIN_COMPARE_CHARTS } from "../useGenerateProject.js";
import { tn } from "../../../i18n/index.js";
import { isEditTab } from "../WorkTabs.jsx";

// Inpaint writes this many versions of each area (remembered per machine).
export const TRIES_OPTIONS = [1, 2, 4, 8];
const TRIES_KEY = "autochart.regenerate.tries";

function readTries() {
  try {
    const n = Number(localStorage.getItem(TRIES_KEY));
    return TRIES_OPTIONS.includes(n) ? n : 1;
  } catch {
    return 1;
  }
}

// The stage's time and length, kept outside React state so a tick re-renders
// only what shows it (the transport, the roll), not the whole page.
export function usePlayhead(store) {
  return useSyncExternalStore(store.subscribe, store.get);
}

// State and actions behind the Inpaint and Edit tabs. It lives at the page
// level, beside the shared preview highway, so a trip to the Generate tab
// keeps a running regenerate, the style knobs, the loop and the playhead.
//
// Two tabs, two selections. Inpaint picks whole bars (sections, or spans
// dragged on the roll) and makes new takes of them; Edit picks single notes
// for the note tools. Each tab keeps its selection while the other is open,
// and the roll only answers to the open tab. Every change autosaves into the
// edited draft take; the source take is never touched.
// `keys` is the guitar editor's undo keys and `stage` lets the stage edit the
// part's notes (off for drums and vocals, whose editors have their own).
// `songSections` is the song's sections in seconds (parts.songSections): the
// roll shows them when the open take names none of its own.
export default function useEditWorkspace(project, highwayRef, { visible = true, keys: keysOn = true, stage: stageOn = true, songSections = null } = {}) {
  const {
    editor,
    workTab,
    openWorkTab,
    applyEditorChange,
    undoEditorChange,
    redoEditorChange,
  } = project;
  const active = visible && isEditTab(workTab);
  const tab = isEditTab(workTab) ? workTab : "regen";
  // A part whose model can't redo bars (bass) has no Inpaint tab to go to.
  const canInpaint = project.partInpaints(project.stemPart);
  const doc = editor.doc;
  const [snapPick, setSnap] = useState("1/16");
  const snap = fitGrid(doc?.resolution || 192, snapPick);
  // The type a click adds: "strum", "hopo" or "tap".
  const [newType, setNewType] = useState("strum");
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const playhead = useMemo(() => {
    let value = { time: 0, duration: 0 };
    const listeners = new Set();
    return {
      get: () => value,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      set: (next) => {
        value = next;
        listeners.forEach((listener) => listener());
      },
    };
  }, []);
  const rollApiRef = useRef(null);
  const jobRef = useRef(null);

  // The Inpaint tab's picked bars live in the editor state so Undo covers
  // them too.
  const regions = editor.regions;
  const setRegions = useCallback((next) => applyEditorChange({ type: "setRegions", regions: next }), [applyEditorChange]);
  const sectionPickRef = useRef(null);
  const [pending, setPending] = useState(null);
  // Style knobs as on Generate: "auto" or a bin "0".."6", by knob id.
  const [knobs, setKnobs] = useState({});
  const [tries, setTriesState] = useState(readTries);
  const setTries = useCallback((n) => {
    setTriesState(n);
    try {
      localStorage.setItem(TRIES_KEY, String(n));
    } catch {
      // Remembering is a convenience.
    }
  }, []);
  const [loopOn, setLoopOn] = useState(false);
  // The Edit tab's own loop mark: spans of bars dragged on the roll's
  // ruler. Inpaint's picks are `regions`; the two never mix.
  const [loopMarks, setLoopMarksState] = useState([]);
  // Where Loop was pressed in Edit with no mark and nothing selected: the
  // section (or four bars) the playhead was in, as drums keeps.
  const [loopAnchor, setLoopAnchor] = useState(null);
  // Compare, as on Generate: check up to four versions of regenerated areas
  // ("redoId:index", index -1 = Original) and the stage shows them side by
  // side. The stage carries the playhead across the swap.
  const [compareMarks, setCompareMarks] = useState([]);
  const [compareOn, setCompareOn] = useState(false);
  const [view, setView] = useState(null);
  const [helpOpen, setHelpOpen] = useState(false);
  // A regenerate or take switch that would replace hand edits waits here for
  // the user to confirm it.
  const [confirm, setConfirm] = useState(null);
  // How a drag on the roll would leave the picked areas, for the song strip.
  const [dragPreview, setDragPreview] = useState(null);

  const songEndTick = useMemo(() => {
    if (!doc) return 0;
    const seconds = Math.max(doc.durationSec || 0, duration);
    return Math.ceil(doc.tempoMap.secondsToTick(seconds));
  }, [doc, duration]);
  const bars = useMemo(() => buildBarGrid(doc, songEndTick), [doc?.sync, doc?.resolution, songEndTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const sourceLeadInMs = versionLeadInMs(editor.sourceVersion);
  const sections = useMemo(
    () => sectionsFromDoc({ events: sectionEventsFor(doc?.events, songSections?.list, doc?.chartText, sourceLeadInMs) }, songEndTick, bars),
    [doc?.events, doc?.chartText, songSections, sourceLeadInMs, songEndTick, bars], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const redos = doc?.redos || [];

  const selectedNotes = useMemo(() => {
    if (!doc || !editor.selectedNoteIds.length) return [];
    const ids = new Set(editor.selectedNoteIds);
    return doc.notes.filter((note) => ids.has(note.id));
  }, [doc, editor.selectedNoteIds]);
  const selectedRanges = useMemo(() => {
    if (!doc || !editor.selectedRangeIds.length) return [];
    const ids = new Set(editor.selectedRangeIds);
    return doc.ranges.filter((range) => ids.has(range.id));
  }, [doc, editor.selectedRangeIds]);
  // Each note's type as it plays (strum, HOPO or tap), by id.
  const noteKindMap = useMemo(() => (doc ? noteKinds(doc.notes, doc.resolution) : new Map()), [doc]);
  // While a regenerate runs, the highway plays the take with the areas being
  // written showing only the notes streamed so far, like the roll.
  const previewTrack = useMemo(() => {
    if (!pending || !doc) return editor.previewTrack;
    const inPending = (note) => pending.regions.some((r) => note.tick >= r.startTick && note.tick < r.endTick);
    const notes = [...doc.notes.filter((note) => !inPending(note)), ...pending.notes].sort((a, b) => a.tick - b.tick);
    return buildEditorPreviewTrack({ ...doc, notes });
  }, [pending, doc, editor.previewTrack]);

  // Marks whose area or try is gone drop out; under two, compare closes.
  const liveMarks = useMemo(() => compareMarks.filter((mark) => {
    const [redoId, index] = mark.split(":");
    const redo = redos.find((r) => r.id === redoId);
    return redo && Number(index) < redo.takes.length;
  }), [compareMarks, redos]);
  const comparing = compareOn && liveMarks.length >= MIN_COMPARE_CHARTS;
  // Each checked version is the whole take with that one area swapped in.
  // `updatedAt` bumps on every rebuild so the joined view redraws them.
  const compareRevRef = useRef(0);
  const compareCharts = useMemo(() => {
    if (!comparing || !doc) return [];
    const rev = ++compareRevRef.current;
    return liveMarks.map((mark) => {
      const [redoId, rawIndex] = mark.split(":");
      const index = Number(rawIndex);
      const redo = redos.find((r) => r.id === redoId);
      const { startTick, endTick } = redo.region;
      const inArea = (note) => note.tick >= startTick && note.tick < endTick;
      const notes = [...doc.notes.filter((note) => !inArea(note)), ...(index < 0 ? redo.original : redo.takes[index])]
        .sort((a, b) => a.tick - b.tick);
      return {
        id: mark,
        updatedAt: rev,
        name: `${redo.label} · ${tryName(doc, redo, index)}`,
        track: buildEditorPreviewTrack({ ...doc, notes }),
      };
    });
  }, [comparing, liveMarks, redos, doc]);
  // Checking boxes is the compare: any change that leaves two or more checked
  // opens it, like on Generate; under two closes it.
  const toggleCompareMark = useCallback((redo, index) => {
    const mark = `${redo.id}:${index}`;
    const next = liveMarks.includes(mark)
      ? liveMarks.filter((m) => m !== mark)
      : liveMarks.length >= MAX_COMPARE_CHARTS ? liveMarks : [...liveMarks, mark];
    setCompareMarks(next);
    setCompareOn(next.length >= MIN_COMPARE_CHARTS);
  }, [liveMarks]);
  const toggleCompare = useCallback(() => setCompareOn(!comparing), [comparing]);
  useEffect(() => {
    if (compareOn && liveMarks.length < MIN_COMPARE_CHARTS) setCompareOn(false);
  }, [compareOn, liveMarks.length]);

  // "Pick most alike": what it would switch, so the button knows if it can.
  const alikePicks = useMemo(() => (doc ? mostAlikeRecordPicks(redos, doc, sections) : []), [doc, redos, sections]);

  // One loop per picked area (or per regenerated area when nothing is
  // picked), each with a bar of run-in and run-out so both seams are heard.
  // The loop that plays is the one the playhead is in; outside all of them
  // playback just runs. The Edit tab keeps its own loops: each marked span
  // plays exactly, and without a mark Loop takes the selected notes' bars
  // (with the same run-in and run-out), else the anchor.
  const loops = useMemo(() => {
    if (!loopOn || !bars.length) return [];
    if (tab === "edit") {
      if (loopMarks.length) return loopMarks.map((mark) => ({ area: mark, startTick: mark.startTick, endTick: mark.endTick }));
      if (selectedNotes.length) {
        const first = barIndexAt(bars, Math.min(...selectedNotes.map((note) => note.tick)));
        const last = barIndexAt(bars, Math.max(...selectedNotes.map((note) => note.tick)));
        return [{
          area: { startTick: bars[first], endTick: barEndTick(bars, last) },
          startTick: bars[Math.max(0, first - 1)],
          endTick: barEndTick(bars, Math.min(bars.length - 1, last + 1)),
        }];
      }
      return loopAnchor ? [{ area: loopAnchor, startTick: loopAnchor.startTick, endTick: loopAnchor.endTick }] : [];
    }
    const target = regions.length ? regions : redos.map((redo) => redo.region);
    return target.map((area) => ({
      area,
      startTick: bars[Math.max(0, barIndexAt(bars, area.startTick) - 1)],
      endTick: barEndTick(bars, Math.min(bars.length - 1, barIndexAt(bars, area.endTick - 1) + 1)),
    }));
  }, [loopOn, tab, loopMarks, loopAnchor, selectedNotes, regions, redos, bars]);
  // Another part's editor (drums) claps its own hits, and vocals have none.
  const clap = useHitClap({ active: active && keysOn, tempoMap: doc?.tempoMap || null, notes: doc?.notes, loops, blocked: comparing || !stageOn || Boolean(project.showingLiveStage) });
  const loopsRef = useRef(loops);
  loopsRef.current = loops;
  const [activeLoop, setActiveLoop] = useState(-1);
  const activeLoopRef = useRef(-1);
  const lastTimeRef = useRef(null);
  const canLoop = tab === "edit" ? Boolean(doc) : Boolean(regions.length || redos.length);

  // The loop holding a tick: the playing one if it still does, else the one
  // whose area holds it, else any whose run-in or run-out does.
  const loopAt = useCallback((tick) => {
    const spans = loopsRef.current;
    const current = spans[activeLoopRef.current];
    if (current && tick >= current.startTick && tick < current.endTick) return activeLoopRef.current;
    const inArea = spans.findIndex((l) => tick >= l.area.startTick && tick < l.area.endTick);
    return inArea >= 0 ? inArea : spans.findIndex((l) => tick >= l.startTick && tick < l.endTick);
  }, []);
  const updateActiveLoop = useCallback((index) => {
    if (activeLoopRef.current === index) return;
    activeLoopRef.current = index;
    setActiveLoop(index);
  }, []);
  useEffect(() => {
    if (!doc) return;
    activeLoopRef.current = -1;
    updateActiveLoop(loopAt(doc.tempoMap.secondsToTick(playhead.get().time)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loops]);

  // ---- playback ----
  // A take opened (or closed) starts the clock over. An imported song's parts
  // and difficulties share one chart, so its section tells them apart.
  const sessionKey = doc ? `${doc.sectionName}:${doc.chartText}` : "";
  useEffect(() => {
    playhead.set({ time: 0, duration: doc?.durationSec || 0 });
    setDuration(doc?.durationSec || 0);
    if (!doc) setPlaying(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);
  useEffect(() => {
    if (!visible) setPlaying(false);
  }, [visible]);

  // The highway keeps playing across tabs. Coming back, the roll and the song
  // map pick up wherever it is.
  useEffect(() => {
    if (!active) return undefined;
    const progress = highwayRef.current?.getProgress?.();
    if (progress) {
      const length = progress.duration || doc?.durationSec || 0;
      playhead.set({ time: progress.time, duration: length });
      setDuration(length);
    }
    const frame = requestAnimationFrame(() => {
      if (!doc) return;
      rollApiRef.current?.scrollToTick(doc.tempoMap.secondsToTick(progress?.time || 0));
    });
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, sessionKey]);

  const seekTime = useCallback((seconds) => highwayRef.current?.seek?.(Math.max(0, seconds)), [highwayRef]);

  const togglePlay = useCallback(() => {
    const preview = highwayRef.current;
    if (!preview) return;
    if (preview.isPlaying?.()) preview.pause?.();
    else preview.play?.();
  }, [highwayRef]);

  // Playing across the playing loop's end wraps to its start. A jump (a seek
  // or scrub) lands wherever it lands, and the loop there takes over.
  const onProgress = useCallback((time, duration) => {
    playhead.set({ time, duration });
    setDuration(duration);
    const prev = lastTimeRef.current;
    lastTimeRef.current = time;
    if (!doc || !loopsRef.current.length) return;
    const current = loopsRef.current[activeLoopRef.current];
    if (current && prev != null && highwayRef.current?.isPlaying?.()) {
      const end = doc.tempoMap.tickToSeconds(current.endTick);
      if (prev < end && time >= end && time - prev < 0.75) {
        lastTimeRef.current = null;
        highwayRef.current.seek(doc.tempoMap.tickToSeconds(current.startTick));
        return;
      }
    }
    updateActiveLoop(loopAt(doc.tempoMap.secondsToTick(time)));
  }, [doc, playhead, highwayRef, loopAt, updateActiveLoop]);

  const seekTick = useCallback((tick) => {
    if (!doc) return;
    highwayRef.current?.seek?.(doc.tempoMap.tickToSeconds(Math.max(0, tick)));
  }, [doc, highwayRef]);

  // Spans dragged on the ruler become the mark, Loop comes on with fresh bars,
  // and while it loops a playhead outside them goes to the span that plays.
  // An empty list clears the mark and turns Loop off with it.
  const setLoopMarks = useCallback((spans, turnOn = false) => {
    if (!spans.length) {
      setLoopMarksState([]);
      setLoopOn(false);
      return;
    }
    setLoopMarksState(spans);
    if (turnOn) setLoopOn(true);
    if (!doc || !(turnOn || loopOn)) return;
    const now = doc.tempoMap.secondsToTick(playhead.get().time);
    if (loopMarkIndexAt(spans, now) < 0) seekTick(loopSpanAt(spans, now).startTick);
  }, [doc, playhead, seekTick, loopOn]);

  // Loop with no mark: the selected notes' bars, else the section (or four
  // bars) the playhead is in when pressed. On the Inpaint tab, as before.
  const toggleLoop = useCallback(() => {
    if (loopOn) {
      setLoopOn(false);
      return;
    }
    if (tab !== "edit") {
      if (regions.length || redos.length) setLoopOn(true);
      return;
    }
    if (!doc || !bars.length) return;
    if (loopMarks.length) {
      setLoopOn(true);
      const now = doc.tempoMap.secondsToTick(playhead.get().time);
      if (loopMarkIndexAt(loopMarks, now) < 0) seekTick(loopSpanAt(loopMarks, now).startTick);
      return;
    }
    const now = doc.tempoMap.secondsToTick(playhead.get().time);
    const section = sections.find((s) => now >= s.startTick && now < s.endTick);
    const index = barIndexAt(bars, now);
    const anchor = section
      ? { startTick: section.startTick, endTick: section.endTick }
      : { startTick: bars[index], endTick: barEndTick(bars, Math.min(bars.length - 1, index + 3)) };
    setLoopAnchor(anchor);
    setLoopOn(true);
    if (!selectedNotes.length) {
      const time = playhead.get().time;
      if (time < doc.tempoMap.tickToSeconds(anchor.startTick) || time > doc.tempoMap.tickToSeconds(anchor.endTick)) seekTick(anchor.startTick);
    }
  }, [loopOn, tab, regions.length, redos.length, doc, bars, loopMarks, sections, playhead, selectedNotes.length, seekTick]);

  // The song map's timeline: the playhead and the roll follow the pointer.
  // Playback holds while the pointer is down and picks up where it lets go.
  const scrubResumeRef = useRef(false);
  const scrub = useCallback((tick, phase) => {
    const preview = highwayRef.current;
    if (phase === "start") {
      scrubResumeRef.current = Boolean(preview?.isPlaying?.());
      if (scrubResumeRef.current) preview.pause?.();
    }
    seekTick(tick);
    rollApiRef.current?.scrollToTick(tick);
    if (phase === "end" && scrubResumeRef.current) {
      scrubResumeRef.current = false;
      preview?.play?.();
    }
  }, [seekTick, highwayRef]);

  // [ and ] jump to the start of the previous or next section. A press just
  // after a section starts goes back past it, like a music player's back.
  const jumpSection = useCallback((dir) => {
    if (!doc || !sections.length) return;
    const now = doc.tempoMap.secondsToTick(playhead.get().time);
    const grace = (doc.resolution || 192) * 2;
    const starts = sections.map((s) => s.startTick);
    const target = dir > 0
      ? starts.find((t) => t > now + 1)
      : [...starts].reverse().find((t) => t < now - grace) ?? 0;
    if (target == null) return;
    seekTick(target);
    rollApiRef.current?.scrollToTick(target, "start");
  }, [doc, sections, playhead, seekTick]);

  const focusTick = useCallback((tick) => {
    rollApiRef.current?.scrollToTick(tick, "start");
    seekTick(tick);
  }, [seekTick]);

  // ---- regenerate ----
  const runRedo = useCallback((targetRegions) => {
    if (!doc || pending || !targetRegions.length) return;
    const total = targetRegions.reduce((sum, r) => sum + barIndexAt(bars, r.endTick - 1) - barIndexAt(bars, r.startTick) + 1, 0) * tries;
    setPending({ regions: targetRegions, notes: [], done: 0, total, try: 0, tries });
    const knobBins = {};
    for (const knob of editor.inpaintKnobs) {
      const value = knobs[knob.id];
      if (value != null && value !== "auto") knobBins[knob.id] = Number(value);
    }
    const job = editor.startInpaint({
      regions: targetRegions,
      knobs: knobBins,
      tries,
      seed: Date.now() % 2147483647,
      onProgress: ({ done, total: of, try: at, notes, download = null, separating = false }) =>
        setPending((current) => {
          if (!current) return current;
          if (download || separating) return { ...current, download, separating };
          return { ...current, done, total: of ?? current.total, try: at ?? current.try, notes, download: null, separating: false };
        }),
    });
    jobRef.current = job;
    job.promise
      .then(({ areas: results }) => {
        const areas = results.map((result) => {
          const region = { startTick: result.startTick, endTick: result.endTick };
          return { region, label: redoLabel(bars, [region], sections), tries: result.tries, seams: result.seams, pick: result.chosen };
        });
        // Touching sections are inpainted in one pass so their seam stays
        // smooth, then each section's part joins that section's own history.
        const pieces = alikeRegenPicks(areas, doc, sections).flatMap((area) =>
          historyPieces(area.region, sections).map(({ span, entry, section }) => ({
            ...area,
            region: span,
            entry,
            label: section ? section.name : redoLabel(bars, [entry], sections),
          })));
        applyEditorChange({ type: "applyRedo", areas: pieces });
        // The bars stay selected, so Inpaint again tries another take.
        setRegions(targetRegions);
        setLoopOn(true);
        seekTick(bars[Math.max(0, barIndexAt(bars, targetRegions[0].startTick) - 1)]);
        rollApiRef.current?.scrollToTick(targetRegions[0].startTick, "start");
      })
      .catch((err) => {
        if (err?.name !== "AbortError") console.error(err);
      })
      .finally(() => {
        if (jobRef.current === job) jobRef.current = null;
        setPending(null);
      });
  }, [doc, pending, bars, sections, knobs, tries, editor, applyEditorChange, setRegions, seekTick]);

  useEffect(() => () => jobRef.current?.cancel(), []);

  // Another take opened: nothing from the last one carries over.
  useEffect(() => {
    jobRef.current?.cancel();
    setLoopOn(false);
    setLoopMarksState([]);
    setLoopAnchor(null);
    setConfirm(null);
    setDragPreview(null);
  }, [sessionKey]);

  // Anything that would write over notes changed by hand asks first.
  const guardHandEdits = useCallback((targetRegions, kind, run) => {
    const edited = handEditedRegions(doc, targetRegions);
    if (!edited.length) {
      run();
      return;
    }
    setConfirm({ kind, regions: edited, run });
  }, [doc]);

  // Regenerating an area's exact bars again adds tries to it, so its
  // original and earlier tries stay reachable.
  const redoSelection = useCallback(() => {
    if (!regions.length || pending || editor.inpaintBlockedReason) return;
    guardHandEdits(regions, "regen", () => runRedo(regions));
  }, [regions, pending, editor.inpaintBlockedReason, guardHandEdits, runRedo]);

  const pickRedoTake = useCallback((redo, index) => {
    guardHandEdits([redo.region], "take", () => applyEditorChange({ type: "pickRedoTakes", picks: [{ redoId: redo.id, index }] }));
  }, [guardHandEdits, applyEditorChange]);

  const pickMostAlike = useCallback(() => {
    if (!alikePicks.length) return;
    const regionsTouched = alikePicks.map((pick) => redos.find((r) => r.id === pick.redoId).region);
    guardHandEdits(regionsTouched, "take", () => applyEditorChange({ type: "pickRedoTakes", picks: alikePicks }));
  }, [alikePicks, redos, guardHandEdits, applyEditorChange]);

  const confirmOverwrite = useCallback(() => {
    const run = confirm?.run;
    setConfirm(null);
    run?.();
  }, [confirm]);
  const cancelOverwrite = useCallback(() => setConfirm(null), []);

  // ---- selection ----
  // Esc clears the open tab's selection only.
  const clearSelection = useCallback(() => {
    if (tab === "regen") setRegions([]);
    else applyEditorChange({ type: "clearSelection" });
  }, [applyEditorChange, setRegions, tab]);

  // Clicking a section moves the playhead to its start and scrolls the roll
  // there. On the Inpaint tab it also adds the section to the picked bars,
  // or takes it out if it is already picked, the same toggle as clicking bars
  // on the roll. Unpicking a section right after picking it puts back
  // whatever was picked before, so a partial pick inside it survives the
  // round trip.
  const pickSection = (section) => {
    const span = { startTick: section.startTick, endTick: section.endTick };
    if (tab === "regen") {
      const covered = regionsCover(regions, span);
      const last = sectionPickRef.current;
      sectionPickRef.current = null;
      if (covered) {
        const undoPick = last?.id === section.id && last.after === regions;
        setRegions(undoPick ? last.before : subtractSpan(regions, span));
        return;
      }
      const after = normalizeRegions([...regions, span]);
      setRegions(after);
      sectionPickRef.current = { id: section.id, before: regions, after };
    }
    focusTick(span.startTick);
  };

  const placing = usePastePlacement();
  const { start: startPlacing, take: takePlacing, cancel: cancelPaste } = placing;
  const pasting = Boolean(placing.paste);

  // ---- the stage edits too ----
  // On the Edit tab the highway works like the roll: the pointer shows the
  // note a click adds, a click on a gem picks its chord, a drag moves it and a
  // right-click takes that fret off; Ctrl+click adds an open note. Picked
  // chords wear a ring.
  const stageEditing = active && stageOn && tab === "edit" && Boolean(doc);
  const noteByMs = useMemo(() => {
    const map = new Map();
    if (doc) for (const note of doc.notes) map.set(Math.round(doc.tempoMap.tickToSeconds(note.tick) * 1000), note);
    return map;
  }, [doc]);
  const noteOf = (found) => {
    const note = found ? noteByMs.get(Math.round(found.time * 1000)) : null;
    if (!note) return null;
    return found.lane === "open" ? (note.open ? note : null) : note.lanes.includes(found.lane) ? note : null;
  };
  const ghostChord = (tick, lanes, open, kind = "strum") => ({
    time: doc.tempoMap.tickToSeconds(tick),
    frets: open ? [] : lanes,
    open,
    kind,
    sustain: 0,
  });
  const selectedIdSet = useMemo(() => new Set(editor.selectedNoteIds), [editor.selectedNoteIds]);
  useStagePlacing(highwayRef, stageEditing && !pasting, {
    selected: editor.selectedNoteIds.length > 0 || editor.selectedRangeIds.length > 0,
    lanes: 5,
    barLane: "open",
    tempoMap: doc?.tempoMap || null,
    resolution: doc?.resolution || 192,
    snap,
    ghost: (tick, lane) => {
      if (!doc) return null;
      const there = doc.notes.find((note) => note.tick === tick);
      if (there && (lane === "open" ? there.open : there.lanes.includes(lane))) return null;
      return ghostChord(tick, lane === "open" ? [] : [lane], lane === "open", newNoteKind(tick, lane));
    },
    add: (tick, lane) => applyEditorChange({ type: "addNote", tick, lane, sustain: 0, kind: newType }),
    picked: (found) => {
      const note = noteOf(found);
      return Boolean(note && selectedIdSet.has(note.id));
    },
    pick: (found, mode) => {
      const note = noteOf(found);
      if (!note) return;
      const only = editor.selectedNoteIds.length === 1 && editor.selectedNoteIds[0] === note.id;
      if (mode === "toggle") applyEditorChange({ type: "select", noteIds: [note.id], additive: true });
      else if (mode === "click" && only) applyEditorChange({ type: "clearSelection" });
      else if (mode === "only" || mode === "click" || !selectedIdSet.has(note.id)) applyEditorChange({ type: "select", noteIds: [note.id] });
    },
    moveGhost: (found, dTick, dLane) => {
      const note = noteOf(found);
      if (!note) return null;
      const lanes = [...new Set(note.lanes.map((lane) => Math.max(0, Math.min(4, lane + dLane))))];
      return ghostChord(Math.max(0, note.tick + dTick), lanes, note.open, noteKindMap.get(note.id)?.kind);
    },
    move: (found, dTick, dLane) => {
      const note = noteOf(found);
      if (!note) return;
      const ids = selectedIdSet.has(note.id) ? editor.selectedNoteIds : [note.id];
      applyEditorChange({ type: "moveNotes", ids, deltaTick: dTick, deltaLane: dLane });
    },
    erase: (found) => {
      const note = noteOf(found);
      if (note) applyEditorChange({ type: "removeLane", id: note.id, lane: found.lane });
    },
    clear: () => applyEditorChange({ type: "clearSelection" }),
  });
  useEffect(() => {
    const h = highwayRef.current;
    if (!h?.markNotes || !stageOn) return;
    if (!stageEditing || !doc) {
      h.markNotes(null);
      return;
    }
    const list = [];
    for (const note of selectedNotes) {
      const time = doc.tempoMap.tickToSeconds(note.tick);
      if (note.open) list.push({ time, lane: "open" });
      for (const lane of note.lanes) list.push({ time, lane });
    }
    h.markNotes(list);
  }, [stageEditing, stageOn, selectedNotes, doc, highwayRef]);

  const removeArea = (region) => setRegions(subtractSpan(regions, region));
  const boxSelect = (noteIds, additive) => applyEditorChange({ type: "select", noteIds, additive });

  // ---- note actions ----
  // The type a note added at `tick` would play as, for the ghost: a fret
  // added to a note joins its chord and takes its type.
  const newNoteKind = useCallback((tick) => {
    const there = doc?.notes.find((note) => note.tick === tick);
    return there ? noteKindMap.get(there.id)?.kind || newType : newType;
  }, [doc, newType, noteKindMap]);

  // The picked notes' span, as the rail's Star power and Solo cover it.
  const selectionSpan = useMemo(() => {
    if (!doc || !selectedNotes.length) return null;
    const startTick = selectedNotes[0].tick;
    const endTick = Math.max(...selectedNotes.map((n) => n.tick + Math.max(0, ...Object.values(n.sustainsByLane), 0))) + Math.round(doc.resolution / 8);
    return { startTick, endTick };
  }, [doc, selectedNotes]);
  const covered = useCallback((kind) => selectedNotes.length > 0 && selectedNotes.every((note) => (
    doc.ranges.some((range) => range.kind === kind && note.tick >= range.startTick && note.tick < range.endTick)
  )), [doc, selectedNotes]);

  // What a tool would do to the selection, for the rail: whether it applies
  // and whether it's already on.
  const noteToolState = useCallback((action) => {
    const count = selectedNotes.length;
    if (action === "delete") return { ok: count > 0 || selectedRanges.length > 0, on: false };
    if (!count) return { ok: false, on: false };
    if (action === "strum" || action === "hopo" || action === "tap") {
      return { ok: true, on: selectedNotes.every((note) => noteKindMap.get(note.id)?.kind === action) };
    }
    if (action === "starPower" || action === "solo") return { ok: true, on: covered(action) };
    if (action === "split") return { ok: selectedNotes.some((note) => !note.open && note.lanes.length > 1), on: false };
    return { ok: true, on: false };
  }, [selectedNotes, selectedRanges.length, noteKindMap, covered]);

  const noteAction = useCallback((action) => {
    // With nothing picked, a type is what the next new notes get.
    if ((action === "strum" || action === "hopo" || action === "tap") && !selectedNotes.length) {
      if (!selectedRanges.length) setNewType(action);
      return;
    }
    if (!doc || !noteToolState(action).ok) return;
    const ids = editor.selectedNoteIds;
    if (action === "delete") applyEditorChange({ type: "deleteSelection" });
    else if (action === "strum" || action === "hopo" || action === "tap") applyEditorChange({ type: "setNoteType", ids, kind: action });
    else if (action === "quantize") applyEditorChange({ type: "quantizeSelection", ids, snap: snap === "off" ? "1/16" : snap });
    else if (action === "split") applyEditorChange({ type: "splitChords", ids, snap });
    else if (action === "starPower" || action === "solo") {
      // Covered already, the span comes out; otherwise it goes in.
      const { startTick, endTick } = selectionSpan;
      if (covered(action)) applyEditorChange({ type: "removeRangeSpan", kind: action, startTick, endTick });
      else applyEditorChange({ type: "addRange", kind: action, startTick, endTick, keepSelection: true });
    }
  }, [applyEditorChange, doc, editor.selectedNoteIds, selectedNotes.length, selectedRanges.length, snap, noteToolState, selectionSpan, covered]);

  // Copy and paste: the copied notes keep their spacing and their types.
  // Paste picks them up as a faint copy on the roll (from the playhead, on
  // the grid) that follows the pointer until a click, Enter or Ctrl+V puts it
  // down; the pasted notes are then the selection. `clipCount` says the
  // Paste button has something to paste; `clipNotice` is the short line
  // under the rail's Copy/Paste/Duplicate row ("Copied 3 notes", …).
  const clipRef = useRef([]);
  const [clipCount, setClipCount] = useState(0);
  const [clipNotice, setClipNotice] = useState("");
  const clipNoticeTimer = useRef(null);
  const showClipNotice = useCallback((text) => {
    setClipNotice(text);
    if (clipNoticeTimer.current) clearTimeout(clipNoticeTimer.current);
    clipNoticeTimer.current = setTimeout(() => setClipNotice(""), 3500);
  }, []);
  useEffect(() => () => {
    if (clipNoticeTimer.current) clearTimeout(clipNoticeTimer.current);
  }, []);
  const copyNotes = useCallback((kind = "copy") => {
    if (!selectedNotes.length) return false;
    const first = selectedNotes[0].tick;
    clipRef.current = selectedNotes.map((note) => ({ ...note, tick: note.tick - first, kind: noteKindMap.get(note.id)?.kind }));
    const count = clipRef.current.length;
    setClipCount(count);
    showClipNotice(kind === "cut"
      ? tn(count, "Cut {count} note", "Cut {count} notes")
      : tn(count, "Copied {count} note", "Copied {count} notes"));
    return true;
  }, [selectedNotes, noteKindMap, showClipNotice]);
  // Puts the picked-up copy down where its ghost is (or at `at`).
  const commitPaste = useCallback((at) => {
    const held = takePlacing();
    if (!held || !doc) return;
    const target = Math.max(0, Math.round(at ?? held.at));
    applyEditorChange({ type: "pasteNotes", notes: held.items, at: target });
    showClipNotice(tn(held.items.length, "Pasted {count} note at {time}", "Pasted {count} notes at {time}", { time: fmtTime(doc.tempoMap.tickToSeconds(target)) }));
  }, [takePlacing, doc, applyEditorChange, showClipNotice]);
  // Paste: picks the copy up at the playhead (or inside the visible roll when
  // the playhead is off screen) with the old selection let go, so only the
  // pasted notes move after; pressed again, puts it down.
  const pasteNotes = useCallback(() => {
    if (pasting) {
      commitPaste();
      return;
    }
    if (!doc || !clipRef.current.length) return;
    const step = snapTicks(doc.resolution, snap);
    const snapVal = (raw) => Math.max(0, step ? Math.round(raw / step) * step : Math.round(raw));
    const playTick = doc.tempoMap.secondsToTick(highwayRef.current?.getTime?.() ?? 0);
    const inView = !view || (playTick >= view.startTick && playTick <= view.endTick);
    const at = snapVal(inView ? playTick : view.startTick + (view.endTick - view.startTick) * 0.25);
    applyEditorChange({ type: "clearSelection" });
    startPlacing(clipRef.current, at);
  }, [pasting, commitPaste, doc, snap, highwayRef, applyEditorChange, startPlacing, view]);
  // Leaving the Edit tab, or another take or difficulty, lets go of the copy.
  useEffect(() => {
    cancelPaste();
  }, [active, tab, doc?.sectionName, editor.sourceVersion?.id, cancelPaste]);
  // Duplicate: a copy of the picked notes right after them (their span plus
  // a grid step, on the grid), picked in their place. One undo step.
  const duplicateNotes = useCallback(() => {
    if (!doc || !selectedNotes.length) return;
    const ticks = selectedNotes.map((note) => note.tick);
    const first = Math.min(...ticks);
    const offset = duplicateOffset(Math.max(...ticks) - first, snapTicks(doc.resolution, snap), doc.resolution);
    const notes = selectedNotes.map((note) => ({ ...note, tick: note.tick - first, kind: noteKindMap.get(note.id)?.kind }));
    const at = first + offset;
    applyEditorChange({ type: "pasteNotes", notes, at });
    showClipNotice(tn(selectedNotes.length, "Duplicated {count} note", "Duplicated {count} notes"));
    // The copy off the roll's right edge: bring it into view.
    const end = at + Math.max(...ticks) - first;
    if (view && (at < view.startTick || end > view.endTick)) rollApiRef.current?.scrollToTick(at, "start");
  }, [doc, snap, selectedNotes, noteKindMap, applyEditorChange, showClipNotice, view]);
  // The arrows: left and right a grid step, up and down a fret (open notes
  // stay open; nothing moves past the edge frets).
  const nudgeNotes = useCallback((dir) => {
    if (!doc || !selectedNotes.length) return;
    const ids = editor.selectedNoteIds;
    if (dir === "left" || dir === "right") {
      const step = snapTicks(doc.resolution, snap) || Math.max(1, Math.round(doc.resolution / 16));
      const deltaTick = dir === "left" ? -Math.min(step, selectedNotes[0].tick) : step;
      if (deltaTick) applyEditorChange({ type: "moveNotes", ids, deltaTick });
      return;
    }
    const lanes = selectedNotes.flatMap((note) => note.lanes);
    const deltaLane = dir === "up" ? -1 : 1;
    if (!lanes.length || Math.min(...lanes) + deltaLane < 0 || Math.max(...lanes) + deltaLane > 4) return;
    applyEditorChange({ type: "moveNotes", ids, deltaLane });
  }, [doc, selectedNotes, editor.selectedNoteIds, snap, applyEditorChange]);
  const editKey = useCallback((name) => {
    // Any other edit key lets go of a copy being placed first.
    if (name !== "paste" && pasting) cancelPaste();
    if (name === "selectAll") applyEditorChange({ type: "select", noteIds: doc ? doc.notes.map((note) => note.id) : [] });
    else if (name === "copy") copyNotes();
    else if (name === "cut") {
      if (copyNotes("cut")) applyEditorChange({ type: "deleteNotes", ids: editor.selectedNoteIds });
    } else if (name === "paste") pasteNotes();
    else if (name === "duplicate") duplicateNotes();
    else nudgeNotes(name);
  }, [applyEditorChange, doc, copyNotes, pasteNotes, duplicateNotes, nudgeNotes, editor.selectedNoteIds, pasting, cancelPaste]);

  // ---- keyboard ----
  const keyActions = useRef({});
  keyActions.current = { tab, canInpaint, togglePlay, noteAction, editKey, redoSelection, regions, pending, canLoop, clearSelection, loopMarks, setLoopMarks, toggleLoop, clap, jumpSection, confirm, confirmOverwrite, cancelOverwrite, openWorkTab, pasting, commitPaste, cancelPaste };
  useEffect(() => {
    // Another part's editor (drums) has its own keys on the same tabs.
    if (!active || !keysOn) return undefined;
    const onKey = (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
      const a = keyActions.current;
      const key = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;
      if (a.confirm) {
        if (e.key === "Escape") a.cancelOverwrite();
        else if (e.key === "Enter") a.confirmOverwrite();
        else return;
        e.preventDefault();
        return;
      }
      // Placing a paste: Enter puts it down where the ghost is, Esc lets go.
      if (a.pasting && !mod && !e.altKey && (e.key === "Enter" || e.key === "Escape")) {
        e.preventDefault();
        if (e.key === "Enter") a.commitPaste();
        else a.cancelPaste();
        return;
      }
      const shortcut = a.tab === "edit" ? editShortcut(e) : null;
      if (shortcut) {
        e.preventDefault();
        a.editKey(shortcut);
        return;
      }
      if (mod && key === "z") {
        e.preventDefault();
        if (a.pasting) a.cancelPaste();
        if (e.shiftKey) redoEditorChange();
        else undoEditorChange();
      } else if (mod && key === "y") {
        e.preventDefault();
        if (a.pasting) a.cancelPaste();
        redoEditorChange();
      } else if (mod || e.altKey) {
        return;
      } else if (e.key === "Tab") {
        e.preventDefault();
        if (a.canInpaint) a.openWorkTab(a.tab === "regen" ? "edit" : "regen");
      } else if (e.key === " ") {
        e.preventDefault();
        a.togglePlay();
      } else if (e.key === "Escape") {
        // The Edit tab's loop mark goes first; Esc clears the rest.
        if (a.tab === "edit" && a.loopMarks.length) a.setLoopMarks([]);
        else a.clearSelection();
        setHelpOpen(false);
      } else if (e.key === "[" || e.key === "]") {
        e.preventDefault();
        a.jumpSection(e.key === "]" ? 1 : -1);
      } else if (key === "l" && a.canLoop) a.toggleLoop();
      else if (key === "m") a.clap.pressKey();
      else if (a.tab === "regen") {
        if (key === "r" && a.regions.length && !a.pending) a.redoSelection();
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        a.noteAction("delete");
      } else if (key === "t") a.noteAction("tap");
      else if (key === "h") a.noteAction("hopo");
      else if (key === "n") a.noteAction("strum");
      else if (key === "s") a.noteAction("starPower");
      else if (key === "q") a.noteAction("quantize");
      if (e.key === "=" || e.key === "+") rollApiRef.current?.zoom(1.25);
      else if (e.key === "-") rollApiRef.current?.zoom(0.8);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, keysOn, redoEditorChange, undoEditorChange]);

  useEffect(() => {
    if (!helpOpen) return undefined;
    const close = () => setHelpOpen(false);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [helpOpen]);

  useEffect(() => {
    if (!active) setHelpOpen(false);
  }, [active]);

  return {
    active,
    canInpaint,
    tab,
    editor,
    doc,
    bars,
    sections,
    regions,
    redos,
    selectedNotes,
    selectedRanges,
    noteKindMap,
    previewTrack,
    songEndTick,
    pending,
    regenBlockedReason: editor.inpaintBlockedReason,
    fillModels: editor.inpaintModels || [],
    fillModelId: editor.inpaintGeneratorId || "",
    setFillModelId: editor.setInpaintGeneratorId || (() => {}),
    styleKnobs: editor.inpaintKnobs,
    knobs,
    setKnob: (id, value) => setKnobs((current) => ({ ...current, [id]: value })),
    setAllKnobsAuto: () => setKnobs({}),
    tries,
    setTries,
    loopOn,
    loops,
    activeLoop,
    canLoop,
    loopMarks,
    setLoopMarks,
    toggleLoop,
    clap,
    compareMarks: liveMarks,
    toggleCompareMark,
    comparing,
    compareCharts,
    toggleCompare,
    view,
    setView,
    dragPreview,
    setDragPreview,
    helpOpen,
    setHelpOpen,
    confirm,
    confirmOverwrite,
    cancelOverwrite,
    snap,
    setSnap,
    newType,
    newNoteKind,
    playing,
    setPlaying,
    playhead,
    seekTime,
    rollApiRef,
    onProgress,
    togglePlay,
    scrub,
    focusTick,
    pickSection,
    removeArea,
    setRegions,
    boxSelect,
    clearSelection,
    noteAction,
    noteToolState,
    copyNotes,
    pasteNotes,
    duplicateNotes,
    clipCount,
    clipNotice,
    // The copy being placed: { items, pos } (pos.current its tick) or null.
    paste: placing.paste,
    pasting,
    commitPaste,
    cancelPaste,
    redoSelection,
    pickRedoTake,
    canPickMostAlike: alikePicks.length > 0,
    pickMostAlike,
    cancelRedo: () => jobRef.current?.cancel(),
    focusRedo: (redo) => {
      setRegions([redo.region]);
      focusTick(redo.region.startTick);
    },
  };
}
