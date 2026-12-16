import { useEffect, useRef, useState } from "react";
import { readStored, writeStored } from "../../../services/appSettings.js";
import { I } from "../../../icons.jsx";
import { msg, t, tn } from "../../../i18n/index.js";
import { parseLyrics } from "../../../lib/chart/lyrics.js";
import { useStageStems } from "../StageStems.jsx";
import WorkTabs from "../WorkTabs.jsx";
import VocalRoll, { issueLabel } from "./VocalRoll.jsx";
import { VOCAL_LANGUAGES } from "./LyricSets.jsx";
import { isJapaneseText } from "../../../../shared/jaLyrics.js";
import { toRomajiLyrics } from "../../../services/jaReadings.js";
import { readLyric } from "./useVocalEditor.js";
import { EditToolbar, HelpButton, useHighwayClock } from "../edit/editFrame.jsx";

// The vocals Edit tab: the guitar editor's layout (toolbar and roll under the
// stage, tools in the rail) with tools for words. A take's words come from
// pasted lyrics, fitted to its notes; the lines that may be off are marked so
// they can be checked one by one.

// The whole song in the toolbar: each line a block (amber to check), with
// the playhead. Click or drag to move it.
function LineMap({ ed, highwayRef, active, songLength }) {
  const ref = useRef(null);
  const headRef = useRef(null);
  const [tip, setTip] = useState(null);
  const duration = Math.max(1, songLength || ed.track?.duration || 1);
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
  // The line under the pointer, for the tooltip (nothing over a gap).
  const hover = (e) => {
    const box = ref.current.getBoundingClientRect();
    const time = ((e.clientX - box.left) / box.width) * duration;
    const line = ed.phrases.find((p) => time >= ed.seconds(p.startTick) && time <= ed.seconds(p.endTick));
    if (!line) return setTip(null);
    setTip({ x: e.clientX, y: box.top, n: line.index + 1, words: lineText(ed.notes, line.first, line.last) || t("No words") });
  };
  return (
    <div
      className="vline-map"
      ref={ref}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        seekAt(e);
      }}
      onPointerMove={(e) => {
        if (e.buttons & 1) seekAt(e);
        hover(e);
      }}
      onPointerLeave={() => setTip(null)}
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
      {tip && (
        <span className="vline-tip" style={{ left: tip.x, top: tip.y }}>
          <b>{tip.n}</b> {tip.words}
        </span>
      )}
    </div>
  );
}

export function VocalEditTimeline({ project, ed, highwayRef, active }) {
  // The roll draws its own clock; this one is for the button and the time.
  const clock = useHighwayClock(highwayRef, active, 0.25);
  // Hear the voice alone (the separated vocals stem), or the whole song.
  // The roll shows the voice's waveform (or the stem picked on the stage).
  const stems = useStageStems(project, { takeLead: Number(project.audioLeadInSeconds) || 0, chartOffset: Number(ed.track?.song?.offset) || 0, audio: false, look: "vocals" });
  const voice = stems.picked === "vocals";

  return (
    <section className="edit-timeline vedit-timeline" data-keeps-sheets>
      <EditToolbar
        playing={clock.playing}
        onPlay={ed.togglePlay}
        playDisabled={!ed.take}
        loop={{
          on: ed.loopOn,
          onClick: ed.toggleLoop,
          disabled: !ed.phrases.length && !ed.loopMarks.length,
          title: ed.loopMarks.length ? t("Loop the marked bars") : t("Loop the line you're on"),
          label: ed.loopMarks.length ? t("Loop") : t("Loop line"),
        }}
        afterLoop={<LinesMenu ed={ed} />}
        time={clock.time}
        duration={clock.duration || ed.track?.duration}
        map={<LineMap ed={ed} highwayRef={highwayRef} active={active} songLength={clock.duration} />}
        before={(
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
        )}
        grid={{ value: ed.snap, onChange: ed.setSnap, resolution: ed.doc?.resolution || 192, title: t("Where clicks, drags and new notes land (Shift: finer)") }}
        zoom={{
          out: () => ed.zoomAtRef.current?.(0.8),
          in: () => ed.zoomAtRef.current?.(1.25),
          outTitle: t("Zoom out"),
          inTitle: t("Zoom in"),
        }}
        history={{ undo: ed.undo, redo: ed.redo, canUndo: ed.canUndo, canRedo: ed.canRedo }}
      />
      <div className="edit-roll vedit-roll">
        <VocalRoll ed={ed} highwayRef={highwayRef} active={active} stem={stems.stemGraph} />
      </div>
    </section>
  );
}

