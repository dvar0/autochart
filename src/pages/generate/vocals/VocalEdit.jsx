import { useEffect, useRef, useState } from "react";
import { I } from "../../../icons.jsx";
import { msg, t, tn } from "../../../i18n/index.js";
import { parseLyrics } from "../../../lib/chart/lyrics.js";
import { useStageStems } from "../StageStems.jsx";
import WorkTabs from "../WorkTabs.jsx";
import VocalRoll, { issueLabel } from "./VocalRoll.jsx";
import { VOCAL_LANGUAGES } from "./LyricSets.jsx";
import { readLyric } from "./useVocalEditor.js";

// The vocals Edit tab: the guitar editor's layout (toolbar and roll under the
// stage, tools in the rail) with tools for words. A take's words come from
// pasted lyrics, fitted to its notes; the lines that may be off are marked so
// they can be checked one by one.

function fmtTime(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// The whole song in the toolbar: each line a block (amber to check), with
// the playhead. Click or drag to move it.
function LineMap({ ed, highwayRef, active }) {
  const ref = useRef(null);
  const headRef = useRef(null);
  const duration = Math.max(1, ed.track?.duration || 1);
  const flagged = new Set(ed.issues.map((issue) => issue.phrase));
  useEffect(() => {
    if (!active) return undefined;
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const time = highwayRef.current?.getTime?.() ?? 0;
      if (headRef.current) headRef.current.style.left = `${Math.min(100, (time / duration) * 100)}%`;
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [active, highwayRef, duration]);
  const seekAt = (e) => {
    const box = ref.current.getBoundingClientRect();
    ed.seek(((e.clientX - box.left) / box.width) * duration);
  };
  return (
    <div
      className="vline-map"
      ref={ref}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        seekAt(e);
      }}
      onPointerMove={(e) => e.buttons & 1 && seekAt(e)}
    >
      {ed.phrases.map((phrase) => {
        const start = ed.seconds(phrase.startTick);
        const end = ed.seconds(phrase.endTick);
        const words = ed.notes.slice(phrase.first, phrase.last + 1).some((note) => readLyric(note[3]).text);
        return (
          <i
            key={phrase.index}
            className={(flagged.has(phrase.index) ? "is-flag" : "") + (words ? "" : " is-blank")}
            style={{ left: `${(start / duration) * 100}%`, width: `${Math.max(0.3, ((end - start) / duration) * 100)}%` }}
          />
        );
      })}
      <b ref={headRef} className="vline-head" aria-hidden="true" />
    </div>
  );
}

