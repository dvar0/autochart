import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { I } from "../../../icons.jsx";
import { msg, t, tn } from "../../../i18n/index.js";
import { guessLanguage, lyricsText, parseLyrics } from "../../../lib/chart/lyrics.js";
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
    // What Generate sends: romaji when the version was converted, and where
    // the words came from (a count field only).
    forModel: { text: picked?.text || "", language: guessedLanguage, origin: picked?.origin || "" },
    pick: (id) => save({ lyricsPick: id }),
    setLanguage: (id) => save({ lyricsLang: id }),
    setScript: (id) => save({ lyricsScript: id }),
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
      <div className={"lyric-actions" + (sets.length ? "" : " is-empty")}>
        <button type="button" className={"lyric-add" + (editingId === "new" ? " active" : "")} onClick={lyrics.add} disabled={disabled}>
          <I.plus />
          <span>
            <b>{t("Add lyrics")}</b>
            {!sets.length && <small>{t("Paste or open a file")}</small>}
          </span>
        </button>
        <button type="button" className={"lyric-add" + (lyrics.finding ? " active" : "")} onClick={lyrics.find} disabled={disabled}>
          <I.search />
          <span>
            <b>{t("Find lyrics")}</b>
            {!sets.length && <small>{t("Look them up online")}</small>}
          </span>
        </button>
      </div>
      {!sets.length && !timed && <small className="lyric-optional">{t("Optional. Without them the model writes what it hears.")}</small>}
    </div>
  );
}

// One version of the lyrics, pasted, opened from a file or started from a
// take's words, over the stage like More settings. It saves when it closes
// (Done, Esc or a click outside); a new one with no words isn't kept. A new
// set remembers where its words came from: an .lrc file, else pasted.
export function LyricSetSheet({ lyrics }) {
  const set = lyrics.editing;
  const panelRef = useRef(null);
  const fileRef = useRef(null);
  const initialSource = set?.original || set?.text || "";
  const [name, setName] = useState(set?.fromChart ? "" : set?.name || "");
  const [text, setText] = useState(initialSource);
  const [romaji, setRomaji] = useState(set?.original ? set.text || "" : "");
  const [readings, setReadings] = useState(set?.readings || null);
  const [romajiError, setRomajiError] = useState("");
  const skipConvert = useRef(Boolean(set?.original && set?.text));
  const originRef = useRef("");
  const showRomaji = isJapaneseText(text);
  const draft = useRef({ name, text, romaji, readings, showRomaji });
  draft.current = { name, text, romaji, readings, showRomaji };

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

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        finish.current();
      }
    };
    // A click on another version's pencil saves this one first, then
    // opens that one.
    const onPointer = (e) => {
      if (panelRef.current?.contains(e.target)) return;
      finish.current();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, []);

  if (!set) return null;
  const parsed = readLyrics(showRomaji && romaji.trim() ? romaji : text);
  const count = parsed.lines.length;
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
        {!isNew && !fromChart && (
          <button className="ms-reset lyric-sheet-delete" onClick={() => lyrics.remove(set.id)} title={t("Delete these lyrics")}>
            <I.trash /> {t("Delete")}
          </button>
        )}
        <button className="ms-close" onClick={() => finish.current()} aria-label={t("Close")} title={t("Close (Esc)")}><I.plus /></button>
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
          autoFocus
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
        <div className="vedit-sheet-row">
          <span className="vedit-sheet-info">
            {count
              ? parsed.timed ? tn(count, "{count} line with times", "{count} lines with times") : tn(count, "{count} line", "{count} lines")
              : t("Lines with times (.lrc) line up best")}
          </span>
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
