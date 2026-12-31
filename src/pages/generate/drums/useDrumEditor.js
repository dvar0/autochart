import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addHit,
  applyDrumRedo,
  drumEditHistoryFromDoc,
  drumTrackFromDoc,
  hitAt,
  hitCount,
  hitsFromDrumLines,
  moveHits,
  pasteHits,
  phrasesFromDrumLines,
  pickDrumRedoTake,
  quantize,
  readDrumDoc,
  removeHits,
  restoreDrumEditHistory,
  setCymbal,
  setDouble,
  setDynamic,
  toggleRange,
  withDrumTouched,
  writeDrumDoc,
} from "../../../lib/chart/drumEdit.js";
import { convertFiveLaneToProDrums, isFiveLaneDrumChart } from "../../../../shared/fiveLaneDrums.js";
import { pickPartTake } from "../partTakes.js";
import { fmtTime, MAX_COMPARE_CHARTS, MIN_COMPARE_CHARTS } from "../useGenerateProject.js";
import { tn } from "../../../i18n/index.js";
import { duplicateOffset, snapTicks } from "../edit/chartEditor.js";
import { TRIES_OPTIONS } from "../edit/useEditWorkspace.js";
import useStagePlacing from "../useStagePlacing.js";
import useHitClap from "../edit/useHitClap.js";
import { editFlush, editOp } from "../../../services/usageCounts.js";
import { registerPendingSave } from "../../../services/pendingSaves.js";
import { difficultyName, partTakeCounts } from "../../../../shared/usageFields.js";
import { barEndTick, barIndexAt, buildBarGrid, historyPieces, loopSpanAt, normalizeRegions, redoLabel, regionsCover, sectionEventsFor, sectionsFromDoc, subtractSpan, tryName } from "../edit/editRegions.js";
import { handEditedRegions } from "../edit/editorReducer.js";
import { generatorPart } from "../../../data/modelFamilies.js";
import { canInpaint, requiresPathBackedAudio } from "../../../services/generation.js";
import { t } from "../../../i18n/index.js";
import { modelLabel } from "../../../data/humanLabels.js";
import { versionLeadInMs } from "../../../../shared/projectFile.js";
import { loopMarkIndexAt } from "../edit/rollFrame.js";
import { fitGrid, editShortcut, pushHistory, travelHistory, usePastePlacement } from "../edit/editFrame.jsx";

const TRIES_KEY = "autochart.regenerate.tries";

function readTries() {
  try {
    const n = Number(localStorage.getItem(TRIES_KEY));
    return TRIES_OPTIONS.includes(n) ? n : 1;
  } catch {
    return 1;
  }
}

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

