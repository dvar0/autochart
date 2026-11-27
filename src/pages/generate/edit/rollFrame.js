import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { alpha, drawRoundRect } from "../../../highway/stemDraw.js";
import { barIndexAt, moveRegion, nearestBarLine, paintRegions, regionsCover, resizeRegion } from "./editRegions.js";

// The frame the guitar and drums rolls share: a canvas as wide as the view,
// laid over a scrolling strip, with a ruler (sections, bar numbers) on top,
// rows under it and a playhead. The hook is the viewport (zoom, scroll,
// redraw, wheel); the paint functions are the parts both rolls draw alike.
// Each roll keeps its own rows, notes, strips and pointer gestures.

export const SECTION_ROW_H = 24;
export const BAR_ROW_H = 22;
// Room for the horizontal scrollbar, so it never covers the last strip.
export const SCROLLBAR_H = 14;
export const EDGE_GRAB = 5;
export const BOX_SELECT_MIN_DRAG = 3;
const RULER_H = SECTION_ROW_H + BAR_ROW_H;

export const laneHeightFor = (viewportH) => (viewportH >= 1000 ? 40 : viewportH >= 820 ? 36 : 32);

const clampBeat = (px) => Math.max(12, Math.min(260, Math.round(px)));

// `unitFor(viewportH)` is the row height the screen allows, `layoutFor(unit)`
// the roll's geometry for it, `fit(width)` the zoom it opens at.
export function useRollFrame({ doc, unitFor, layoutFor, fit, apiRef, extraApi, onViewChange }) {
  const [pxPerBeat, setPxPerBeat] = useState(56);
  const [unit, setUnit] = useState(() => unitFor(window.innerHeight));
  const layout = useMemo(() => layoutFor(unit), [unit]); // eslint-disable-line react-hooks/exhaustive-deps
  const rootRef = useRef(null);
  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const scrollLeftRef = useRef(0);
  const rafRef = useRef(0);
  const drawRef = useRef(null);
  const docRef = useRef(doc);
  const pxPerBeatRef = useRef(pxPerBeat);
  const layoutRef = useRef(layout);
  const viewCallbackRef = useRef(onViewChange);
  docRef.current = doc;
  pxPerBeatRef.current = pxPerBeat;
  layoutRef.current = layout;
  viewCallbackRef.current = onViewChange;
  const pxPerTick = pxPerBeat / (doc?.resolution || 192);

  const scheduleDraw = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      drawRef.current();
    });
  }, []);

  const reportView = useCallback(() => {
    const container = containerRef.current;
    const activeDoc = docRef.current;
    if (!container || !activeDoc) return;
    const ppt = pxPerBeatRef.current / (activeDoc.resolution || 192);
    viewCallbackRef.current?.({ startTick: container.scrollLeft / ppt, endTick: (container.scrollLeft + container.clientWidth) / ppt });
  }, []);
  useEffect(() => {
    reportView();
  }, [pxPerBeat, layout, doc, reportView]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      setUnit(unitFor(window.innerHeight));
      scheduleDraw();
      reportView();
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [scheduleDraw, reportView, doc]); // eslint-disable-line react-hooks/exhaustive-deps

  // Open at a zoom that fits the roll's width.
  const fittedRef = useRef(false);
  useEffect(() => {
    const container = containerRef.current;
    if (fittedRef.current || !container?.clientWidth) return;
    fittedRef.current = true;
    setPxPerBeat(fit(container.clientWidth));
  });

  // A zoom keeps the moment 30% into the view where it was, where the rolls
  // put the playhead (so the fit above doesn't lose the one the roll opened
  // at), and a view at the song's start stays there; a wheel zoom then moves
  // its anchor to the pointer. The scroll is read while rendering, before a
  // narrower roll is laid out and the browser pulls the scroll in.
  const zoomedFromRef = useRef(pxPerBeat);
  const zoomScrollRef = useRef(0);
  if (zoomedFromRef.current !== pxPerBeat) zoomScrollRef.current = containerRef.current?.scrollLeft || 0;
  useLayoutEffect(() => {
    const from = zoomedFromRef.current;
    zoomedFromRef.current = pxPerBeat;
    const container = containerRef.current;
    if (!container || from === pxPerBeat) return;
    const before = zoomScrollRef.current;
    const offsetX = container.clientWidth * 0.3;
    container.scrollLeft = before > 0 ? Math.max(0, (before + offsetX) * (pxPerBeat / from) - offsetX) : 0;
  }, [pxPerBeat]);

  // Scrolling the roll only moves the view; the playhead stays where it is.
  const onScroll = useCallback(() => {
    scrollLeftRef.current = containerRef.current?.scrollLeft || 0;
    scheduleDraw();
    reportView();
  }, [scheduleDraw, reportView]);

  // Zeroed too: a cancelled frame left in the ref would block every later draw
  // (the effect runs twice on mount in development).
  useEffect(() => () => {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = 0;
  }, []);

  useImperativeHandle(apiRef, () => ({
    scrollToTick(tick, align = "center") {
      const container = containerRef.current;
      if (!container) return;
      const offset = align === "start" ? container.clientWidth * 0.12 : container.clientWidth / 2;
      container.scrollLeft = Math.max(0, tick * pxPerTick - offset);
    },
    zoom(factor) {
      setPxPerBeat((v) => clampBeat(v * factor));
    },
    ...extraApi?.(containerRef, pxPerTick),
  }), [pxPerTick]); // eslint-disable-line react-hooks/exhaustive-deps

  // A plain wheel scrolls the roll sideways (a sideways wheel or trackpad
  // swipe already does); Ctrl/Cmd + wheel zooms around the pointer.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    const onWheel = (e) => {
      if (!e.ctrlKey && !e.metaKey) {
        if (e.shiftKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
        e.preventDefault();
        container.scrollLeft += e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY;
        return;
      }
      e.preventDefault();
      const rect = container.getBoundingClientRect();
      const offsetX = e.clientX - rect.left;
      const res = docRef.current?.resolution || 192;
      const anchorTick = (container.scrollLeft + offsetX) / (pxPerBeatRef.current / res);
      const next = clampBeat(pxPerBeatRef.current * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
      // This zoom keeps its own anchor (the pointer), not the 30% one.
      zoomedFromRef.current = next;
      setPxPerBeat(next);
      requestAnimationFrame(() => {
        container.scrollLeft = Math.max(0, anchorTick * (next / res) - offsetX);
      });
    };
    container.addEventListener("wheel", onWheel, { passive: false });
    return () => container.removeEventListener("wheel", onWheel);
  }, [doc]);

  const toLocal = (e) => {
    const rect = canvasRef.current.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  return {
    pxPerBeat,
    pxPerTick,
    layout,
    rootRef,
    containerRef,
    canvasRef,
    scrollLeftRef,
    pxPerBeatRef,
    layoutRef,
    docRef,
    drawRef,
    scheduleDraw,
    reportView,
    onScroll,
    toLocal,
  };
}

