import { useEffect, useRef, useState } from "react";
import { I } from "../../../icons.jsx";
import { t, tn } from "../../../i18n/index.js";
import { findSongLyrics, sameLength, searchLyrics, songQuery } from "../../../services/lyricsLookup.js";
import { isJapaneseText } from "../../../../shared/jaLyrics.js";
import { getSongRecord, readSongAudioSeconds } from "../../../services/songLibrary.js";

function clock(seconds) {
  const total = Math.round(Number(seconds) || 0);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function blobSeconds(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const audio = new Audio();
    const finish = (seconds) => {
      clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.removeAttribute("src");
      audio.load();
      URL.revokeObjectURL(url);
      resolve(seconds);
    };
    const timer = setTimeout(() => finish(0), 5000);
    audio.preload = "metadata";
    audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) ? audio.duration : 0);
    audio.onerror = () => finish(0);
    audio.src = url;
  });
}

// The song's own length, which tells its lyrics from a live take's or an
// edit's. Saved projects don't keep it, so it's read from the audio.
async function songSeconds(project) {
  try {
    const file = project.sourceAudioFile;
    if (typeof Blob !== "undefined" && file instanceof Blob) return await blobSeconds(file);
    const id = project.importedSong?.id || project.songId;
    return id ? await readSongAudioSeconds(await getSongRecord(id)) : 0;
  } catch {
    return 0;
  }
}

function lineCount(text) {
  return String(text || "").split(/\r?\n/).filter((line) => line.trim()).length;
}

// Most of the letters aren't Latin or Japanese: lyrics the vocals model
// can't read yet.
function otherScript(text) {
  if (isJapaneseText(text)) return false;
  const letters = String(text || "").match(/\p{L}/gu) || [];
  if (letters.length < 20) return false;
  const latin = letters.filter((letter) => /\p{Script=Latin}/u.test(letter)).length;
  return latin / letters.length < 0.6;
}

function errorText(error) {
  if (error?.code === "offline") return t("Couldn't reach LRCLIB. Check your connection and try again.");
  if (error?.code === "busy") return t("LRCLIB is busy right now. Try again in a minute.");
  return t("LRCLIB didn't answer. Try again.");
}

