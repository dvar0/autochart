import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { PART_BY_ID, generatorPart } from "../../../data/modelFamilies.js";
import { descriptorKnobsForGenerator } from "../../../data/generationSettings.js";
import { t } from "../../../i18n/index.js";
import { modelLabel } from "../../../data/humanLabels.js";
import { canInpaint, requiresPathBackedAudio } from "../../../services/generation.js";
import { registerPendingSave } from "../../../services/pendingSaves.js";
import { editFlush, editOp } from "../../../services/usageCounts.js";
import { difficultyName, partTakeCounts } from "../../../../shared/usageFields.js";
import { pickPartTake } from "../partTakes.js";
import { buildEditorPreviewTrack, editHistoryFromDoc, notesFromNoteLines, parseEditableChart, restoreEditHistory, writeEditableChart } from "./chartEditor.js";
import { createEditorState, editorChangeMutates, editorReducer } from "./editorReducer.js";

// Editor changes that keep the doc but aren't edits of their own, for the
// usage counts (editorChangeMutates needs them saved; they aren't new work).
const NON_EDIT_OPS = new Set(["undo", "redo", "applyRedo", "pickRedoTakes"]);

// The guitar editor's session over a take of a part charted the same way
// (bass: five frets, open notes, HOPO, tap, star power, solos). It has the
// shape of the `editor` object useGenerateProject gives the guitar tabs, so
// useEditWorkspace and the Edit timeline and rail run on it unchanged — Inpaint
// included, when some generator that charts the part can redo bars.
//
// Changes autosave into the part's take: the first makes an "Edit N" copy that
// takes over the take's final slots, later ones update that copy.
// `partState` is the part from useParts (its takes and its saveChart) and
// `project` the page's project (its generators and the shared Inpaint runner).
export default function useRollPartEditor(partId, partState, project, fallbackDifficulty, active) {
  const { take, difficulty } = pickPartTake(partState, fallbackDifficulty);
  const [state, dispatch] = useReducer(editorReducer, undefined, () => createEditorState(null));
  const [dirty, setDirty] = useState(false);
  const [savedAt, setSavedAt] = useState(0);
  // The doc's take (once the first change is saved, its edited copy) and the
  // difficulty it was opened at.
  const sessionRef = useRef({ takeId: "", difficulty: "" });
  const latest = useRef({});
  latest.current = { state, partState, dirty };

  // Writes the doc into the session's take (with its Inpaint history, so the
  // tries survive take switches and reloads). False when there's nothing to
  // write into yet (a copy just made isn't in the part's takes).
  const save = useCallback(() => {
    const { state: now, partState: part } = latest.current;
    const session = sessionRef.current;
    if (!now.doc) return false;
    const target = part.takes.find((item) => item.id === session.takeId);
    if (!target) return false;
    session.takeId = part.saveChart(target, writeEditableChart(now.doc.chartText, now.doc), now.doc.difficulty, { editHistory: editHistoryFromDoc(now.doc) });
    return true;
  }, []);

  // Edits not saved yet go into their take now. A first edit's copy takes
  // the deck's pick only while the deck still shows the edited take.
  const flush = useCallback(() => {
    const { dirty: pending, partState: part } = latest.current;
    if (!pending) return;
    const picked = part.selectedId;
    const edited = sessionRef.current.takeId;
    if (!save()) return;
    if (picked !== edited) part.select(picked);
    latest.current.dirty = false;
    setDirty(false);
    setSavedAt(Date.now());
  }, [save]);

  // A take picked in the deck (or another difficulty or song) opens a new
  // session; our own edited copy taking over from its source keeps this one.
  // Picking the source again, or the copy being removed, opens the pick.
  // The edit-saved session is keyed on the take's root (its source, so the
  // copy taking over keeps it), and ends when another take opens.
  const editUsageKeyRef = useRef("");
  const editUsageKey = (take) => {
    if (!take) return "";
    const root = take.meta?.editedFromId || take.parentId || take.id;
    return `edit:${partId}:${root}:${difficulty}`;
  };
  useEffect(() => {
    const session = sessionRef.current;
    if (!take) {
      if (session.takeId) {
        sessionRef.current = { takeId: "", difficulty: "" };
        dispatch({ type: "replaceDoc", doc: null });
        setDirty(false);
      }
      editFlush(editUsageKeyRef.current);
      editUsageKeyRef.current = "";
      return;
    }
    if (!active || (session.takeId === take.id && session.difficulty === difficulty)) return;
    flush();
    const key = editUsageKey(take);
    if (editUsageKeyRef.current !== key) {
      editFlush(editUsageKeyRef.current);
      editUsageKeyRef.current = key;
    }
    let doc = null;
    try {
      doc = take.chart?.text ? parseEditableChart(take.chart.text, difficulty, partId) : null;
    } catch {
      doc = null;
    }
    // An edited take keeps its Inpaint history on itself: put it back.
    if (doc && take.editHistory) doc = restoreEditHistory(doc, take.editHistory);
    sessionRef.current = { takeId: take.id, difficulty };
    dispatch({ type: "replaceDoc", doc });
    setDirty(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, take?.id, difficulty, partId]);

  // Leaving the tab (or the part, or the song) saves what's pending, so
  // nothing waits on the autosave below, and ends its edit-saved session.
  useEffect(() => (active ? flush : undefined), [active, flush]);
  useEffect(() => {
    if (!active) return undefined;
    return () => editFlush(editUsageKeyRef.current);
  }, [active]);
  // Closing the app saves it too, and counts the session.
  useEffect(() => registerPendingSave(() => {
    flush();
    editFlush(editUsageKeyRef.current);
  }), [flush]);

  const applyEditorChange = useCallback((change) => {
    const mutating = editorChangeMutates(latest.current.state, change);
    dispatch(change);
    if (mutating) setDirty(true);
    // Undo and redo change the doc but aren't edits of their own.
    if (!mutating || NON_EDIT_OPS.has(change.type)) return;
    const { partState: part } = latest.current;
    // The take being edited: the session's (the "Edit N" copy once the first
    // change made one), else the deck's pick.
    const take = part.takes.find((item) => item.id === sessionRef.current.takeId)
      || part.takes.find((item) => item.id === part.selectedId)
      || null;
    if (!take) return;
    const key = editUsageKey(take);
    editUsageKeyRef.current = key;
    editOp(key, {
      part: partId,
      difficulty: difficultyName(difficulty),
      ...partTakeCounts(take, part.takes),
    });
  }, [difficulty, partId]);
  const undoEditorChange = useCallback(() => applyEditorChange({ type: "undo" }), [applyEditorChange]);
  const redoEditorChange = useCallback(() => applyEditorChange({ type: "redo" }), [applyEditorChange]);

  useEffect(() => {
    if (!dirty || !state.doc) return undefined;
    const timer = setTimeout(() => {
      if (!save()) return;
      setSavedAt(Date.now());
      setDirty(false);
    }, 1200);
    return () => clearTimeout(timer);
  }, [dirty, state.revision, state.doc, partState.takes, save]);

  const previewTrack = useMemo(() => (state.doc ? buildEditorPreviewTrack(state.doc) : null), [state.doc]);

  // Inpaint for the part: every generator that charts it and can redo bars
  // (capabilities.inpaint). The pick starts on a ready one, else the first.
  const generators = project?.generators || [];
  const modelsLoading = Boolean(project?.modelsLoading);
  const inpaintGenerators = useMemo(
    () => generators.filter((generator) => generator.capabilities?.inpaint && generatorPart(generator) === partId),
    [generators, partId], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const inpaintModels = useMemo(
    () => inpaintGenerators.map((generator) => ({
      generatorId: generator.id,
      label: modelLabel(generator.label),
      ready: Boolean(generator.setup?.ready),
      message: generator.setup?.ready ? "" : t("Download {model} in Settings first", { model: modelLabel(generator.label) }),
    })),
    [inpaintGenerators], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const [inpaintPick, setInpaintPick] = useState("");
  const inpaintGeneratorId = (inpaintPick && inpaintModels.some((model) => model.generatorId === inpaintPick))
    ? inpaintPick
    : inpaintModels.find((model) => model.ready)?.generatorId || inpaintModels[0]?.generatorId || "";
  const setInpaintGeneratorId = useCallback((generatorId) => setInpaintPick(generatorId), []);
  const inpaintGenerator = inpaintGenerators.find((generator) => generator.id === inpaintGeneratorId) || null;
  const inpaintKnobs = useMemo(
    () => (inpaintGenerator ? descriptorKnobsForGenerator(inpaintGenerator) : []),
    [inpaintGenerator],
  );
  const inpaintBlockedReason = modelsLoading
    ? t("Checking models…")
    : !canInpaint()
      ? t("Inpaint isn't available in this preview.")
      : !inpaintGenerator || (inpaintGenerator.setup && !inpaintGenerator.setup.ready)
        ? inpaintModels.find((model) => model.generatorId === inpaintGeneratorId)?.message
          || t("Download {model} in Settings first", { model: modelLabel(inpaintGenerator?.label) || PART_BY_ID[partId]?.label || partId })
        : !(requiresPathBackedAudio() ? project?.importedSong?.audioSource : project?.importedSong?.audioFile)
          ? t("Save the song first")
          : "";

  const takeRef = useRef(take);
  takeRef.current = take;

  // Runs Inpaint on the doc as it stands through the project's shared runner,
  // and answers in the guitar editor's shape ({ areas } of note tries), so
  // useEditWorkspace's regenerate flow runs on this part unchanged.
  const startInpaint = useCallback(({ regions, knobs, tries, seed, onProgress }) => {
    const now = latest.current.state;
    const doc = now.doc;
    if (!doc || !project?.startPartInpaint) return null;
    const job = project.startPartInpaint({
      generatorId: inpaintGeneratorId,
      chartText: writeEditableChart(doc.chartText, doc),
      difficulty: doc.difficulty,
      source: takeRef.current,
      regions,
      knobs,
      tries,
      seed,
      blockedReason: inpaintBlockedReason,
      onProgress: (progress) => {
        if (progress && "regions" in progress) {
          onProgress?.({
            done: progress.done,
            total: progress.total,
            try: progress.try,
            tries: progress.tries,
            notes: notesFromNoteLines((progress.regions || []).flatMap((region) => region.noteLines || [])),
          });
        } else {
          onProgress?.(progress);
        }
      },
    });
    const promise = job.promise.then(({ regions: resultRegions }) => ({
      areas: resultRegions.map((region) => ({
        startTick: region.startTick,
        endTick: region.endTick,
        tries: region.tries.map((item) => notesFromNoteLines(item.noteLines)),
        seams: region.tries.map((item) => item.seam),
        chosen: region.chosen,
      })),
    }));
    return { promise, cancel: job.cancel };
  }, [inpaintGeneratorId, inpaintBlockedReason, project]);

  // The part's model can redo bars: the Inpaint tab is open on it, and these
  // are what the editor's Inpaint reads. Without one they stay empty, as
  // before.
  const editor = {
    doc: state.doc,
    selectedNoteIds: state.selectedNoteIds,
    selectedRangeIds: state.selectedRangeIds,
    regions: state.regions,
    revision: state.revision,
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
    dirty,
    savedAt,
    sourceVersion: take,
    previewTrack,
    hasSession: Boolean(state.doc),
    inpaintBlockedReason: inpaintGenerators.length ? inpaintBlockedReason : t(PART_BY_ID[partId].noInpaint),
    inpaintModels,
    inpaintGeneratorId,
    setInpaintGeneratorId,
    inpaintKnobs,
    startInpaint: canInpaint() && project?.startPartInpaint && inpaintGenerators.length ? startInpaint : null,
  };
  return { editor, applyEditorChange, undoEditorChange, redoEditorChange };
}