// ---- the loop mark ----
// The Edit tabs' loop mark: spans of whole bars pressed and dragged along the
// ruler, handled like Inpaint's picks (right-drag removes bars, grips stretch
// a span, its body moves it). The rolls share these gestures; each editor
// keeps the list of spans, apart from Inpaint's regions.

export const LOOP_GRAB = 6;

export function sameSpan(a, b) {
  return Boolean(a && b && a.startTick === b.startTick && a.endTick === b.endTick);
}

// True when the drag is one of the mark's gestures.
export function isLoopMarkDrag(drag) {
  return Boolean(drag) && (drag.kind === "loopPaint" || drag.kind === "loopMove" || drag.kind === "loopResize");
}

// Index of the span holding a tick, or -1.
export function loopMarkIndexAt(marks, tick) {
  return marks.findIndex((mark) => tick >= mark.startTick && tick < mark.endTick);
}

// The grip under the pointer: which span and "start" or "end", if one is.
export function loopMarkEdgeAt(marks, x, xOfTick) {
  for (let index = 0; index < marks.length; index++) {
    if (Math.abs(x - xOfTick(marks[index].startTick)) <= LOOP_GRAB) return { index, edge: "start" };
    if (Math.abs(x - xOfTick(marks[index].endTick)) <= LOOP_GRAB) return { index, edge: "end" };
  }
  return null;
}

