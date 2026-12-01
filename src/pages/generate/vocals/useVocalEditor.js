import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildVocalTrack } from "../../../lib/chart/vocals.js";
import { stripRichTextTags } from "../../../lib/play/yarg/utility/richTextUtils.js";
import { applyLyricScript, isJapaneseText } from "../../../../shared/jaLyrics.js";
import {
  clearGuesses,
  fitLyrics,
  fitLine,
  fitRest,
  joinBack,
  joinNext,
  lineIssues,
  lineWords,
  lyricsText,
  mergeNext,
  phraseRanges,
  pullWords,
  pushWords,
  deleteNote,
  placeNote,
  placeStroke,
  cutNote,
  setHold,
  setLyric,
  setPitch,
  setTalky,
  setTiming,
  stretchNote,
  splitNote,
  splitWord,
} from "../../../lib/chart/lyrics.js";
import { t, tn } from "../../../i18n/index.js";
import { fmtTime } from "../useGenerateProject.js";
import { lyricSetPatch } from "./LyricSets.jsx";
import { editFlush, editOp } from "../../../services/usageCounts.js";
import { registerPendingSave } from "../../../services/pendingSaves.js";
import { partTakeCounts } from "../../../../shared/usageFields.js";
import { editShortcut, fitGrid, pushHistory, travelHistory, usePastePlacement } from "../edit/editFrame.jsx";
import { duplicateOffset, snapTicks } from "../edit/chartEditor.js";
import { loopSpanAt } from "../edit/editRegions.js";
import { loopMarkIndexAt } from "../edit/rollFrame.js";

// What a lyric shows in the roll: the syllable without its symbols, and
// what the symbols say.
export function readLyric(raw = "") {
  // Tags are the game's to draw; the roll shows the plain word.
  const text = stripRichTextTags(String(raw));
  const slide = text === "+" || text === "+-";
  let core = text;
  let talky = false;
  let joins = false;
  let hyphen = false;
  for (;;) {
    const last = core[core.length - 1];
    if (last === "#" || last === "^" || last === "*") talky = true;
    else if (last === "-") joins = true;
    else if (last === "=") hyphen = true;
    else if (last !== "+" && last !== "%" && last !== "/") break;
    core = core.slice(0, -1);
    if (!core) break;
  }
  // As the game shows it: "§" and "_" are spaces, "=" a hyphen that stays, and
  // a "-" before a "§" joins nothing.
  const shown = core.replace(/^\$/, "").replace(/-(?=§)/g, "").replaceAll("§", " ").replaceAll("_", " ").replaceAll("=", "-");
  return {
    slide,
    talky,
    // Runs into the next syllable: "-" hides, "=" shows as a hyphen.
    joins: joins || hyphen,
    text: slide ? "" : shown + (hyphen ? "-" : ""),
    hyphen,
  };
}

// The lead line's notes.
const leadOf = (vocals) => vocals?.lines?.find((line) => line.id === "lead")?.notes || vocals?.lines?.[0]?.notes || [];
// A note `delta` semitones up; a word with no pitch stays without one.
const shiftPitch = (vocals, index, delta) => {
  const pitch = leadOf(vocals)[index]?.[2];
  return pitch == null || pitch < 0 ? vocals : setPitch(vocals, index, pitch + delta);
};

