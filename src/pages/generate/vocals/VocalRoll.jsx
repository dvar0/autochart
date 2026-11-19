import { useEffect, useMemo, useRef, useState } from "react";
import { t } from "../../../i18n/index.js";
import { minNoteTicks, stretchBounds, timingBounds } from "../../../lib/chart/lyrics.js";
import { drawStemWave } from "../../../highway/stemDraw.js";
import { stemStyleFor, useStemStyles } from "../../../highway/stemStyle.js";
import { readLyric } from "./useVocalEditor.js";

// The vocals Edit tab's roll: the stage's melody laid flat. Time runs left to
// right, pitch bottom to top, every note a blob with its syllable in it. The
// lines (phrases) sit in a band on top, the ones to check in amber. Click a
// blob and type; drag it up or down to change its pitch, sideways to move it
// in time, or by an end to make it longer or shorter. The voice's waveform
// (or the stem picked on the stage) runs behind the notes, to line them up
// with the singing.

const BASE_PPS = 180;
const LINES_H = 28;
const RULER_H = 20;
const BLOB_H = 22;
const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const BLACK = new Set([1, 3, 6, 8, 10]);

const pitchName = (pitch) => `${NAMES[pitch % 12]}${Math.floor(pitch / 12) - 1}`;

// A phrase's words as sung: syllables that go on are joined up.
function lineWords(notes, first, last) {
  let out = "";
  for (let i = first; i <= last; i += 1) {
    const lyric = readLyric(notes[i]?.[3]);
    if (lyric.slide || !lyric.text) continue;
    out += lyric.text + (lyric.joins ? "" : " ");
  }
  return out.trim();
}

// Seconds as the "ticks" drawStemWave walks: the roll is laid out in seconds.
const SECONDS = { tickToSeconds: (s) => s, secondsToTick: (s) => s };