// Lyrics found online, over the stage like the lyrics sheet. It opens on the
// song's details (title, artist, length) and lists what LRCLIB has, the
// song's own match picked; the box searches for anything else. Use these
// keeps the picked one as a version of the song's lyrics.
export function LyricsFindSheet({ lyrics, project }) {
  const [seconds, setSeconds] = useState(null);
  const song = { ...lyrics.song, durationSec: seconds || 0 };
  const panelRef = useRef(null);
  const inputRef = useRef(null);
  const [query, setQuery] = useState(() => songQuery(song));
  // status: "idle", "loading", "done" or "error".
  const [state, setState] = useState({ status: "idle", results: [], pickedId: "", error: null });
  const runRef = useRef(0);

  const close = useRef(null);
  close.current = () => lyrics.close();

  const run = async (find) => {
    const id = ++runRef.current;
    setState((prev) => ({ ...prev, status: "loading", error: null }));
    try {
      const { results, match } = await find();
      if (id !== runRef.current) return;
      const first = match || results.find((record) => !record.instrumental) || null;
      setState({ status: "done", results, pickedId: first?.id || "", error: null });
    } catch (error) {
      if (id !== runRef.current) return;
      setState((prev) => ({ ...prev, status: "error", error }));
    }
  };

  const search = () => {
    const words = query.trim();
    if (!words) return;
    if (words === songQuery(song) && song.title) run(() => findSongLyrics(song));
    else run(async () => ({ results: await searchLyrics(words, song.durationSec), match: null }));
  };

  // Opening reads the song's length, then looks the song up.
  useEffect(() => {
    let live = true;
    songSeconds(project).then((value) => {
      if (live) setSeconds(value);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (seconds === null) return;
    if (song.title || query.trim()) search();
    else inputRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seconds === null]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close.current();
      }
    };
    const onPointer = (e) => {
      if (panelRef.current?.contains(e.target)) return;
      close.current();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, []);

  const picked = state.results.find((record) => record.id === state.pickedId) || null;
  const use = () => {
    if (!picked?.text) return;
    lyrics.addFound(picked.text, "LRCLIB");
  };
  const loading = state.status === "loading";

  let note = "";
  if (loading || seconds === null) note = t("Looking on LRCLIB…");
  else if (state.status === "error") note = errorText(state.error);
  else if (state.status === "done" && !state.results.length) note = t("Nothing found. Try fewer words, or just the title.");
  else if (state.status === "idle" && !query.trim()) note = t("Type the song's title and artist.");

  return (
    <div className="more-settings vedit-sheet lyric-sheet lyric-find" ref={panelRef} role="dialog" aria-label={t("Find lyrics online")}>
      <div className="ms-head">
        <h2>{t("Find lyrics online")}</h2>
        <span className="lyric-find-site" title={t("Sends the title, artist and length to lrclib.net.")}><I.globe /> lrclib.net</span>
        <button className="ms-close" onClick={() => close.current()} aria-label={t("Close")} title={t("Close (Esc)")}><I.plus /></button>
      </div>
      <div className="vedit-sheet-body">
        <form
          className="lyric-find-search"
          onSubmit={(e) => {
            e.preventDefault();
            search();
          }}
        >
          <I.search />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("Title and artist")}
            aria-label={t("Search lyrics")}
            spellCheck={false}
          />
          <button type="submit" className="settings-secondary" disabled={loading || !query.trim()}>{t("Search")}</button>
        </form>

        {note && <div className={"lyric-find-note" + (state.status === "error" ? " is-error" : "")}>{note}</div>}

        {state.results.length > 0 && (
          <div className={"lyric-find-list" + (loading ? " is-loading" : "")} role="radiogroup" aria-label={t("Results")}>
            {state.results.map((record) => {
              const active = record.id === state.pickedId;
              const fits = sameLength(record, song.durationSec);
              return (
                <button
                  key={record.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={"lyric-find-row" + (active ? " active" : "")}
                  onClick={() => setState((prev) => ({ ...prev, pickedId: record.id }))}
                  onDoubleClick={() => record.text && lyrics.addFound(record.text, "LRCLIB")}
                >
                  <span className="lyric-dot" aria-hidden="true" />
                  <span className="lyric-find-what">
                    <b>{record.title}</b>
                    <small>{[record.artist, record.album].filter(Boolean).join(" · ")}</small>
                  </span>
                  <span className="lyric-find-tags">
                    {record.instrumental
                      ? <em>{t("Instrumental")}</em>
                      : record.timed && <em>{t("Timed")}</em>}
                    {record.durationSec > 0 && (
                      <span className={fits ? "is-fit" : ""} title={fits ? t("Same length as this song") : undefined}>{clock(record.durationSec)}</span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {picked && (
          <div className="lyric-find-preview">
            {picked.instrumental
              ? <p className="lyric-find-empty">{t("LRCLIB lists this one as instrumental.")}</p>
              : <pre>{picked.plain}</pre>}
          </div>
        )}
        {picked && !picked.instrumental && otherScript(picked.plain) && (
          <div className="lyric-find-note is-error">{t("These look like they're in a language the vocals model can't read yet. It reads English, Spanish, Portuguese and Japanese.")}</div>
        )}
      </div>
      <div className="vedit-sheet-foot">
        <button className="btn-primary vedit-sheet-fit" onClick={use} disabled={!picked?.text}>
          {t("Use these")}
        </button>
        <span>
          {picked?.text
            ? picked.timed
              ? tn(lineCount(picked.plain), "{count} line with times, from LRCLIB.", "{count} lines with times, from LRCLIB.")
              : tn(lineCount(picked.plain), "{count} line, from LRCLIB.", "{count} lines, from LRCLIB.")
            : t("Sends the title, artist and length to lrclib.net.")}
        </span>
      </div>
    </div>
  );
}
