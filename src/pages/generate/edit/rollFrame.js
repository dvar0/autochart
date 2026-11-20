import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { alpha, drawRoundRect } from "../../../highway/stemDraw.js";
import { regionsCover } from "./editRegions.js";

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

  const onScroll = useCallback(() => {
    scrollLeftRef.current = containerRef.current?.scrollLeft || 0;
    scheduleDraw();
    reportView();
  }, [scheduleDraw, reportView]);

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
export function paintBackdrop(ctx, c, viewW, L, rowH) {
  ctx.clearRect(0, 0, viewW, L.totalH);
  const bgGrad = ctx.createLinearGradient(0, 0, 0, L.editorH);
  bgGrad.addColorStop(0, c.dark ? "#252d40" : c.surface);
  bgGrad.addColorStop(1, c.surface2);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, viewW, L.editorH);
  for (let row = 0; row < 5; row += 1) {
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

// Snap subdivisions, beats and bars down through the rows.
export function paintGrid(ctx, c, toX, startTick, endTick, ppt, resolution, snapStep, bars, rulerH, editorH) {
  if (snapStep && snapStep < resolution) gridLines(ctx, toX, startTick, endTick, ppt, snapStep, c.dark ? "rgba(255,255,255,0.035)" : "rgba(74,69,133,0.035)", rulerH, editorH);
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