function VocalHelp() {
  const Kbd = ({ children }) => <kbd className="edit-kbd">{children}</kbd>;
  return (
    <div className="edit-menu edit-help">
      <div className="insp-eyebrow">{t("MOUSE")}</div>
      <dl className="insp-keys">
        <dt>{t("Click an empty spot")}</dt><dd>{t("Add a note, or clear the selection")}</dd>
        <dt>{t("Drag on an empty spot")}</dt><dd>{t("Pick the notes in a box")}</dd>
        <dt><Kbd>Shift</Kbd> + {t("drag on an empty spot")}</dt><dd>{t("Draw a note; change pitch to slide")}</dd>
        <dt>{t("Click a note")}</dt><dd>{t("Select it")}</dd>
        <dt><Kbd>Shift</Kbd> + {t("click a note")}</dt><dd>{t("Add it to the selection, or take it out")}</dd>
        <dt>{t("Double-click a note")}</dt><dd>{t("Type its syllable")}</dd>
        <dt><Kbd>Alt</Kbd> + {t("click a note")}</dt><dd>{t("Cut it in two")}</dd>
        <dt>{t("Right-click or right-drag")}</dt><dd>{t("Delete notes")}</dd>
        <dt>{t("Drag a note up or down")}</dt><dd>{t("Change its pitch")}</dd>
        <dt>{t("Drag a note sideways")}</dt><dd>{t("Move it in time")}</dd>
        <dt>{t("Drag a note's end")}</dt><dd>{t("Make it longer or shorter")}</dd>
        <dt><Kbd>Shift</Kbd> + {t("drag a note")}</dt><dd>{t("Finer steps")}</dd>
        <dt>{t("Click the ruler or the song map")}</dt><dd>{t("Move the playhead")}</dd>
        <dt>{t("Drag the ruler")}</dt><dd>{t("Mark bars to loop")}</dd>
        <dt>{t("Right-drag the ruler")}</dt><dd>{t("Unmark bars")}</dd>
        <dt><Kbd>Ctrl</Kbd> + {t("wheel")}</dt><dd>{t("Zoom")}</dd>
        <dt>{t("Wheel or drag on the note names")}</dt><dd>{t("Go up and down")}</dd>
        <dt><Kbd>Shift</Kbd> + {t("wheel")}</dt><dd>{t("Go up and down")}</dd>
      </dl>
      <div className="insp-eyebrow">{t("TYPING")}</div>
      <dl className="insp-keys">
        <dt>{t("Any letter")}</dt><dd>{t("Type over the selected note")}</dd>
        <dt><Kbd>{t("Space")}</Kbd></dt><dd>{t("End the word, go to the next note")}</dd>
        <dt><Kbd>-</Kbd></dt><dd>{t("End the syllable, the word goes on")}</dd>
        <dt>{t("- inside a word")}</dt><dd>{t("Cut it there, the rest goes to the next note")}</dd>
        <dt><Kbd>+</Kbd></dt><dd>{t("Slide from the syllable before it")}</dd>
        <dt><Kbd>Enter</Kbd> <Kbd>Tab</Kbd></dt><dd>{t("Next note")}</dd>
        <dt><Kbd>Esc</Kbd></dt><dd>{t("Done")}</dd>
      </dl>
      <div className="insp-eyebrow">{t("KEYS")}</div>
      <dl className="insp-keys">
        <dt><Kbd>←</Kbd> <Kbd>→</Kbd> <Kbd>Tab</Kbd></dt><dd>{t("Previous or next note")}</dd>
        <dt><Kbd>[</Kbd> <Kbd>]</Kbd></dt><dd>{t("Previous or next line")}</dd>
        <dt><Kbd>Ctrl</Kbd> <Kbd>←</Kbd> <Kbd>→</Kbd></dt><dd>{t("Shift the words from here on, one note")}</dd>
        <dt><Kbd>Alt</Kbd> <Kbd>←</Kbd> <Kbd>→</Kbd></dt><dd>{t("Move the selected notes in time (Shift: finer)")}</dd>
        <dt><Kbd>↑</Kbd> <Kbd>↓</Kbd></dt><dd>{t("Pitch up or down (Shift: an octave)")}</dd>
        <dt><Kbd>+</Kbd> <Kbd>#</Kbd></dt><dd>{t("Slide or Spoken on the selected notes")}</dd>
        <dt><Kbd>{t("Del")}</Kbd></dt><dd>{t("Delete the selected notes; their words move on")}</dd>
        <dt><Kbd>Ctrl</Kbd> <Kbd>A</Kbd> <Kbd>C</Kbd> <Kbd>X</Kbd> <Kbd>V</Kbd></dt><dd>{t("Select all, copy, cut, paste")}</dd>
        <dt><Kbd>Ctrl</Kbd> <Kbd>D</Kbd></dt><dd>{t("Duplicate the selection after itself")}</dd>
        <dt>{t("Pasting")}</dt><dd>{t("The copy follows the pointer: click the roll to put it down, Enter puts it at the ghost, Esc or right-click lets go")}</dd>
        <dt><Kbd>L</Kbd></dt><dd>{t("Loop")}</dd>
        <dt><Kbd>+</Kbd> <Kbd>-</Kbd></dt><dd>{t("Zoom (nothing selected)")}</dd>
        <dt><Kbd>{t("Space")}</Kbd></dt><dd>{t("Play / pause")}</dd>
        <dt><Kbd>Ctrl</Kbd> <Kbd>Z</Kbd></dt><dd>{t("Undo")}</dd>
        <dt><Kbd>Esc</Kbd></dt><dd>{t("Clear the selection")}</dd>
      </dl>
    </div>
  );
}