export default function VocalRoll({ ed, highwayRef, active, stem = null }) {
  const scrollRef = useRef(null);
  const waveRef = useRef(null);
  const stemStyle = stemStyleFor(useStemStyles(), stem?.ids);
  const playheadRef = useRef(null);
  const noteRefs = useRef([]);
  const skipBlur = useRef(false);
  // { index, mode: move|start|end, axis: x|y, x0, y0, tick0, len0, pitch0, tick, len, pitch, bounds, moved }
  const [drag, setDrag] = useState(null);
  const [width, setWidth] = useState(800);
  const leadNotes = ed.track?.vocals?.lead?.notes || [];
  const notes = ed.notes;
  const pps = BASE_PPS * ed.zoom;
  const duration = ed.track?.duration || 0;

  // The take's whole range, fixed while editing so nothing jumps.
  const range = useMemo(() => {
    const pitched = notes.map((note) => note[2]).filter((pitch) => pitch >= 0);
    if (!pitched.length) return { lo: 52, hi: 72 };
    let lo = Math.min(...pitched) - 2;
    let hi = Math.max(...pitched) + 2;
    if (hi - lo < 16) {
      const pad = Math.ceil((16 - (hi - lo)) / 2);
      lo -= pad;
      hi += pad;
    }
    return { lo, hi };
    // The range follows the take, not each edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ed.take?.id, notes.length]);
  const span = range.hi - range.lo + 1;
  const rowH = Math.max(9, Math.min(14, Math.floor(260 / span)));
  const pitchH = span * rowH;
  const y = (pitch) => (range.hi - pitch + 0.5) * rowH;
  const x = (time) => 24 + time * pps;
  const contentW = Math.max(width, x(duration + 2));

  const issueByPhrase = useMemo(() => new Map(ed.issues.map((issue) => [issue.phrase, issue])), [ed.issues]);
  const selectedPhrase = ed.selected != null ? ed.phraseOf(ed.selected) : null;

  // Bars along the ruler.
  const bars = useMemo(() => {
    const grid = ed.track?.vocals?.beats;
    if (!grid) return [];
    const out = [];
    grid.times.forEach((time, index) => {
      if ((grid.strengths[index] || 1) > 1) out.push({ time, number: out.length + 1 });
    });
    return out;
  }, [ed.track]);

  useEffect(() => {
    const node = scrollRef.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => setWidth(node.clientWidth));
    observer.observe(node);
    setWidth(node.clientWidth);
    return () => observer.disconnect();
  }, []);

  // The stem behind the notes, drawn for the part in view only (a whole song
  // is far wider than a canvas can be); it redraws as the roll scrolls.
  useEffect(() => {
    const node = scrollRef.current;
    const canvas = waveRef.current;
    if (!node || !canvas) return undefined;
    let raf = 0;
    const draw = () => {
      raf = 0;
      const ctx = canvas.getContext("2d");
      const view = node.clientWidth;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(view * dpr));
      const h = Math.max(1, Math.round(pitchH * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      canvas.style.width = `${view}px`;
      canvas.style.transform = `translateX(${node.scrollLeft}px)`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, view, pitchH);
      if (!stem?.graph) return;
      const left = node.scrollLeft;
      const from = (left - 24) / pps;
      const to = (left + view - 24) / pps;
      const dark = canvas.closest(".ac-app")?.dataset.theme === "dark";
      drawStemWave(ctx, stem, stemStyle, SECONDS, (s) => x(s) - left, from, to, 6, pitchH - 12, dark);
    };
    const later = () => {
      if (!raf) raf = requestAnimationFrame(draw);
    };
    draw();
    node.addEventListener("scroll", later, { passive: true });
    return () => {
      node.removeEventListener("scroll", later);
      cancelAnimationFrame(raf);
    };
    // x depends on zoom only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stem, stemStyle, pps, width, pitchH]);

  // The playhead, and the note being sung, follow the stage every frame
  // without re-rendering the roll.
  useEffect(() => {
    if (!active) return undefined;
    let raf = 0;
    let lit = -1;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const h = highwayRef.current;
      const time = h?.getTime?.() ?? 0;
      const px = x(time);
      if (playheadRef.current) playheadRef.current.style.transform = `translateX(${px}px)`;
      const node = scrollRef.current;
      if (node && h?.isPlaying?.()) {
        const view = node.clientWidth;
        if (px > node.scrollLeft + view * 0.82 || px < node.scrollLeft) node.scrollLeft = px - view * 0.22;
      }
      let now = -1;
      for (let i = 0; i < leadNotes.length; i += 1) {
        if (leadNotes[i].time > time) break;
        if (time <= leadNotes[i].end) now = i;
      }
      if (now !== lit) {
        noteRefs.current[lit]?.classList.remove("is-now");
        noteRefs.current[now]?.classList.add("is-now");
        lit = now;
      }
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
    // x depends on zoom only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, highwayRef, leadNotes, pps]);

  // A note picked by keys or from the rail comes into view.
  useEffect(() => {
    const node = scrollRef.current;
    const note = leadNotes[ed.selected];
    if (!node || !note) return;
    const left = x(note.time);
    const right = x(note.end);
    if (left < node.scrollLeft + 40 || right > node.scrollLeft + node.clientWidth - 40) {
      node.scrollTo({ left: left - node.clientWidth * 0.3, behavior: "smooth" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ed.selected]);

  // Keep the time under the cursor in place while zooming.
  const zoomAt = (factor, clientX = null) => {
    const node = scrollRef.current;
    const next = Math.max(0.35, Math.min(4, ed.zoom * factor));
    if (!node) return ed.setZoom(next);
    const box = node.getBoundingClientRect();
    const at = clientX == null ? node.clientWidth / 2 : clientX - box.left;
    const time = (node.scrollLeft + at - 24) / pps;
    ed.setZoom(next);
    requestAnimationFrame(() => {
      node.scrollLeft = 24 + time * BASE_PPS * next - at;
    });
  };
  ed.zoomAtRef.current = zoomAt;

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return undefined;
    const onWheel = (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        zoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX);
      } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        node.scrollLeft += e.deltaY;
      }
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  });

  const timeAt = (clientX) => {
    const node = scrollRef.current;
    const box = node.getBoundingClientRect();
    return Math.max(0, (clientX - box.left + node.scrollLeft - 24) / pps);
  };

  // A grab near either end of a blob stretches that end; anywhere else moves
  // the note: sideways in time or up and down in pitch, whichever way the
  // drag starts.
  // A blob too narrow to hold both grips has them just outside its ends.
  const EDGE = 7;
  const edgesOutside = (w) => w < 24;
  const onNoteDown = (e, index) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    if (ed.typing && ed.typing.index !== index) {
      skipBlur.current = false;
    }
    ed.select(index);
    const raw = notes[index];
    const grip = e.target.closest?.(".vnote-edge");
    const mode = grip ? (grip.classList.contains("is-start") ? "start" : "end") : "move";
    setDrag({
      index,
      mode,
      axis: mode === "move" ? null : "x",
      x0: e.clientX,
      y0: e.clientY,
      tick0: raw[0],
      len0: raw[1],
      pitch0: raw[2],
      tick: raw[0],
      len: raw[1],
      pitch: raw[2],
      bounds: mode === "move" ? timingBounds(ed.doc, index) : stretchBounds(ed.doc, index),
      moved: false,
    });
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onNoteMove = (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x0;
    const dy = e.clientY - drag.y0;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    const axis = drag.axis || (Math.abs(dx) > Math.abs(dy) ? "x" : "y");
    let { tick0: tick, len0: len, pitch0: pitch } = drag;
    if (axis === "y") {
      pitch = Math.max(36, Math.min(84, drag.pitch0 + Math.round(-dy / rowH)));
    } else {
      // On the 16th-note grid; Shift for 64ths.
      const resolution = ed.doc?.resolution || 192;
      const grid = resolution / (e.shiftKey ? 16 : 4);
      const at = (from) => Math.round(ed.ticks(ed.seconds(from) + dx / pps) / grid) * grid;
      const { min, max } = drag.bounds || { min: 0, max: Infinity };
      const shortest = minNoteTicks(ed.doc);
      const end0 = drag.tick0 + drag.len0;
      if (drag.mode === "move") {
        tick = Math.max(min, Math.min(max - len, at(drag.tick0)));
      } else if (drag.mode === "start") {
        tick = Math.max(min, Math.min(end0 - shortest, at(drag.tick0)));
        len = end0 - tick;
      } else {
        len = Math.max(shortest, Math.min(max, at(end0)) - drag.tick0);
      }
    }
    if (!drag.moved || axis !== drag.axis || tick !== drag.tick || len !== drag.len || pitch !== drag.pitch) {
      setDrag({ ...drag, axis, tick, len, pitch, moved: true });
    }
  };
  const onNoteUp = () => {
    if (!drag) return;
    if (drag.moved) {
      if (drag.axis === "y" && drag.pitch !== drag.pitch0) ed.movePitch(drag.index, drag.pitch);
      else if (drag.axis === "x" && (drag.tick !== drag.tick0 || drag.len !== drag.len0)) {
        if (drag.mode === "move") ed.moveNote(drag.index, drag.tick, drag.len);
        else ed.stretch(drag.index, drag.tick, drag.len);
      }
    }
    setDrag(null);
  };
  const dragging = (index) => drag?.moved && drag.index === index;
  // A note's place on screen, where a drag has it.
  const spanOf = (index) => {
    if (dragging(index) && drag.axis === "x") return { time: ed.seconds(drag.tick), end: ed.seconds(drag.tick + drag.len) };
    return leadNotes[index];
  };
  const pitchOf = (index) => (dragging(index) && drag.axis === "y" ? drag.pitch : notes[index]?.[2]);

  // Connecting lines inside a phrase, as on the stage: thin between notes,
  // full width into a slide.
  const links = [];
  for (let i = 1; i < leadNotes.length; i += 1) {
    const a = spanOf(i - 1);
    const b = { ...spanOf(i), slide: leadNotes[i].slide };
    if (b.time - a.end > 0.8) continue;
    const pa = pitchOf(i - 1);
    const pb = pitchOf(i);
    const x1 = x(a.end);
    const x2 = x(b.time);
    const y1 = y(pa);
    const y2 = y(pb);
    const mid = (x1 + x2) / 2;
    links.push(
      <path
        key={i}
        d={`M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`}
        className={b.slide ? "is-slide" : ""}
      />
    );
  }

  if (!ed.take) {
    return (
      <div className="vroll-empty">
        <b>{t("No vocals take yet")}</b>
        <span>{t("Make one on the Generate tab.")}</span>
      </div>
    );
  }

  return (
    <div className="vroll">
      <div className="vroll-side" aria-hidden="true">
        <div className="vroll-side-head" style={{ height: LINES_H + RULER_H }}>
          <span>{t("Lines")}</span>
        </div>
        <div className="vroll-keys" style={{ height: pitchH }}>
          {Array.from({ length: span }, (_, k) => {
            const pitch = range.hi - k;
            return (
              <span key={pitch} className={BLACK.has(pitch % 12) ? "is-black" : ""} style={{ height: rowH }}>
                {pitch % 12 === 0 ? pitchName(pitch) : ""}
              </span>
            );
          })}
        </div>
      </div>
      <div className="vroll-scroll" ref={scrollRef}>
        <div className="vroll-content" style={{ width: contentW }}>
          <div className="vroll-lines" style={{ height: LINES_H }}>
            {ed.phrases.map((phrase) => {
              const left = x(ed.seconds(phrase.startTick));
              const right = x(ed.seconds(phrase.endTick));
              const issue = issueByPhrase.get(phrase.index);
              const words = lineWords(notes, phrase.first, phrase.last);
              const on = selectedPhrase?.index === phrase.index;
              return (
                <button
                  key={phrase.index}
                  className={"vroll-line" + (issue ? " is-flag" : "") + (on ? " is-on" : "") + (words ? "" : " is-blank")}
                  style={{ left, width: Math.max(18, right - left) }}
                  title={issue ? `${words || t("No words")} · ${issueLabel(issue.kind)}` : words || t("No words")}
                  onClick={() => ed.select(phrase.first, { reveal: true })}
                >
                  {issue && <i aria-hidden="true" />}
                  <span>{words || t("No words")}</span>
                </button>
              );
            })}
          </div>
          <div
            className="vroll-ruler"
            style={{ height: RULER_H }}
            onPointerDown={(e) => ed.seek(timeAt(e.clientX))}
          >
            {bars.map((bar) => (
              <span key={bar.number} style={{ left: x(bar.time) }}>{bar.number}</span>
            ))}
          </div>
          <div
            className="vroll-pitch"
            style={{ height: pitchH, "--row": `${rowH}px` }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              ed.select(null);
              ed.seek(timeAt(e.clientX));
            }}
            // Double-click an empty spot: a new note there, to type on.
            onDoubleClick={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              const pitch = range.hi - Math.floor((e.clientY - box.top) / rowH);
              ed.addNote(timeAt(e.clientX), pitch, { fine: e.shiftKey });
            }}
          >
            {Array.from({ length: span }, (_, k) => {
              const pitch = range.hi - k;
              if (!BLACK.has(pitch % 12) && pitch % 12 !== 0) return null;
              return <i key={pitch} className={pitch % 12 === 0 ? "vroll-c" : "vroll-black"} style={{ top: k * rowH, height: rowH }} />;
            })}
            <canvas ref={waveRef} className="vroll-wave" aria-hidden="true" />
            {bars.map((bar) => <b key={bar.number} className="vroll-bar" style={{ left: x(bar.time) }} />)}
            <svg className="vroll-links" width={contentW} height={pitchH} aria-hidden="true">{links}</svg>
            {leadNotes.map((note, index) => {
              const raw = notes[index];
              if (!raw) return null;
              const lyric = readLyric(raw[3]);
              const pitch = pitchOf(index);
              const span = spanOf(index);
              const left = x(span.time);
              const w = Math.max(8, x(span.end) - left - 2);
              const gripsOut = edgesOutside(w) ? " is-outside" : "";
              const sung = !lyric.slide;
              const empty = sung && !lyric.text;
              const typing = ed.typing?.index === index;
              const height = lyric.slide ? 10 : BLOB_H;
              // A syllable too wide for its note sits just above it instead.
              const label = lyric.text + (lyric.joins && !lyric.hyphen ? "-" : "");
              const outside = sung && label && label.length * 7 + 12 > w;
              return (
                <div
                  key={index}
                  ref={(node) => { noteRefs.current[index] = node; }}
                  className={
                    "vnote" +
                    (lyric.slide ? " is-slide" : "") +
                    (lyric.talky ? " is-talky" : "") +
                    (empty ? " is-empty" : "") +
                    (outside ? " is-out" : "") +
                    (raw[4] ? " is-guess" : "") +
                    (ed.selected === index ? " is-sel" : "") +
                    (dragging(index) ? " is-drag" : "") +
                    (drag?.index === index && drag.mode !== "move" ? " is-sizing" : "")
                  }
                  style={{ left, top: y(pitch) - height / 2, width: w, height }}
                  title={`${lyric.slide ? t("Holds the syllable before it") : lyric.text || t("No word yet")} · ${pitchName(pitch)}`}
                  onPointerDown={(e) => onNoteDown(e, index)}
                  onPointerMove={onNoteMove}
                  onPointerUp={onNoteUp}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    if (sung) ed.startTyping(index);
                  }}
                >
                  {sung && !typing && <span>{lyric.text}{lyric.joins && !lyric.hyphen ? <em>-</em> : null}</span>}
                  <i className={"vnote-edge is-start" + gripsOut} style={{ width: EDGE }} aria-hidden="true" />
                  <i className={"vnote-edge is-end" + gripsOut} style={{ width: EDGE }} aria-hidden="true" />
                </div>
              );
            })}
            {ed.typing && leadNotes[ed.typing.index] && (
              <TypeBox
                key={ed.typing.index}
                ed={ed}
                skipBlur={skipBlur}
                left={x(leadNotes[ed.typing.index].time)}
                width={x(leadNotes[ed.typing.index].end) - x(leadNotes[ed.typing.index].time) - 2}
                top={y(notes[ed.typing.index][2]) - BLOB_H / 2}
              />
            )}
          </div>
          <div className="vroll-playhead" ref={playheadRef} style={{ height: LINES_H + RULER_H + pitchH }} aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}

export function issueLabel(kind) {
  if (kind === "missing") return t("Some notes have no word");
  if (kind === "guessed") return t("Words were guessed here");
  return t("No words");
}

// The box a syllable is typed in, over its note. It grows with the word.
function TypeBox({ ed, skipBlur, left, width, top }) {
  const ref = useRef(null);
  const text = ed.typing.text;
  useEffect(() => {
    const input = ref.current;
    if (!input) return;
    // The box before this one may have gone without a blur.
    skipBlur.current = false;
    input.focus();
    if (ed.typing.fresh) input.select();
    else if (ed.typing.caret != null) input.setSelectionRange(ed.typing.caret, ed.typing.caret);
    else input.setSelectionRange(input.value.length, input.value.length);
    // A new box for each note.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <input
      ref={ref}
      className="vnote-type"
      style={{ left, top, minWidth: Math.max(64, width), width: `${Math.max(3, text.length + 1)}ch` }}
      value={text}
      spellCheck={false}
      aria-label={t("Syllable")}
      onPointerDown={(e) => e.stopPropagation()}
      onChange={(e) => ed.setTyping({ ...ed.typing, text: e.target.value, fresh: false })}
      onKeyDown={(e) => {
        e.stopPropagation();
        // The cursor inside the word: "-" or Space cuts it there.
        const input = e.currentTarget;
        const at = input.selectionStart;
        const inside = at === input.selectionEnd && at > 0 && at < text.length;
        if (inside && (e.key === "-" || (e.key === " " && !e.shiftKey))) {
          skipBlur.current = true;
          if (ed.splitTyping(text.slice(0, at), text.slice(at), e.key === "-")) {
            e.preventDefault();
            return;
          }
          skipBlur.current = false;
        }
        if ([" ", "Tab", "Enter", "Escape"].includes(e.key) || (e.key === "-" && text.trim()) || (e.key === "Backspace" && !text)) {
          skipBlur.current = true;
        }
        ed.typeKey(e, text);
        if (!e.defaultPrevented) skipBlur.current = false;
      }}
      onBlur={() => {
        if (skipBlur.current) {
          skipBlur.current = false;
          return;
        }
        ed.finishTyping(text);
      }}
    />
  );
}