// What a press on the ruler at `tick` starts: a right press removes bars; a
// left one on a grip stretches that span, on a span moves it, and anywhere
// else marks new bars.
export function loopMarkDragFor(marks, tick, xOfTick, x, erase = false) {
  const paint = { kind: "loopPaint", erase, anchorTick: tick, curTick: tick, startX: x, moved: false };
  if (erase) return paint;
  const grip = loopMarkEdgeAt(marks, x, xOfTick);
  if (grip) {
    const mark = marks[grip.index];
    return { kind: "loopResize", ...grip, curTick: grip.edge === "start" ? mark.startTick : mark.endTick, anchorTick: tick, startX: x, moved: false };
  }
  const index = loopMarkIndexAt(marks, tick);
  if (index >= 0) return { kind: "loopMove", index, anchorTick: tick, curTick: tick, startX: x, moved: false };
  return paint;
}

// A move on a mark drag: the tick (and the bar grid) under the pointer.
export function loopMarkDragMove(drag, tick, bars, x) {
  if (drag.kind === "loopResize") {
    const at = nearestBarLine(bars, tick);
    drag.moved = drag.moved || at !== drag.curTick;
    drag.curTick = at;
    return;
  }
  drag.curTick = tick;
  drag.moved = drag.moved || Math.abs(x - drag.startX) >= BOX_SELECT_MIN_DRAG;
}

// The spans as a drag in progress would leave them, or null when the drag
// changes nothing (a plain left click, a right click where nothing is
// marked). A right click removes its bar.
export function loopMarkPreview(drag, bars, marks) {
  if (!isLoopMarkDrag(drag) || !(drag.moved || drag.erase)) return null;
  const next = drag.kind === "loopPaint"
    ? paintRegions(bars, marks, drag.anchorTick, drag.curTick, drag.erase)
    : drag.kind === "loopMove"
      ? moveRegion(bars, marks, drag.index, barIndexAt(bars, drag.curTick) - barIndexAt(bars, drag.anchorTick))
      : resizeRegion(bars, marks, drag.index, drag.edge, drag.curTick);
  const same = next.length === marks.length && next.every((span, index) => sameSpan(span, marks[index]));
  return same ? null : next;
}

// ---- painting ----
// What the CSS says (with fallbacks) for this frame. One object, refilled
// each time, since rolls draw one at a time.
const COLORS = {};
export function readRollColors(canvas) {
  const app = canvas.closest(".ac-app");
  const dark = app?.dataset.theme === "dark";
  const vars = getComputedStyle(app || document.documentElement);
  COLORS.dark = dark;
  COLORS.surface = vars.getPropertyValue("--surface").trim() || (dark ? "#313a52" : "#f7f7ff");
  COLORS.surface2 = vars.getPropertyValue("--surface-2").trim() || (dark ? "#3d4761" : "#e3e7f4");
  COLORS.border = vars.getPropertyValue("--border").trim() || (dark ? "#505a76" : "#a7b2d4");
  COLORS.borderSoft = vars.getPropertyValue("--border-soft").trim() || (dark ? "#404b66" : "#c7cfe7");
  COLORS.textDim = vars.getPropertyValue("--text-dim").trim() || (dark ? "#aeb6cc" : "#535a7c");
  COLORS.purple = vars.getPropertyValue("--purple").trim() || (dark ? "#92a3d3" : "#4a4585");
  COLORS.purpleBri = vars.getPropertyValue("--purple-bri").trim() || COLORS.purple;
  COLORS.orange = vars.getPropertyValue("--orange").trim() || "#ea76cb";
  return COLORS;
}

