import { useEffect, useRef, useState } from "react";
import { I } from "../../icons.jsx";
import { t, tn } from "../../i18n/index.js";
import {
  clearQueueLyrics,
  pasteQueueLyrics,
  pickQueueLyrics,
  searchQueueLyrics,
} from "../../services/generationQueue.js";
import { lookupSong, songQuery } from "../../services/lyricsLookup.js";

function formatClock(seconds) {
  const total = Math.round(Number(seconds) || 0);
  if (!total) return "";
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export default function LyricsPopover({ item, anchor = null, onClose }) {
  const ref = useRef(null);
  const [mode, setMode] = useState("matches"); // "matches" | "search" | "paste"
  const [query, setQuery] = useState(() => songQuery(lookupSong({ title: item.title, artist: item.artist })));
  const [pasteText, setPasteText] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    // The control that opened it toggles it itself.
    const onPointer = (event) => {
      if (ref.current?.contains(event.target) || anchor?.contains(event.target)) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [anchor, onClose]);

  const results = item.lyrics?.results || [];
  const loading = item.lyrics?.status === "loading" || busy;

  const handlePick = async (resultId) => {
    setBusy(true);
    try {
      await pickQueueLyrics(item.songId, resultId);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const handleSearch = async (event) => {
    event?.preventDefault();
    setBusy(true);
    try {
      await searchQueueLyrics(item.songId, query);
      setMode("matches");
    } finally {
      setBusy(false);
    }
  };

  const handlePaste = async (event) => {
    event?.preventDefault();
    if (!pasteText.trim()) return;
    setBusy(true);
    try {
      await pasteQueueLyrics(item.songId, pasteText);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const handleNoLyrics = async () => {
    setBusy(true);
    try {
      await clearQueueLyrics(item.songId);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="q-pop q-lyrics-pop" ref={ref} role="dialog" aria-label={t("Lyrics for {title}", { title: item.title })}>
      <div className="q-pop-head">
        <div>
          <h4>{t("Lyrics for {title}", { title: item.title })}</h4>
          <div className="q-pop-sub">
            {item.lengthKnown && item.durationSec > 0
              ? t("From LRCLIB · song is {length}", { length: formatClock(item.durationSec) })
              : t("From LRCLIB")}
          </div>
        </div>
        <button type="button" className="q-pop-close" onClick={onClose} aria-label={t("Close")}>
          <I.close />
        </button>
      </div>

      {mode === "search" && (
        <form className="q-pop-search" onSubmit={handleSearch}>
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("Title and artist")}
            aria-label={t("Search lyrics")}
            autoFocus
            spellCheck={false}
          />
          <button type="submit" className="act slim purple" disabled={loading || !query.trim()}>
            {t("Search")}
          </button>
        </form>
      )}

      {mode === "paste" ? (
        <form className="q-pop-paste" onSubmit={handlePaste}>
          <textarea
            value={pasteText}
            onChange={(event) => setPasteText(event.target.value)}
            placeholder={t("Paste the lyrics, one sung line per line.")}
            rows={6}
            autoFocus
            spellCheck={false}
          />
          <div className="q-pop-foot">
            <button type="button" className="act slim ghost" onClick={() => setMode("matches")}>
              {t("Back")}
            </button>
            <button type="submit" className="act slim purple q-pop-right" disabled={busy || !pasteText.trim()}>
              {t("Use these")}
            </button>
          </div>
        </form>
      ) : (
        <>
          {loading ? (
            <div className="q-pop-empty">{t("Looking on LRCLIB…")}</div>
          ) : results.length > 0 ? (
            <div className="q-pop-matches" role="radiogroup" aria-label={t("Results")}>
              {results.map((result) => {
                const picked = item.lyrics.pickedId === result.id;
                const linesLabel = result.timed
                  ? tn(result.lineCount, "With times · {count} line", "With times · {count} lines")
                  : tn(result.lineCount, "No times · {count} line", "No times · {count} lines");
                return (
                  <button
                    key={result.id}
                    type="button"
                    role="radio"
                    aria-checked={picked}
                    className={"q-pop-match" + (picked ? " is-pick" : "")}
                    onClick={() => handlePick(result.id)}
                    disabled={busy}
                  >
                    <span className="q-pop-dot" aria-hidden="true" />
                    <span className="q-pop-match-copy">
                      <b>{result.title}</b>
                      <small>{linesLabel}</small>
                    </span>
                    <code>{formatClock(result.durationSec)}</code>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="q-pop-empty">
              {item.lyrics?.error
                ? item.lyrics.error
                : item.lyrics?.hasLyrics
                  ? t("Using saved lyrics for this song.")
                  : t("No lyrics found on LRCLIB.")}
            </div>
          )}

          <div className="q-pop-foot">
            <button
              type="button"
              className="act slim ghost"
              onClick={() => setMode(mode === "search" ? "matches" : "search")}
              disabled={loading}
            >
              {t("Search again")}
            </button>
            <button
              type="button"
              className="act slim ghost"
              onClick={() => setMode("paste")}
              disabled={loading}
            >
              {t("Paste lyrics")}
            </button>
            <button
              type="button"
              className="act slim ghost q-pop-right"
              onClick={handleNoLyrics}
              disabled={loading}
            >
              {t("No lyrics")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