const TOOLS = [
  { id: "pull", label: msg("Shift words ←"), key: "Ctrl+←", icon: I.chevLeft },
  { id: "push", label: msg("Shift words →"), key: "Ctrl+→", icon: I.chevRight },
  { id: "merge", label: msg("Merge words"), icon: Merge, tone: "merge" },
  { id: "split", label: msg("Split words"), icon: Split },
  { id: "hold", label: msg("Slide"), key: "+", icon: Hold, tone: "hold" },
  { id: "talky", label: msg("Spoken"), key: "#", icon: Spoken, tone: "talky" },
  { id: "join", label: msg("Join notes"), icon: Join, tone: "join" },
  { id: "cut", label: msg("Split note"), key: "Alt+click", icon: I.cut },
];

const TOOL_TIPS = {
  pull: msg("Move this word and the rest of the line one note earlier"),
  push: msg("Move this word and the rest of the line one note later"),
  merge: msg("Sing this syllable and the next on one note"),
  split: msg("Give the second word on this note to the next note"),
  hold: msg("This note holds the syllable before it"),
  talky: msg("Spoken, not sung: the pitch isn't scored"),
  join: msg("Join this note and the next one: one note, or a slide when the pitch changes"),
  cut: msg("Cut this note in two at the playhead, or in the middle"),
};

function Split() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 4.5h4.5M2 11.5h4.5M9.5 8H14M6.5 4.5L9.5 8l-3 3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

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