// Sizes the canvas to the view (sharp on dense screens) and returns its
// context, ready to draw in CSS pixels.
export function sizeRollCanvas(canvas, viewW, totalH, scrollLeft) {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.floor(viewW * dpr);
  canvas.height = Math.floor(totalH * dpr);
  canvas.style.width = `${viewW}px`;
  canvas.style.height = `${totalH}px`;
  canvas.style.left = `${scrollLeft}px`;
  const ctx = canvas.getContext("2d");
  if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

// The panel and its five rows (L: totalH, editorH, rulerH).
export function paintBackdrop(ctx, c, viewW, L, rowH, rows = 5) {
  ctx.clearRect(0, 0, viewW, L.totalH);
  const bgGrad = ctx.createLinearGradient(0, 0, 0, L.editorH);
  bgGrad.addColorStop(0, c.dark ? "#252d40" : c.surface);
  bgGrad.addColorStop(1, c.surface2);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, viewW, L.editorH);
  for (let row = 0; row < rows; row += 1) {
    const y = L.rulerH + row * rowH;
    ctx.fillStyle = row % 2 === 0
      ? (c.dark ? "rgba(255,255,255,0.018)" : "rgba(255,255,255,0.22)")
      : (c.dark ? "rgba(255,255,255,0.045)" : "rgba(74,69,133,0.035)");
    ctx.fillRect(0, y, viewW, rowH);
    ctx.strokeStyle = alpha(c.borderSoft, c.dark ? 0.6 : 0.75);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, y + rowH - 0.5);
    ctx.lineTo(viewW, y + rowH - 0.5);
    ctx.stroke();
  }
}

function gridLines(ctx, toX, startTick, endTick, ppt, step, color, rulerH, editorH) {
  if (!step || step * ppt < 4) return;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  const first = Math.floor(startTick / step) * step;
  ctx.beginPath();
  for (let tick = first; tick <= endTick; tick += step) {
    const x = Math.round(toX(tick)) + 0.5;
    ctx.moveTo(x, rulerH);
    ctx.lineTo(x, editorH);
  }
  ctx.stroke();
}

// The finest line spacing, in ticks, that is the grid's step or a whole
// multiple of it which divides the beat evenly, and still lands at least
// MIN_LINE_PX apart. 0 when even a beat is too close.
const MIN_LINE_PX = 5;
export function visibleGridStep(snapStep, resolution, ppt) {
  if (!snapStep || snapStep >= resolution) return 0;
  const per = resolution / snapStep;
  if (!Number.isInteger(per)) return snapStep * ppt >= MIN_LINE_PX ? snapStep : 0;
  for (let m = 1; m < per; m += 1) {
    if (per % m !== 0) continue;
    if (snapStep * m * ppt >= MIN_LINE_PX) return snapStep * m;
  }
  return 0;
}

export function paintGrid(ctx, c, toX, startTick, endTick, ppt, resolution, snapStep, bars, rulerH, editorH) {
  const lineStep = visibleGridStep(snapStep, resolution, ppt);
  if (lineStep) gridLines(ctx, toX, startTick, endTick, ppt, lineStep, c.dark ? "rgba(255,255,255,0.035)" : "rgba(74,69,133,0.035)", rulerH, editorH);
  gridLines(ctx, toX, startTick, endTick, ppt, resolution, c.dark ? "rgba(255,255,255,0.075)" : "rgba(74,69,133,0.065)", rulerH, editorH);
  ctx.strokeStyle = alpha(c.purple, c.dark ? 0.42 : 0.28);
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (const barTick of bars) {
    if (barTick < startTick - 1 || barTick > endTick + 1) continue;
    const x = Math.round(toX(barTick)) + 0.5;
    ctx.moveTo(x, rulerH);
    ctx.lineTo(x, editorH);
  }
  ctx.stroke();
}

