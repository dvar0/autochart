import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../../../i18n/index.js";
import { minNoteTicks, strokeSegments, stretchBounds, timingBounds } from "../../../lib/chart/lyrics.js";
import { drawStemWave } from "../../../highway/stemDraw.js";
import { stemStyleFor, useStemStyles } from "../../../highway/stemStyle.js";
import { loopMarkDragFor, loopMarkDragMove, loopMarkEdgeAt, loopMarkIndexAt, loopMarkPreview } from "../edit/rollFrame.js";
import { readLyric } from "./useVocalEditor.js";

// The vocals Edit tab's roll: the stage's melody laid flat. Time runs left to
// right, pitch bottom to top, every note a blob with its syllable in it. The
// lines (phrases) sit in a band on top, the ones to check in amber. Click a
// blob and type; drag it up or down to change its pitch, sideways to move it
// in time, or by an end to make it longer or shorter. Click an empty spot to
// add a note (or clear the selection), drag there to pick notes in a box,
// Shift+drag to draw one, right-click or right-drag to delete. The voice's waveform
// (or the stem picked on the stage) runs behind the notes, to line them up
// with the singing.

const BASE_PPS = 180;
const LINES_H = 28;
const RULER_H = 20;
const BLOB_H = 22;
// Every pitch a note can have, at a fixed height; the roll shows VIEW_ROWS of
// them and scrolls up and down over the rest. A note the model put outside
// them widens the roll, so it can still be reached and dragged back.
const LO = 36;
const HI = 84;
const ROW_H = 12;
const VIEW_ROWS = 22;
// The row words with no pitch (lyrics only: a notes.chart's, or a take made
// from timed lyrics) sit on, in the middle of where the view opens.
const WORDS_PITCH = 62;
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
  // A stroke being drawn: the pitch under the pointer at each grid step.
  // { start, grid, cells: [pitch] }
  const [stroke, setStroke] = useState(null);
  // Where Alt+click would cut: { index, tick }
  const [cutHover, setCutHover] = useState(null);
  // A press on an empty spot, a click until it moves and then a box:
  // { x0, y0, x1, y1, box, additive }. A right-drag's notes to delete. The
  // note a click would add: { tick, pitch }.
  const [press, setPress] = useState(null);
  const [erase, setErase] = useState(null);
  const [ghost, setGhost] = useState(null);
  const pitchRef = useRef(null);
  const [width, setWidth] = useState(800);
  const leadNotes = ed.track?.vocals?.lead?.notes || [];
  const notes = ed.notes;
  const pps = BASE_PPS * ed.zoom;
  const duration = ed.track?.duration || 0;

  const range = useMemo(() => {
    const pitched = notes.map((note) => note[2]).filter((pitch) => pitch >= 0);
    return { lo: Math.min(LO, ...pitched.map((p) => p - 2)), hi: Math.max(HI, ...pitched.map((p) => p + 2)) };
  }, [notes]);
  const span = range.hi - range.lo + 1;
  const rowH = ROW_H;
  const pitchH = span * rowH;
  const viewH = VIEW_ROWS * rowH;
  const y = (pitch) => (range.hi - (pitch >= 0 ? pitch : WORDS_PITCH) + 0.5) * rowH;
  // A take with words only: a note added to it has no pitch either.
  const wordsOnly = useMemo(() => notes.length > 0 && notes.every((note) => !(note[2] >= 0)), [notes]);
  // How far down the pitches the view is scrolled, in pixels.
  const [pitchTop, setPitchTop] = useState(0);
  const clampTop = (top) => Math.max(0, Math.min(pitchH - viewH, top));
  // The wheel moves the pitches a few rows a notch, not a whole view.
  const scrollPitch = (dy) => setPitchTop((top) => clampTop(top + dy * 0.4));
  // A take opens on where most of its notes are, so one stray note far off
  // doesn't pull the view away.
  useLayoutEffect(() => {
    const pitched = notes.map((note) => note[2]).filter((pitch) => pitch >= LO && pitch <= HI).sort((a, b) => a - b);
    const mid = pitched.length ? (pitched[Math.floor(pitched.length * 0.1)] + pitched[Math.floor(pitched.length * 0.9)]) / 2 : 62;
    setPitchTop(clampTop(y(mid) - viewH / 2));
    // The view follows the take, not each edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ed.take?.id]);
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

  // The bar lines as ticks, so the ruler's loop mark shares the bars math
  // with the other editors.
  const barTicks = useMemo(() => bars.map((bar) => Math.round(ed.ticks(bar.time))), [bars, ed.ticks]);
  // The loop-mark drag in progress on the ruler: kept in state (not a ref)
  // because this roll re-renders rather than painting itself.
  const [markDrag, setMarkDrag] = useState(null);
  const markSpans = markDrag ? (loopMarkPreview(markDrag, barTicks, ed.loopMarks) || ed.loopMarks) : ed.loopMarks;
  const xOfTick = (tick) => x(ed.seconds(tick));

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
    const draw = () => {
      const ctx = canvas.getContext("2d");
      const view = node.clientWidth;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(view * dpr));
      const h = Math.max(1, Math.round(viewH * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      canvas.style.width = `${view}px`;
      canvas.style.transform = `translateX(${node.scrollLeft}px)`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, view, viewH);
      if (!stem?.graph) return;
      const left = node.scrollLeft;
      const from = (left - 24) / pps;
      const to = (left + view - 24) / pps;
      const dark = canvas.closest(".ac-app")?.dataset.theme === "dark";
      drawStemWave(ctx, stem, stemStyle, SECONDS, (s) => x(s) - left, from, to, 6, viewH - 12, dark);
    };
    draw();
    // Drawn in the scroll event itself, before the frame is painted, so the
    // wave never trails the notes.
    node.addEventListener("scroll", draw, { passive: true });
    return () => node.removeEventListener("scroll", draw);
    // x depends on zoom only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stem, stemStyle, pps, width, viewH]);

  // The playhead, and the note being sung, follow the stage every frame
  // without re-rendering the roll.
  // Kept across edits and zooms: new notes aren't the time moving.
  const followedTimeRef = useRef(NaN);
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
      // Playing, the view keeps up with the playhead. Paused, it goes to the
      // playhead when the time moves out of sight (a click on the song map, a
      // key, the stage's wheel), so a click in the roll never slides it, and
      // scrolling by hand doesn't pull it back.
      const playing = h?.isPlaying?.();
      if (node && (playing || time !== followedTimeRef.current)) {
        const view = node.clientWidth;
        const far = playing ? 0.82 : 1;
        if (px > node.scrollLeft + view * far || px < node.scrollLeft) node.scrollLeft = px - view * 0.22;
      }
      followedTimeRef.current = time;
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
    const top = y(notes[ed.selected]?.[2] ?? note.pitch);
    if (top < pitchTop + rowH * 2 || top > pitchTop + viewH - rowH * 2) setPitchTop(clampTop(top - viewH / 2));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ed.selected]);

  // Keep the time under the cursor in place while zooming. Wheel steps in
  // one frame add up to one zoom, and the scroll is set before the roll is
  // painted at the new size, so nothing jumps.
  const pendingZoom = useRef(null);
  const zoomAnchor = useRef(null);
  const zoomAt = (factor, clientX = null) => {
    const node = scrollRef.current;
    if (!node) return ed.setZoom(Math.max(0.35, Math.min(4, ed.zoom * factor)));
    const at = clientX == null ? node.clientWidth / 2 : clientX - node.getBoundingClientRect().left;
    if (pendingZoom.current) {
      pendingZoom.current.factor *= factor;
      return undefined;
    }
    pendingZoom.current = { factor, at, time: (node.scrollLeft + at - 24) / pps };
    requestAnimationFrame(() => {
      const { factor: total, at: where, time } = pendingZoom.current;
      pendingZoom.current = null;
      const next = Math.max(0.35, Math.min(4, ed.zoom * total));
      if (next === ed.zoom) return;
      zoomAnchor.current = { at: where, time };
      ed.setZoom(next);
    });
    return undefined;
  };
  ed.zoomAtRef.current = zoomAt;
  useLayoutEffect(() => {
    const node = scrollRef.current;
    const anchor = zoomAnchor.current;
    if (!node || !anchor) return;
    zoomAnchor.current = null;
    node.scrollLeft = 24 + anchor.time * pps - anchor.at;
  }, [pps]);

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return undefined;
    const onWheel = (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        // In proportion to the wheel, so a trackpad pinch is smooth too.
        zoomAt(Math.exp(-Math.max(-200, Math.min(200, e.deltaY)) * 0.0015), e.clientX);
      } else if (e.shiftKey) {
        e.preventDefault();
        scrollPitch(e.deltaY || e.deltaX);
      } else {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.preventDefault();
          node.scrollLeft += e.deltaY;
        }
      }
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  });

  // The note names: the wheel or a drag there scrolls up and down.
  const keysRef = useRef(null);
  const viewRef = useRef(null);
  useEffect(() => {
    const node = keysRef.current;
    if (!node) return undefined;
    const onWheel = (e) => {
      e.preventDefault();
      scrollPitch(e.deltaY || e.deltaX);
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  });
  const keysDrag = useRef(null);
  const onKeysDown = (e) => {
    if (e.button !== 0) return;
    keysDrag.current = { y: e.clientY, top: pitchTop };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onKeysMove = (e) => {
    if (keysDrag.current) setPitchTop(clampTop(keysDrag.current.top - (e.clientY - keysDrag.current.y)));
  };
  const onKeysUp = () => {
    keysDrag.current = null;
  };

  // The pitch scrollbar, left of the note names it scrolls. The thumb follows
  // pitchTop; a drag maps pointer movement to it, a click on the track jumps
  // one view.
  const vbarRef = useRef(null);
  useEffect(() => {
    const node = vbarRef.current;
    if (!node) return undefined;
    const onWheel = (e) => {
      e.preventDefault();
      scrollPitch(e.deltaY || e.deltaX);
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  });
  const vbarDrag = useRef(null);
  const [vbarGrab, setVbarGrab] = useState(false);
  const scrollable = pitchH > viewH;
  const maxTop = pitchH - viewH;
  const thumbH = scrollable ? Math.max(24, (viewH / pitchH) * viewH) : 0;
  const thumbTop = scrollable ? (pitchTop / maxTop) * (viewH - thumbH) : 0;
  const onVbarDown = (e) => {
    if (e.button !== 0 || !scrollable) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const at = e.clientY - e.currentTarget.getBoundingClientRect().top;
    if (at >= thumbTop - 4 && at <= thumbTop + thumbH + 4) {
      vbarDrag.current = { y: e.clientY, top: pitchTop };
      setVbarGrab(true);
      return;
    }
    setPitchTop(clampTop(pitchTop + (at < thumbTop ? -viewH : viewH)));
  };
  const onVbarMove = (e) => {
    if (!vbarDrag.current) return;
    const by = (e.clientY - vbarDrag.current.y) * (maxTop / (viewH - thumbH));
    setPitchTop(clampTop(vbarDrag.current.top + by));
  };
  const onVbarUp = () => {
    vbarDrag.current = null;
    setVbarGrab(false);
  };

  const timeAt = (clientX) => {
    const node = scrollRef.current;
    const box = node.getBoundingClientRect();
    return Math.max(0, (clientX - box.left + node.scrollLeft - 24) / pps);
  };

  // ---- the ruler's loop mark ----
  // A drag along the ruler marks bars to loop (snapped to bars, grips to
  // stretch, body to move, right-drag removes bars); a plain click still
  // moves the playhead.
  // The pointer shows what a press does there (or what the drag is doing),
  // as on the canvas rolls; "" leaves the ruler's own.
  const rulerCursor = (drag, marks, time) => {
    if (drag) return drag.kind === "loopMove" ? "grabbing" : drag.kind === "loopResize" ? "ew-resize" : "";
    if (loopMarkEdgeAt(marks, x(time), xOfTick)) return "ew-resize";
    return loopMarkIndexAt(marks, ed.ticks(time)) >= 0 ? "grab" : "";
  };
  const onRulerDown = (e) => {
    const time = timeAt(e.clientX);
    const tick = ed.ticks(time);
    if (e.button !== 0 && e.button !== 2) return;
    if (!barTicks.length) {
      if (e.button === 2) return;
      ed.seek(time);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    const px = x(time);
    const drag = loopMarkDragFor(ed.loopMarks, tick, xOfTick, px, e.button === 2);
    e.currentTarget.style.cursor = rulerCursor(drag, ed.loopMarks, time);
    setMarkDrag(drag);
  };
  const onRulerMove = (e) => {
    const time = timeAt(e.clientX);
    if (!markDrag) {
      e.currentTarget.style.cursor = rulerCursor(null, ed.loopMarks, time);
      return;
    }
    const next = { ...markDrag };
    loopMarkDragMove(next, ed.ticks(time), barTicks, x(time));
    setMarkDrag(next);
  };
  const onRulerUp = (e) => {
    if (!markDrag) return;
    const spans = loopMarkPreview(markDrag, barTicks, ed.loopMarks);
    if (spans) ed.setLoopMarks(spans, markDrag.kind === "loopPaint" && !markDrag.erase);
    else if (!markDrag.moved && !markDrag.erase) ed.seek(ed.seconds(markDrag.anchorTick));
    e.currentTarget.style.cursor = rulerCursor(null, spans || ed.loopMarks, timeAt(e.clientX));
    setMarkDrag(null);
  };

  // The grid point under the pointer (the rail's grid; Alt+Shift for 64ths).
  const gridTick = (e, fine = false) => {
    const grid = ed.gridStep(fine);
    return { grid, tick: Math.round(ed.ticks(timeAt(e.clientX)) / grid) * grid };
  };
  // A point in the pitch area, and the note there.
  const localOf = (e) => {
    const box = pitchRef.current.getBoundingClientRect();
    return { lx: e.clientX - box.left, ly: e.clientY - box.top };
  };
  const pitchAtY = (ly) => (wordsOnly ? -1 : Math.max(LO, Math.min(HI, range.hi - Math.floor(ly / rowH))));
  const blobOf = (index) => {
    const note = leadNotes[index];
    const raw = notes[index];
    if (!note || !raw) return null;
    const height = readLyric(raw[3]).slide ? 24 : BLOB_H;
    const left = x(note.time);
    return { left, right: left + Math.max(8, x(note.end) - left - 2), top: y(raw[2]) - height / 2, bottom: y(raw[2]) + height / 2 };
  };
  const noteAtPoint = (lx, ly) => {
    for (let i = 0; i < leadNotes.length; i += 1) {
      const b = blobOf(i);
      if (b && lx >= b.left && lx <= b.right && ly >= b.top && ly <= b.bottom) return i;
    }
    return -1;
  };
  const notesInBox = ({ x0, y0, x1, y1 }) => {
    const [l, r, top, bottom] = [Math.min(x0, x1), Math.max(x0, x1), Math.min(y0, y1), Math.max(y0, y1)];
    const out = [];
    for (let i = 0; i < leadNotes.length; i += 1) {
      const b = blobOf(i);
      if (b && b.right >= l && b.left <= r && b.bottom >= top && b.top <= bottom) out.push(i);
    }
    return out;
  };
  const startErase = (e, first = -1) => {
    pitchRef.current.setPointerCapture?.(e.pointerId);
    setGhost(null);
    setErase(new Set(first >= 0 ? [first] : []));
  };
  // Where a click on a note would cut it, or null when it can't be cut there.
  // A slide is made its own syllable, so it is cut at its start.
  const cutPoint = (e, index) => {
    const raw = notes[index];
    if (!raw) return null;
    if (readLyric(raw[3]).slide) return { index, tick: raw[0] };
    const { tick } = gridTick(e, e.shiftKey);
    const shortest = minNoteTicks(ed.doc);
    if (tick - raw[0] < shortest || raw[0] + raw[1] - tick < shortest) return null;
    return { index, tick };
  };

  // Drawing: the stroke follows the pointer on the grid. Pitches held become
  // notes, pitches swept through the glide between them (strokeSegments).
  const pitchAt = (e) => pitchAtY(localOf(e).ly);
  const onDrawDown = (e) => {
    const { grid } = gridTick(e);
    const start = Math.floor(ed.ticks(timeAt(e.clientX)) / grid) * grid;
    setStroke({ start, grid, cells: [] });
    pitchRef.current.setPointerCapture?.(e.pointerId);
  };
  const onDrawMove = (e) => {
    if (!stroke) return;
    const pitch = pitchAt(e);
    const steps = Math.max(0, Math.round((ed.ticks(timeAt(e.clientX)) - stroke.start) / stroke.grid));
    const cells = stroke.cells.slice(0, steps);
    while (cells.length < steps) cells.push(pitch);
    if (steps) cells[steps - 1] = pitch;
    if (cells.length !== stroke.cells.length || cells[steps - 1] !== stroke.cells[steps - 1]) setStroke({ ...stroke, cells });
  };
  const strokeNotes = stroke ? strokeSegments(stroke.cells, stroke.start, stroke.grid, (ed.doc?.resolution || 192) / 2) : [];
  const onDrawUp = () => {
    if (!stroke) return;
    setStroke(null);
    if (strokeNotes.length) ed.drawStroke(strokeNotes);
  };

  // Placing a paste: the copy follows the pointer along the roll, on the
  // grid, over notes too; a click puts it down there, a right-click lets go.
  // These run before the notes' own handlers, so nothing is picked or moved
  // while placing.
  const pasteGhost = ed.pasteGhost;
  const [pasteAt, setPasteAt] = useState(null);
  const pointerClientXRef = useRef(null);
  useEffect(() => {
    if (!pasteGhost) {
      setPasteAt(null);
      return;
    }
    // Picked up from the keys or the rail: snap under the pointer if it's
    // on the roll, else keep the playhead when visible, else put it in view.
    let at = pasteGhost.pos.current;
    const grid = ed.gridStep();
    if (pointerClientXRef.current != null) {
      at = Math.max(0, Math.round(ed.ticks(timeAt(pointerClientXRef.current)) / grid) * grid);
      pasteGhost.pos.current = at;
    } else {
      const node = scrollRef.current;
      if (node) {
        const px = x(ed.seconds(at));
        if (px < node.scrollLeft || px > node.scrollLeft + node.clientWidth - 40) {
          const visibleTime = Math.max(0, (node.scrollLeft + node.clientWidth * 0.25 - 24) / pps);
          at = Math.max(0, Math.round(ed.ticks(visibleTime) / grid) * grid);
          pasteGhost.pos.current = at;
        }
      }
    }
    setPasteAt(at);
    setGhost(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pasteGhost]);
  const pasteClick = useRef(false);
  const onPasteDown = (e) => {
    if (!pasteGhost) return;
    e.stopPropagation();
    e.preventDefault();
    pasteClick.current = true;
    if (e.button === 2) ed.cancelPaste();
    else if (e.button === 0) ed.commitPaste(Math.max(0, gridTick(e).tick));
  };
  const onPasteMove = (e) => {
    pointerClientXRef.current = e.clientX;
    if (!pasteGhost) return;
    e.stopPropagation();
    const { tick } = gridTick(e);
    const at = Math.max(0, tick);
    if (pasteGhost.pos.current !== at) {
      pasteGhost.pos.current = at;
      setPasteAt(at);
    }
  };
  // The release of the click that put the copy down does nothing else.
  const onPasteUp = (e) => {
    if (!pasteClick.current) return;
    pasteClick.current = false;
    e.stopPropagation();
  };

  // The empty spots: click, box, Shift+draw and right-drag.
  const onEmptyDown = (e) => {
    if (e.button === 2) {
      startErase(e);
      return;
    }
    if (e.button !== 0) return;
    setGhost(null);
    if (e.shiftKey) {
      onDrawDown(e);
      return;
    }
    const { lx, ly } = localOf(e);
    pitchRef.current.setPointerCapture?.(e.pointerId);
    setPress({ x0: lx, y0: ly, x1: lx, y1: ly, box: false, clientX: e.clientX });
  };
  const onEmptyMove = (e) => {
    if (stroke) {
      onDrawMove(e);
      return;
    }
    const { lx, ly } = localOf(e);
    if (erase) {
      const index = noteAtPoint(lx, ly);
      if (index >= 0 && !erase.has(index)) setErase(new Set([...erase, index]));
      return;
    }
    if (press) {
      const box = press.box || Math.hypot(lx - press.x0, ly - press.y0) >= 4;
      if (box) setPress({ ...press, x1: lx, y1: ly, box: true });
      return;
    }
    // The note a click would add, while nothing is picked.
    if (drag || ed.selected != null || ed.typing || e.target.closest?.(".vnote")) {
      if (ghost) setGhost(null);
      return;
    }
    const { tick } = gridTick(e);
    const grid = ed.gridStep();
    const at = Math.floor(ed.ticks(timeAt(e.clientX)) / grid) * grid;
    const pitch = pitchAtY(ly);
    if (ghost?.tick !== at || ghost?.pitch !== pitch) setGhost({ tick: at, pitch, near: tick });
  };
  const onEmptyUp = (e) => {
    if (stroke) {
      onDrawUp();
      return;
    }
    if (erase) {
      if (erase.size) ed.removeNotes([...erase]);
      setErase(null);
      return;
    }
    if (!press) return;
    setPress(null);
    if (press.box) {
      ed.pickMany(notesInBox(press));
      return;
    }
    // A click: clear the selection, or add a note with none.
    if (ed.selected != null) ed.select(null);
    else ed.addNote(timeAt(press.clientX), pitchAtY(press.y0));
  };
  const onEmptyCancel = () => {
    setStroke(null);
    setPress(null);
    setErase(null);
  };

  // A grab near either end of a blob stretches that end; anywhere else moves
  // the note: sideways in time or up and down in pitch, whichever way the
  // drag starts.
  // A blob too narrow to hold both grips has them just outside its ends.
  const EDGE = 7;
  const edgesOutside = (w) => w < 24;
  const onNoteDown = (e, index) => {
    if (e.button === 2) {
      e.stopPropagation();
      startErase(e, index);
      return;
    }
    if (e.button !== 0) return;
    e.stopPropagation();
    setGhost(null);
    // Alt+click cuts the note where the line shows; Shift+click picks it
    // in or out of the selection.
    if (e.altKey) {
      const hover = cutPoint(e, index);
      if (hover) ed.cutAt(index, hover.tick);
      return;
    }
    if (e.shiftKey) {
      ed.togglePick(index);
      return;
    }
    if (ed.typing && ed.typing.index !== index) {
      skipBlur.current = false;
    }
    const grip = e.target.closest?.(".vnote-edge");
    // A note in a picked group moves the group; its ends stretch it alone.
    const inGroup = ed.pickedSet.has(index) && ed.picked.length > 1;
    const groupMove = inGroup && !grip;
    if (!groupMove) ed.select(index);
    const raw = notes[index];
    const mode = grip ? (grip.classList.contains("is-start") ? "start" : "end") : "move";
    setDrag({
      group: groupMove ? ed.picked : null,
      index,
      mode,
      // A word with no pitch moves only in time.
      axis: mode === "move" && raw[2] >= 0 ? null : "x",
      x0: e.clientX,
      y0: e.clientY,
      tick0: raw[0],
      len0: raw[1],
      pitch0: raw[2],
      // Where on the note it was grabbed, so it stays under the pointer.
      grab: e.clientY - viewRef.current.getBoundingClientRect().top + pitchTop - y(raw[2]),
      tick: raw[0],
      len: raw[1],
      pitch: raw[2],
      bounds: groupMove ? null : mode === "move" ? timingBounds(ed.doc, index) : stretchBounds(ed.doc, index),
      moved: false,
    });
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onNoteMove = (e) => {
    if (!drag) {
      const hover = e.altKey ? cutPoint(e, Number(e.currentTarget.dataset.index)) : null;
      setCutHover((was) => (was?.tick === hover?.tick && was?.index === hover?.index ? was : hover));
      return;
    }
    const dx = e.clientX - drag.x0;
    const dy = e.clientY - drag.y0;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    const axis = drag.axis || (Math.abs(dx) > Math.abs(dy) ? "x" : "y");
    let { tick0: tick, len0: len, pitch0: pitch } = drag;
    if (axis === "y") {
      // The note follows the pointer. One the model put out of range comes
      // into it at once, and the view goes with it, so it's never dragged
      // off screen; near the top or bottom the view scrolls on.
      const at = e.clientY - viewRef.current.getBoundingClientRect().top;
      const stray = drag.pitch0 < LO || drag.pitch0 > HI;
      let top = pitchTop;
      if (stray && drag.axis !== "y") top = clampTop(y(Math.max(LO, Math.min(HI, drag.pitch0))) - at);
      else if (at < rowH) top = clampTop(top - 6);
      else if (at > viewH - rowH) top = clampTop(top + 6);
      if (top !== pitchTop) setPitchTop(top);
      pitch = Math.max(LO, Math.min(HI, range.hi - Math.floor((at + top - (stray ? 0 : drag.grab)) / rowH)));
    } else {
      // On the rail's grid; Shift for 64ths.
      const grid = ed.gridStep(e.shiftKey);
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
    if (drag.group) {
      // A click on one note of the group picks it alone.
      if (!drag.moved) ed.select(drag.index);
      else if (drag.axis === "y") ed.moveNotes(drag.group, 0, drag.pitch - drag.pitch0);
      else if (drag.axis === "x") ed.moveNotes(drag.group, drag.tick - drag.tick0, 0);
      setDrag(null);
      return;
    }
    if (drag.moved) {
      if (drag.axis === "y" && drag.pitch !== drag.pitch0) ed.movePitch(drag.index, drag.pitch);
      else if (drag.axis === "x" && (drag.tick !== drag.tick0 || drag.len !== drag.len0)) {
        if (drag.mode === "move") ed.moveNote(drag.index, drag.tick, drag.len);
        else ed.stretch(drag.index, drag.tick, drag.len);
      }
    }
    setDrag(null);
  };
  const dragging = (index) => drag?.moved && (drag.group ? drag.group.includes(index) : drag.index === index);
  // A note's place on screen, where a drag has it.
  const spanOf = (index) => {
    if (dragging(index) && drag.axis === "x") {
      if (!drag.group) return { time: ed.seconds(drag.tick), end: ed.seconds(drag.tick + drag.len) };
      const [tick, len] = notes[index];
      const shift = drag.tick - drag.tick0;
      return { time: ed.seconds(Math.max(0, tick + shift)), end: ed.seconds(Math.max(0, tick + shift) + len) };
    }
    return leadNotes[index];
  };
  const pitchOf = (index) => {
    if (!dragging(index) || drag.axis !== "y" || notes[index][2] < 0) return notes[index]?.[2];
    return drag.group ? Math.max(LO, Math.min(HI, notes[index][2] + drag.pitch - drag.pitch0)) : drag.pitch;
  };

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

  strokeNotes.forEach((seg, k) => {
    if (!k) return;
    const prev = strokeNotes[k - 1];
    const x1 = x(ed.seconds(prev.tick + prev.length));
    const x2 = x(ed.seconds(seg.tick));
    const mid = (x1 + x2) / 2;
    links.push(<path key={`stroke-${k}`} d={`M${x1} ${y(prev.pitch)} C${mid} ${y(prev.pitch)} ${mid} ${y(seg.pitch)} ${x2} ${y(seg.pitch)}`} className="is-slide" />);
  });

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
      <div className="vroll-side">
        <div className="vroll-side-head" style={{ height: LINES_H + RULER_H }}>
          <span>{t("Lines")}</span>
        </div>
        <div className="vroll-side-body">
        <div
          className="vroll-vbar"
          ref={vbarRef}
          style={{ height: viewH }}
          onPointerDown={onVbarDown}
          onPointerMove={onVbarMove}
          onPointerUp={onVbarUp}
          onPointerCancel={onVbarUp}
          role="scrollbar"
          aria-orientation="vertical"
          aria-valuemin={0}
          aria-valuemax={Math.round(maxTop)}
          aria-valuenow={Math.round(pitchTop)}
          aria-label={t("Pitch")}
        >
          {scrollable && <div className={"vroll-vbar-thumb" + (vbarGrab ? " is-drag" : "")} style={{ height: thumbH, transform: `translateY(${thumbTop}px)` }} />}
        </div>
        <div
          className="vroll-keys"
          ref={keysRef}
          style={{ height: viewH }}
          title={t("Scroll or drag to go up and down")}
          onPointerDown={onKeysDown}
          onPointerMove={onKeysMove}
          onPointerUp={onKeysUp}
          onPointerCancel={onKeysUp}
        >
          <div style={{ transform: `translateY(${-pitchTop}px)` }} aria-hidden="true">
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
                  onClick={() => (pasteGhost ? ed.seek(ed.seconds(phrase.startTick)) : ed.select(phrase.first, { reveal: true }))}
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
            onPointerDown={onRulerDown}
            onPointerMove={onRulerMove}
            onPointerUp={onRulerUp}
            onPointerCancel={onRulerUp}
            onContextMenu={(e) => e.preventDefault()}
          >
            {markSpans.map((span) => (
              <div
                key={span.startTick}
                className="vroll-loop"
                style={{ left: xOfTick(span.startTick), width: Math.max(2, xOfTick(span.endTick) - xOfTick(span.startTick) - 2) }}
                aria-hidden="true"
              >
                {ed.loopOn && !markDrag && <b className="vroll-loop-bracket" />}
                <i className="vroll-loop-grip is-start" />
                <i className="vroll-loop-grip is-end" />
              </div>
            ))}
            {bars.map((bar) => {
              const left = x(bar.time);
              const inMark = markSpans.some((span) => left >= xOfTick(span.startTick) - 0.5 && left < xOfTick(span.endTick) - 0.5);
              return <span key={bar.number} className={inMark ? "is-marked" : ""} style={{ left }}>{bar.number}</span>;
            })}
          </div>
          <div className="vroll-view" ref={viewRef} style={{ height: viewH }}>
          <canvas ref={waveRef} className="vroll-wave" aria-hidden="true" />
          <div
            ref={pitchRef}
            className={"vroll-pitch" + (erase ? " is-erasing" : "") + (pasteGhost ? " is-pasting" : "")}
            style={{ height: pitchH, "--row": `${rowH}px`, transform: `translateY(${-pitchTop}px)` }}
            onPointerDownCapture={onPasteDown}
            onPointerMoveCapture={onPasteMove}
            onPointerUpCapture={onPasteUp}
            onPointerDown={onEmptyDown}
            onPointerMove={onEmptyMove}
            onPointerUp={onEmptyUp}
            onPointerCancel={onEmptyCancel}
            onPointerLeave={() => {
              pointerClientXRef.current = null;
              setCutHover(null);
              setGhost(null);
            }}
            onContextMenu={(e) => e.preventDefault()}
          >
            {Array.from({ length: span }, (_, k) => {
              const pitch = range.hi - k;
              if (!BLACK.has(pitch % 12) && pitch % 12 !== 0) return null;
              return <i key={pitch} className={pitch % 12 === 0 ? "vroll-c" : "vroll-black"} style={{ top: k * rowH, height: rowH }} />;
            })}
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
                    (ed.pickedSet.has(index) ? " is-sel" : "") +
                    (erase?.has(index) ? " is-erase" : "") +
                    (dragging(index) ? " is-drag" : "") +
                    (drag?.index === index && drag.mode !== "move" ? " is-sizing" : "")
                  }
                  style={{ left, top: y(pitch) - height / 2, width: w, height }}
                  title={`${lyric.slide ? t("Slide: type to give it its own word") : lyric.text || t("No word yet")}${pitch >= 0 ? ` · ${pitchName(pitch)}` : ""}`}
                  data-index={index}
                  onPointerDown={(e) => onNoteDown(e, index)}
                  onPointerMove={onNoteMove}
                  onPointerUp={onNoteUp}
                  onPointerLeave={() => setCutHover(null)}
                  // A slide typed on becomes its own syllable.
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    ed.startTyping(index);
                  }}
                >
                  {sung && !typing && <span>{lyric.text}{lyric.joins && !lyric.hyphen ? <em>-</em> : null}</span>}
                  <i className={"vnote-edge is-start" + gripsOut} style={{ width: EDGE }} aria-hidden="true" />
                  <i className={"vnote-edge is-end" + gripsOut} style={{ width: EDGE }} aria-hidden="true" />
                </div>
              );
            })}
            {strokeNotes.map((seg, k) => (
              <div
                key={k}
                className={"vnote vstroke" + (k ? " is-slide" : "")}
                style={{
                  left: x(ed.seconds(seg.tick)),
                  top: y(seg.pitch) - (k ? 5 : BLOB_H / 2),
                  width: Math.max(8, x(ed.seconds(seg.tick + seg.length)) - x(ed.seconds(seg.tick)) - 2),
                  height: k ? 10 : BLOB_H,
                }}
                aria-hidden="true"
              />
            ))}
            {pasteGhost && pasteAt != null && pasteGhost.items.map((copy, k) => {
              const left = x(ed.seconds(pasteAt + copy.tick));
              const lyric = readLyric(copy.lyric);
              const height = lyric.slide ? 10 : BLOB_H;
              return (
                <div
                  key={`paste-${k}`}
                  className={"vnote vpaste" + (lyric.slide ? " is-slide" : "") + (lyric.text || lyric.slide ? "" : " is-empty")}
                  style={{
                    left,
                    top: y(copy.pitch) - height / 2,
                    width: Math.max(8, x(ed.seconds(pasteAt + copy.tick + copy.length)) - left - 2),
                    height,
                  }}
                  aria-hidden="true"
                >
                  {!lyric.slide && lyric.text && <span>{lyric.text}</span>}
                </div>
              );
            })}
            {pasteGhost && pasteAt != null && (
              <i className="vroll-paste-at" style={{ left: x(ed.seconds(pasteAt)) }} aria-hidden="true" />
            )}
            {ghost && !stroke && !press && !pasteGhost && (
              <div
                className="vnote vghost is-empty"
                style={{
                  left: x(ed.seconds(ghost.tick)),
                  top: y(ghost.pitch) - BLOB_H / 2,
                  width: Math.max(8, x(ed.seconds(ghost.tick + (ed.doc?.resolution || 192) / 2)) - x(ed.seconds(ghost.tick)) - 2),
                  height: BLOB_H,
                }}
                aria-hidden="true"
              />
            )}
            {press?.box && (
              <i
                className="vroll-box"
                style={{
                  left: Math.min(press.x0, press.x1),
                  top: Math.min(press.y0, press.y1),
                  width: Math.abs(press.x1 - press.x0),
                  height: Math.abs(press.y1 - press.y0),
                  right: "auto",
                }}
                aria-hidden="true"
              />
            )}
            {cutHover && notes[cutHover.index] && (
              <i
                className="vroll-cut"
                style={{ left: x(ed.seconds(cutHover.tick)), top: y(notes[cutHover.index][2]) - BLOB_H / 2 - 4, height: BLOB_H + 8 }}
                aria-hidden="true"
              />
            )}
            {ed.typing && leadNotes[ed.typing.index] && (
              <TypeBox
                key={ed.typing.index}
                ed={ed}
                skipBlur={skipBlur}
                left={x(leadNotes[ed.typing.index].time)}
                width={x(leadNotes[ed.typing.index].end) - x(leadNotes[ed.typing.index].time) - 2}
                top={y(notes[ed.typing.index][2]) - BLOB_H / 2}
                viewTop={pitchTop}
              />
            )}
          </div>
          </div>
          <div className="vroll-playhead" ref={playheadRef} style={{ top: LINES_H, height: RULER_H + viewH }} aria-hidden="true" />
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