export function VocalEditTimeline({ project, ed, highwayRef, active }) {
  const [playing, setPlaying] = useState(false);
  // The roll's own clock can't tell the button when the stage stops.
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => setPlaying(Boolean(highwayRef.current?.isPlaying?.())), 150);
    return () => clearInterval(timer);
  }, [active, highwayRef]);
  const [time, setTime] = useState(0);
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => setTime(highwayRef.current?.getTime?.() ?? 0), 250);
    return () => clearInterval(timer);
  }, [active, highwayRef]);
  // Hear the voice alone (the separated vocals stem), or the whole song.
  // The roll shows the voice's waveform (or the stem picked on the stage).
  const stems = useStageStems(project, { takeLead: 0, chartOffset: Number(ed.track?.song?.offset) || 0, audio: false, look: "vocals" });
  const voice = stems.picked === "vocals";

  return (
    <section className="edit-timeline vedit-timeline">
      <div className="edit-toolbar">
        <div className="edit-transport">
          <button className="transport-btn" onClick={ed.togglePlay} disabled={!ed.take} title={t("Play / pause (Space)")}>
            {playing ? <><I.pause aria-hidden="true" /> {t("Pause")}</> : <><I.play aria-hidden="true" /> {t("Play")}</>}
          </button>
          <button
            className={"transport-btn ghost edit-loop" + (ed.loopOn ? " on" : "")}
            onClick={ed.toggleLoop}
            disabled={!ed.phrases.length}
            aria-pressed={ed.loopOn}
            title={t("Loop the line you're on")}
          >
            <I.loop aria-hidden="true" /> {t("Loop line")}
          </button>
          <span className="transport-time">{fmtTime(time)}</span>
        </div>
        <div className="edit-map">
          <LineMap ed={ed} highwayRef={highwayRef} active={active} />
          <span className="transport-time">{fmtTime(ed.track?.duration)}</span>
        </div>
        <div className="edit-view-controls">
          <div className="segmented vedit-hear" role="group" aria-label={t("Hear")}>
            <button
              className={voice ? "" : "active"}
              aria-pressed={!voice}
              onClick={() => voice && stems.pick("vocals")}
              disabled={!stems.available}
              title={t("The whole song")}
            >
              {t("Song")}
            </button>
            <button
              className={voice ? "active" : ""}
              aria-pressed={voice}
              onClick={() => !voice && stems.pick("vocals")}
              disabled={!stems.available}
              title={stems.available ? t("Only the singing, from the separated stems") : t("Separate the song first to hear the voice alone")}
            >
              {t("Voice")}
            </button>
          </div>
          <div className="edit-zoom">
            <button onClick={() => ed.zoomAtRef.current?.(0.8)} aria-label={t("Zoom out")} title={t("Zoom out")}><I.minus /></button>
            <button onClick={() => ed.zoomAtRef.current?.(1.25)} aria-label={t("Zoom in")} title={t("Zoom in")}><I.plus /></button>
          </div>
          <div className="edit-menu-wrap" onPointerDown={(e) => e.stopPropagation()}>
            <button
              className="edit-icon-btn"
              onClick={() => ed.setHelpOpen((v) => !v)}
              aria-expanded={ed.helpOpen}
              aria-label={t("Mouse and keys")}
              title={t("Mouse and keys")}
            >
              ?
            </button>
            {ed.helpOpen && <VocalHelp onClose={() => ed.setHelpOpen(false)} />}
          </div>
          <div className="edit-history">
            <button onClick={ed.undo} disabled={!ed.canUndo} title={t("Undo (Ctrl+Z)")}><I.undo aria-hidden="true" /> {t("Undo")}</button>
            <button onClick={ed.redo} disabled={!ed.canRedo} title={t("Redo (Ctrl+Shift+Z)")}><I.redo aria-hidden="true" /> {t("Redo")}</button>
          </div>
        </div>
      </div>
      <div className="edit-roll vedit-roll">
        <VocalRoll ed={ed} highwayRef={highwayRef} active={active} stem={stems.stemGraph} />
      </div>
    </section>
  );
}