// How wide each gem in a row is drawn: `full`, narrowed to the room to its
// nearest neighbor (less a 1.5 px gap, at least 5 px) so a fast run reads as
// separate notes. `ticks` is the row's note ticks, sorted; returns widths in
// the same order.
export function rowGemWidths(ticks, ppt, full) {
  const out = new Array(ticks.length);
  for (let i = 0; i < ticks.length; i += 1) {
    const before = i > 0 ? (ticks[i] - ticks[i - 1]) * ppt : Infinity;
    const after = i < ticks.length - 1 ? (ticks[i + 1] - ticks[i]) * ppt : Infinity;
    const room = Math.min(before, after);
    out[i] = room >= full + 1.5 ? full : Math.max(Math.min(5, full), Math.min(full, room - 1.5));
  }
  return out;
}

// The dashed box a drag over empty space draws.
export function paintBoxSelect(ctx, c, drag, rulerH, spY) {
  const x = Math.min(drag.startX, drag.curX);
  const y = Math.max(rulerH, Math.min(drag.startY, drag.curY));
  const w = Math.abs(drag.curX - drag.startX);
  const h = Math.max(0, Math.min(spY, Math.max(drag.startY, drag.curY)) - y);
  if (w > 0 && h > 0) {
    ctx.fillStyle = alpha(c.purple, c.dark ? 0.16 : 0.12);
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = alpha(c.purple, c.dark ? 0.92 : 0.72);
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.round(w), Math.round(h));
    ctx.setLineDash([]);
  }
}

// A strip's note on where its contents come from ("Uses Expert's solos"),
// at the left of what's in view, on a chip so it reads over the blocks.
export function paintStripNote(ctx, c, text, y, h) {
  ctx.font = "600 11px Inter, system-ui, sans-serif";
  ctx.textBaseline = "middle";
  ctx.fillStyle = alpha(c.surface, 0.9);
  drawRoundRect(ctx, 6, y + 3, Math.ceil(ctx.measureText(text).width) + 12, h - 6, 5);
  ctx.fillStyle = c.textDim;
  ctx.fillText(text, 12, y + h / 2 + 0.5);
  ctx.textBaseline = "alphabetic";
}

// The ruler's panel and its two hairlines.
export function paintRulerBase(ctx, c, viewW) {
  ctx.fillStyle = c.dark ? "rgba(35,42,59,0.97)" : "rgba(247,247,255,0.97)";
  ctx.fillRect(0, 0, viewW, RULER_H);
  ctx.strokeStyle = alpha(c.border, 0.55);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, RULER_H - 0.5);
  ctx.lineTo(viewW, RULER_H - 0.5);
  ctx.moveTo(0, SECTION_ROW_H + BAR_ROW_H - 0.5);
  ctx.lineTo(viewW, SECTION_ROW_H + BAR_ROW_H - 0.5);
  ctx.stroke();
}

// The song's sections along the top row; the ones inside `picked` (areas)
// light up.
export function paintSections(ctx, c, sections, toX, viewW, picked) {
  ctx.font = "700 11px Inter, system-ui, sans-serif";
  for (const section of sections) {
    const x1 = toX(section.startTick);
    const x2 = toX(section.endTick);
    if (x2 < 0 || x1 > viewW) continue;
    const selected = picked ? regionsCover(picked, section) : false;
    const left = Math.max(x1 + 2, 0);
    const width = Math.max(0, x2 - 2 - left);
    ctx.fillStyle = alpha(section.color, selected ? 0.95 : c.dark ? 0.32 : 0.26);
    drawRoundRect(ctx, left, 3, width, SECTION_ROW_H - 5, 7);
    if (width > 30) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(left, 0, width - 6, SECTION_ROW_H);
      ctx.clip();
      ctx.fillStyle = selected ? "#fff" : c.dark ? "#e8ecfa" : "#2b2f4d";
      ctx.fillText(section.name, left + 8, 16);
      ctx.restore();
    }
  }
}

