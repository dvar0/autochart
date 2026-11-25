import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildVocalTrack } from "../../../lib/chart/vocals.js";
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
import { t } from "../../../i18n/index.js";
import { lyricSetPatch } from "./LyricSets.jsx";
import { pushHistory, travelHistory } from "../edit/editFrame.jsx";
import { loopSpanAt } from "../edit/editRegions.js";
import { loopMarkIndexAt } from "../edit/rollFrame.js";

// What a lyric shows in the roll: the syllable without its symbols, and
// what the symbols say.
export function readLyric(raw = "") {
  const text = String(raw);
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

// The vocals Edit tab: the take's words and pitches, edited a step at a time
// with undo. A change is saved at once (the first one makes an edited copy
// of the take, as guitar edits do), so the stage always shows what's here.
export default function useVocalEditor(project, parts, highwayRef, active) {
  const vocals = parts.vocals;
  const take = vocals.takes.find((item) => item.id === vocals.selectedId) || null;
  const [session, setSession] = useState({ key: "", doc: null, past: [], future: [] });
  const [selected, setSelected] = useState(null);
  const [typing, setTyping] = useState(null); // { index, text, fresh }
  const [loopOn, setLoopOn] = useState(false);
  // The loop mark: a span of bars dragged on the roll's ruler, played
  // exactly instead of the line Loop otherwise takes.
  const [loopMarks, setLoopMarksState] = useState([]);
  const [lyricsOpen, setLyricsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [zoom, setZoom] = useState(1.5);
  // The roll's pointer: select (move notes), draw (pen) or cut (scissors).
  const [mode, setMode] = useState("select");
  // The roll zooms around a point it knows; the toolbar's buttons use it.
  const zoomAtRef = useRef(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;

  // A take picked in the deck (or another song) starts a new session; our own
  // edited copy taking over from its source keeps the one we have.
  useEffect(() => {
    if (!take) return;
    if (take.id === sessionRef.current.key) return;
    const raw = take.vocals || null;
    setSession({ key: take.id, doc: raw, past: [], future: [] });
    setSelected(null);
    setTyping(null);
    setLoopOn(false);
    setLoopMarksState([]);
  }, [take]);

  const doc = session.key === take?.id ? session.doc : take?.vocals || null;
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
  const apply = useCallback((op, extra = null) => {
    const current = sessionRef.current;
    if (!current.doc || !take) return false;
    const next = op(current.doc);
    if (!next || next === current.doc) return false;
    const id = saveVocals(take, next, extra);
    const updated = pushHistory(current, next, id || current.key);
    sessionRef.current = updated;
    setSession(updated);
    return true;
  }, [take, saveVocals]);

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
  }, [notes, seconds, seek]);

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
  const tool = useCallback((id) => {
    if (selected == null) return false;
    const index = selected;
    const lyric = readLyric(notes[index]?.[3]);
    switch (id) {
      case "push": return apply((d) => pushWords(d, index)) && (setSelected(Math.min(index + 1, notes.length - 1)), true);
      case "pull": return apply((d) => pullWords(d, index)) && (setSelected(Math.max(index - 1, 0)), true);
      case "merge": return apply((d) => mergeNext(d, index));
      case "split": return apply((d) => splitNote(d, index));
      case "join": return apply((d) => joinNext(d, index));
      case "hold": return apply((d) => setHold(d, index, !lyric.slide));
      case "talky": return apply((d) => setTalky(d, index, !lyric.talky));
      case "clear": return apply((d) => setLyric(d, index, ""));
      case "remove": return apply((d) => deleteNote(d, index)) && (setSelected(notes.length > 1 ? Math.min(index, notes.length - 2) : null), true);
      case "up": return apply((d) => setPitch(d, index, notes[index][2] + 1));
      case "down": return apply((d) => setPitch(d, index, notes[index][2] - 1));
      case "octaveUp": return apply((d) => setPitch(d, index, notes[index][2] + 12));
      case "octaveDown": return apply((d) => setPitch(d, index, notes[index][2] - 12));
      default: return false;
    }
  }, [selected, notes, apply]);

  const movePitch = useCallback((index, pitch) => apply((d) => setPitch(d, index, pitch)), [apply]);
  const moveNote = useCallback((index, tick, length) => apply((d) => setTiming(d, index, tick, length)), [apply]);
  const stretch = useCallback((index, tick, length) => apply((d) => stretchNote(d, index, tick, length)), [apply]);
  // Alt+arrows: the note a 16th (Shift: a 64th) earlier or later.
  const nudge = useCallback((index, dir, fine) => {
    const note = notes[index];
    if (!note) return false;
    const step = (doc?.resolution || 192) / (fine ? 16 : 4);
    return apply((d) => setTiming(d, index, note[0] + dir * step, note[1]));
  }, [notes, doc, apply]);
  // A new note where the roll was double-clicked: an eighth long (or up to
  // the next note), on the grid, typed on straight away.
  const addNote = useCallback((time, pitch, { fine = false } = {}) => {
    if (!doc) return;
    const resolution = doc.resolution || 192;
    const grid = resolution / (fine ? 16 : 4);
    const tick = Math.floor(ticks(time) / grid) * grid;
    let placed = null;
    const ok = apply((d) => {
      placed = placeNote(d, tick, resolution / 2, pitch);
      return placed.vocals;
    });
    if (!ok || placed.index < 0) return;
    setSelected(placed.index);
    setTyping({ index: placed.index, text: "", fresh: true });
  }, [doc, ticks, apply]);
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
    }, { lyrics: text, lyricsLang: lang || "", ...lyricSetPatch(project.songParts?.vocals, text, t("Fitted in the editor"), extra) });
    if (ok) {
      setSelected(null);
      setTyping(null);
    }
    return fitted;
  }, [apply, project.songParts]);

  // The lyrics last fitted, or else the version picked for the vocals model.
  const savedVocals = project.songParts?.vocals;
  const pickedSet = savedVocals?.lyricSets?.find?.((set) => set.id === savedVocals.lyricsPick);
  const songLyrics = savedVocals?.lyrics || pickedSet?.text || "";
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

  // ── keys ────────────────────────────────────────────────────────────
  const keyHandler = useRef(null);
  keyHandler.current = (e) => {
    if (e.defaultPrevented) return;
    const target = e.target;
    if (target?.closest?.("input, textarea, select, [contenteditable=true]")) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      travel(!e.shiftKey);
      return;
    }
    if (mod && e.key.toLowerCase() === "y") {
      e.preventDefault();
      travel(false);
      return;
    }
    if (e.altKey && !mod && selected != null && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      nudge(selected, e.key === "ArrowLeft" ? -1 : 1, e.shiftKey);
      return;
    }
    if (mod && !e.altKey && selected != null && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      tool(e.key === "ArrowLeft" ? "pull" : "push");
      return;
    }
    if (mod || e.altKey) return;
    if (e.key === " ") {
      e.preventDefault();
      togglePlay();
      return;
    }
    if (e.key === "Escape") {
      if (lyricsOpen || helpOpen) return;
      // The loop mark goes first; Esc clears the selection otherwise.
      if (loopMarks.length) {
        setLoopMarksState([]);
        setLoopOn(false);
        return;
      }
      setSelected(null);
      return;
    }
    // Tab (it flips tabs on guitar) and the arrows walk the notes.
    const walk = { Tab: e.shiftKey ? -1 : 1, ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (walk) {
      e.preventDefault();
      if (selected == null) select(issues[0]?.first ?? 0, { reveal: true });
      else select(step(selected, walk), { reveal: true });
      return;
    }
    if (selected == null) return;
    const keys = {
      ArrowUp: e.shiftKey ? "octaveUp" : "up",
      ArrowDown: e.shiftKey ? "octaveDown" : "down",
      Delete: e.shiftKey ? "remove" : "clear",
      Backspace: e.shiftKey ? "remove" : "clear",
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
    if (e.key.length === 1 && /[\p{L}\p{N}'’+#¿¡(]/u.test(e.key)) {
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
    mode,
    setMode,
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