export function VocalEditRail({ project, ed }) {
  const note = ed.selected != null ? ed.notes[ed.selected] : null;
  const count = ed.picked.length;
  const lyric = note ? readLyric(note[3]) : null;
  const phrase = ed.selected != null ? ed.phraseOf(ed.selected) : null;
  const total = ed.phrases.length;
  const hasWords = ed.wordedLines > 0;
  return (
    <aside className="console-rail edit-inspector vedit-rail">
      <WorkTabs project={project} part="vocals" />
      <section className="insp-card">
        <div className={"insp-target" + (note ? "" : " empty")} title={note ? undefined : t("Click a note, then type")}>
          <div className="insp-target-row">
            <span>
              {count > 1
                ? tn(count, "{count} note", "{count} notes")
                : note
                ? lyric.slide ? t("Slide: type to give it its own word") : lyric.text ? `“${lyric.text}${lyric.joins && !lyric.hyphen ? "-" : ""}”` : t("No word yet")
                : t("Nothing selected")}
            </span>
            <span className="insp-target-meta">{phrase ? t("Line {n}", { n: phrase.index + 1 }) : ""}</span>
          </div>
          <HelpButton open={ed.helpOpen} onToggle={() => ed.setHelpOpen((v) => !v)}>
            <VocalHelp />
          </HelpButton>
        </div>
        <div className="insp-note-grid vedit-tools">
          {TOOLS.map((tool) => {
            const Icon = tool.icon;
            const ok = ed.toolOk(tool.id);
            const on = ok && ((tool.id === "hold" && ed.pickedAre("slide")) || (tool.id === "talky" && ed.pickedAre("talky")));
            return (
              <button
                key={tool.id}
                data-tone={tool.tone}
                className={on ? "is-on" : ""}
                aria-pressed={tool.id === "hold" || tool.id === "talky" ? Boolean(on) : undefined}
                disabled={!ok}
                onClick={() => ed.tool(tool.id)}
                title={`${t(TOOL_TIPS[tool.id])}${tool.key ? ` (${tool.key})` : ""}`}
              >
                <Icon /> {t(tool.label)}
              </button>
            );
          })}
          <div className="insp-clip-row">
            <button
              onClick={() => ed.copy()}
              disabled={!ed.take || !count}
              title={t("Copy selection (Ctrl+C)")}
            >
              <I.copy /> {t("Copy")}
            </button>
            <button
              className={ed.pasting ? "is-placing" : ed.clipCount ? "is-ready" : ""}
              onClick={() => ed.paste()}
              disabled={!ed.take || !ed.clipCount}
              aria-pressed={ed.pasting}
              title={ed.pasting ? t("Put the copy down at the ghost (Enter)") : t("Pick up the copy to place on the roll (Ctrl+V)")}
            >
              <I.paste /> {t("Paste")}
            </button>
            <button
              onClick={() => ed.duplicate()}
              disabled={!ed.take || !count}
              title={t("Duplicate after selection (Ctrl+D)")}
            >
              <I.duplicate /> {t("Duplicate")}
            </button>
          </div>
          {(ed.pasting || ed.clipNotice || ed.clipCount > 0) && (
            <p className={"insp-clip-hint" + (ed.pasting ? " is-placing" : "")} role="status">
              {ed.pasting
                ? t("Click the roll to place · Enter at the ghost · Esc cancels")
                : ed.clipNotice || tn(ed.clipCount, "{count} note copied", "{count} notes copied")}
            </p>
          )}
          <button
            className="insp-note-delete"
            data-tone="danger"
            disabled={!ed.toolOk("clear")}
            onClick={() => ed.tool("clear")}
            title={t("Clear the word")}
          >
            <I.close /> {t("Clear word")}
          </button>
          <button
            className="insp-note-delete vedit-remove"
            data-tone="danger"
            disabled={note == null}
            onClick={() => ed.tool("remove")}
            title={t("Delete the selected notes; their words move on (Del)")}
          >
            <I.trash /> {t("Delete note")}
          </button>
        </div>
      </section>

      <LineField ed={ed} line={phrase || ed.phrases[ed.playheadLine] || null} />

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
          onClick={ed.fitFromHere}
          disabled={!ed.canFitRest || note == null}
          title={t("Keep the words before the selected note and fit the rest of the lyrics from it on")}
        >
          <I.chevRight aria-hidden="true" /> {t("Fit the rest from here")}
        </button>
      </section>

      <LinesToCheck ed={ed} selectedLine={phrase?.index ?? -1} hasWords={hasWords} />
    </aside>
  );
}