// Bar numbers are thinned out when bars get narrow. Sets their font, so what
// the roll paints in the bar row besides numbers goes after this.
export function startBarNumbers(ctx, bars, resolution, ppt) {
  const barW = (bars[1] - bars[0] || resolution * 4) * ppt;
  ctx.font = "600 10px 'JetBrains Mono', ui-monospace, monospace";
  return barW >= 34 ? 1 : barW >= 16 ? 2 : barW >= 8 ? 4 : 8;
}

export function paintBarNumbers(ctx, c, bars, toX, viewW, every, colorOf) {
  if (!colorOf) ctx.fillStyle = c.textDim;
  bars.forEach((barTick, index) => {
    if (index % every) return;
    const x = toX(barTick);
    if (x < -40 || x > viewW + 4) return;
    if (colorOf) ctx.fillStyle = colorOf(barTick);
    ctx.fillText(String(index + 1), x + 4, SECTION_ROW_H + 15);
  });
}

// A loop's bracket along the bottom of the bar row.
export function paintLoopBracket(ctx, loop, toX, viewW, fill) {
  const x1 = toX(loop.startTick);
  const x2 = toX(loop.endTick);
  if (x2 < 0 || x1 > viewW) return;
  ctx.fillStyle = fill;
  ctx.fillRect(x1, SECTION_ROW_H + BAR_ROW_H - 3, x2 - x1, 3);
  ctx.fillRect(x1, SECTION_ROW_H + 4, 2, BAR_ROW_H - 4);
  ctx.fillRect(x2 - 2, SECTION_ROW_H + 4, 2, BAR_ROW_H - 4);
}

// A picked span of bars as a filled block in the bar row: Inpaint's picks and
// the Edit tabs' loop mark.
export function paintPickBlock(ctx, span, toX, fill) {
  ctx.fillStyle = fill;
  drawRoundRect(ctx, toX(span.startTick) + 1, SECTION_ROW_H + 2, Math.max(2, toX(span.endTick) - toX(span.startTick) - 2), BAR_ROW_H - 4, 6);
}

// Grips on a picked span's ends, where nothing covers them: drag one to
// stretch the span, drag the span itself to move it.
export function paintPickGrips(ctx, span, toX, viewW, color) {
  for (const edgeTick of [span.startTick, span.endTick]) {
    const ex = toX(edgeTick);
    if (ex < -10 || ex > viewW + 10) continue;
    ctx.fillStyle = "#fff";
    drawRoundRect(ctx, ex - 4, SECTION_ROW_H + 1, 8, BAR_ROW_H - 2, 4);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fillRect(ex - 1, SECTION_ROW_H + 6, 2, BAR_ROW_H - 12);
  }
}

// Bar number color over the loop mark's blocks: white on them, dim off them.
export function markNumberColor(c, marks) {
  return (barTick) => (loopMarkIndexAt(marks, barTick) >= 0 ? "#fff" : c.textDim);
}

export function paintPlayhead(ctx, c, px, viewW, editorH) {
  if (px < 0 || px > viewW) return;
  ctx.strokeStyle = c.orange;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(px, SECTION_ROW_H);
  ctx.lineTo(px, editorH);
  ctx.stroke();
  ctx.fillStyle = c.orange;
  ctx.beginPath();
  ctx.moveTo(px - 6, SECTION_ROW_H);
  ctx.lineTo(px + 6, SECTION_ROW_H);
  ctx.lineTo(px, SECTION_ROW_H + 8);
  ctx.fill();
}