// The drums editor: the take's hits edited a step at a time with undo, and
// (when the drums model can redo bars) the Inpaint tab regenerating picked
// bars. Every change is written back into the take's chart and saved at once
// (the first one makes an "Edit N" copy, as guitar edits do), so the stage
// always shows what's here.
export default function useDrumEditor(project, parts, highwayRef, active) {
  const drums = parts.drums;
  const { take, difficulty } = pickPartTake(drums, parts.editDifficulty);
  // A five-lane import with no N 5 notes has nothing in the chart itself to
  // detect; its song metadata says so.
  const fiveLaneHint = project.importedSong?.meta?.fiveLaneDrums === true || take?.meta?.fiveLaneDrums === true ? true : null;
  // "regen" (Inpaint: pick bars, make new takes of them) or "edit" (change
  // single hits). Manual edit tools answer only on "edit"; Inpaint commits
  // apply on both.
  const tab = project.workTab === "regen" ? "regen" : "edit";
  const editable = tab === "edit";
  const drumsCanInpaint = Boolean(project.partInpaints?.("drums"));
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

  // The Inpaint tab's picked bars, its tries, the run in flight, the overwrite
  // confirm and the compare marks.
  const [regions, setRegions] = useState([]);
  const [tries, setTriesState] = useState(readTries);
  const setTries = useCallback((n) => {
    setTriesState(n);
    try {
      localStorage.setItem(TRIES_KEY, String(n));
    } catch {
      // Remembering is a convenience.
    }
  }, []);
  const [pending, setPending] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [compareMarks, setCompareMarks] = useState([]);
  const [compareOn, setCompareOn] = useState(false);
  const jobRef = useRef(null);

  // A take picked in the deck (or another difficulty or song) starts a new
  // session; our own edited copy taking over from its source keeps ours.
  useEffect(() => {
    if (!take) return;
    const current = sessionRef.current;
    if (current.key === sessionKey) return;
    const nextKey = editUsageKey(take);
    if (editUsageKeyRef.current !== nextKey) {
      endEditUsage();
      editUsageKeyRef.current = nextKey;
    }
    const text = take.chart?.text || "";
    let doc = null;
    try {
      doc = text ? readDrumDoc(text, difficulty, { fiveLaneDrums: fiveLaneHint }) : null;
    } catch {
      doc = null;
    }
    // An edited take keeps its Inpaint history on itself: put it back.
    if (doc && take.editHistory) {
      try {
        doc = restoreDrumEditHistory(doc, take.editHistory);
      } catch {
        // A history the doc can't hold is dropped, not fatal.
      }
    }
    const fresh = { key: sessionKey, text, doc, past: [], future: [] };
    sessionRef.current = fresh;
    setSession(fresh);
    setSelected([]);
    setLoopOn(false);
    setLoopMarksState([]);
    setRegions([]);
    setPending(null);
    setConfirm(null);
    setCompareMarks([]);
    setCompareOn(false);
    jobRef.current?.cancel();
    jobRef.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey, fiveLaneHint]);
  useEffect(() => () => jobRef.current?.cancel(), []);

  const current = session.key === sessionKey ? session : null;
  const fiveLaneDrums = Boolean(current?.text && isFiveLaneDrumChart(current.text, { fiveLaneDrums: fiveLaneHint }));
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

  // ── Inpaint (regen tab) ─────────────────────────────────────────────
  // The drums Inpaint model(s): every generator that charts drums and can
  // redo bars (capabilities.inpaint). The pick starts on a ready one.
  const generators = project.generators || [];
  const modelsLoading = Boolean(project.modelsLoading);
  const inpaintModels = useMemo(
    () => generators
      .filter((generator) => generator.capabilities?.inpaint && generatorPart(generator) === "drums")
      .map((generator) => ({
        generatorId: generator.id,
        label: modelLabel(generator.label),
        ready: Boolean(generator.setup?.ready),
        message: generator.setup?.ready ? "" : t("Download {model} in Settings first", { model: modelLabel(generator.label) }),
      })),
    [generators], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const [inpaintPick, setInpaintPick] = useState("");
  const inpaintGeneratorId = (inpaintPick && inpaintModels.some((model) => model.generatorId === inpaintPick))
    ? inpaintPick
    : inpaintModels.find((model) => model.ready)?.generatorId || inpaintModels[0]?.generatorId || "";
  const setInpaintGeneratorId = useCallback((generatorId) => setInpaintPick(generatorId), []);
  const inpaintGenerator = useMemo(
    () => generators.find((generator) => generator.id === inpaintGeneratorId && generator.capabilities?.inpaint) || null,
    [generators, inpaintGeneratorId], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const inpaintBlockedReason = modelsLoading
    ? t("Checking models…")
    : !canInpaint()
      ? t("Inpaint isn't available in this preview.")
      : !inpaintGenerator || (inpaintGenerator.setup && !inpaintGenerator.setup.ready)
        ? inpaintModels.find((model) => model.generatorId === inpaintGeneratorId)?.message
          || t("Download {model} in Settings first", { model: modelLabel(inpaintGenerator?.label) || "Fretformer 3" })
        : !(requiresPathBackedAudio() ? project.importedSong?.audioSource : project.importedSong?.audioFile)
          ? t("Save the song first")
          : "";

  // Compare, as on Generate: check up to four versions of regenerated areas
  // ("redoId:index", index -1 = Original); each checked one is the whole take
  // with that one area swapped in, as a playable drum track for the stage.
  const redos = doc?.redos || [];
  const liveMarks = useMemo(() => compareMarks.filter((mark) => {
    const [redoId, index] = mark.split(":");
    const redo = redos.find((r) => r.id === redoId);
    return redo && Number(index) < redo.takes.length;
  }), [compareMarks, redos]);
  const comparing = compareOn && liveMarks.length >= MIN_COMPARE_CHARTS;
  const compareRevRef = useRef(0);
  const compareCharts = useMemo(() => {
    if (!comparing || !doc || !current) return [];
    const rev = ++compareRevRef.current;
    return liveMarks.map((mark) => {
      const [redoId, rawIndex] = mark.split(":");
      const index = Number(rawIndex);
      const redo = redos.find((r) => r.id === redoId);
      const swapped = pickDrumRedoTake(doc, redoId, index);
      const track = drumTrackFromDoc(current.text, difficulty, swapped, { fiveLaneDrums: fiveLaneHint });
      return {
        id: mark,
        updatedAt: rev,
        name: `${redo.label} · ${tryName(doc, redo, index)}`,
        track,
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [comparing, liveMarks, redos, doc, current?.text, difficulty, fiveLaneHint]);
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

  // ── editing ─────────────────────────────────────────────────────────
  const saveChart = drums.saveChart;
  // The edit-saved session: keyed on the take's root (its source, so the
  // "Edit N" copy taking over keeps it) and the difficulty. Undo and redo
  // aren't ops; every other applied step is one.
  const editUsageKeyRef = useRef("");
  const editUsageKey = (take) => {
    if (!take) return "";
    const root = take.meta?.editedFromId || take.parentId || take.id;
    return `edit:drums:${root}:${difficulty}`;
  };
  const endEditUsage = useCallback(() => editFlush(editUsageKeyRef.current), []);
  // One step: run `op` on the doc; a change goes in the history and is saved
  // (with the Inpaint history, so the take keeps its tries). `force` commits
  // on the Inpaint tab too, where the edit tools are shut — a regenerate or a
  // try switch writes even while `editable` is false, and isn't counted as a
  // hand edit.
  const apply = useCallback((op, force = false) => {
    const state = sessionRef.current;
    const source = takeRef.current;
    if (!state.doc || !source || (!editable && !force)) return false;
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
    // Hand edits mark their ticks, so a regenerate asks before writing over them.
    if (!force) next = withDrumTouched(state.doc, next);
    const text = writeDrumDoc(state.text, difficulty, next, { fiveLaneDrums: fiveLaneHint });
    const id = saveChart(source, text, difficulty, { editHistory: drumEditHistoryFromDoc(next) });
    const updated = pushHistory(state, next, `${id || source.id}:${difficulty}`);
    sessionRef.current = updated;
    setSession(updated);
    if (!force) {
      editUsageKeyRef.current = editUsageKey(source);
      editOp(editUsageKeyRef.current, {
        part: "drums",
        difficulty: difficultyName(difficulty),
        ...partTakeCounts(source, drums.takes),
      });
    }
    // Hits that are gone leave the selection.
    const alive = new Set(next.hits.map((hit) => hit.id));
    setSelected((ids) => (ids.every((hitId) => alive.has(hitId)) ? ids : ids.filter((hitId) => alive.has(hitId))));
    return true;
  }, [difficulty, editable, saveChart, drums.takes, fiveLaneHint]);

  // Makes a clean 4-lane Pro "Edit 1" take from the imported 5-lane take.
  const convertToPro = useCallback(() => {
    const state = sessionRef.current;
    const source = takeRef.current;
    if (!state.doc || !source || state.key !== `${source.id}:${difficulty}`) return false;
    if (!isFiveLaneDrumChart(state.text, { fiveLaneDrums: fiveLaneHint })) return false;
    const converted = convertFiveLaneToProDrums(state.text, { fiveLaneDrums: fiveLaneHint });
    const id = saveChart(source, converted, difficulty);
    const updated = { ...state, key: `${id || source.id}:${difficulty}`, text: converted, doc: state.doc, past: [], future: [] };
    sessionRef.current = updated;
    setSession(updated);
    return true;
  }, [difficulty, saveChart, fiveLaneHint]);

  const travel = useCallback((back) => {
    const state = sessionRef.current;
    const source = takeRef.current;
    const from = back ? state.past : state.future;
    if (!from.length || !source || state.key !== `${source.id}:${difficulty}`) return;
    const target = from[from.length - 1];
    const id = saveChart(source, writeDrumDoc(state.text, difficulty, target, { fiveLaneDrums: fiveLaneHint }), difficulty, { editHistory: drumEditHistoryFromDoc(target) });
    const updated = travelHistory(state, back, `${id || source.id}:${difficulty}`);
    sessionRef.current = updated;
    setSession(updated);
    const alive = new Set(target.hits.map((hit) => hit.id));
    setSelected((ids) => ids.filter((hitId) => alive.has(hitId)));
  }, [difficulty, saveChart, fiveLaneHint]);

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

  // ── regenerate (Inpaint) ────────────────────────────────────────────
  // One press of Inpaint on the picked bars: stream the tries' hits into
  // `pending`, then commit them as redo records (undoable, saved with the
  // take's editHistory), keep the bars picked, loop the first one and seek a
  // bar before it.
  const runRedo = useCallback((targetRegions) => {
    const state = sessionRef.current;
    const source = takeRef.current;
    if (!state.doc || !source || pending || !targetRegions.length) return;
    if (!project.startPartInpaint) return;
    const total = targetRegions.reduce((sum, r) => sum + barIndexAt(bars, r.endTick - 1) - barIndexAt(bars, r.startTick) + 1, 0) * tries;
    setPending({ regions: targetRegions, hits: [], done: 0, total, try: 0, tries, download: null, separating: false });
    const job = project.startPartInpaint({
      generatorId: inpaintGeneratorId,
      chartText: writeDrumDoc(state.text, difficulty, state.doc, { fiveLaneDrums: fiveLaneHint }),
      difficulty,
      source,
      regions: targetRegions,
      knobs: {},
      tries,
      seed: Date.now() % 2147483647,
      blockedReason: inpaintBlockedReason,
      onProgress: (progress) => setPending((currentPending) => {
        if (!currentPending) return currentPending;
        if (progress.download || progress.separating) {
          return { ...currentPending, download: progress.download || null, separating: Boolean(progress.separating) };
        }
        return {
          ...currentPending,
          done: progress.done,
          total: progress.total ?? currentPending.total,
          try: progress.try ?? currentPending.try,
          hits: hitsFromDrumLines((progress.regions || []).flatMap((region) => region.noteLines || [])),
          download: null,
          separating: false,
        };
      }),
    });
    if (!job) {
      setPending(null);
      return;
    }
    jobRef.current = job;
    job.promise
      .then(({ regions: resultRegions }) => {
        // Touching sections were inpainted in one pass; each section's part
        // joins that section's own history.
        const areas = (resultRegions || []).map((region) => {
          const span = { startTick: region.startTick, endTick: region.endTick };
          return {
            region: span,
            label: redoLabel(bars, [span], sections),
            tries: (region.tries || []).map((item) => ({
              hits: hitsFromDrumLines(item.noteLines),
              ...phrasesFromDrumLines(item.phraseLines || []),
            })),
            seams: (region.tries || []).map((item) => item.seam),
            pick: region.chosen,
          };
        });
        const pieces = areas.flatMap((area) => historyPieces(area.region, sections).map(({ span, entry, section }) => ({
          ...area,
          region: span,
          entry,
          label: section ? section.name : redoLabel(bars, [entry], sections),
        })));
        apply((d) => applyDrumRedo(d, pieces), true);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, bars, sections, tries, inpaintGeneratorId, inpaintBlockedReason, project, difficulty, apply, seekTick, fiveLaneHint]);

  // Anything that would write over hits changed by hand asks first.
  const guardHandEdits = useCallback((targetRegions, kind, run) => {
    const edited = handEditedRegions(sessionRef.current.doc, targetRegions);
    if (!edited.length) {
      run();
      return;
    }
    setConfirm({ kind, regions: edited, run });
  }, []);

  // Regenerating the picked bars again adds tries to their records, so the
  // original and earlier tries stay reachable.
  const redoSelection = useCallback(() => {
    if (!regions.length || pending || inpaintBlockedReason) return;
    guardHandEdits(regions, "regen", () => runRedo(regions));
  }, [regions, pending, inpaintBlockedReason, guardHandEdits, runRedo]);

  const pickRedoTake = useCallback((redo, index) => {
    guardHandEdits([redo.region], "take", () => apply((d) => pickDrumRedoTake(d, redo.id, index), true));
  }, [guardHandEdits, apply]);

  const confirmOverwrite = useCallback(() => {
    const run = confirm?.run;
    setConfirm(null);
    run?.();
  }, [confirm]);
  const cancelOverwrite = useCallback(() => setConfirm(null), []);
  const cancelRedo = useCallback(() => jobRef.current?.cancel(), []);
  const removeArea = useCallback((region) => setRegions((now) => subtractSpan(now, region)), []);
  const focusRedo = useCallback((redo) => {
    setRegions([redo.region]);
    focusTick(redo.region.startTick);
  }, [focusTick]);

  // Clicking a section on the roll or the song map: on Inpaint it toggles that
  // section's bars in the pick (and shows it); on Edit it just jumps there.
  const pickSection = useCallback((section) => {
    const span = { startTick: section.startTick, endTick: section.endTick };
    if (tab === "regen") {
      setRegions((now) => (regionsCover(now, span) ? subtractSpan(now, span) : normalizeRegions([...now, span])));
    }
    focusTick(span.startTick);
  }, [tab, focusTick]);

  // The stage reports its progress here while the regen compare plays.
  const onProgress = useCallback(() => {}, []);

  // Copy and paste: the copied hits keep their spacing and land from the
  // playhead, on the grid, as the new selection. `clipCount` says the Paste
  // button has something to paste; `clipNotice` is the short line under the
  // rail's Copy/Paste/Duplicate row ("Copied 3 hits", …).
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
  const copy = useCallback((kind = "copy") => {
    if (!selectedHits.length) return false;
    const first = selectedHits[0].tick;
    clipRef.current = selectedHits.map((hit) => ({ ...hit, tick: hit.tick - first }));
    const count = clipRef.current.length;
    setClipCount(count);
    showClipNotice(kind === "cut"
      ? tn(count, "Cut {count} hit", "Cut {count} hits")
      : tn(count, "Copied {count} hit", "Copied {count} hits"));
    return true;
  }, [selectedHits, showClipNotice]);
  // Paste picks the copy up as a faint copy on the roll (from the playhead,
  // on the grid) that follows the pointer; a click, Enter or Ctrl+V puts it
  // down, replacing hits in the same slots, and only the pasted hits are
  // picked. The old selection goes as soon as the copy is picked up.
  const placing = usePastePlacement();
  const { start: startPlacing, take: takePlacing, cancel: cancelPaste } = placing;
  const pasting = Boolean(placing.paste);
  const commitPaste = useCallback((atTick) => {
    const held = takePlacing();
    if (!held || !doc) return false;
    const at = Math.max(0, Math.round(atTick ?? held.at));
    let ids = [];
    const done = apply((d) => {
      const result = pasteHits(d, held.items.map((hit) => ({ ...hit, tick: hit.tick + at })));
      ids = result.ids;
      return result.doc;
    });
    if (done && ids.length) {
      setSelected(ids);
      showClipNotice(tn(ids.length, "Pasted {count} hit at {time}", "Pasted {count} hits at {time}", { time: fmtTime(doc.tempoMap.tickToSeconds(at)) }));
    }
    return done && ids.length > 0;
  }, [takePlacing, doc, apply, showClipNotice]);
  const paste = useCallback(() => {
    if (pasting) return commitPaste();
    if (!clipRef.current.length || !doc) return false;
    const playTick = doc.tempoMap.secondsToTick(highwayRef.current?.getTime?.() ?? 0);
    const inView = !view || (playTick >= view.startTick && playTick <= view.endTick);
    const at = snapTick(inView ? playTick : view.startTick + (view.endTick - view.startTick) * 0.25);
    setSelected([]);
    startPlacing(clipRef.current, at);
    return true;
  }, [pasting, commitPaste, doc, snapTick, highwayRef, startPlacing, view]);
  // Leaving the tab, or another take or difficulty, lets go of the copy.
  useEffect(() => {
    cancelPaste();
  }, [active, editable, sessionKey, cancelPaste]);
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
    if (done && ids.length) {
      setSelected(ids);
      showClipNotice(tn(ids.length, "Duplicated {count} hit", "Duplicated {count} hits"));
      // The copy off the roll's right edge: bring it into view.
      const at = first + offset;
      const end = Math.max(...ticks) + offset;
      if (view && (at < view.startTick || end > view.endTick)) rollApiRef.current?.scrollToTick?.(at, "start");
    }
    return done && ids.length > 0;
  }, [selectedHits, doc, resolution, snap, apply, showClipNotice, view]);

  // The loops: on Inpaint, each picked area (or each regenerated one when
  // nothing is picked) with a bar of run-in and run-out, so both seams are
  // heard; on Edit, each marked span played exactly, else the picked hits'
  // bars, else the section or the four bars the playhead was in when Loop was
  // pressed. The one that plays is the span the playhead is in.
  const loops = useMemo(() => {
    if (!loopOn || !bars.length) return [];
    if (tab === "regen") {
      const target = regions.length ? regions : redos.map((redo) => redo.region);
      return target.map((area) => ({
        startTick: bars[Math.max(0, barIndexAt(bars, area.startTick) - 1)],
        endTick: barEndTick(bars, Math.min(bars.length - 1, barIndexAt(bars, area.endTick - 1) + 1)),
      }));
    }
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
  }, [loopOn, tab, bars, regions, redos, loopMarks, selectedHits, loopAnchor]);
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
  // On both tabs.
  const clap = useHitClap({ active, tempoMap: doc?.tempoMap || null, notes: hits, loops, blocked: comparing || Boolean(project.showingLiveStage) });
  const canLoop = Boolean(doc && bars.length && (tab === "edit" || regions.length || redos.length));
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
    // On Inpaint, Loop covers the picked bars (or the regenerated ones).
    if (tab === "regen") {
      if (regions.length || redos.length) setLoopOn(true);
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
  }, [loopOn, tab, canLoop, regions, redos, loopMarks, tickAtTime, highwayRef, sections, bars, selectedHits.length, seconds, seek]);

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
  // On the Edit tab only: the highway works like the roll there. On Inpaint
  // the stage just plays.
  useStagePlacing(highwayRef, active && tab === "edit" && !pasting, {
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
    // The overwrite confirm covers everything else.
    if (confirm) {
      if (e.key === "Escape") cancelOverwrite();
      else if (e.key === "Enter") confirmOverwrite();
      else return;
      e.preventDefault();
      return;
    }
    if (mod && key === "z") {
      e.preventDefault();
      if (pasting) cancelPaste();
      travel(!e.shiftKey);
      return;
    }
    if (mod && key === "y") {
      e.preventDefault();
      if (pasting) cancelPaste();
      travel(false);
      return;
    }
    // Placing a paste: Enter puts it down where the ghost is, Esc lets go.
    if (pasting && !mod && !e.altKey && (e.key === "Enter" || e.key === "Escape")) {
      e.preventDefault();
      if (e.key === "Enter") commitPaste();
      else cancelPaste();
      return;
    }
    const shortcut = editShortcut(e);
    if (shortcut && editable) {
      e.preventDefault();
      // Any other edit key lets go of a copy being placed first.
      if (shortcut !== "paste" && pasting) cancelPaste();
      if (shortcut === "selectAll") setSelected(hits.map((hit) => hit.id));
      else if (shortcut === "copy") copy();
      else if (shortcut === "cut") {
        if (copy("cut")) tool("delete");
      } else if (shortcut === "paste") paste();
      else if (shortcut === "duplicate") duplicate();
      else nudge(shortcut);
      return;
    }
    if (mod || e.altKey) return;
    if (e.key === "Tab" && drumsCanInpaint) {
      e.preventDefault();
      void project.openWorkTab?.(tab === "regen" ? "edit" : "regen", { part: "drums" });
    } else if (e.key === " ") {
      e.preventDefault();
      togglePlay();
    } else if (e.key === "Escape") {
      // On Inpaint, Esc clears the picked bars; on Edit the loop mark goes
      // first, then the selection.
      if (tab === "regen") setRegions([]);
      else if (loopMarks.length) setLoopMarks([]);
      else clearSelection();
      setHelpOpen(false);
    } else if (e.key === "[" || e.key === "]") {
      e.preventDefault();
      jumpSection(e.key === "]" ? 1 : -1);
    } else if (key === "l") {
      if (canLoop) toggleLoop();
    } else if (key === "m") {
      clap.pressKey();
    } else if (e.key === "=" || e.key === "+") {
      rollApiRef.current?.zoom(1.25);
    } else if (e.key === "-") {
      rollApiRef.current?.zoom(0.8);
    } else if (tab === "regen") {
      if (key === "r" && regions.length && !pending) redoSelection();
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

  // Leaving the tab stops the loop, closes the help and ends the
  // edit-saved session (the app close goes through endEditUsage too).
  useEffect(() => {
    if (active) return undefined;
    setLoopOn(false);
    setLoopMarksState([]);
    setHelpOpen(false);
    endEditUsage();
    return undefined;
  }, [active, endEditUsage]);
  useEffect(() => () => endEditUsage(), [endEditUsage]);
  useEffect(() => registerPendingSave(endEditUsage), [endEditUsage]);

  return {
    take,
    difficulty,
    tab,
    editable,
    fiveLaneDrums,
    convertToPro,
    canInpaint: drumsCanInpaint,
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
    copy,
    paste,
    duplicate,
    clipCount,
    clipNotice,
    // The copy being placed: { items, pos } (pos.current its tick) or null.
    pasteGhost: placing.paste,
    pasting,
    commitPaste,
    cancelPaste,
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
    clap,
    rollApiRef,
    view,
    setView,
    helpOpen,
    setHelpOpen,
    canUndo: Boolean(current && current.past.length),
    canRedo: Boolean(current && current.future.length),
    undo: () => travel(true),
    redo: () => travel(false),
    // Inpaint (regen tab)
    regions,
    setRegions,
    removeArea,
    pickSection,
    tries,
    setTries,
    pending,
    cancelRedo,
    confirm,
    confirmOverwrite,
    cancelOverwrite,
    inpaintBlockedReason,
    inpaintModels,
    inpaintGeneratorId,
    setInpaintGeneratorId,
    redoSelection,
    pickRedoTake,
    focusRedo,
    compareMarks: liveMarks,
    toggleCompareMark,
    comparing,
    compareCharts,
    toggleCompare,
    onProgress,
  };
}
