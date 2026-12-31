import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { I } from "../../../icons.jsx";
import { msg, t, tn } from "../../../i18n/index.js";
import { guessLanguage, lyricsText, parseLyrics } from "../../../lib/chart/lyrics.js";
import { chipText, lrcRows, lrcText, readTime, rowAtTime } from "../../../lib/chart/lrcRows.js";
import { isJapaneseText } from "../../../../shared/jaLyrics.js";
import { toRomajiLyrics } from "../../../services/jaReadings.js";
import { lookupSong } from "../../../services/lyricsLookup.js";

// The languages a song's words can be in: what the vocals model listens for,
// and how the editor splits words into syllables. "" guesses.
export const VOCAL_LANGUAGES = [
  { id: "", label: msg("Guess") },
  { id: "en", label: "English" },
  { id: "es", label: "Español" },
  { id: "pt", label: "Português" },
  { id: "ja", label: "日本語" },
];

// How a Japanese take's words are written on the stage and in the chart.
export const LYRIC_SCRIPTS = [
  { id: "romaji", label: msg("Romaji") },
  { id: "kana", label: msg("Kana") },
  { id: "original", label: msg("Original") },
];

function languageName(id) {
  const item = VOCAL_LANGUAGES.find((language) => language.id === id);
  return item ? t(item.label) : "";
}

function readLyrics(text) {
  try {
    return parseLyrics(text);
  } catch {
    return { lines: [], timed: false };
  }
}

function sameWords(a, b) {
  const norm = (text) => String(text || "").replace(/\s+/g, " ").trim().toLowerCase();
  return norm(a) === norm(b);
}