// The vocals Edit tab: the take's words and pitches, edited a step at a time
// with undo. A change is saved at once (the first one makes an edited copy
// of the take, as guitar edits do), so the stage always shows what's here.
export default function useVocalEditor(project, parts, highwayRef, active) {
  const vocals = parts.vocals;
  const take = vocals.takes.find((item) => item.id === vocals.selectedId) || null;
  const [session, setSession] = useState({ key: "", doc: null, past: [], future: [] });
  // The selection: `selected` is the note clicked last (the one the word
  // tools and typing work on), `group` the others picked with it.
  const [selected, setPrimary] = useState(null);
  const [group, setGroup] = useState([]);
  const setSelected = useCallback((index) => {
    setPrimary(index);
    setGroup([]);
  }, []);
  const [typing, setTyping] = useState(null); // { index, text, fresh }
  const [loopOn, setLoopOn] = useState(false);
  // The loop mark: a span of bars dragged on the roll's ruler, played
  // exactly instead of the line Loop otherwise takes.
  const [loopMarks, setLoopMarksState] = useState([]);
  const [lyricsOpen, setLyricsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  // The clipboard's size (the Paste button lights with it) and the short
  // notice under the rail's Copy/Paste/Duplicate row ("Copied 3 notes", …).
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
  const [zoom, setZoom] = useState(1.5);
  // New notes and drags snap to this grid.
  const [snapPick, setSnap] = useState("1/16");
  // The roll zooms around a point it knows; the toolbar's buttons use it.
  const zoomAtRef = useRef(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;

  // A take picked in the deck (or another song) starts a new session; our own
  // edited copy taking over from its source keeps the one we have.
  // The edit-saved session is keyed on the take's root, so the copy keeps it.
  const editUsageKeyRef = useRef("");
  const editUsageKey = (editedTake) => {
    if (!editedTake) return "";
    const root = editedTake.meta?.editedFromId || editedTake.parentId || editedTake.id;
    return `edit:vocals:${root}`;
  };
  const endEditUsage = useCallback(() => editFlush(editUsageKeyRef.current), []);
  useEffect(() => {
    if (!take) return;
    if (take.id === sessionRef.current.key) return;
    const nextKey = editUsageKey(take);
    if (editUsageKeyRef.current !== nextKey) {
      endEditUsage();
      editUsageKeyRef.current = nextKey;
    }
    const raw = take.vocals || null;
    setSession({ key: take.id, doc: raw, past: [], future: [] });
    setSelected(null);
    setTyping(null);
    setLoopOn(false);
    setLoopMarksState([]);
  }, [take]);

  const doc = session.key === take?.id ? session.doc : take?.vocals || null;
  const snap = fitGrid(doc?.resolution || 192, snapPick);
  const savedPart = project.songParts?.vocals;
  const pickedReadings = savedPart?.lyricSets?.find?.((set) => set.id === savedPart.lyricsPick);
  const japanese = savedPart?.lyricsLang === "ja" || isJapaneseText(pickedReadings?.original || "");
  const lyricScript = japanese ? savedPart?.lyricsScript || "romaji" : "romaji";
  const lyricReadings = japanese ? pickedReadings?.readings || null : null;
  const track = useMemo(() => {
    if (!doc) return null;
    try {
      return buildVocalTrack(applyLyricScript(doc, lyricScript, lyricReadings));
    } catch {
      return null;
    }
  }, [doc, lyricScript, lyricReadings]);
  // Lead notes in tick order: the same order the roll and the edits use.
  const notes = useMemo(() => [...(doc?.lines?.find((line) => line.id === "lead")?.notes || doc?.lines?.[0]?.notes || [])].sort((a, b) => a[0] - b[0]), [doc]);
  const phrases = useMemo(() => (doc ? phraseRanges(doc) : []), [doc]);
  const issues = useMemo(() => (doc ? lineIssues(doc) : []), [doc]);
  const phraseOf = useCallback(
    (index) => phrases.find((phrase) => index >= phrase.first && index <= phrase.last) || null,
    [phrases]
  );
  const wordedLines = useMemo(
    () => phrases.filter((phrase) => notes.slice(phrase.first, phrase.last + 1).some((note) => readLyric(note[3]).text)).length,
    [phrases, notes]
  );

  const saveVocals = vocals.saveVocals;
  // One step: run `op` on the doc; a change goes in the history and is saved.
  // Undo and redo aren't ops; every other applied step counts once.
  const apply = useCallback((op, extra = null) => {
    const current = sessionRef.current;
    if (!current.doc || !take) return false;
    const next = op(current.doc);
    if (!next || next === current.doc) return false;
    // Notes added or taken out move the indices after them: a group pick
    // would point at other notes.
    if (leadOf(next).length !== leadOf(current.doc).length) setGroup([]);
    const id = saveVocals(take, next, extra);
    const updated = pushHistory(current, next, id || current.key);
    sessionRef.current = updated;
    setSession(updated);
    editUsageKeyRef.current = editUsageKey(take);
    editOp(editUsageKeyRef.current, {
      part: "vocals",
      difficulty: "all",
      ...partTakeCounts(take, vocals.takes),
    });
    return true;
  }, [take, saveVocals, vocals.takes]);

  useEffect(() => {
    if (active) return undefined;
    endEditUsage();
    return undefined;
  }, [active, endEditUsage]);
  useEffect(() => () => endEditUsage(), [endEditUsage]);
  useEffect(() => registerPendingSave(endEditUsage), [endEditUsage]);

  const travel = useCallback((back) => {
    const current = sessionRef.current;
    const from = back ? current.past : current.future;
    if (!from.length || !take) return;
    const id = saveVocals(take, from[from.length - 1]);
    const updated = travelHistory(current, back, id || current.key);
    sessionRef.current = updated;
    setSession(updated);
    setTyping(null);
  }, [take, saveVocals]);

  // ── playback ────────────────────────────────────────────────────────
  const seconds = useCallback((tick) => track?.tempoMap?.tickToSeconds(tick) ?? 0, [track]);

  // The line at the playhead, followed every frame; React hears of it only
  // when it changes. A line starts a little before its first note, so a jump
  // to a line lands in it.
  const [playheadLine, setPlayheadLine] = useState(-1);
  useEffect(() => {
    if (!active) return undefined;
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const time = highwayRef.current?.getTime?.() ?? 0;
      let at = -1;
      for (let i = 0; i < phrases.length; i += 1) {
        if (seconds(phrases[i].startTick) - 0.65 > time) break;
        at = i;
      }
      setPlayheadLine(at);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [active, highwayRef, phrases, seconds]);
  const ticks = useCallback((time) => track?.tempoMap?.secondsToTick(time) ?? 0, [track]);
  const seek = useCallback((time) => highwayRef.current?.seek?.(Math.max(0, time)), [highwayRef]);
  const togglePlay = useCallback(() => {
    const h = highwayRef.current;
    if (h?.isPlaying?.()) h.pause?.();
    else h?.play?.();
  }, [highwayRef]);

  // The line the playhead or the selection is in, for Loop; a dragged mark
  // plays its own bars instead.
  const loopPhraseRef = useRef(null);
  const selectedPhrase = selected != null ? phraseOf(selected) : null;
  useEffect(() => {
    if (!active || !loopOn) return undefined;
    let raf = 0;
    let before = null;
    const step = () => {
      raf = requestAnimationFrame(step);
      const h = highwayRef.current;
      const time = h?.getTime?.() ?? 0;
      if (loopMarks.length) {
        // The marked bars play exactly, the span the playhead is in
        // wrapping at its end.
        const prev = before;
        before = time;
        if (!h?.isPlaying?.() || prev == null) return;
        const span = loopMarks[loopMarkIndexAt(loopMarks, ticks(prev))];
        if (!span) return;
        const end = seconds(span.endTick);
        if (prev < end && time >= end && time - prev < 0.75) {
          before = null;
          seek(seconds(span.startTick));
        }
        return;
      }
      if (!loopPhraseRef.current) {
        const at = selectedPhrase || phrases.find((phrase) => seconds(phrase.endTick) >= time) || phrases[0];
        loopPhraseRef.current = at || null;
      }
      const phrase = loopPhraseRef.current;
      if (!phrase || !h?.isPlaying?.()) return;
      const start = seconds(phrase.startTick) - 0.4;
      const end = seconds(phrase.endTick) + 0.35;
      if (time > end || time < start - 1.5) seek(start);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [active, loopOn, loopMarks, selectedPhrase, phrases, seconds, ticks, seek, highwayRef]);
  useEffect(() => {
    loopPhraseRef.current = null;
  }, [selectedPhrase, loopOn, loopMarks]);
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
    const now = ticks(highwayRef.current?.getTime?.() ?? 0);
    if (loopMarkIndexAt(spans, now) < 0) seek(seconds(loopSpanAt(spans, now).startTick));
  }, [highwayRef, ticks, seconds, seek, loopOn]);
  const toggleLoop = useCallback(() => {
    setLoopOn((on) => {
      if (on) return false;
      const h = highwayRef.current;
      const time = h?.getTime?.() ?? 0;
      if (loopMarks.length) {
        const now = ticks(time);
        if (loopMarkIndexAt(loopMarks, now) < 0) seek(seconds(loopSpanAt(loopMarks, now).startTick));
        return true;
      }
      const phrase = selectedPhrase || phrases.find((item) => seconds(item.endTick) >= time) || null;
      if (phrase) {
        const start = seconds(phrase.startTick);
        const end = seconds(phrase.endTick);
        if (time < start - 0.5 || time > end) seek(start - 0.4);
      }
      return true;
    });
  }, [loopMarks, selectedPhrase, phrases, seconds, ticks, seek, highwayRef]);

  // ── selection and typing ────────────────────────────────────────────
  // Notes a word goes on: every note but the slides.
  // The next note either way, slides too: a slide can take a word.
  const step = useCallback((from, dir) => (notes[from + dir] ? from + dir : from), [notes]);

  const select = useCallback((index, { reveal = false } = {}) => {
    setSelected(index);
    if (index == null || !reveal) return;
    seek(seconds(notes[index]?.[0] ?? 0) - 0.6);
  }, [notes, seconds, seek, setSelected]);
  // Every picked note, in order.
  const picked = useMemo(() => {
    if (selected == null) return [];
    return [...new Set([...group, selected])].filter((index) => notes[index]).sort((a, b) => a - b);
  }, [group, selected, notes]);
  const pickedSet = useMemo(() => new Set(picked), [picked]);
  // A box's notes picked (added to the picks with Shift), or Shift+click's
  // one note in or out.
  const pickMany = useCallback((indices, additive = false) => {
    const all = additive ? [...new Set([...picked, ...indices])] : [...indices];
    if (!all.length) {
      if (!additive) setSelected(null);
      return;
    }
    all.sort((a, b) => a - b);
    setPrimary(indices.length ? indices[0] : all[0]);
    setGroup(all);
  }, [picked, setSelected]);
  const togglePick = useCallback((index) => {
    if (!pickedSet.has(index)) {
      setGroup(picked);
      setPrimary(index);
      return;
    }
    const rest = picked.filter((item) => item !== index);
    setPrimary(rest.length ? rest[rest.length - 1] : null);
    setGroup(rest);
  }, [picked, pickedSet]);

  // Paused, the playhead goes with the picked note, so the stage shows the
  // note being edited and Play starts there.
  useEffect(() => {
    const h = highwayRef.current;
    const note = notes[selected];
    if (!active || !note || !h || h.isPlaying?.()) return;
    const start = seconds(note[0]);
    const now = h.getTime?.() ?? 0;
    if (now < start - 1 || now > seconds(note[0] + note[1])) seek(start - 0.6);
    // Only a new pick moves it, not an edit to the notes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, active]);

  // `caret` puts the cursor there instead of selecting the word.
  const startTyping = useCallback((index, text = null, caret = null) => {
    if (index == null || !notes[index]) return;
    setSelected(index);
    const shown = readLyric(notes[index][3]);
    const value = text ?? (shown.slide ? "" : shown.text);
    setTyping({ index, text: value, fresh: text == null && caret == null, caret: caret == null ? null : Math.min(caret, value.length) });
  }, [notes]);

  // The stage's notes are picked too: a click picks the note under it, a
  // double-click types on it, and the picked note wears a ring there.
  const leadTimes = useMemo(() => (track?.vocals?.lead?.notes || []).map((note) => note.time), [track]);
  useEffect(() => {
    const h = highwayRef.current;
    const canvas = active ? h?.getCanvas?.() : null;
    if (!canvas || !h?.vocalNoteAt) return undefined;
    const indexAt = (e) => {
      const time = h.vocalNoteAt(e.clientX, e.clientY);
      if (time == null) return null;
      const index = leadTimes.findIndex((at) => Math.abs(at - time) < 1e-3);
      return index < 0 ? null : index;
    };
    const onDown = (e) => {
      if (e.button !== 0) return;
      const index = indexAt(e);
      setTyping(null);
      setSelected(index);
    };
    const onDouble = (e) => {
      const index = indexAt(e);
      if (index != null) startTyping(index);
    };
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("dblclick", onDouble);
    canvas.style.cursor = "pointer";
    return () => {
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("dblclick", onDouble);
      canvas.style.cursor = "";
    };
  }, [active, highwayRef, leadTimes, startTyping]);
  useEffect(() => {
    const h = highwayRef.current;
    h?.markVocalNote?.(active && selected != null ? leadTimes[selected] ?? null : null);
  }, [active, selected, leadTimes, highwayRef]);
  useEffect(() => () => highwayRef.current?.markVocalNote?.(null), [highwayRef]);

  // What the person typed, back to a lyric: a word that goes on keeps its
  // "-", a talky note stays talky.
  const commitTyping = useCallback((text, { joins = null } = {}) => {
    const current = typing;
    if (!current) return;
    const note = notes[current.index];
    if (!note) return;
    // Nothing typed: the note keeps what it had.
    if (joins == null && current.fresh) return;
    const before = readLyric(note[3]);
    // Moving on over a slide without typing keeps the slide.
    if (before.slide && !String(text).trim()) return;
    let raw = String(text).trim().replaceAll(" ", "§");
    const typedJoin = /[-=]$/.test(raw);
    // "=" is a hyphen the game shows ("self=made" reads "self-made").
    const typedHyphen = /=$/.test(raw);
    if (raw === "+") {
      apply((d) => setHold(d, current.index, true));
      return;
    }
    raw = raw.replace(/[-=]+$/, "");
    const goesOn = joins ?? (typedJoin || (before.joins && text === current.text));
    if (raw && goesOn) raw += typedHyphen ? "=" : "-";
    if (before.talky) raw += "#";
    apply((d) => setLyric(d, current.index, raw));
  }, [typing, notes, apply]);

  // The cursor inside the word when "-" or Space is pressed: the part before
  // it stays here, the rest goes on to the next note, and typing goes with it
  // (cursor at its start, so it can be cut again).
  const splitTyping = useCallback((head, tail, joins) => {
    const current = typing;
    const note = current && notes[current.index];
    if (!note) return false;
    const before = readLyric(note[3]);
    const clean = (s) => String(s).trim().replace(/\s+/g, "§").replace(/[-=]+$/, "");
    let h = clean(head);
    let rest = clean(tail);
    if (!h || !rest) return false;
    if (joins) h += "-";
    if (before.joins) rest += before.hyphen ? "=" : "-";
    if (before.talky) {
      h += "#";
      rest += "#";
    }
    if (!apply((d) => splitWord(d, current.index, h, rest))) return false;
    const next = current.index + 1;
    setSelected(next);
    setTyping({ index: next, text: readLyric(rest).text, fresh: false, caret: 0 });
    return true;
  }, [typing, notes, apply]);

  // Type on: Space ends the word and goes to the next note, "-" ends the
  // syllable mid-word, Enter and Tab move on as is (a slide moved over stays
  // a slide), and the arrows at either end of the word go to the note beside.
  const typeKey = useCallback((e, text) => {
    if (!typing) return;
    const go = (dir, joins) => {
      e.preventDefault();
      commitTyping(text, { joins });
      const next = step(typing.index, dir);
      if (next !== typing.index) startTyping(next);
      else setTyping(null);
    };
    if (e.key === " " && !e.shiftKey) go(1, false);
    else if (e.key === "-" && text.trim()) go(1, true);
    else if (e.key === "Tab" || e.key === "Enter") go(e.shiftKey ? -1 : 1, null);
    else if (e.key === "ArrowRight" && e.currentTarget.selectionStart === text.length && e.currentTarget.selectionEnd === text.length) go(1, null);
    else if (e.key === "ArrowLeft" && e.currentTarget.selectionEnd === 0) go(-1, null);
    else if (e.key === "Escape") {
      e.preventDefault();
      setTyping(null);
    } else if (e.key === "Backspace" && typing.index > 0 && e.currentTarget.selectionEnd === 0) {
      // At the start of the box: the gap before this syllable goes, so the
      // word before runs into it, and typing goes on at its end.
      e.preventDefault();
      if (text) commitTyping(text);
      const index = typing.index;
      apply((d) => joinBack(d, index));
      startTyping(index - 1, null, Infinity);
    }
  }, [typing, commitTyping, apply, startTyping]);

  const finishTyping = useCallback((text) => {
    if (!typing) return;
    commitTyping(text);
    setTyping(null);
  }, [typing, commitTyping]);

  // ── tools ───────────────────────────────────────────────────────────
  // What a tool would do with the selection, for the rail: whether it
  // applies. The word tools work on one note; pitch, slide, spoken, clear
  // and delete on every picked note.
  const shortest = doc ? Math.max(1, Math.round((doc.resolution || 192) / 16)) : 1;
  const toolOk = useCallback((id) => {
    if (selected == null || !notes[selected]) return false;
    const one = picked.length <= 1;
    const note = notes[selected];
    const lyric = readLyric(note[3]);
    const phrase = phraseOf(selected);
    const lastInLine = !phrase || selected >= phrase.last;
    switch (id) {
      case "pull": case "push": return one;
      case "merge": case "join": return one && !lastInLine;
      case "split": return one && !lastInLine && String(note[3] ?? "").includes("§");
      case "cut": return one && (lyric.slide || note[1] >= shortest * 2);
      case "clear": return picked.some((index) => String(notes[index][3] ?? "").trim() !== "");
      default: return true;
    }
  }, [selected, notes, picked, phraseOf, shortest]);
  // Whether every picked note is a slide, or spoken.
  const pickedAre = useCallback((what) => picked.length > 0 && picked.every((index) => readLyric(notes[index]?.[3])[what]), [picked, notes]);

  // Each picked note through `op` (pitch and the marks), in one step.
  const eachPicked = useCallback((op) => apply((d) => picked.reduce((acc, index) => op(acc, index), d)), [apply, picked]);
  // Notes taken out, last first so the indices hold. One picked note
  // gone leaves the pick on the note after it.
  // withWords: the notes' words go with them (a cut), else they move on.
  const removeNotes = useCallback((indices, { withWords = false } = {}) => {
    const list = [...new Set(indices)].filter((index) => notes[index]).sort((a, b) => b - a);
    if (!list.length) return false;
    const ok = apply((d) => list.reduce((acc, index) => deleteNote(withWords ? setLyric(acc, index, "") : acc, index), d));
    if (!ok) return false;
    setTyping(null);
    if (list.length === 1 && selected === list[0] && notes.length > 1) setSelected(Math.min(list[0], notes.length - 2));
    else setSelected(null);
    return true;
  }, [apply, notes, selected, setSelected]);
  const removePicked = useCallback(() => removeNotes(picked), [removeNotes, picked]);

  // Cut the note at the playhead when it's inside it, else in its middle.
  const splitHere = useCallback((index) => {
    const note = notes[index];
    if (!note) return false;
    const now = ticks(highwayRef.current?.getTime?.() ?? 0);
    const inside = now - note[0] >= shortest && note[0] + note[1] - now >= shortest;
    const tick = inside ? now : note[0] + Math.round(note[1] / 2);
    let cut = null;
    const ok = apply((d) => {
      cut = cutNote(d, index, tick);
      return cut.vocals;
    });
    if (ok && cut.index >= 0) setSelected(cut.index);
    return ok;
  }, [notes, ticks, highwayRef, shortest, apply, setSelected]);

  const tool = useCallback((id) => {
    if (!toolOk(id)) return false;
    const index = selected;
    switch (id) {
      case "hold": {
        const on = !pickedAre("slide");
        return eachPicked((d, i) => setHold(d, i, on));
      }
      case "talky": {
        const on = !pickedAre("talky");
        return eachPicked((d, i) => setTalky(d, i, on));
      }
      case "clear": return eachPicked((d, i) => setLyric(d, i, ""));
      case "remove": return removePicked();
      case "up": return eachPicked((d, i) => shiftPitch(d, i, 1));
      case "down": return eachPicked((d, i) => shiftPitch(d, i, -1));
      case "octaveUp": return eachPicked((d, i) => shiftPitch(d, i, 12));
      case "octaveDown": return eachPicked((d, i) => shiftPitch(d, i, -12));
      case "cut": return splitHere(index);
      default: break;
    }
    switch (id) {
      case "push": return apply((d) => pushWords(d, index)) && (setSelected(Math.min(index + 1, notes.length - 1)), true);
      case "pull": return apply((d) => pullWords(d, index)) && (setSelected(Math.max(index - 1, 0)), true);
      case "merge": return apply((d) => mergeNext(d, index));
      case "split": return apply((d) => splitNote(d, index));
      case "join": return apply((d) => joinNext(d, index));
      default: return false;
    }
  }, [toolOk, selected, notes.length, apply, pickedAre, eachPicked, removePicked, splitHere, setSelected]);

  // The grid in ticks; `fine` (Shift) is a 64th, "Free" a tick.
  const gridStep = useCallback((fine = false) => {
    const resolution = doc?.resolution || 192;
    if (fine) return resolution / 16;
    return snapTicks(resolution, snap) || 1;
  }, [doc, snap]);
  // The picked notes `dTick` later (each kept between the notes beside it,
  // the ones in front first) and `dPitch` up, in one step.
  const moveNotes = useCallback((indices, dTick, dPitch = 0) => {
    if (!indices.length || (!dTick && !dPitch)) return false;
    const order = dTick > 0 ? [...indices].sort((a, b) => b - a) : [...indices].sort((a, b) => a - b);
    return apply((d) => order.reduce((acc, i) => {
      const note = leadOf(acc)[i];
      if (!note) return acc;
      let next = dTick ? setTiming(acc, i, note[0] + dTick, note[1]) : acc;
      if (dPitch) next = shiftPitch(next, i, dPitch);
      return next;
    }, d));
  }, [apply]);
  const movePitch = useCallback((index, pitch) => apply((d) => setPitch(d, index, pitch)), [apply]);
  const moveNote = useCallback((index, tick, length) => apply((d) => setTiming(d, index, tick, length)), [apply]);
  const stretch = useCallback((index, tick, length) => apply((d) => stretchNote(d, index, tick, length)), [apply]);
  // Alt+arrows: the picked notes a grid step (Shift: a 64th) earlier or later.
  const nudge = useCallback((dir, fine) => moveNotes(picked, dir * gridStep(fine)), [moveNotes, picked, gridStep]);

  // Copy and paste: the copied notes keep their spacing and words and land
  // from the playhead, on the grid, as the new selection.
  const clipRef = useRef([]);
  const copyPicked = useCallback((kind = "copy") => {
    if (!picked.length) return false;
    const first = notes[picked[0]][0];
    clipRef.current = picked.map((index) => {
      const [tick, length, pitch, lyric] = notes[index];
      return { tick: tick - first, length, pitch, lyric: String(lyric ?? "") };
    });
    const count = clipRef.current.length;
    setClipCount(count);
    showClipNotice(kind === "cut"
      ? tn(count, "Cut {count} note", "Cut {count} notes")
      : tn(count, "Copied {count} note", "Copied {count} notes"));
    return true;
  }, [picked, notes, showClipNotice]);
  const pasteClip = useCallback((clip, at) => {
    if (!clip.length || !doc) return false;
    const end = at + Math.max(...clip.map((copy) => copy.tick + copy.length));
    // The notes under the pasted ones go, their words with them (cleared
    // first so they don't move on to the notes after).
    const under = notes.map((note, index) => (note[0] < end && note[0] + note[1] > at ? index : -1)).filter((index) => index >= 0).reverse();
    const made = [];
    const ok = apply((d) => {
      const cleared = under.reduce((acc, index) => deleteNote(setLyric(acc, index, ""), index), d);
      return clip.reduce((acc, copy) => {
        const placed = placeNote(acc, at + copy.tick, copy.length, copy.pitch);
        if (placed.index < 0) return acc;
        made.push(placed.index);
        return copy.lyric ? setLyric(placed.vocals, placed.index, copy.lyric) : placed.vocals;
      }, cleared);
    });
    if (ok && made.length) {
      setTyping(null);
      setPrimary(made[0]);
      setGroup(made);
    }
    return ok ? made.length : 0;
  }, [doc, notes, apply]);
  // Paste picks the copy up as a faint copy on the roll (from the playhead,
  // on the grid) that follows the pointer; a click, Enter or Ctrl+V puts it
  // down over the notes there, and only the pasted notes are picked. The old
  // selection goes as soon as the copy is picked up.
  const placing = usePastePlacement();
  const { start: startPlacing, take: takePlacing, cancel: cancelPaste } = placing;
  const pasting = Boolean(placing.paste);
  const commitPaste = useCallback((atTick) => {
    const held = takePlacing();
    if (!held || !doc) return false;
    const at = Math.max(0, Math.round(atTick ?? held.at));
    const count = pasteClip(held.items, at);
    if (count > 0) showClipNotice(tn(count, "Pasted {count} note at {time}", "Pasted {count} notes at {time}", { time: fmtTime(seconds(at)) }));
    return count > 0;
  }, [takePlacing, doc, pasteClip, seconds, showClipNotice]);
  const paste = useCallback(() => {
    if (pasting) return commitPaste();
    if (!clipRef.current.length || !doc) return false;
    const step = gridStep();
    const at = Math.max(0, Math.round(ticks(highwayRef.current?.getTime?.() ?? 0) / step) * step);
    setTyping(null);
    setSelected(null);
    // The roll places it under the pointer or inside the visible view when the playhead is off screen.
    startPlacing(clipRef.current, at);
    return true;
  }, [pasting, commitPaste, doc, gridStep, ticks, highwayRef, setSelected, startPlacing]);
  // Leaving the tab, or another take, lets go of the copy.
  useEffect(() => {
    cancelPaste();
  }, [active, take?.id, cancelPaste]);
  // Duplicate: a copy of the picked notes right after them (their span plus a
  // grid step, on the grid), picked in their place.
  const duplicate = useCallback(() => {
    if (!picked.length || !doc) return false;
    const chosen = picked.map((index) => notes[index]);
    const first = Math.min(...chosen.map((note) => note[0]));
    const span = Math.max(...chosen.map((note) => note[0] + note[1])) - first;
    const resolution = doc.resolution || 192;
    const clip = chosen.map(([tick, length, pitch, lyric]) => ({ tick: tick - first, length, pitch, lyric: String(lyric ?? "") }));
    const count = pasteClip(clip, first + duplicateOffset(span, snapTicks(resolution, snap), resolution));
    if (count > 0) showClipNotice(tn(count, "Duplicated {count} note", "Duplicated {count} notes"));
    return count > 0;
  }, [picked, notes, doc, snap, pasteClip, showClipNotice]);

  // A new note where the roll was clicked: an eighth long (or up to the next
  // note), on the grid, typed on straight away.
  const addNote = useCallback((time, pitch, { fine = false } = {}) => {
    if (!doc) return;
    const resolution = doc.resolution || 192;
    const grid = gridStep(fine);
    const tick = Math.floor(ticks(time) / grid) * grid;
    let placed = null;
    const ok = apply((d) => {
      placed = placeNote(d, tick, resolution / 2, pitch);
      return placed.vocals;
    });
    if (!ok || placed.index < 0) return;
    setSelected(placed.index);
    setTyping({ index: placed.index, text: "", fresh: true });
  }, [doc, ticks, apply, gridStep, setSelected]);
  // A stroke drawn on the roll: one syllable, typed on straight away.
  const drawStroke = useCallback((segments) => {
    let placed = null;
    const ok = apply((d) => {
      placed = placeStroke(d, segments);
      return placed.vocals;
    });
    if (!ok || placed.index < 0) return;
    setSelected(placed.index);
    setTyping({ index: placed.index, text: "", fresh: true });
  }, [apply]);
  // Scissors: cut a note at a tick; the new syllable is typed on.
  const cutAt = useCallback((index, tick) => {
    let cut = null;
    const ok = apply((d) => {
      cut = cutNote(d, index, tick);
      return cut.vocals;
    });
    if (!ok || cut.index < 0) return;
    setSelected(cut.index);
    setTyping({ index: cut.index, text: "", fresh: true });
  }, [apply]);
  const looksRight = useCallback((phrase) => apply((d) => clearGuesses(d, phrase)), [apply]);
  // The pasted words are kept as a version of the song's lyrics too (the
  // vocals rail on Generate), and picked.
  const fit = useCallback((text, lang, extra = null) => {
    let fitted = null;
    const ok = apply((d) => {
      const result = fitLyrics(d, text, { lang: lang || undefined, readings: extra?.readings || null });
      fitted = result;
      return result.vocals;
    }, { lyrics: text, lyricsLang: lang || "", ...lyricSetPatch(project.songParts?.vocals, text, t("Fitted in the editor"), extra, "pasted") });
    if (ok) {
      setSelected(null);
      setTyping(null);
    }
    return fitted;
  }, [apply, project.songParts]);

  // The lyrics last fitted, or else the version picked for the vocals model.
  const savedVocals = project.songParts?.vocals;
  const pickedLyrics = savedVocals?.lyricSets?.find?.((set) => set.id === savedVocals.lyricsPick);
  const songLyrics = savedVocals?.lyrics || pickedLyrics?.text || "";
  const lyricsSource = songLyrics || (doc ? lyricsText(doc) : "");
  // The slides the model made (on the take this one was edited from); the
  // ones edits left behind get words again.
  const slideTicks = useMemo(() => {
    let root = take;
    const seen = new Set();
    while (root?.parentId && !seen.has(root.id)) {
      seen.add(root.id);
      root = vocals.takes.find((item) => item.id === root.parentId) || null;
    }
    const lead = root?.vocals?.lines?.find((line) => line.id === "lead") || root?.vocals?.lines?.[0];
    if (!lead) return null;
    return new Set(lead.notes.filter((note) => String(note[3] ?? "").trim() === "+").map((note) => note[0]));
  }, [take, vocals.takes]);
  // Keep the words up to the selected note and fit the rest of the lyrics
  // after it.
  const fitFromHere = useCallback(() => {
    if (selected == null || !lyricsSource.trim()) return false;
    const lang = project.songParts?.vocals?.lyricsLang || "";
    const readings = project.songParts?.vocals?.lyricSets?.find?.((set) => set.id === project.songParts?.vocals?.lyricsPick)?.readings || null;
    return apply((d) => fitRest(d, lyricsSource, selected, { lang: lang || undefined, slideTicks, readings }).vocals);
  }, [selected, lyricsSource, project.songParts, slideTicks, apply]);

  // A line's words as text, and a line typed as text.
  const lineText = useCallback((index) => (doc ? lineWords(doc, index) : ""), [doc]);
  const setLineText = useCallback((index, text) => {
    const lang = japanese ? "ja" : project.songParts?.vocals?.lyricsLang || undefined;
    return apply((d) => fitLine(d, index, text, { lang }).vocals);
  }, [japanese, project.songParts, apply]);

  // The next line to check after the selection (or the playhead).
  const nextIssue = useCallback(() => {
    if (!issues.length) return;
    const from = selected ?? -1;
    const issue = issues.find((item) => item.first > from) || issues[0];
    select(issue.first, { reveal: true });
  }, [issues, selected, select]);

  // [ and ] go to the previous or next line; a press just after a line
  // starts goes back past it, like a music player's back.
  const jumpLine = useCallback((dir) => {
    if (!phrases.length) return;
    const now = highwayRef.current?.getTime?.() ?? 0;
    const starts = phrases.map((phrase) => seconds(phrase.startTick));
    const at = dir > 0
      ? starts.findIndex((start) => start > now + 0.7)
      : starts.findLastIndex((start) => start < now - 1.5);
    const target = at >= 0 ? at : dir > 0 ? -1 : 0;
    if (target < 0) return;
    setSelected(null);
    seek(starts[target] - 0.6);
  }, [phrases, highwayRef, seconds, seek, setSelected]);

  // ── keys ────────────────────────────────────────────────────────────
  const keyHandler = useRef(null);
  keyHandler.current = (e) => {
    if (e.defaultPrevented) return;
    const target = e.target;
    if (target?.closest?.("input, textarea, select, [contenteditable=true]")) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (pasting) cancelPaste();
      travel(!e.shiftKey);
      return;
    }
    if (mod && e.key.toLowerCase() === "y") {
      e.preventDefault();
      if (pasting) cancelPaste();
      travel(false);
      return;
    }
    if (e.altKey && !mod && selected != null && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      nudge(e.key === "ArrowLeft" ? -1 : 1, e.shiftKey);
      return;
    }
    if (mod && !e.altKey && selected != null && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      tool(e.key === "ArrowLeft" ? "pull" : "push");
      return;
    }
    // Placing a paste: Enter puts it down where the ghost is, Esc lets go.
    if (pasting && !mod && !e.altKey && (e.key === "Enter" || e.key === "Escape")) {
      e.preventDefault();
      if (e.key === "Enter") commitPaste();
      else cancelPaste();
      return;
    }
    const shortcut = mod ? editShortcut(e) : null;
    if (shortcut) {
      e.preventDefault();
      // Any other edit key lets go of a copy being placed first.
      if (shortcut !== "paste" && pasting) cancelPaste();
      if (shortcut === "selectAll") pickMany(notes.map((_, index) => index));
      else if (shortcut === "copy") copyPicked();
      else if (shortcut === "cut") {
        // The cut words are on the clipboard, so they don't move on.
        if (copyPicked("cut")) removeNotes(picked, { withWords: true });
      } else if (shortcut === "paste") paste();
      else if (shortcut === "duplicate") duplicate();
      return;
    }
    if (mod || e.altKey) return;
    if (e.key === " ") {
      e.preventDefault();
      togglePlay();
      return;
    }
    if (e.key === "Escape") {
      // The help menu goes first; Esc clears the rest.
      if (helpOpen) {
        setHelpOpen(false);
        return;
      }
      if (lyricsOpen) return;
      // The loop mark goes first; Esc clears the selection otherwise.
      if (loopMarks.length) {
        setLoopMarksState([]);
        setLoopOn(false);
        return;
      }
      setSelected(null);
      return;
    }
    const key = e.key.toLowerCase();
    if (key === "l") {
      toggleLoop();
      return;
    }
    if (e.key === "[" || e.key === "]") {
      e.preventDefault();
      jumpLine(e.key === "]" ? 1 : -1);
      return;
    }
    // + is Slide on a picked note; with nothing picked, + and - zoom.
    if (e.key === "=" || (e.key === "+" && selected == null)) {
      zoomAtRef.current?.(1.25);
      return;
    }
    if (e.key === "-") {
      zoomAtRef.current?.(0.8);
      return;
    }
    // Tab (it flips tabs on guitar) and the arrows walk the notes.
    const walk = { Tab: e.shiftKey ? -1 : 1, ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (walk) {
      e.preventDefault();
      if (pasting) cancelPaste();
      if (selected == null) select(issues[0]?.first ?? 0, { reveal: true });
      else select(step(selected, walk), { reveal: true });
      return;
    }
    if (selected == null) return;
    const keys = {
      ArrowUp: e.shiftKey ? "octaveUp" : "up",
      ArrowDown: e.shiftKey ? "octaveDown" : "down",
      Delete: "remove",
      Backspace: "remove",
      "+": "hold",
      "#": "talky",
    };
    if (keys[e.key]) {
      e.preventDefault();
      tool(keys[e.key]);
      return;
    }
    if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      startTyping(selected);
      return;
    }
    // Any letter starts typing over the selected note's word.
    if (e.key.length === 1 && /[\p{L}\p{N}'’¿¡(]/u.test(e.key)) {
      e.preventDefault();
      startTyping(selected, e.key);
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

  // Leaving the tab ends the typing; a loop stops with it.
  useEffect(() => {
    if (active) return;
    setTyping(null);
    setLoopOn(false);
    setLoopMarksState([]);
    setLyricsOpen(false);
    setHelpOpen(false);
  }, [active]);

  return {
    take,
    doc,
    track,
    notes,
    phrases,
    issues,
    wordedLines,
    phraseOf,
    playheadLine,
    selected,
    select,
    picked,
    pickedSet,
    pickMany,
    togglePick,
    toolOk,
    pickedAre,
    moveNotes,
    removeNotes,
    copy: copyPicked,
    copyPicked,
    paste,
    duplicate,
    clipCount,
    clipNotice,
    // The copy being placed: { items, pos } (pos.current its tick) or null.
    pasteGhost: placing.paste,
    pasting,
    commitPaste,
    cancelPaste,
    snap,
    setSnap,
    gridStep,
    typing,
    splitTyping,
    setTyping,
    startTyping,
    typeKey,
    finishTyping,
    zoomAtRef,
    tool,
    movePitch,
    moveNote,
    addNote,
    drawStroke,
    cutAt,
    stretch,
    fitFromHere,
    lineText,
    setLineText,
    canFitRest: Boolean(lyricsSource.trim()),
    looksRight,
    nextIssue,
    fit,
    lyricsDraft: lyricsSource,
    lyricsLang: project.songParts?.vocals?.lyricsLang || "",
    lyricsOpen,
    setLyricsOpen,
    helpOpen,
    setHelpOpen,
    zoom,
    setZoom,
    loopOn,
    loopMarks,
    setLoopMarks,
    toggleLoop,
    togglePlay,
    seek,
    seconds,
    ticks,
    canUndo: session.past.length > 0 && session.key === take?.id,
    canRedo: session.future.length > 0 && session.key === take?.id,
    undo: () => travel(true),
    redo: () => travel(false),
  };
}
