import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { PART_BY_ID } from "../../../data/modelFamilies.js";
import { t } from "../../../i18n/index.js";
import { registerPendingSave } from "../../../services/pendingSaves.js";
import { pickPartTake } from "../partTakes.js";
import { buildEditorPreviewTrack, parseEditableChart, writeEditableChart } from "./chartEditor.js";
import { createEditorState, editorChangeMutates, editorReducer } from "./editorReducer.js";

// The guitar editor's session over a take of a part charted the same way
// (bass: five frets, open notes, HOPO, tap, star power, solos). It has the
// shape of the `editor` object useGenerateProject gives the guitar tabs, so
// useEditWorkspace and the Edit timeline and rail run on it unchanged.
//
// Changes autosave into the part's take: the first makes an "Edit N" copy that
// takes over the take's final slots, later ones update that copy.
// `partState` is the part from useParts (its takes and its saveChart).
export default function useRollPartEditor(partId, partState, fallbackDifficulty, active) {
  const { take, difficulty } = pickPartTake(partState, fallbackDifficulty);
  const [state, dispatch] = useReducer(editorReducer, undefined, () => createEditorState(null));
  const [dirty, setDirty] = useState(false);
  const [savedAt, setSavedAt] = useState(0);
  // The doc's take (once the first change is saved, its edited copy) and the
  // difficulty it was opened at.
  const sessionRef = useRef({ takeId: "", difficulty: "" });
  const latest = useRef({});
  latest.current = { state, partState, dirty };

  // Writes the doc into the session's take. False when there's nothing to
  // write into yet (a copy just made isn't in the part's takes).
  const save = useCallback(() => {
    const { state: now, partState: part } = latest.current;
    const session = sessionRef.current;
    if (!now.doc) return false;
    const target = part.takes.find((item) => item.id === session.takeId);
    if (!target) return false;
    session.takeId = part.saveChart(target, writeEditableChart(now.doc.chartText, now.doc), now.doc.difficulty);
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
  useEffect(() => {
    const session = sessionRef.current;
    if (!take) {
      if (session.takeId) {
        sessionRef.current = { takeId: "", difficulty: "" };
        dispatch({ type: "replaceDoc", doc: null });
        setDirty(false);
      }
      return;
    }
    if (!active || (session.takeId === take.id && session.difficulty === difficulty)) return;
    flush();
    let doc = null;
    try {
      doc = take.chart?.text ? parseEditableChart(take.chart.text, difficulty, partId) : null;
    } catch {
      doc = null;
    }
    sessionRef.current = { takeId: take.id, difficulty };
    dispatch({ type: "replaceDoc", doc });
    setDirty(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, take?.id, difficulty, partId]);

  // Leaving the tab (or the part, or the song) saves what's pending, so
  // nothing waits on the autosave below.
  useEffect(() => (active ? flush : undefined), [active, flush]);
  // Closing the app saves it too.
  useEffect(() => registerPendingSave(flush), [flush]);

  const applyEditorChange = useCallback((change) => {
    const mutating = editorChangeMutates(latest.current.state, change);
    dispatch(change);
    if (mutating) setDirty(true);
  }, []);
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

  // The part has no Inpaint model: the Inpaint tab is shut, and these are
  // what the guitar editor's Inpaint reads, empty.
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
    inpaintBlockedReason: t(PART_BY_ID[partId].noInpaint),
    inpaintModels: [],
    inpaintKnobs: [],
    startInpaint: null,
  };
  return { editor, applyEditorChange, undoEditorChange, redoEditorChange };
}