// The selected line's words as one text field: syllables of a word joined
// with hyphens. Enter or leaving the field puts the words on the line's notes
// (one step to undo); Escape goes back to what the line has.
function LineField({ ed, line }) {
  // While typing, the field keeps its line even if the playhead moves on.
  const [held, setHeld] = useState(null);
  const index = held ?? (line ? line.index : -1);
  const words = index >= 0 ? ed.lineText(index) : "";
  const [draft, setDraft] = useState(words);
  // The typed text, when it differs from the line's words.
  const pending = useRef(null);
  const apply = ed.setLineText;
  const commit = () => {
    const edit = pending.current;
    pending.current = null;
    if (edit && edit.text !== edit.base) apply(edit.index, edit.text);
  };
  const commitRef = useRef(commit);
  commitRef.current = commit;
  useEffect(() => {
    setDraft(words);
    pending.current = null;
  }, [index, words]);
  // Moving to another line puts the typed words on the line left behind.
  useEffect(() => () => commitRef.current(), [index]);
  return (
    <section className="insp-card vedit-line">
      <div className="insp-eyebrow">{t("THIS LINE")}</div>
      <textarea
        className="vedit-sheet-text vedit-line-text"
        rows={2}
        value={draft}
        disabled={index < 0}
        spellCheck={false}
        placeholder={t("Words of this line")}
        title={t("Type the words of this line. Put hyphens between the syllables of a word. Enter applies, Esc goes back.")}
        aria-label={t("Words of this line")}
        onChange={(e) => {
          setDraft(e.target.value);
          pending.current = { index, text: e.target.value, base: words };
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            pending.current = null;
            setDraft(words);
          }
        }}
        onFocus={() => setHeld(index)}
        onBlur={() => {
          commit();
          setHeld(null);
        }}
      />
    </section>
  );
}

// One row of the lines card: a line's number and words, with what's wrong
// when it is flagged (and a way to clear a guess).
function LineRow({ ed, line, issue, on, current, onPick }) {
  const words = lineText(ed.notes, line.first, line.last) || t("No words");
  return (
    <li data-line={line.index} className={(on ? "is-on " : "") + (current ? "is-current " : "") + (issue ? "is-flag" : "")}>
      <button
        className="vedit-issue"
        onClick={() => {
          ed.select(issue ? issue.first : line.first, { reveal: true });
          onPick?.();
        }}
      >
        <span className="vedit-issue-n">{line.index + 1}</span>
        <span className="vedit-issue-words">{words}</span>
        {issue && <span className="vedit-issue-kind">{issueLabel(issue.kind)}</span>}
      </button>
      {issue?.kind === "guessed" && (
        <button className="vedit-ok" onClick={() => ed.looksRight(issue.phrase)} title={t("Looks right")} aria-label={t("Looks right")}>
          <I.check />
        </button>
      )}
    </li>
  );
}

// The rail's short list: only the lines that may be off.
function LinesToCheck({ ed, selectedLine, hasWords }) {
  return (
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
            const line = ed.phrases[issue.phrase];
            return line && <LineRow key={issue.phrase} ed={ed} line={line} issue={issue} on={selectedLine === issue.phrase} />;
          })}
        </ol>
      ) : (
        <p className="insp-sub">{hasWords ? t("Every line has its words.") : t("Add lyrics to put words on the notes.")}</p>
      )}
    </section>
  );
}

const LINES_FILTER_KEY = "autochart.vocals.linesFilter";