function newSetId() {
  return `lyrics-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

// The part patch that saves `text` as a new version of the song's lyrics and
// picks it, or picks the version that already has those words. For the
// editor's Fit, and for the words a vocals take came back with. `origin` is
// where the words came from, for the usage counts only ("lookup", "lrc",
// "pasted"); unknown stays off the set, which counts as pasted.
export function lyricSetPatch(savedVocals, text, name, extra = null, origin = "") {
  const sets = Array.isArray(savedVocals?.lyricSets) ? savedVocals.lyricSets : [];
  if (!String(text || "").trim()) return {};
  const same = sets.find((set) => sameWords(set.text, text));
  if (same) return { lyricsPick: same.id };
  const id = newSetId();
  const set = { id, name, text, updatedAt: Date.now() };
  if (origin) set.origin = origin;
  if (extra?.original) {
    set.original = extra.original;
    set.readings = extra.readings || null;
  }
  return { lyricSets: [...sets, set], lyricsPick: id };
}

// A take's words as lyrics: the imported chart's, or a take the model wrote
// words for.
function takeWords(take) {
  if (!take?.vocals) return "";
  try {
    return lyricsText(take.vocals);
  } catch {
    return "";
  }
}

function takeSourceName(take) {
  if (take.source === "imported-chart") return t("From the chart");
  return t("From take {badge}", { badge: take.badge });
}

// The song's lyrics for the vocals model: any number of versions (one from a
// lyrics site, a cleaned-up copy, an .lrc, the words a take came back with),
// kept in the song (project.songParts.vocals.lyricSets), and the one Generate
// uses (lyricsPick; "" lets the model write what it hears). The imported
// chart's words show as a version of their own until they're edited into a
// saved one. The language is the one the editor's lyrics sheet uses too
// (lyricsLang).
// `vocals`: the vocals part's takes (parts.jsx); `part` closes the sheet
// when the part changes.
export function useLyricSets(project, part, vocals) {
  const saved = project.songParts?.vocals || null;
  const savedSets = useMemo(() => (Array.isArray(saved?.lyricSets) ? saved.lyricSets : []), [saved?.lyricSets]);
  const language = saved?.lyricsLang || "";
  const script = saved?.lyricsScript || "romaji";
  // How a take from these lyrics is timed: "written" (each line at its
  // stamp), or "matched" (the vocals model listens for each word).
  const timing = saved?.lyricsTiming === "matched" ? "matched" : "written";
  // Whether a model's take keeps the picked lyrics' words as they are.
  const exact = saved?.lyricsExact !== false;
  // The set open in the sheet: its id, "new" for one not saved yet, or "".
  const [editingId, setEditingId] = useState("");

  // Takes with words, to start a version from.
  const takes = vocals?.takes;
  const sources = useMemo(() => (takes || [])
    .map((take) => ({ id: `take:${take.id}`, takeId: take.id, name: takeSourceName(take), text: takeWords(take), imported: take.source === "imported-chart" }))
    .filter((source) => source.text.trim()), [takes]);
  const chart = sources.find((source) => source.imported && !savedSets.some((set) => sameWords(set.text, source.text))) || null;
  const sets = useMemo(() => (chart ? [{ ...chart, fromChart: true }, ...savedSets] : savedSets), [chart, savedSets]);
  // Until something is picked, a song whose chart has words uses those.
  const pickedId = saved?.lyricsPick === undefined
    ? chart?.id || ""
    : sets.some((set) => set.id === saved.lyricsPick) ? saved.lyricsPick : "";

  const saveSongPart = project.saveSongPart;
  const save = useCallback(
    (patch) => saveSongPart?.("vocals", { ...(saved || {}), ...patch }),
    [saveSongPart, saved]
  );

  useEffect(() => {
    setEditingId("");
  }, [part, project.songId]);

  // Words a vocals take just came back with are kept as a version when the
  // model wrote what it heard (not when it read pasted lyrics).
  const justMade = project.justGeneratedId;
  const keptRef = useRef("");
  useEffect(() => {
    if (!justMade || keptRef.current === justMade) return;
    const source = sources.find((item) => item.takeId === justMade);
    if (!source || takes?.find((take) => take.id === justMade)?.words?.given) return;
    keptRef.current = justMade;
    const patch = lyricSetPatch(saved, source.text, source.name);
    if (patch.lyricSets) save({ lyricSets: patch.lyricSets });
  }, [justMade, sources, takes, saved, save]);

  const picked = sets.find((set) => set.id === pickedId) || null;
  // The language the model would listen for: the picked one, or a guess from
  // the picked lyrics ("" with none: the model listens for it).
  const guessedLanguage = language || (picked ? guessLanguage(picked.original || picked.text) : "");
  const open = (id) => {
    project.setAdvancedSettingsOpen?.(false);
    setEditingId(id);
  };
  const editing = editingId === "new"
    ? { id: "new", name: "", text: "" }
    : sets.find((set) => set.id === editingId) || null;
  // What a lyrics search starts from: the song's details, or its file name.
  const details = project.details || {};
  const song = lookupSong({
    title: details.title,
    artist: details.artist,
    fileName: String(project.sourceAudioName || "").replace(/\.[^/.]+$/, ""),
  });
  return {
    sets,
    sources,
    pickedId,
    picked,
    language,
    guessedLanguage,
    script,
    japanese: guessedLanguage === "ja",
    timing,
    exact,
    // What Generate sends: romaji when the version was converted, and where
    // the words came from (a count field only).
    forModel: { text: picked?.text || "", language: guessedLanguage, origin: picked?.origin || "", exact },
    pick: (id) => save({ lyricsPick: id }),
    setLanguage: (id) => save({ lyricsLang: id }),
    setScript: (id) => save({ lyricsScript: id }),
    setExact: (on) => save({ lyricsExact: on }),
    setTiming: (id) => save({ lyricsTiming: id === "matched" ? "matched" : "written" }),
    editingId,
    editing,
    song,
    // The lyrics search sheet (LyricsFind.jsx).
    finding: editingId === "find",
    find: () => open("find"),
    // Lyrics found online, kept as a version and picked.
    addFound: async (text, name) => {
      let stored = text;
      let extra = null;
      if (isJapaneseText(text)) {
        try {
          const result = await toRomajiLyrics(text);
          stored = result.text;
          extra = { original: text, readings: result.readings };
        } catch {
          extra = { original: text };
        }
      }
      const patch = lyricSetPatch(saved, stored, name, extra, "lookup");
      if (patch.lyricSets || patch.lyricsPick) save(patch);
      setEditingId("");
    },
    edit: open,
    add: () => open("new"),
    close: () => setEditingId(""),
    // A new version is saved once it has words, and picked. Editing the
    // chart's words saves them as a version of their own. `origin` marks a
    // new set's source (the sheet knows: an .lrc file, else pasted).
    commit: (id, { name, text, original = "", readings = null, origin = "" }) => {
      const fields = { text, updatedAt: Date.now() };
      if (original) {
        fields.original = original;
        fields.readings = readings || null;
      }
      const current = sets.find((set) => set.id === id);
      if (id === "new" || current?.fromChart) {
        if (!text.trim() || (current && sameWords(current.text, text) && !name.trim() && !original)) return;
        const fallback = current?.name || t("Lyrics {n}", { n: savedSets.length + 1 });
        const newId = newSetId();
        const set = { id: newId, name: name.trim() || fallback, ...fields };
        if (origin) set.origin = origin;
        save({ lyricSets: [...savedSets, set], lyricsPick: newId });
        return;
      }
      save({
        lyricSets: savedSets.map((set) => {
          if (set.id !== id) return set;
          const next = { ...set, name: name.trim() || set.name, ...fields };
          if (!original) {
            delete next.original;
            delete next.readings;
          }
          return next;
        }),
      });
    },
    remove: (id) => {
      setEditingId("");
      save({ lyricSets: savedSets.filter((set) => set.id !== id), ...(pickedId === id ? { lyricsPick: "" } : {}) });
    },
  };
}

// The rail's Lyrics field on vocals: the language in its header, the song's
// versions as one-line rows (one picked, "None" lets the model write what it
// hears), and Add lyrics under them. `timed` is the Lyrics tab's list: a take
// is made from the picked version's times, so there's no "None" and a
// version without times can't be picked.
export function LyricsField({ lyrics, disabled, timed = false }) {
  const { sets, pickedId, editingId } = lyrics;
  const counts = useMemo(() => new Map(sets.map((set) => {
    const parsed = readLyrics(set.text);
    return [set.id, { lines: parsed.lines.length, timed: parsed.timed }];
  })), [sets]);
  const guess = lyrics.guessedLanguage && !lyrics.language ? languageName(lyrics.guessedLanguage) : "";
  return (
    <div className="variant-field generation-field lyric-field">
      <div className="field-line">
        <label>{t("Lyrics")}</label>
        <span className="lyric-lang" title={t("What the singing is in")}>
          <select value={lyrics.language} onChange={(e) => lyrics.setLanguage(e.target.value)} disabled={disabled} aria-label={t("Language")}>
            {VOCAL_LANGUAGES.map((item) => (
              <option key={item.id} value={item.id}>
                {item.id ? t(item.label) : guess ? t("{language} (guess)", { language: guess }) : t("Guess language")}
              </option>
            ))}
          </select>
          <I.chev />
        </span>
      </div>
      <div className="field-line">
        <label>{t("Lyrics written in")}</label>
        <span className="lyric-lang" title={t("Lyrics written in")}>
          <select
            // Words in any other language show as they're written.
            value={lyrics.japanese ? lyrics.script : "original"}
            onChange={(e) => lyrics.setScript(e.target.value)}
            disabled={disabled || !lyrics.japanese}
            aria-label={t("Lyrics written in")}
          >
            {LYRIC_SCRIPTS.map((item) => <option key={item.id} value={item.id}>{t(item.label)}</option>)}
          </select>
          <I.chev />
        </span>
      </div>
      {sets.length > 0 && (
        <div className="lyric-list" role="radiogroup" aria-label={t("Lyrics")}>
          {sets.map((set) => {
            const active = pickedId === set.id;
            const count = counts.get(set.id);
            const untimed = timed && !count.timed;
            return (
              <div key={set.id} className={"lyric-row" + (active ? " active" : "") + (editingId === set.id ? " editing" : "")}>
                <button
                  type="button"
                  className="lyric-row-pick"
                  role="radio"
                  aria-checked={active}
                  onClick={() => lyrics.pick(set.id)}
                  disabled={disabled || untimed}
                  title={untimed ? t("These lyrics have no times") : undefined}
                >
                  <span className="lyric-dot" aria-hidden="true" />
                  <b>{set.name}</b>
                  <small>
                    {timed
                      ? count.timed ? tn(count.lines, "{count} line with times", "{count} lines with times") : t("No times")
                      : tn(count.lines, "{count} line", "{count} lines")}
                  </small>
                </button>
                <button
                  type="button"
                  className="lyric-row-edit"
                  onClick={() => lyrics.edit(set.id)}
                  disabled={disabled}
                  aria-label={t("Edit {name}", { name: set.name })}
                  title={t("Edit")}
                >
                  <I.pencil />
                </button>
              </div>
            );
          })}
          {!timed && <div className={"lyric-row is-none" + (pickedId === "" ? " active" : "")}>
            <button
              type="button"
              className="lyric-row-pick"
              role="radio"
              aria-checked={pickedId === ""}
              onClick={() => lyrics.pick("")}
              disabled={disabled}
            >
              <span className="lyric-dot" aria-hidden="true" />
              <b>{t("None")}</b>
              <small>{t("The model listens")}</small>
            </button>
          </div>}
        </div>
      )}
      {lyrics.picked && !timed && (
        <div className="field-line lyric-exact">
          <label title={t("On, the take has the same words as these lyrics, typos included, and the model only decides when and how high they're sung. Off, it can write what it hears instead.")}>
            {t("Prevent lyric changes")}
          </label>
          <button
            type="button"
            className={"model-switch" + (lyrics.exact ? " on" : "")}
            onClick={() => lyrics.setExact(!lyrics.exact)}
            disabled={disabled}
            aria-pressed={lyrics.exact}
            aria-label={t("Prevent lyric changes")}
          >
            <span className="model-switch-knob" aria-hidden="true" />
          </button>
        </div>
      )}
      <div className={"lyric-actions" + (sets.length ? "" : " is-empty")}>
        <button type="button" className={"lyric-add" + (editingId === "new" ? " active" : "")} onClick={lyrics.add} disabled={disabled}>
          <I.plus />
          <span>
            <b>{t("Add lyrics")}</b>
            {!sets.length && <small>{t("Paste or open a file")}</small>}
          </span>
        </button>
        <button type="button" className={"lyric-add is-online" + (lyrics.finding ? " active" : "")} onClick={lyrics.find} disabled={disabled}>
          <I.globe />
          <span>
            <b>{t("Find online")}</b>
            {!sets.length && <small>{t("Search lrclib.net")}</small>}
          </span>
        </button>
      </div>
      {!sets.length && !timed && <small className="lyric-optional">{t("Optional. Without them the model writes what it hears.")}</small>}
    </div>
  );
}

// A row's time, typed in place ("1:02.50", or seconds). Enter or leaving the
// field keeps it; something that isn't a time goes back to what it was. An
// untimed row can be given one; clearing a line's time makes it untimed.
function TimeField({ time, early, disabled, onCommit, onDone }) {
  const [draft, setDraft] = useState(null);
  const shown = chipText(time);
  const commit = () => {
    if (draft == null) return;
    const text = draft.trim();
    setDraft(null);
    if (!text) {
      if (time != null) onCommit(null);
      return;
    }
    const next = readTime(text);
    if (next != null && next !== time) onCommit(next);
  };
  return (
    <span className={"lrc-time-wrap" + (early ? " is-early" : "")}>
      <input
        className="lrc-time"
        value={draft ?? shown}
        placeholder="–"
        onFocus={(e) => { setDraft(shown); e.target.select(); }}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
            onDone?.();
          }
        }}
        readOnly={disabled}
        inputMode="decimal"
        spellCheck={false}
        aria-label={t("Time")}
        title={t("Type a time, like 1:02.50")}
      />
      {early && <span className="lrc-warn" title={t("Earlier than the line above")} />}
    </span>
  );
}

// One version of the lyrics, pasted, opened from a file or started from a
// take's words, over the stage like More settings. It saves when it closes
// (Done, Esc or a click outside); a new one with no words isn't kept. A new
// set remembers where its words came from: an .lrc file, else pasted.
// The sheet has two views of the same text: Lines (one row per line, with its
// time) and Text (today's textarea). Clicks on the stage, the transport and
// the Edit tab's roll leave the sheet open (they carry data-keeps-sheets), so
// the words stay at hand while listening; Ctrl+Space plays and pauses,
// Alt+Left / Alt+Right seek 3 s.
export function LyricSetSheet({ lyrics, highwayRef = null }) {
  const set = lyrics.editing;
  const panelRef = useRef(null);
  const fileRef = useRef(null);
  const listRef = useRef(null);
  const inputRefs = useRef([]);
  const initialSource = set?.original || set?.text || "";
  const [name, setName] = useState(set?.fromChart ? "" : set?.name || "");
  // Opened without the file's last line break, which Lines would show as an
  // empty row.
  const [text, setText] = useState(() => initialSource.replace(/\s+$/, ""));
  const [romaji, setRomaji] = useState(set?.original ? set.text || "" : "");
  const [readings, setReadings] = useState(set?.readings || null);
  const [romajiError, setRomajiError] = useState("");
  const skipConvert = useRef(Boolean(set?.original && set?.text));
  const originRef = useRef("");
  const showRomaji = isJapaneseText(text);
  const draft = useRef({ name, text, romaji, readings, showRomaji });
  draft.current = { name, text, romaji, readings, showRomaji };
  // Which view is open. Lines when the words have times; Text for plain
  // lyrics and new sets. Both edit the same string.
  const [view, setView] = useState(() => (set?.id !== "new" && readLyrics(initialSource).timed ? "lines" : "text"));
  const [playhead, setPlayhead] = useState(0);
  const [tapping, setTapping] = useState(false);
  const [tapAt, setTapAt] = useState(0);
  // The row Tap mode starts from: the last input focused, else the first.
  const [tapFrom, setTapFrom] = useState(0);
  // The text being typed into one row (its index), kept exactly as typed
  // until the row loses focus: rows parse out of the text trimmed, so a
  // trailing space or a cleared line would otherwise snap back mid-word.
  const [rowDraft, setRowDraft] = useState(null);
  const tappingRef = useRef(false);
  tappingRef.current = tapping;
  const tapAtRef = useRef(0);
  tapAtRef.current = tapAt;
  const parsed = useMemo(() => lrcRows(text), [text]);
  const { rows } = parsed;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  useEffect(() => {
    if (!showRomaji) return undefined;
    if (skipConvert.current) {
      skipConvert.current = false;
      return undefined;
    }
    let cancel = false;
    const timer = setTimeout(() => {
      toRomajiLyrics(text).then((result) => {
        if (cancel) return;
        setRomaji(result.text);
        setReadings(result.readings);
        setRomajiError("");
      }).catch((error) => {
        if (cancel) return;
        setRomajiError(error?.code === "desktop" ? "desktop" : "fail");
      });
    }, 250);
    return () => {
      cancel = true;
      clearTimeout(timer);
    };
  }, [text, showRomaji]);
  const isNew = set?.id === "new";
  const fromChart = Boolean(set?.fromChart);

  const finish = useRef(null);
  finish.current = () => {
    if (set) {
      const draftNow = draft.current;
      const romajiText = draftNow.showRomaji ? draftNow.romaji.trim() : "";
      lyrics.commit(set.id, {
        name: draftNow.name,
        ...(romajiText
          ? { text: romajiText, original: draftNow.text, readings: draftNow.readings }
          : { text: draftNow.text }),
        // Only a new set takes an origin; an edited one keeps its own.
        ...(isNew || fromChart ? { origin: originRef.current } : {}),
      });
    }
    lyrics.close();
  };

  // Rows back into the text.
  const writeRows = (nextRows) => setText((current) => {
    const at = lrcRows(current);
    return lrcText(at.headers, nextRows);
  });
  const updateRow = (i, patch) => {
    const next = rowsRef.current.map((row, k) => (k === i ? { ...row, ...patch } : row));
    writeRows(next);
  };
  const removeRow = (i) => {
    writeRows(rowsRef.current.filter((_, k) => k !== i));
  };
  const focusRow = (i) => {
    const at = Math.max(0, Math.min(i, rowsRef.current.length - 1));
    requestAnimationFrame(() => inputRefs.current[at]?.focus());
  };
  const playFrom = (seconds) => {
    const h = highwayRef?.current;
    if (!h) return;
    h.seek?.(Math.max(0, seconds));
    if (!h.isPlaying?.()) h.play?.();
  };
  const nowSeconds = () => highwayRef?.current?.getTime?.() ?? 0;

  // The playhead, while the sheet is open.
  useEffect(() => {
    if (!highwayRef) return undefined;
    const timer = setInterval(() => setPlayhead(nowSeconds()), 250);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highwayRef]);

  // The line being sung keeps itself in view while playing (not while typing).
  const active = useMemo(() => rowAtTime(rows, playhead), [rows, playhead]);
  useEffect(() => {
    if (active < 0) return;
    const list = listRef.current;
    if (!list || tappingRef.current) return;
    if (document.activeElement?.closest?.(".lrc-rows")) return;
    if (!highwayRef?.current?.isPlaying?.()) return;
    const row = list.querySelector(`[data-row="${active}"]`);
    if (row && (row.offsetTop < list.scrollTop || row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)) {
      list.scrollTop = row.offsetTop - (list.clientHeight - row.offsetHeight) / 3;
    }
  }, [active, highwayRef]);

  // While tapping, the row waiting for its stamp stays in view.
  useEffect(() => {
    if (!tapping) return;
    const list = listRef.current;
    const row = list?.querySelector(`[data-row="${tapAt}"]`);
    if (row && (row.offsetTop < list.scrollTop || row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)) {
      list.scrollTop = row.offsetTop - (list.clientHeight - row.offsetHeight) / 3;
    }
  }, [tapping, tapAt]);

  // Tap mode: the song plays and Space stamps each row in turn.
  const tapNow = () => {
    const i = tapAtRef.current;
    updateRow(i, { time: nowSeconds() });
    setTapAt(Math.min(i + 1, Math.max(0, rowsRef.current.length - 1)));
  };
  const startTapping = () => {
    // Leave whatever has focus (the Tap button): Space keyup would click it.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const start = Math.max(0, Math.min(tapFrom, rowsRef.current.length - 1));
    setTapAt(start);
    setTapping(true);
    const first = rowsRef.current[start];
    // A row with a time plays from a little before it, to hear the run-up.
    if (first?.time != null) playFrom(first.time - 2);
    else if (!highwayRef?.current?.isPlaying?.()) highwayRef?.current?.play?.();
  };
  const stopTapping = () => setTapping(false);

  useEffect(() => {
    const onKey = (e) => {
      if (tappingRef.current) {
        // Hold the keys Tap mode uses back from everything else (the song's
        // Space-to-play listens on window too).
        if (e.key === "Escape" || e.key === " " || e.key === "Backspace") {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
        if (e.key === "Escape") setTapping(false);
        // a held Space stamps once
        else if (e.key === " ") {
          if (!e.repeat) tapNow();
        }
        else if (e.key === "Backspace") setTapAt((v) => Math.max(0, v - 1));
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        finish.current();
        return;
      }
      // While typing in the sheet, the keys a player uses reach the song.
      if (!panelRef.current?.contains(document.activeElement)) return;
      const h = highwayRef?.current;
      if (!h) return;
      if (e.code === "Space" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (h.isPlaying?.()) h.pause?.();
        else h.play?.();
      } else if (e.altKey && e.key === "ArrowLeft") {
        e.preventDefault();
        h.seek?.(Math.max(0, (h.getTime?.() ?? 0) - 3));
      } else if (e.altKey && e.key === "ArrowRight") {
        e.preventDefault();
        h.seek?.((h.getTime?.() ?? 0) + 3);
      }
    };
    // A focused button clicks on Space keyup: keep that quiet while tapping.
    const onKeyUp = (e) => {
      if (tappingRef.current && e.key === " ") {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    // A click on another version's pencil saves this one first, then
    // opens that one. Clicks on the stage and the transports keep the sheet.
    const onPointer = (e) => {
      if (panelRef.current?.contains(e.target)) return;
      if (e.target.closest?.("[data-keeps-sheets]")) return;
      finish.current();
    };
    // Capture, so this runs before the song's Space-to-play (a bubble
    // listener on window) and can hold the keys back.
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onKeyUp, true);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onKeyUp, true);
      document.removeEventListener("pointerdown", onPointer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!set) return null;
  const words = rows.filter((row) => row.text.trim()).length;
  const count = readLyrics(showRomaji && romaji.trim() ? romaji : text).lines.length;
  const rowKeys = (i, shown) => (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const caret = e.currentTarget.selectionStart ?? shown.length;
      const head = shown.slice(0, caret).trim();
      const tail = shown.slice(caret).trim();
      const next = rowsRef.current.map((r, k) => (k === i ? { ...r, text: head } : r));
      next.splice(i + 1, 0, { time: null, text: tail });
      // The draft's words are what the split wrote; drop it.
      setRowDraft(null);
      writeRows(next);
      focusRow(i + 1);
    } else if (e.key === "Backspace" && !shown && rows.length > 1) {
      e.preventDefault();
      setRowDraft(null);
      removeRow(i);
      focusRow(i - 1);
    } else if (e.key === "ArrowUp" && i > 0) {
      e.preventDefault();
      focusRow(i - 1);
    } else if (e.key === "ArrowDown" && i < rows.length - 1) {
      e.preventDefault();
      focusRow(i + 1);
    }
  };
  const rowNodes = rows.map((row, i) => {
    // What the row's input shows: the draft while it's being typed in.
    const shown = rowDraft && rowDraft.index === i ? rowDraft.text : row.text;
    const isBreak = row.time != null && !row.text.trim();
    let early = false;
    if (row.time != null) {
      for (let k = i - 1; k >= 0; k -= 1) {
        if (rows[k].time != null) { early = row.time < rows[k].time; break; }
      }
    }
    return (
      <li
        key={i}
        data-row={i}
        className={"lrc-row" + (active === i ? " is-now" : "") + (isBreak ? " is-break" : "") + (tapping && tapAt === i ? " is-tap" : "")}
      >
        <TimeField
          time={row.time}
          early={early}
          disabled={tapping}
          onCommit={(time) => updateRow(i, { time })}
          onDone={() => focusRow(i)}
        />
        <input
          ref={(el) => { inputRefs.current[i] = el; }}
          className="lrc-word"
          value={shown}
          onChange={(e) => {
            const next = e.target.value;
            setRowDraft({ index: i, text: next });
            // The text keeps the trimmed words. An emptied untimed row
            // would drop out of the text under the caret, so it waits
            // for blur.
            const clean = next.trim();
            if (clean || row.time != null) updateRow(i, { text: clean });
          }}
          onBlur={() => {
            if (rowDraft && rowDraft.index === i) updateRow(i, { text: rowDraft.text.trim() });
            setRowDraft(null);
          }}
          onKeyDown={rowKeys(i, shown)}
          onFocus={() => setTapFrom(i)}
          readOnly={tapping}
          aria-label={isBreak ? t("Break") : t("Line {n}", { n: i + 1 })}
          spellCheck={false}
        />
        {isBreak && <span className="lrc-break-tag">{t("Break")}</span>}
        <span className="lrc-row-keys">
          {row.time != null && (
            <>
              <button type="button" className="lrc-nudge" onClick={() => playFrom(row.time - 0.5)} title={t("Play from just before this line")} aria-label={t("Play from just before this line")}><I.play /></button>
              <button type="button" className="lrc-nudge" onClick={(e) => updateRow(i, { time: Math.max(0, row.time + (e.shiftKey ? -0.5 : -0.05)) })} title={t("Earlier (Shift: half a second)")}>‹</button>
              <button type="button" className="lrc-nudge" onClick={(e) => updateRow(i, { time: Math.max(0, row.time + (e.shiftKey ? 0.5 : 0.05)) })} title={t("Later (Shift: half a second)")}>›</button>
            </>
          )}
          <button type="button" className="lrc-now" onClick={() => updateRow(i, { time: nowSeconds() })} title={t("Set to the playhead")}>{t("Now")}</button>
        </span>
        {tapping && tapAt === i && <span className="lrc-tap-key">Space</span>}
      </li>
    );
  });

  return (
    <div className="more-settings vedit-sheet lyric-sheet" ref={panelRef} role="dialog" aria-label={t("Lyrics")}>
      <div className="ms-head">
        <input
          className="lyric-sheet-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={isNew ? t("Lyrics {n}", { n: lyrics.sets.filter((item) => !item.fromChart).length + 1 }) : set.name}
          aria-label={t("Name")}
          spellCheck={false}
        />
        <div className="segmented lyric-sheet-view">
          <button className={view === "lines" ? "active" : ""} aria-pressed={view === "lines"} onClick={() => { stopTapping(); setView("lines"); }} title={t("One line per row, with its time")}>
            {t("Lines")}
          </button>
          <button className={view === "text" ? "active" : ""} aria-pressed={view === "text"} onClick={() => { stopTapping(); setView("text"); }} title={t("The words as they're saved")}>
            {t("Text")}
          </button>
        </div>
        {!isNew && !fromChart && (
          <button className="ms-reset lyric-sheet-delete" onClick={() => lyrics.remove(set.id)} title={t("Delete these lyrics")}>
            <I.trash /> {t("Delete")}
          </button>
        )}
        <button className="ms-close" onClick={() => finish.current()} aria-label={t("Close")} title={t("Close (Esc). While typing: Ctrl+Space plays, Alt+Left or Right seeks 3 s")}><I.plus /></button>
      </div>
      <div className="vedit-sheet-body">
        {isNew && lyrics.sources.length > 0 && (
          <div className="lyric-sheet-start">
            <span>{t("Start from")}</span>
            <span className="vedit-sheet-lang">
              <select
                defaultValue=""
                onChange={(e) => {
                  const source = lyrics.sources.find((item) => item.id === e.target.value);
                  setText(source?.original || source?.text || "");
                  setRomaji(source?.original ? source.text || "" : "");
                  setReadings(source?.readings || null);
                  skipConvert.current = Boolean(source?.original && source?.text);
                  if (source && !name.trim()) setName(source.name);
                }}
                aria-label={t("Start from")}
              >
                <option value="">{t("Nothing")}</option>
                {lyrics.sources.map((source) => <option key={source.id} value={source.id}>{source.name}</option>)}
              </select>
              <I.chev />
            </span>
          </div>
        )}
        {view === "lines" ? (
          <>
            <ol className={"lrc-rows" + (showRomaji ? " is-half" : "")} ref={listRef}>
              {rowNodes}
            </ol>
            {showRomaji && <span className="lyric-sheet-caption">{t("The romaji is written in the Text view.")}</span>}
            {tapping && <span className="lyric-sheet-caption is-tapping">{t("Tap times: Space stamps the row, Backspace steps back, Esc leaves.")}</span>}
          </>
        ) : (
          <>
            {showRomaji && <span className="lyric-sheet-caption">{t("Original lyrics")}</span>}
            <textarea
              className={"vedit-sheet-text" + (showRomaji ? " is-half" : "")}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  finish.current();
                }
              }}
              placeholder={t("Paste the lyrics, one sung line per line.")}
              spellCheck={false}
            />
            {showRomaji && (
              <>
                <span className="lyric-sheet-caption">{t("Romaji")}</span>
                <textarea
                  className="vedit-sheet-text is-half"
                  value={romaji}
                  onChange={(e) => {
                    setRomaji(e.target.value);
                    setRomajiError("");
                  }}
                  placeholder={t("Edit the romaji if a word is sung another way.")}
                  spellCheck={false}
                  aria-label={t("Romaji")}
                />
                {romajiError === "desktop" && <span className="lyric-sheet-caption is-warn">{t("Japanese readings need the desktop app. You can type the romaji here.")}</span>}
                {romajiError === "fail" && <span className="lyric-sheet-caption is-warn">{t("Couldn't read these lyrics. You can type the romaji here.")}</span>}
              </>
            )}
          </>
        )}
        <div className="vedit-sheet-row">
          <span className="vedit-sheet-info">
            {count
              ? readLyrics(text).timed ? tn(count, "{count} line with times", "{count} lines with times") : tn(words, "{count} line", "{count} lines")
              : t("Lines with times (.lrc) line up best")}
          </span>
          {view === "lines" && (
            <button
              className={"settings-secondary vedit-sheet-file" + (tapping ? " active" : "")}
              onClick={() => (tapping ? stopTapping() : startTapping())}
              title={t("Tap times: the song plays, Space stamps each row, Backspace steps back, Esc leaves")}
            >
              {tapping ? <I.stop /> : <I.play />} {tapping ? t("Stop tapping") : t("Tap times")}
            </button>
          )}
          <button className="settings-secondary vedit-sheet-file" onClick={() => fileRef.current?.click()}>
            <I.folder /> {t("Open file")}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".lrc,.txt,text/plain"
            hidden
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              const opened = await file.text();
              setText(opened);
              setRomaji("");
              setReadings(null);
              skipConvert.current = false;
              // An .lrc brings its own times; a .txt is pasted words.
              originRef.current = /\.lrc$/i.test(file.name) ? "lrc" : "pasted";
              if (!name.trim()) setName(file.name.replace(/\.[^.]+$/, ""));
            }}
          />
        </div>
      </div>
      <div className="vedit-sheet-foot">
        <button className="btn-primary vedit-sheet-fit" onClick={() => finish.current()} disabled={(isNew && !count) || (showRomaji && !romaji.trim())} title={t("Ctrl+Enter")}>
          {isNew ? t("Add") : t("Done")}
        </button>
        <span>{fromChart ? t("Changes are kept as a new version.") : t("Kept with this song.")}</span>
      </div>
    </div>
  );
}