// The box a syllable is typed in. It floats above its note (below it when the
// roll is scrolled to the note's top edge) and grows with the word.
const TYPE_H = 32;
function TypeBox({ ed, skipBlur, left, width, top, viewTop }) {
  const ref = useRef(null);
  const text = ed.typing.text;
  // What the box opened with: Ctrl+Z on it undoes the editor's last step.
  const opened = useRef(text);
  const above = top - TYPE_H - 6;
  const boxTop = above < viewTop ? top + BLOB_H + 6 : above;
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
      style={{ left, top: boxTop, minWidth: Math.max(96, width), width: `${Math.max(6, text.length + 2)}ch` }}
      value={text}
      spellCheck={false}
      aria-label={t("Syllable")}
      onPointerDown={(e) => e.stopPropagation()}
      onChange={(e) => ed.setTyping({ ...ed.typing, text: e.target.value, fresh: false })}
      onKeyDown={(e) => {
        e.stopPropagation();
        // Untouched, Ctrl+Z is the editor's undo; after typing it is the box's own.
        const mod = e.ctrlKey || e.metaKey;
        const key = e.key.toLowerCase();
        if (mod && (key === "z" || key === "y") && text === opened.current) {
          e.preventDefault();
          skipBlur.current = true;
          ed.setTyping(null);
          if (key === "y" || e.shiftKey) ed.redo();
          else ed.undo();
          return;
        }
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
        const atStart = e.key === "Backspace" && input.selectionEnd === 0;
        if ([" ", "Tab", "Enter", "Escape", "ArrowLeft", "ArrowRight"].includes(e.key) || (e.key === "-" && text.trim()) || atStart) {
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