// The Lines button on the timeline and the tall list it opens over the
// stage: every line of the take (or only the ones to check), the line under
// the playhead marked, and the list keeping it in view.
function LinesMenu({ ed }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (!wrapRef.current?.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const empty = !ed.phrases.length;
  return (
    <div className="edit-menu-wrap" ref={wrapRef}>
      <button
        className={"transport-btn ghost" + (open && !empty ? " on" : "")}
        onClick={() => setOpen((v) => !v)}
        disabled={empty}
        aria-expanded={open && !empty}
        title={t("Every line, with its words")}
      >
        <I.list aria-hidden="true" /> {t("Lines")}
      </button>
      {open && !empty && <LineSheet ed={ed} onPick={() => setOpen(false)} />}
    </div>
  );
}

function LineSheet({ ed, onPick }) {
  const [onlyCheck, setOnlyCheck] = useState(() => readStored(LINES_FILTER_KEY) === "check");
  const current = ed.playheadLine;
  const listRef = useRef(null);
  const toCheck = ed.issues.length;
  const checking = onlyCheck && toCheck > 0;
  const selectedLine = ed.selected != null ? ed.phraseOf(ed.selected)?.index : -1;
  const pick = (check) => {
    setOnlyCheck(check);
    writeStored(LINES_FILTER_KEY, check ? "check" : "all");
  };
  const issueOf = new Map(ed.issues.map((issue) => [issue.phrase, issue]));
  const rows = checking ? ed.issues.map((issue) => ed.phrases[issue.phrase]).filter(Boolean) : ed.phrases;

  // The list keeps the line at the playhead in view. Only a new line moves
  // it, so a hand scroll stays where it is.
  useEffect(() => {
    const list = listRef.current;
    const row = list?.querySelector(`[data-line="${current}"]`);
    if (row && (row.offsetTop < list.scrollTop || row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)) {
      list.scrollTop = row.offsetTop - (list.clientHeight - row.offsetHeight) / 3;
    }
  }, [current]);

  return (
    <div className="edit-menu vedit-lines" role="dialog" aria-label={t("Lines")}>
      <div className="segmented vedit-filter">
        <button className={checking ? "" : "active"} aria-pressed={!checking} onClick={() => pick(false)}>{t("All")}</button>
        <button className={checking ? "active" : ""} aria-pressed={checking} disabled={!toCheck} onClick={() => pick(true)}>
          {t("To check ({n})", { n: toCheck })}
        </button>
      </div>
      <ol className="vedit-issues" ref={listRef}>
        {rows.map((line) => (
          <LineRow key={line.index} ed={ed} line={line} issue={issueOf.get(line.index)} on={selectedLine === line.index} current={current === line.index} onPick={onPick} />
        ))}
      </ol>
    </div>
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
// Clicks on the stage, the transport and this tab's roll leave it open (they
// carry data-keeps-sheets), so words stay at hand while listening; while
// typing, Ctrl+Space plays and pauses, Alt+Left / Alt+Right seek 3 s.
export function LyricsSheet({ ed, highwayRef = null }) {
  const panelRef = useRef(null);
  const fileRef = useRef(null);
  const [text, setText] = useState(ed.lyricsDraft);
  const [lang, setLang] = useState(ed.lyricsLang);
  const [fitError, setFitError] = useState("");
  const close = () => ed.setLyricsOpen(false);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        ed.setLyricsOpen(false);
        return;
      }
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
    const onPointer = (e) => {
      if (panelRef.current?.contains(e.target) || e.target.closest?.(".vedit-lyrics-btn")) return;
      if (e.target.closest?.("[data-keeps-sheets]")) return;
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
  const fit = async () => {
    if (!count) return;
    let body = text;
    let useLang = lang;
    let extra = null;
    if (isJapaneseText(text)) {
      try {
        const result = await toRomajiLyrics(text);
        body = result.text;
        useLang = lang || "ja";
        extra = { original: text, readings: result.readings };
      } catch (error) {
        setFitError(error?.code === "desktop" ? "desktop" : "fail");
        return;
      }
    }
    ed.fit(body, useLang, extra);
    close();
  };
  return (
    <div className="more-settings vedit-sheet" ref={panelRef} role="dialog" aria-label={t("Lyrics")}>
      <div className="ms-head">
        <h2>{t("Lyrics")}</h2>
        <button className="ms-close" onClick={close} aria-label={t("Close")} title={t("Close (Esc). While typing: Ctrl+Space plays, Alt+Left or Right seeks 3 s")}><I.plus /></button>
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
        {fitError === "desktop" && <span className="lyric-sheet-caption is-warn">{t("Japanese readings need the desktop app. You can type the romaji here.")}</span>}
        {fitError === "fail" && <span className="lyric-sheet-caption is-warn">{t("Couldn't read these lyrics. You can type the romaji here.")}</span>}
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