function VocalHelp({ onClose }) {
  const Kbd = ({ children }) => <kbd className="edit-kbd">{children}</kbd>;
  useEffect(() => {
    const onDown = (e) => {
      if (!e.target.closest?.(".edit-menu-wrap")) onClose();
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [onClose]);
  return (
    <div className="edit-menu edit-help vedit-help">
      <div className="insp-eyebrow">{t("MOUSE")}</div>
      <dl className="insp-keys">
        <dt>{t("Click a note")}</dt><dd>{t("Select it")}</dd>
        <dt>{t("Double-click a note")}</dt><dd>{t("Type its syllable")}</dd>
        <dt>{t("Double-click an empty spot")}</dt><dd>{t("Add a note there")}</dd>
        <dt>{t("Drag a note up or down")}</dt><dd>{t("Change its pitch")}</dd>
        <dt>{t("Drag a note sideways")}</dt><dd>{t("Move it in time")}</dd>
        <dt>{t("Drag a note's end")}</dt><dd>{t("Make it longer or shorter")}</dd>
        <dt><Kbd>Shift</Kbd> + {t("drag")}</dt><dd>{t("Finer steps")}</dd>
        <dt>{t("Click a line")}</dt><dd>{t("Jump to it")}</dd>
        <dt>{t("Click the roll or the ruler")}</dt><dd>{t("Move the playhead")}</dd>
        <dt><Kbd>Ctrl</Kbd> + {t("wheel")}</dt><dd>{t("Zoom")}</dd>
      </dl>
      <div className="insp-eyebrow">{t("TYPING")}</div>
      <dl className="insp-keys">
        <dt>{t("Any letter")}</dt><dd>{t("Type over the selected note")}</dd>
        <dt><Kbd>{t("Space")}</Kbd></dt><dd>{t("End the word, go to the next note")}</dd>
        <dt><Kbd>-</Kbd></dt><dd>{t("End the syllable, the word goes on")}</dd>
        <dt>{t("- inside a word")}</dt><dd>{t("Cut it there, the rest goes to the next note")}</dd>
        <dt><Kbd>+</Kbd></dt><dd>{t("Hold the syllable before it")}</dd>
        <dt><Kbd>Tab</Kbd></dt><dd>{t("Next note")}</dd>
        <dt><Kbd>Enter</Kbd> <Kbd>Esc</Kbd></dt><dd>{t("Done, or cancel")}</dd>
      </dl>
      <div className="insp-eyebrow">{t("KEYS")}</div>
      <dl className="insp-keys">
        <dt><Kbd>←</Kbd> <Kbd>→</Kbd></dt><dd>{t("Move the words from here on, one note")}</dd>
        <dt><Kbd>Alt</Kbd> <Kbd>←</Kbd> <Kbd>→</Kbd></dt><dd>{t("Move the note in time (Shift: finer)")}</dd>
        <dt><Kbd>↑</Kbd> <Kbd>↓</Kbd></dt><dd>{t("Pitch up or down (Shift: an octave)")}</dd>
        <dt><Kbd>Tab</Kbd></dt><dd>{t("Next note")}</dd>
        <dt><Kbd>{t("Del")}</Kbd></dt><dd>{t("Clear the word")}</dd>
        <dt><Kbd>Shift</Kbd> <Kbd>{t("Del")}</Kbd></dt><dd>{t("Delete the note, its word moves on")}</dd>
        <dt><Kbd>{t("Space")}</Kbd></dt><dd>{t("Play / pause")}</dd>
        <dt><Kbd>Ctrl</Kbd> <Kbd>Z</Kbd></dt><dd>{t("Undo")}</dd>
        <dt><Kbd>Esc</Kbd></dt><dd>{t("Clear the selection")}</dd>
      </dl>
    </div>
  );
}

const TOOLS = [
  { id: "pull", label: msg("Words back"), key: "←", icon: I.chevLeft },
  { id: "push", label: msg("Words on"), key: "→", icon: I.chevRight },
  { id: "merge", label: msg("Two on one"), icon: Merge, tone: "merge" },
  { id: "split", label: msg("Split"), icon: I.cut },
  { id: "hold", label: msg("Hold"), key: "+", icon: Hold, tone: "hold" },
  { id: "talky", label: msg("Spoken"), key: "#", icon: Spoken, tone: "talky" },
  { id: "join", label: msg("Join notes"), icon: Join, tone: "join" },
];

const TOOL_TIPS = {
  pull: msg("Move this word and the rest of the line one note earlier"),
  push: msg("Move this word and the rest of the line one note later"),
  merge: msg("Sing this syllable and the next on one note"),
  split: msg("Give the second word on this note to the next note"),
  hold: msg("This note holds the syllable before it"),
  talky: msg("Spoken, not sung: the pitch isn't scored"),
  join: msg("Join this note and the next one: one note, or a slide when the pitch changes"),
};

function Join() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 5.5h4.5M9.5 5.5H14M2 10.5h12" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}

function Merge() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 4h4.5L8 8l1.5-4H14M2 12h4.5L8 8l1.5 4H14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
function Hold() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 10.5h4c2 0 2-5 4-5h4" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}
function Spoken() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 8h2.2M6.9 8h2.2M11.8 8H14" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}

function useNudge() {
  const [nudge, setNudge] = useState(0);
  const needs = (ready, run) => () => (ready ? run() : setNudge((n) => n + 1));
  return [nudge, needs];
}

export function VocalEditRail({ project, ed }) {
  const [nudge, needsSelection] = useNudge();
  const note = ed.selected != null ? ed.notes[ed.selected] : null;
  const lyric = note ? readLyric(note[3]) : null;
  const phrase = ed.selected != null ? ed.phraseOf(ed.selected) : null;
  const total = ed.phrases.length;
  const hasWords = ed.wordedLines > 0;
  return (
    <aside className="console-rail edit-inspector vedit-rail">
      <WorkTabs project={project} part="vocals" />
      <section className="insp-card">
        <div
          key={nudge}
          className={"insp-target" + (note ? "" : " empty") + (nudge ? " nudge" : "")}
          title={note ? undefined : t("Click a note, then type")}
        >
          <div className="insp-target-row">
            <span>
              {note
                ? lyric.slide ? t("Holds the syllable before it") : lyric.text ? `“${lyric.text}${lyric.joins && !lyric.hyphen ? "-" : ""}”` : t("No word yet")
                : t("Nothing selected")}
            </span>
            <span className="insp-target-meta">{phrase ? t("Line {n}", { n: phrase.index + 1 }) : ""}</span>
          </div>
        </div>
        <div className="insp-note-grid vedit-tools">
          {TOOLS.map((tool) => {
            const Icon = tool.icon;
            const on = (tool.id === "hold" && lyric?.slide) || (tool.id === "talky" && lyric?.talky);
            return (
              <button
                key={tool.id}
                data-tone={tool.tone}
                className={on ? "is-on" : ""}
                aria-pressed={tool.id === "hold" || tool.id === "talky" ? Boolean(on) : undefined}
                onClick={needsSelection(note != null, () => ed.tool(tool.id))}
                title={`${t(TOOL_TIPS[tool.id])}${tool.key ? ` (${tool.key})` : ""}`}
              >
                <Icon /> {t(tool.label)}
              </button>
            );
          })}
          <button
            className="insp-note-delete"
            data-tone="danger"
            onClick={needsSelection(note != null, () => ed.tool("clear"))}
            title={t("Clear the word (Del)")}
          >
            <I.close /> {t("Clear word")}
          </button>
          <button
            className="insp-note-delete vedit-remove"
            data-tone="danger"
            onClick={needsSelection(note != null, () => ed.tool("remove"))}
            title={t("Delete this note; its word moves on to the next note (Shift+Del)")}
          >
            <I.trash /> {t("Delete note")}
          </button>
        </div>
      </section>

      <section className="insp-card vedit-lyrics">
        <div className="insp-eyebrow">{t("LYRICS")}</div>
        <div className="vedit-lyrics-row">
          <div className="vedit-lyrics-count">
            <b>{total ? t("{done} of {total}", { done: ed.wordedLines, total }) : "—"}</b>
            <span>{tn(total, "line has words", "lines have words")}</span>
          </div>
          <div className="vedit-meter" aria-hidden="true">
            <i style={{ width: `${total ? (100 * ed.wordedLines) / total : 0}%` }} />
          </div>
        </div>
        <button
          className={"gen-cta vedit-lyrics-btn" + (ed.lyricsOpen ? " is-open" : "")}
          onClick={() => ed.setLyricsOpen(!ed.lyricsOpen)}
          disabled={!ed.take}
        >
          <I.pencil /> {hasWords ? t("Change lyrics") : t("Add lyrics")}
        </button>
        <button
          className="settings-secondary vedit-rest-btn"
          onClick={needsSelection(note != null, ed.fitFromHere)}
          disabled={!ed.canFitRest}
          title={t("Keep the words before the selected note and fit the rest of the lyrics from it on")}
        >
          <I.chevRight aria-hidden="true" /> {t("Fit the rest from here")}
        </button>
      </section>

      <section className="insp-card vedit-check">
        <div className="insp-eyebrow">
          {t("LINES TO CHECK")}
          <span className="vedit-check-count">{ed.issues.length}</span>
          <button className="insp-link vedit-next" onClick={ed.nextIssue} disabled={!ed.issues.length} title={t("Next line to check (Tab with nothing selected)")}>
            {t("Next")} <I.chevRight />
          </button>
        </div>
        {ed.issues.length ? (
          <ol className="vedit-issues">
            {ed.issues.map((issue) => {
              const on = phrase?.index === issue.phrase;
              return (
                <li key={issue.phrase} className={on ? "is-on" : ""}>
                  <button className="vedit-issue" onClick={() => ed.select(issue.first, { reveal: true })}>
                    <span className="vedit-issue-n">{issue.phrase + 1}</span>
                    <span className="vedit-issue-words">{lineText(ed.notes, ed.phrases[issue.phrase]?.first ?? issue.first, ed.phrases[issue.phrase]?.last ?? issue.last) || t("No words")}</span>
                    <span className="vedit-issue-kind">{issueLabel(issue.kind)}</span>
                  </button>
                  {issue.kind === "guessed" && (
                    <button className="vedit-ok" onClick={() => ed.looksRight(issue.phrase)} title={t("Looks right")} aria-label={t("Looks right")}>
                      <I.check />
                    </button>
                  )}
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="insp-sub">{hasWords ? t("Every line has its words.") : t("Add lyrics to put words on the notes.")}</p>
        )}
      </section>
    </aside>
  );
}

function lineText(notes, first, last) {
  let out = "";
  for (let i = first; i <= last; i += 1) {
    const lyric = readLyric(notes[i]?.[3]);
    if (lyric.slide || !lyric.text) continue;
    out += lyric.text + (lyric.joins ? "" : " ");
  }
  return out.trim();
}

// Paste the song's lyrics (or open an .lrc or .txt) and fit them to the
// take's notes. It hangs off the rail over the stage, like More settings.
export function LyricsSheet({ ed }) {
  const panelRef = useRef(null);
  const fileRef = useRef(null);
  const [text, setText] = useState(ed.lyricsDraft);
  const [lang, setLang] = useState(ed.lyricsLang);
  const close = () => ed.setLyricsOpen(false);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        ed.setLyricsOpen(false);
      }
    };
    const onPointer = (e) => {
      if (panelRef.current?.contains(e.target) || e.target.closest?.(".vedit-lyrics-btn")) return;
      ed.setLyricsOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  let parsed = { lines: [], timed: false };
  try {
    parsed = parseLyrics(text);
  } catch {
    parsed = { lines: [], timed: false };
  }
  const count = parsed.lines.length;
  const fit = () => {
    if (!count) return;
    ed.fit(text, lang);
    close();
  };
  return (
    <div className="more-settings vedit-sheet" ref={panelRef} role="dialog" aria-label={t("Lyrics")}>
      <div className="ms-head">
        <h2>{t("Lyrics")}</h2>
        <button className="ms-close" onClick={close} aria-label={t("Close")} title={t("Close (Esc)")}><I.plus /></button>
      </div>
      <div className="vedit-sheet-body">
        <textarea
          className="vedit-sheet-text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              fit();
            }
          }}
          placeholder={t("Paste the lyrics, one sung line per line.")}
          spellCheck={false}
          autoFocus
        />
        <div className="vedit-sheet-row">
          <span className="vedit-sheet-info">
            {count
              ? parsed.timed ? tn(count, "{count} line with times", "{count} lines with times") : tn(count, "{count} line", "{count} lines")
              : t("Lines with times (.lrc) line up best")}
          </span>
          <label className="vedit-sheet-lang" title={t("Language, for splitting words into syllables")}>
            <select value={lang} onChange={(e) => setLang(e.target.value)} aria-label={t("Language")}>
              {VOCAL_LANGUAGES.map((item) => <option key={item.id} value={item.id}>{t(item.label)}</option>)}
            </select>
            <I.chev />
          </label>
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
              if (file) setText(await file.text());
            }}
          />
        </div>
      </div>
      <div className="vedit-sheet-foot">
        <button className="btn-primary vedit-sheet-fit" onClick={fit} disabled={!count} title={t("Ctrl+Enter")}>
          {t("Fit to notes")}
        </button>
        <span>{hasAnyWords(ed) ? t("Replaces the words on this take.") : t("Words go on this take's notes.")}</span>
      </div>
    </div>
  );
}

function hasAnyWords(ed) {
  return ed.wordedLines > 0;
}
