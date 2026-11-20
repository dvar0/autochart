import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import useAppTheme from "../../../hooks/useAppTheme.js";
import { DRUM_COLORS, KICK_COLOR } from "../../../data/notePalette.js";
import { DIFF } from "../../../data/difficultyMetadata.js";
import { t } from "../../../i18n/index.js";
import { stemStyleFor, useStemStyles } from "../../../highway/stemStyle.js";
import { snapTicks } from "../edit/chartEditor.js";
import { alpha, drawRoundRect, drawStemWave, laneHeightFor } from "../edit/PianoRollEditor.jsx";
import { useStageStems } from "../StageStems.jsx";
import { DRUM_ROWS, canCymbal, laneOfRow, rowOfLane } from "./useDrumEditor.js";

// The drums Edit tab's roll, a sibling of the guitar piano roll: the same
// ruler (sections, bars), grid, playhead and scrolling, with a row for each
// pad and the kick, and strips under the rows for star power, drum fills and
// solos. Red's row is on top, green's at the bottom. A tom is a bar and a
// cymbal a disc, in the pad's color, as on the highway; the kick a slim bar
// down through every row behind the pads, as guitar's open note and the
// highway's kick bar (two side by side for a 2x kick). The kick row is where
// a kick is added and box-selected. Close hits shrink to stay apart.
//
// Click empty space to add a hit (a ghost shows what you'll get; Alt gives
// the other kind), drag empty space to select, drag a hit to move it in time
// and across pads, double-click to flip tom/cymbal (or the kick's weight),
// right-click or right-drag to delete. The strips take blocks the same way
// guitar's do: drag to make one, drag it to move it, drag its ends to
// stretch it, right-click to take it away.

const SECTION_ROW_H = 24;
const BAR_ROW_H = 22;
const STRIP_H = 20;
const SCROLLBAR_H = 14;
const EDGE_GRAB = 5;
const BOX_SELECT_MIN_DRAG = 3;
const MOVE_MIN_DRAG = 3;

const SP_COLOR = "#36c5f0";
const FILL_COLOR = "#ff5fa2";
const SOLO_COLOR = "#9a6bff";
const STRIPS = [
  { id: "sp", kind: "starPower", label: "SP", color: SP_COLOR },
  { id: "fill", kind: "fills", label: "FILL", color: FILL_COLOR },
  { id: "solo", kind: "solos", label: "SOLO", color: SOLO_COLOR },
];
export const STRIP_COLORS = Object.freeze({ starPower: SP_COLOR, fills: FILL_COLOR, solos: SOLO_COLOR });

const rowColor = (lane) => (lane === "kick" ? KICK_COLOR : DRUM_COLORS[lane]);

// ---- Note shapes ----
// As on the highway: a tom is a bar and a cymbal a disc with its groove and
// bell. Both have one finish, between flat and toy-like: the pad's color with
// a soft top-to-bottom shade, a thin light rim along the top edge and a dark
// one along the bottom (inside the shape), a hairline edge and a small soft
// shadow. A selected hit gets a white ring inside a purple one; hovering
// lightens it. Each takes a box (narrower when hits are close). Close hits on
// a pad are joined by a thin bar, so a fast run reads as one.
const INK = "#1b1740";
const TAU = Math.PI * 2;
const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const mixHex = (a, b, amount) => {
  const from = hexRgb(a);
  const to = hexRgb(b);
  return `#${from.map((v, i) => Math.round(v + (to[i] - v) * amount).toString(16).padStart(2, "0")).join("")}`;
};
const baseOf = (o) => (o.hover && !o.selected ? mixHex(o.color, "#ffffff", 0.25) : o.color);
const edgeOf = (o) => mixHex(o.color, INK, o.dark ? 0.55 : 0.42);
const shadeOf = (ctx, o, top, bottom, color = baseOf(o)) => {
  const g = ctx.createLinearGradient(0, top, 0, bottom);
  g.addColorStop(0, mixHex(color, "#ffffff", 0.2));
  g.addColorStop(0.55, color);
  g.addColorStop(1, mixHex(color, INK, 0.16));
  return g;
};

const EDGE = 1;
const RING_GAP = 1.5;
const RING = 2;

// The selected ring: the shape's outline stroked wide in purple, then white.
function selectRing(ctx, trace, o) {
  if (!o.selected) return;
  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  for (const [style, width] of [[o.purple, EDGE + RING_GAP + RING], ["#ffffff", EDGE + RING_GAP]]) {
    ctx.beginPath();
    trace(ctx);
    ctx.strokeStyle = style;
    ctx.lineWidth = width * 2;
    ctx.stroke();
  }
  ctx.restore();
}
// A filled shape with the finish.
function finished(ctx, trace, o) {
  selectRing(ctx, trace, o);
  const top = o.y - o.h / 2;
  const bottom = o.y + o.h / 2;
  ctx.save();
  ctx.shadowColor = o.dark ? "rgba(0,0,0,0.45)" : "rgba(27,23,64,0.22)";
  ctx.shadowBlur = 3;
  ctx.shadowOffsetY = 1.5;
  ctx.beginPath();
  trace(ctx);
  ctx.fillStyle = shadeOf(ctx, o, top, bottom);
  ctx.fill();
  ctx.restore();
  // The rims, inside the shape: its outline again, shifted down for the light
  // one (so only its top shows) and up for the dark one.
  if (o.h >= 8) {
    ctx.save();
    ctx.beginPath();
    trace(ctx);
    ctx.clip();
    for (const [dy, style] of [[1.4, "rgba(255,255,255,0.5)"], [-1.4, "rgba(0,0,0,0.16)"]]) {
      ctx.translate(0, dy);
      ctx.beginPath();
      trace(ctx);
      ctx.strokeStyle = style;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.translate(0, -dy);
    }
    ctx.restore();
  }
  ctx.beginPath();
  trace(ctx);
  ctx.strokeStyle = edgeOf(o);
  ctx.lineWidth = EDGE;
  ctx.stroke();
}

const box = (rowH, w, h, min) => ({ w: Math.round(rowH * w), h: Math.round(rowH * h), min });
const discPath = (x, y, rx, ry) => (c) => {
  c.moveTo(x + rx, y);
  c.ellipse(x, y, Math.max(0.5, rx), Math.max(0.5, ry), 0, 0, TAU);
};
// A cymbal seen from above: the disc, a faint groove ring and the bell.
function cymbalDisc(ctx, o) {
  const { x, y, w, h } = o;
  finished(ctx, discPath(x, y, w / 2, h / 2), o);
  if (w >= 11) {
    ctx.beginPath();
    ctx.ellipse(x, y, w * 0.3, h * 0.3, 0, 0, TAU);
    ctx.strokeStyle = mixHex(o.color, INK, 0.3);
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
  ctx.beginPath();
  ctx.arc(x, y, Math.max(1.5, Math.min(w, h) * 0.14), 0, TAU);
  ctx.fillStyle = mixHex(o.color, "#ffffff", 0.55);
  ctx.fill();
  ctx.strokeStyle = edgeOf(o);
  ctx.lineWidth = 0.8;
  ctx.stroke();
}

const PAD_SHAPES = {
  dims: (rowH) => ({ tom: box(rowH, 0.84, 0.44, 6), cymbal: box(rowH, 0.64, 0.64, 7) }),
  tom(ctx, o) {
    const { x, y, w, h } = o;
    finished(ctx, (c) => c.roundRect(x - w / 2, y - h / 2, w, h, Math.min(3.5, h * 0.32)), o);
  },
  cymbal: cymbalDisc,
};
const noteStyle = () => PAD_SHAPES;

// A hit painted at less than full strength (the ghost) is drawn whole on a
// scratch canvas and laid on at that strength, so its own layers don't show
// through one another.
let scratch = null;
function paintFaint(ctx, strength, x, y, w, h, paint) {
  const pad = 14;
  const cw = Math.ceil(w + pad * 2);
  const ch = Math.ceil(h + pad * 2);
  const dpr = window.devicePixelRatio || 1;
  scratch = scratch || document.createElement("canvas");
  scratch.width = Math.ceil(cw * dpr);
  scratch.height = Math.ceil(ch * dpr);
  const sctx = scratch.getContext("2d");
  sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  paint(sctx, cw / 2, ch / 2);
  ctx.globalAlpha = strength;
  ctx.drawImage(scratch, x - cw / 2, y - ch / 2, cw, ch);
  ctx.globalAlpha = 1;
}


// Rows stay compact: height adds no information, width does. One row shorter
// than guitar's lane, since drums add a strip under them; the notes keep the
// size they have in guitar's lane.
function layoutFor(rowH) {
  const rulerH = SECTION_ROW_H + BAR_ROW_H;
  const noteAreaH = rowH * 5;
  const spY = rulerH + noteAreaH;
  const editorH = spY + STRIP_H * STRIPS.length;
  const laneH = rowH + 4;
  const noteW = Math.round(laneH * 0.36);
  return {
    rowH,
    rulerH,
    noteAreaH,
    spY,
    editorH,
    totalH: editorH + SCROLLBAR_H,
    stripY: (index) => spY + index * STRIP_H,
    // Full size of the kick and the least it shrinks to (the pads' are the
    // note style's).
    kick: { w: Math.max(6, Math.round(noteW * 0.5)), h: noteAreaH - 8, min: 4 },
  };
}

const rowsForViewport = (viewportH) => Math.max(26, laneHeightFor(viewportH) - 4);

function regionAtY(L, y) {
  if (y < SECTION_ROW_H) return { type: "sections" };
  if (y < L.rulerH) return { type: "bars" };
  if (y < L.spY) return { type: "note", row: Math.max(0, Math.min(4, Math.floor((y - L.rulerH) / L.rowH))) };
  const index = Math.min(STRIPS.length - 1, Math.floor((y - L.spY) / STRIP_H));
  return { type: "strip", strip: STRIPS[index], index };
}

const rowCenterY = (L, row) => L.rulerH + row * L.rowH + L.rowH / 2;

export default function DrumRoll({ project, ed, highwayRef, active }) {
  const [pxPerBeat, setPxPerBeat] = useState(56);
  const [layout, setLayout] = useState(() => layoutFor(rowsForViewport(window.innerHeight)));
  const rootRef = useRef(null);
  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const scrollLeftRef = useRef(0);
  const dragRef = useRef(null);
  const hoverRef = useRef(null);
  const hoverHitRef = useRef(null);
  const pointerRef = useRef(null);
  const rafRef = useRef(0);
  const drawnTimeRef = useRef(-1);

  // Fresh-prop refs so the once-bound pointer handlers never read stale state.
  const edRef = useRef(ed);
  edRef.current = ed;
  const pxPerBeatRef = useRef(pxPerBeat);
  pxPerBeatRef.current = pxPerBeat;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const doc = ed.doc;
  const resolution = doc?.resolution || 192;
  const pxPerTick = pxPerBeat / resolution;
  const theme = useAppTheme();

  // The stem picked on the stage, drawn faintly behind the rows.
  const stems = useStageStems(project, {
    takeLead: Number(project.audioLeadInSeconds) || 0,
    chartOffset: Number(ed.take?.track?.song?.offset) || 0,
    audio: false,
  });
  const stemStyle = stemStyleFor(useStemStyles(), stems.stemGraph?.ids);
  const stemRef = useRef(null);
  stemRef.current = stems.stemGraph;
  const stemStyleRef = useRef(stemStyle);
  stemStyleRef.current = stemStyle;

  // Which slot holds a hit, for the ghost.
  const slots = useMemo(() => new Map(ed.hits.map((hit) => [`${hit.tick}:${hit.lane}`, hit])), [ed.hits]);
  const slotsRef = useRef(slots);
  slotsRef.current = slots;

  // Ticks from each hit to the nearest one beside it on its pad, so a hit is
  // drawn no wider than the room it has.
  // Also the next hit on each pad, for the bar that joins a fast run.
  const gapsRef = useRef(new Map());
  const nextRef = useRef(new Map());
  [gapsRef.current, nextRef.current] = useMemo(() => {
    const gaps = new Map();
    const next = new Map();
    const last = new Map();
    for (const hit of ed.hits) {
      const before = last.get(hit.lane);
      if (before) {
        const gap = hit.tick - before.tick;
        gaps.set(hit.id, gap);
        gaps.set(before.id, Math.min(gaps.get(before.id) ?? Infinity, gap));
        if (hit.lane !== "kick") next.set(before.id, hit);
      }
      last.set(hit.lane, hit);
    }
    return [gaps, next];
  }, [ed.hits]);

  const lastTick = useMemo(() => {
    if (!doc) return resolution * 16;
    return ed.songEndTick + resolution * 8;
  }, [doc, ed.songEndTick, resolution]);
  const contentWidth = Math.max(1200, lastTick * pxPerTick);

  const xToTick = useCallback((x) => Math.max(0, (scrollLeftRef.current + x) / (pxPerBeatRef.current / (edRef.current.doc?.resolution || 192))), []);
  const tickToX = useCallback((tick) => tick * (pxPerBeatRef.current / (edRef.current.doc?.resolution || 192)) - scrollLeftRef.current, []);

  // ---- geometry ----
  // How a hit sits in its row: its width and height, narrowed to the room it
  // has before the next hit on its pad so a fast run stays apart.
  const sizeOf = (hit, cymbal) => {
    const L = layoutRef.current;
    const kind = hit.lane === "kick" ? L.kick : noteStyle().dims(L.rowH)[cymbal ? "cymbal" : "tom"];
    const room = (gapsRef.current.get(hit.id) ?? Infinity) * (pxPerBeatRef.current / (edRef.current.doc?.resolution || 192));
    const w = Math.max(kind.min, Math.min(kind.w, room - 4));
    // A pad's hit gets shorter with its width (down to two thirds), so a close
    // run keeps its shape and doesn't turn into slivers.
    return { w, h: hit.lane === "kick" ? kind.h : kind.h * Math.max(0.66, Math.min(1, (w / kind.w) * 1.15)) };
  };
  const extents = (hit, cymbal) => {
    const { w, h } = sizeOf(hit, cymbal);
    return { hw: w / 2 + 1, hh: h / 2 + 2 };
  };

  // ---- drawing ----
  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    const e = edRef.current;
    const activeDoc = e.doc;
    if (!canvas || !container || !activeDoc) return;
    const L = layoutRef.current;
    const scrollLeft = scrollLeftRef.current;
    const ppt = pxPerBeatRef.current / activeDoc.resolution;
    const viewW = container.clientWidth || 1;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(viewW * dpr);
    canvas.height = Math.floor(L.totalH * dpr);
    canvas.style.width = `${viewW}px`;
    canvas.style.height = `${L.totalH}px`;
    canvas.style.left = `${scrollLeft}px`;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const app = canvas.closest(".ac-app");
    const dark = app?.dataset.theme === "dark";
    const vars = getComputedStyle(app || document.documentElement);
    const surface = vars.getPropertyValue("--surface").trim() || (dark ? "#313a52" : "#f7f7ff");
    const surface2 = vars.getPropertyValue("--surface-2").trim() || (dark ? "#3d4761" : "#e3e7f4");
    const border = vars.getPropertyValue("--border").trim() || (dark ? "#505a76" : "#a7b2d4");
    const borderSoft = vars.getPropertyValue("--border-soft").trim() || (dark ? "#404b66" : "#c7cfe7");
    const textDim = vars.getPropertyValue("--text-dim").trim() || (dark ? "#aeb6cc" : "#535a7c");
    const purple = vars.getPropertyValue("--purple").trim() || (dark ? "#92a3d3" : "#4a4585");
    const orange = vars.getPropertyValue("--orange").trim() || "#ea76cb";

    const toX = (tick) => tick * ppt - scrollLeft;
    const startTick = scrollLeft / ppt;
    const endTick = (scrollLeft + viewW) / ppt;
    const sel = e.selectedSet;
    const drag = dragRef.current;

    ctx.clearRect(0, 0, viewW, L.totalH);
    const bgGrad = ctx.createLinearGradient(0, 0, 0, L.editorH);
    bgGrad.addColorStop(0, dark ? "#252d40" : surface);
    bgGrad.addColorStop(1, surface2);
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, viewW, L.editorH);

    // Row backgrounds, as guitar's lanes.
    for (let row = 0; row < 5; row += 1) {
      const y = L.rulerH + row * L.rowH;
      ctx.fillStyle = row % 2 === 0
        ? (dark ? "rgba(255,255,255,0.018)" : "rgba(255,255,255,0.22)")
        : (dark ? "rgba(255,255,255,0.045)" : "rgba(74,69,133,0.035)");
      ctx.fillRect(0, y, viewW, L.rowH);
      ctx.strokeStyle = alpha(borderSoft, dark ? 0.6 : 0.75);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y + L.rowH - 0.5);
      ctx.lineTo(viewW, y + L.rowH - 0.5);
      ctx.stroke();
    }

    drawStemWave(ctx, stemRef.current, stemStyleRef.current, activeDoc.tempoMap, toX, startTick, endTick, L.rulerH, 5 * L.rowH, dark);

    // Grid lines (snap subdivisions, beats, bars).
    const snapStep = snapTicks(activeDoc.resolution, e.snap);
    const drawGridLines = (step, color) => {
      if (!step || step * ppt < 4) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      const first = Math.floor(startTick / step) * step;
      ctx.beginPath();
      for (let tick = first; tick <= endTick; tick += step) {
        const x = Math.round(toX(tick)) + 0.5;
        ctx.moveTo(x, L.rulerH);
        ctx.lineTo(x, L.editorH);
      }
      ctx.stroke();
    };
    if (snapStep && snapStep < activeDoc.resolution) drawGridLines(snapStep, dark ? "rgba(255,255,255,0.035)" : "rgba(74,69,133,0.035)");
    drawGridLines(activeDoc.resolution, dark ? "rgba(255,255,255,0.075)" : "rgba(74,69,133,0.065)");
    ctx.strokeStyle = alpha(purple, dark ? 0.42 : 0.28);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (const barTick of e.bars) {
      if (barTick < startTick - 1 || barTick > endTick + 1) continue;
      const x = Math.round(toX(barTick)) + 0.5;
      ctx.moveTo(x, L.rulerH);
      ctx.lineTo(x, L.editorH);
    }
    ctx.stroke();

    // Strips: star power, drum fills, solos. A block also washes the rows
    // above it, so what it covers reads at a glance.
    const erasing = drag?.kind === "erase" ? drag : null;
    const rangeDrag = drag?.kind === "rangeMove" || drag?.kind === "rangeResize" ? drag : null;
    const drawRange = (range, strip, index, tickA, tickB, lifted = false) => {
      const x = toX(tickA);
      const w = (tickB - tickA) * ppt;
      if (x > viewW || x + w < 0) return;
      const y = L.stripY(index);
      // A block washes the rows it covers; a fill, which runs long, only a little.
      const wash = strip.kind === "fills" ? (dark ? 0.06 : 0.05) : dark ? 0.12 : 0.09;
      ctx.fillStyle = alpha(strip.color, wash);
      ctx.fillRect(x, L.rulerH, w, L.noteAreaH);
      const grad = ctx.createLinearGradient(0, y, 0, y + STRIP_H);
      grad.addColorStop(0, alpha(strip.color, lifted ? 0.62 : 0.4));
      grad.addColorStop(1, alpha(strip.color, lifted ? 0.4 : 0.24));
      ctx.fillStyle = grad;
      drawRoundRect(ctx, x, y + 3, Math.max(1, w), STRIP_H - 6, 5);
      ctx.strokeStyle = strip.color;
      ctx.lineWidth = lifted ? 2 : 1;
      ctx.strokeRect(Math.round(x) + 0.5, y + 3.5, Math.round(Math.max(1, w)), STRIP_H - 7);
    };
    STRIPS.forEach((strip, index) => {
      for (const range of e.ranges) {
        if (range.kind !== strip.kind) continue;
        if (erasing?.rangeIds.has(range.id)) continue;
        if (rangeDrag?.range.id === range.id) continue;
        if (range.end < startTick || range.start > endTick) continue;
        drawRange(range, strip, index, range.start, range.end);
      }
    });
    if (rangeDrag) {
      const index = STRIPS.findIndex((strip) => strip.kind === rangeDrag.range.kind);
      drawRange(rangeDrag.range, STRIPS[index], index, rangeDrag.start, rangeDrag.end, true);
    }
    if (drag?.kind === "rangeNew") {
      const index = STRIPS.findIndex((strip) => strip.kind === drag.kind2);
      const a = Math.min(drag.startTick, drag.curTick);
      const b = Math.max(drag.startTick, drag.curTick);
      if (b > a) drawRange(null, STRIPS[index], index, a, b, true);
    }
    // Strip names are in the side column; the strips get a hairline between.
    ctx.strokeStyle = alpha(borderSoft, dark ? 0.6 : 0.75);
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < STRIPS.length; i += 1) {
      const y = L.stripY(i) + 0.5;
      ctx.moveTo(0, y);
      ctx.lineTo(viewW, y);
    }
    ctx.stroke();

    // ---- hits ----
    // A tom or cymbal is painted by the note style (above), in the pad's color.
    const style = noteStyle();
    const paintPad = (hit, x, cy, a, selected, hovered, size) => {
      const cymbal = hit.lane !== "kick" && hit.cymbal && canCymbal(hit.lane);
      const draw = cymbal ? style.cymbal : style.tom;
      const o = { w: size.w, h: size.h, color: rowColor(hit.lane), selected, hover: hovered, dark, purple };
      if (a < 1) paintFaint(ctx, a, x, cy, size.w, size.h, (c, px, py) => draw(c, { ...o, x: px, y: py }));
      else draw(ctx, { ...o, x, y: cy });
    };
    // The kick: a slim bar down through every row, drawn as guitar's open
    // note; a 2x kick is two bars side by side.
    const kickBar = (x, w, selected, a) => {
      ctx.globalAlpha = a;
      ctx.fillStyle = alpha(KICK_COLOR, 0.9);
      ctx.strokeStyle = selected ? "#fff" : "rgba(0,0,0,0.3)";
      ctx.lineWidth = selected ? 2.5 : 1;
      drawRoundRect(ctx, x - w / 2, L.rulerH + 4, w, L.noteAreaH - 8, w / 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    };
    const drawKick = (x, double, selected, a, size) => {
      if (!double) {
        kickBar(x, size.w, selected, a);
        return;
      }
      const w = Math.max(3, Math.round(size.w * 0.62));
      const gap = 2;
      kickBar(x - gap / 2 - w / 2, w, selected, a);
      kickBar(x + gap / 2 + w / 2, w, selected, a);
    };
    const drawHit = (hit, a = 1, selected = false, hovered = false) => {
      const x = toX(hit.tick);
      if (x < -60 || x > viewW + 60) return;
      const cy = rowCenterY(L, rowOfLane(hit.lane));
      const cymbal = hit.lane !== "kick" && hit.cymbal && canCymbal(hit.lane);
      const size = sizeOf(hit, cymbal);
      if (hit.lane === "kick") drawKick(x, hit.double, selected, a, size);
      else paintPad(hit, x, cy, a, selected, hovered, size);
    };

    // The move in progress, as the data layer would apply it.
    let shift = 0;
    let across = 0;
    if (drag?.kind === "move" && drag.moved) {
      ({ shift, across } = movePlan(drag, e.hits));
    }
    const movedIds = drag?.kind === "move" && drag.moved ? new Set(drag.ids) : null;

    // Kicks first: their bars run behind the pads.
    const first = lowerBound(e.hits, startTick - activeDoc.resolution * 2);
    const runBar = Math.max(3, Math.round(L.rowH * 0.16));
    for (const kicks of [true, false]) {
      // Between the kicks and the pads: the bar joining a pad's roll, two hits
      // closer than a 16th note.
      if (!kicks) {
        for (let i = first; i < e.hits.length; i += 1) {
          const hit = e.hits[i];
          if (hit.tick > endTick + activeDoc.resolution * 2) break;
          const next = nextRef.current.get(hit.id);
          if (!next || movedIds?.has(hit.id) || movedIds?.has(next.id) || erasing?.hitIds.has(hit.id) || erasing?.hitIds.has(next.id)) continue;
          const x1 = toX(hit.tick);
          const x2 = toX(next.tick);
          if (next.tick - hit.tick >= activeDoc.resolution / 4) continue;
          ctx.fillStyle = alpha(rowColor(hit.lane), dark ? 0.6 : 0.55);
          ctx.fillRect(x1, rowCenterY(L, rowOfLane(hit.lane)) - runBar / 2, x2 - x1, runBar);
        }
      }
      for (let i = first; i < e.hits.length; i += 1) {
        const hit = e.hits[i];
        if (hit.tick > endTick + activeDoc.resolution * 2) break;
        if ((hit.lane === "kick") !== kicks) continue;
        if (erasing?.hitIds.has(hit.id)) continue;
        if (movedIds?.has(hit.id)) continue;
        drawHit(hit, 1, sel.has(hit.id), hit.id === hoverHitRef.current && !drag);
      }
    }
    // Hits being moved can leave the visible window either way.
    if (movedIds) {
      const moving = e.hits.filter((hit) => movedIds.has(hit.id)).sort((a, b) => (a.lane === "kick" ? 0 : 1) - (b.lane === "kick" ? 0 : 1));
      for (const hit of moving) {
        const lane = hit.lane === "kick" ? "kick" : hit.lane + across;
        drawHit({ ...hit, tick: hit.tick + shift, lane, cymbal: hit.cymbal && lane !== "kick" && lane > 0 }, 1, true);
      }
    }

    // Ghost: what a click here would add.
    const hover = hoverRef.current;
    if (!drag && hover?.ghost) {
      const { tick, lane, cymbal, double } = hover.ghost;
      drawHit({ tick, lane, cymbal, double }, 0.38, false);
    }

    // Box select.
    if (drag?.kind === "boxSelect") {
      const x = Math.min(drag.startX, drag.curX);
      const y = Math.max(L.rulerH, Math.min(drag.startY, drag.curY));
      const w = Math.abs(drag.curX - drag.startX);
      const h = Math.max(0, Math.min(L.spY, Math.max(drag.startY, drag.curY)) - y);
      if (w > 0 && h > 0) {
        ctx.fillStyle = alpha(purple, dark ? 0.16 : 0.12);
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = alpha(purple, dark ? 0.92 : 0.72);
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.round(w), Math.round(h));
        ctx.setLineDash([]);
      }
    }

    // Ruler: section row on top, bar numbers below.
    ctx.fillStyle = dark ? "rgba(35,42,59,0.97)" : "rgba(247,247,255,0.97)";
    ctx.fillRect(0, 0, viewW, L.rulerH);
    ctx.strokeStyle = alpha(border, 0.55);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, L.rulerH - 0.5);
    ctx.lineTo(viewW, L.rulerH - 0.5);
    ctx.moveTo(0, SECTION_ROW_H + BAR_ROW_H - 0.5);
    ctx.lineTo(viewW, SECTION_ROW_H + BAR_ROW_H - 0.5);
    ctx.stroke();

    ctx.font = "700 11px Inter, system-ui, sans-serif";
    for (const section of e.sections) {
      const x1 = toX(section.startTick);
      const x2 = toX(section.endTick);
      if (x2 < 0 || x1 > viewW) continue;
      const left = Math.max(x1 + 2, 0);
      const width = Math.max(0, x2 - 2 - left);
      ctx.fillStyle = alpha(section.color, dark ? 0.32 : 0.26);
      drawRoundRect(ctx, left, 3, width, SECTION_ROW_H - 5, 7);
      if (width > 30) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(left, 0, width - 6, SECTION_ROW_H);
        ctx.clip();
        ctx.fillStyle = dark ? "#e8ecfa" : "#2b2f4d";
        ctx.fillText(section.name, left + 8, 16);
        ctx.restore();
      }
    }

    // Bar numbers; thin out when bars get narrow.
    const barW = (e.bars[1] - e.bars[0] || activeDoc.resolution * 4) * ppt;
    const every = barW >= 34 ? 1 : barW >= 16 ? 2 : barW >= 8 ? 4 : 8;
    ctx.font = "600 10px 'JetBrains Mono', ui-monospace, monospace";
    ctx.fillStyle = textDim;
    e.bars.forEach((barTick, index) => {
      if (index % every) return;
      const x = toX(barTick);
      if (x < -40 || x > viewW + 4) return;
      ctx.fillText(String(index + 1), x + 4, SECTION_ROW_H + 15);
    });

    // The loop's bracket along the bottom of the bar row.
    if (e.loop) {
      const x1 = toX(e.loop.startTick);
      const x2 = toX(e.loop.endTick);
      if (x2 >= 0 && x1 <= viewW) {
        ctx.fillStyle = orange;
        ctx.fillRect(x1, SECTION_ROW_H + BAR_ROW_H - 3, x2 - x1, 3);
        ctx.fillRect(x1, SECTION_ROW_H + 4, 2, BAR_ROW_H - 4);
        ctx.fillRect(x2 - 2, SECTION_ROW_H + 4, 2, BAR_ROW_H - 4);
      }
    }

    // Playhead.
    const time = highwayRef.current?.getTime?.() ?? 0;
    drawnTimeRef.current = time;
    const px = toX(activeDoc.tempoMap.secondsToTick(time));
    if (px >= 0 && px <= viewW) {
      ctx.strokeStyle = orange;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, SECTION_ROW_H);
      ctx.lineTo(px, L.editorH);
      ctx.stroke();
      ctx.fillStyle = orange;
      ctx.beginPath();
      ctx.moveTo(px - 6, SECTION_ROW_H);
      ctx.lineTo(px + 6, SECTION_ROW_H);
      ctx.lineTo(px, SECTION_ROW_H + 8);
      ctx.fill();
    }
  }, [highwayRef]);

  const scheduleDraw = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      draw();
    });
  }, [draw]);

  const reportView = useCallback(() => {
    const container = containerRef.current;
    const activeDoc = edRef.current.doc;
    if (!container || !activeDoc) return;
    const ppt = pxPerBeatRef.current / activeDoc.resolution;
    edRef.current.setView({ startTick: container.scrollLeft / ppt, endTick: (container.scrollLeft + container.clientWidth) / ppt });
  }, []);

  // Redraw on any state that affects the picture.
  useEffect(() => {
    scheduleDraw();
  }, [stems.stemGraph, stemStyle, doc, ed.hits, ed.ranges, ed.selected, ed.snap, ed.loop, ed.bars, ed.sections, pxPerBeat, layout, theme, scheduleDraw]);
  useEffect(() => {
    reportView();
  }, [pxPerBeat, layout, doc, reportView]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      const rowH = rowsForViewport(window.innerHeight);
      setLayout((prev) => (prev.rowH === rowH ? prev : layoutFor(rowH)));
      scheduleDraw();
      reportView();
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [scheduleDraw, reportView, doc]);

  // Open at about four bars of 4/4 across: closer than guitar's roll, so a
  // 16th-note groove has room between its hits.
  const fittedRef = useRef(false);
  useEffect(() => {
    const container = containerRef.current;
    if (fittedRef.current || !container?.clientWidth) return;
    fittedRef.current = true;
    setPxPerBeat(Math.max(48, Math.min(140, Math.round(container.clientWidth / 16))));
  });

  // The playhead follows the stage every frame, and the roll follows the
  // playhead while it plays.
  useEffect(() => {
    if (!active || !doc) return undefined;
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const h = highwayRef.current;
      const time = h?.getTime?.() ?? 0;
      if (time === drawnTimeRef.current) return;
      const container = containerRef.current;
      if (container && h?.isPlaying?.() && !dragRef.current) {
        const ppt = pxPerBeatRef.current / doc.resolution;
        const px = doc.tempoMap.secondsToTick(time) * ppt - container.scrollLeft;
        const viewW = container.clientWidth;
        if (px < viewW * 0.15 || px > viewW * 0.75) container.scrollLeft = Math.max(0, doc.tempoMap.secondsToTick(time) * ppt - viewW * 0.3);
      }
      draw();
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [active, doc, highwayRef, draw]);

  const onScroll = useCallback(() => {
    scrollLeftRef.current = containerRef.current?.scrollLeft || 0;
    scheduleDraw();
    reportView();
  }, [scheduleDraw, reportView]);

  useImperativeHandle(ed.rollApiRef, () => ({
    scrollToTick(tick, align = "center") {
      const container = containerRef.current;
      if (!container) return;
      const offset = align === "start" ? container.clientWidth * 0.12 : container.clientWidth / 2;
      container.scrollLeft = Math.max(0, tick * pxPerTick - offset);
    },
    // A hit picked on the stage comes into view on the roll.
    reveal(tick) {
      const container = containerRef.current;
      if (!container) return;
      const px = tick * pxPerTick;
      if (px < container.scrollLeft + 30 || px > container.scrollLeft + container.clientWidth - 30) {
        container.scrollTo({ left: Math.max(0, px - container.clientWidth * 0.3), behavior: "smooth" });
      }
    },
    zoom(factor) {
      setPxPerBeat((v) => Math.max(12, Math.min(260, Math.round(v * factor))));
    },
  }), [pxPerTick]);

  // A plain wheel scrolls the roll sideways; Ctrl/Cmd + wheel zooms around
  // the pointer.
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
      const res = edRef.current.doc?.resolution || 192;
      const anchorTick = (container.scrollLeft + offsetX) / (pxPerBeatRef.current / res);
      const next = Math.max(12, Math.min(260, Math.round(pxPerBeatRef.current * (e.deltaY < 0 ? 1.15 : 1 / 1.15))));
      setPxPerBeat(next);
      requestAnimationFrame(() => {
        container.scrollLeft = Math.max(0, anchorTick * (next / res) - offsetX);
      });
    };
    container.addEventListener("wheel", onWheel, { passive: false });
    return () => container.removeEventListener("wheel", onWheel);
  }, [doc]);

  // ---- pointer interactions ----
  const toLocal = (e) => {
    const rect = canvasRef.current.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const hitAtPoint = (x, y) => {
    const e = edRef.current;
    const region = regionAtY(layoutRef.current, y);
    if (region.type !== "note") return null;
    const centerY = rowCenterY(layoutRef.current, region.row);
    const ppt = pxPerBeatRef.current / (e.doc?.resolution || 192);
    const around = (x + scrollLeftRef.current) / ppt;
    // The row's own hit first; else a kick, whose bar runs through every row.
    const nearest = (lane) => {
      let best = null;
      let bestDx = Infinity;
      for (let i = lowerBound(e.hits, around - (resolution)); i < e.hits.length; i += 1) {
        const hit = e.hits[i];
        if (hit.tick > around + resolution) break;
        if (hit.lane !== lane) continue;
        const { hw, hh } = extents(hit, hit.cymbal);
        const dx = Math.abs(x - tickToX(hit.tick));
        if (dx > hw + 2) continue;
        if (lane !== "kick" && Math.abs(y - centerY) > Math.max(hh, layoutRef.current.rowH / 2 - 3)) continue;
        if (dx < bestDx) {
          bestDx = dx;
          best = hit;
        }
      }
      return best;
    };
    const lane = laneOfRow(region.row);
    return nearest(lane) || (lane === "kick" ? null : nearest("kick"));
  };

  const rangeAt = (x, y) => {
    const e = edRef.current;
    const region = regionAtY(layoutRef.current, y);
    if (region.type !== "strip") return null;
    for (const range of e.ranges) {
      if (range.kind !== region.strip.kind) continue;
      const x1 = tickToX(range.start);
      const x2 = tickToX(range.end);
      if (x < x1 - EDGE_GRAB || x > x2 + EDGE_GRAB) continue;
      if (Math.abs(x - x1) <= EDGE_GRAB) return { range, part: "start" };
      if (Math.abs(x - x2) <= EDGE_GRAB) return { range, part: "end" };
      return { range, part: "body" };
    }
    return null;
  };

  const hitsInBox = (drag) => {
    const e = edRef.current;
    const L = layoutRef.current;
    const left = Math.min(drag.startX, drag.curX);
    const right = Math.max(drag.startX, drag.curX);
    const top = Math.max(L.rulerH, Math.min(drag.startY, drag.curY));
    const bottom = Math.min(L.spY, Math.max(drag.startY, drag.curY));
    if (right - left < BOX_SELECT_MIN_DRAG || bottom - top < BOX_SELECT_MIN_DRAG) return [];
    const ids = [];
    for (const hit of e.hits) {
      const x = tickToX(hit.tick);
      const { hw, hh } = extents(hit, hit.cymbal);
      if (x + hw < left || x - hw > right) continue;
      const cy = rowCenterY(L, rowOfLane(hit.lane));
      // A kick's bar runs through every row; the box takes it by the kick row.
      const reach = hit.lane === "kick" ? L.rowH / 2 - 3 : hh;
      if (cy + reach >= top && cy - reach <= bottom) ids.push(hit.id);
    }
    return ids;
  };

  const markErase = (drag, x, y) => {
    const hit = hitAtPoint(x, y);
    if (hit && !drag.hitIds.has(hit.id)) {
      drag.hitIds.add(hit.id);
      return true;
    }
    const found = rangeAt(x, y);
    if (found && !drag.rangeIds.has(found.range.id)) {
      drag.rangeIds.add(found.range.id);
      drag.ranges.push(found.range);
      return true;
    }
    return false;
  };
  const eraseAlong = (drag, x, y) => {
    const fromX = drag.lastX ?? x;
    const fromY = drag.lastY ?? y;
    const steps = Math.max(1, Math.ceil(Math.hypot(x - fromX, y - fromY) / 6));
    let changed = false;
    for (let i = 0; i <= steps; i += 1) {
      const f = i / steps;
      changed = markErase(drag, fromX + (x - fromX) * f, fromY + (y - fromY) * f) || changed;
    }
    drag.lastX = x;
    drag.lastY = y;
    if (changed) scheduleDraw();
  };

  const setCursor = (cursor) => {
    if (canvasRef.current) canvasRef.current.style.cursor = cursor;
  };

  // Hover feedback: a ghost where a click would add a hit (only when nothing
  // is picked, since that click puts the pick down instead) and a cursor that
  // says what a drag would do.
  const updateHover = (x, y, alt) => {
    const e = edRef.current;
    if (!canvasRef.current || !e.doc) return;
    const region = regionAtY(layoutRef.current, y);
    let next = null;
    let hovered = null;
    let cursor = "default";
    if (region.type === "bars" || region.type === "sections") cursor = "pointer";
    else if (!e.editable) cursor = "default";
    else if (region.type === "note") {
      const hit = hitAtPoint(x, y);
      if (hit) {
        cursor = "grab";
        // A kick's bar keeps its own look; the pads lift under the pointer.
        if (hit.lane !== "kick") hovered = hit.id;
      } else if (!e.selected.length) {
        const tick = e.snapTick(xToTick(x));
        const lane = laneOfRow(region.row);
        const kind = e.kindAt(lane, tick, alt);
        const there = slotsRef.current.get(`${tick}:${lane}`);
        if (!there || there.cymbal !== kind.cymbal || there.double !== kind.double) next = { ghost: { tick, lane, ...kind } };
        cursor = "pointer";
      }
    } else if (region.type === "strip") {
      const found = rangeAt(x, y);
      cursor = found ? (found.part === "body" ? "grab" : "ew-resize") : "copy";
    }
    setCursor(cursor);
    const prev = hoverRef.current;
    const same = prev?.ghost && next?.ghost
      ? prev.ghost.tick === next.ghost.tick && prev.ghost.lane === next.ghost.lane && prev.ghost.cymbal === next.ghost.cymbal && prev.ghost.double === next.ghost.double
      : !prev && !next;
    if (!same) {
      hoverRef.current = next;
      scheduleDraw();
    }
    if (hoverHitRef.current !== hovered) {
      hoverHitRef.current = hovered;
      scheduleDraw();
    }
  };

  // Alt flips the ghost to the other kind without the pointer moving.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== "Alt" || !pointerRef.current) return;
      updateHover(pointerRef.current.x, pointerRef.current.y, e.type === "keydown");
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // A change under a still pointer (a hit added, the selection cleared) moves
  // the ghost on.
  useEffect(() => {
    hoverRef.current = null;
    if (pointerRef.current && !dragRef.current) updateHover(pointerRef.current.x, pointerRef.current.y, pointerRef.current.alt);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ed.hits, ed.selected, ed.editable, ed.snap]);

  const onPointerLeave = () => {
    pointerRef.current = null;
    if (!hoverRef.current && hoverHitRef.current == null) return;
    hoverRef.current = null;
    hoverHitRef.current = null;
    scheduleDraw();
  };

  const onPointerDown = (e) => {
    const ed = edRef.current;
    if (!ed.doc || (e.button !== 0 && e.button !== 2)) return;
    canvasRef.current.setPointerCapture(e.pointerId);
    hoverRef.current = null;
    hoverHitRef.current = null;
    const { x, y } = toLocal(e);
    const region = regionAtY(layoutRef.current, y);
    const tick = xToTick(x);
    const erasing = e.button === 2;

    if (region.type === "sections") {
      if (!erasing) {
        const section = ed.sections.find((s) => tick >= s.startTick && tick < s.endTick);
        if (section) ed.focusTick(section.startTick);
        else ed.seekTick(tick);
      }
      dragRef.current = { kind: "noop" };
      return;
    }
    if (region.type === "bars") {
      dragRef.current = erasing ? { kind: "noop" } : { kind: "seek", tick };
      return;
    }
    // Inpaint doesn't touch notes: the roll only shows them there.
    if (!ed.editable) {
      dragRef.current = { kind: erasing ? "noop" : "seek", tick };
      return;
    }

    if (erasing) {
      const drag = { kind: "erase", hitIds: new Set(), rangeIds: new Set(), ranges: [], lastX: x, lastY: y };
      markErase(drag, x, y);
      dragRef.current = drag;
      scheduleDraw();
      return;
    }

    if (region.type === "strip") {
      const found = rangeAt(x, y);
      if (found) {
        const { range } = found;
        dragRef.current = found.part === "body"
          ? { kind: "rangeMove", range, grab: tick, start: range.start, end: range.end, moved: false }
          : { kind: "rangeResize", range, edge: found.part, start: range.start, end: range.end, moved: false };
        setCursor(found.part === "body" ? "grabbing" : "ew-resize");
        scheduleDraw();
        return;
      }
      const snapped = ed.snapTick(tick);
      dragRef.current = { kind: "rangeNew", kind2: region.strip.kind, startTick: snapped, curTick: snapped };
      return;
    }

    const hit = hitAtPoint(x, y);
    if (hit) {
      const already = ed.selectedSet.has(hit.id);
      if (e.shiftKey) {
        ed.select([hit.id], true);
        dragRef.current = { kind: "noop" };
        return;
      }
      if (!already) ed.select([hit.id]);
      const ids = already ? ed.selected : [hit.id];
      dragRef.current = {
        kind: "move",
        ids,
        grabId: hit.id,
        startTick: tick,
        startRow: region.row,
        startX: x,
        startY: y,
        deltaTick: 0,
        deltaRow: 0,
        moved: false,
        wasSelected: already,
      };
      setCursor("grabbing");
      return;
    }
    // Empty space: a box select once dragged, otherwise a click (add a hit, or
    // put the picked hits down).
    dragRef.current = {
      kind: "emptyPress",
      startX: x,
      startY: y,
      curX: x,
      curY: y,
      additive: e.shiftKey,
      alt: e.altKey,
      tick: ed.snapTick(tick),
      lane: laneOfRow(region.row),
    };
    scheduleDraw();
  };

  const onPointerMove = (e) => {
    const drag = dragRef.current;
    const { x, y } = toLocal(e);
    pointerRef.current = { x, y, alt: e.altKey };
    if (!drag) {
      updateHover(x, y, e.altKey);
      return;
    }
    const ed = edRef.current;
    const tick = xToTick(x);
    if (drag.kind === "emptyPress") {
      if (Math.hypot(x - drag.startX, y - drag.startY) < BOX_SELECT_MIN_DRAG) return;
      drag.kind = "boxSelect";
    }
    if (drag.kind === "boxSelect") {
      drag.curX = x;
      drag.curY = y;
      scheduleDraw();
    } else if (drag.kind === "move") {
      if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < MOVE_MIN_DRAG) return;
      const region = regionAtY(layoutRef.current, y);
      drag.deltaTick = ed.snapTick(tick) - ed.snapTick(drag.startTick);
      drag.deltaRow = Math.max(0, Math.min(4, region.type === "note" ? region.row : y < layoutRef.current.rulerH ? 0 : 4)) - drag.startRow;
      drag.moved = true;
      scheduleDraw();
    } else if (drag.kind === "erase") {
      eraseAlong(drag, x, y);
    } else if (drag.kind === "rangeNew") {
      drag.curTick = ed.snapTick(tick);
      scheduleDraw();
    } else if (drag.kind === "rangeMove") {
      const delta = ed.snapTick(tick) - ed.snapTick(drag.grab);
      const length = drag.range.end - drag.range.start;
      drag.start = Math.max(0, drag.range.start + delta);
      drag.end = drag.start + length;
      drag.moved = delta !== 0;
      scheduleDraw();
    } else if (drag.kind === "rangeResize") {
      const at = ed.snapTick(tick);
      if (drag.edge === "start") {
        drag.start = Math.min(at, drag.range.end - 1);
        drag.end = drag.range.end;
      } else {
        drag.start = drag.range.start;
        drag.end = Math.max(at, drag.range.start + 1);
      }
      drag.moved = true;
      scheduleDraw();
    }
  };

  const onPointerUp = (e) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    const ed = edRef.current;
    try {
      canvasRef.current.releasePointerCapture(e.pointerId);
    } catch {
      /* pointer already released */
    }
    const { x, y } = toLocal(e);
    if (drag.kind === "seek") {
      ed.seekTick(drag.tick);
    } else if (drag.kind === "move") {
      if (drag.moved) {
        const { shift, across } = movePlan(drag, ed.hits);
        if (shift || across) ed.move(drag.ids, shift, across);
      } else if (drag.wasSelected && ed.selected.length > 1) {
        ed.select([drag.grabId]);
      }
    } else if (drag.kind === "emptyPress") {
      if (ed.selected.length) ed.clearSelection();
      else ed.add(drag.tick, drag.lane, drag.alt);
    } else if (drag.kind === "boxSelect") {
      drag.curX = x;
      drag.curY = y;
      ed.select(hitsInBox(drag), drag.additive);
    } else if (drag.kind === "erase") {
      if (drag.hitIds.size || drag.ranges.length) ed.erase([...drag.hitIds], drag.ranges);
    } else if (drag.kind === "rangeNew") {
      ed.paintRange(drag.kind2, Math.min(drag.startTick, drag.curTick), Math.max(drag.startTick, drag.curTick));
    } else if (drag.kind === "rangeMove" || drag.kind === "rangeResize") {
      if (drag.moved) ed.reshapeRange(drag.range, drag.start, drag.end);
    }
    updateHover(x, y, e.altKey);
    scheduleDraw();
  };

  const onDoubleClick = (e) => {
    const ed = edRef.current;
    if (!ed.editable) return;
    const { x, y } = toLocal(e);
    const hit = hitAtPoint(x, y);
    if (hit) ed.flip(hit.id);
  };

  if (!ed.take || !doc) {
    const name = DIFF[ed.difficulty]?.name || ed.difficulty;
    return (
      <p className="drum-edit-empty">
        <b>{t("No {difficulty} drum take yet", { difficulty: name })}</b>
        <span>{t("Make one on the Generate tab, or pick another difficulty.")}</span>
      </p>
    );
  }

  return (
    <div className="piano-roll drum-roll-editor" ref={rootRef}>
      <div className="piano-roll-side" aria-hidden="true">
        <div className="pr-ruler-spacer" style={{ height: layout.rulerH }} />
        {DRUM_ROWS.map((lane) => (
          <div key={lane} className={"pr-lane-label" + (lane === "kick" ? " is-kick" : "")} style={{ height: layout.rowH, "--lane": rowColor(lane) }}>
            <span />
          </div>
        ))}
        {STRIPS.map((strip) => (
          <div key={strip.id} className="pr-strip-label" style={{ height: STRIP_H, color: strip.color }}>{strip.label}</div>
        ))}
      </div>
      <div className="piano-roll-scroll" ref={containerRef} onScroll={onScroll}>
        <div className="piano-roll-content" style={{ width: contentWidth, height: layout.totalH }}>
          <canvas
            ref={canvasRef}
            className="piano-roll-canvas"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onPointerLeave={onPointerLeave}
            onDoubleClick={onDoubleClick}
            onContextMenu={(e) => e.preventDefault()}
          />
        </div>
      </div>
    </div>
  );
}

// The first hit at or after a tick (the hits are in tick order).
function lowerBound(hits, tick) {
  let lo = 0;
  let hi = hits.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (hits[mid].tick < tick) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// A move as the data layer will apply it: the group's shift in ticks (not
// before the start of the song) and across the pads (not off the red or green
// ends); a kick only moves in time.
function movePlan(drag, hits) {
  const picked = new Set(drag.ids);
  const chosen = hits.filter((hit) => picked.has(hit.id));
  if (!chosen.length) return { shift: 0, across: 0 };
  const shift = Math.max(drag.deltaTick, -Math.min(...chosen.map((hit) => hit.tick)));
  const pads = chosen.filter((hit) => hit.lane !== "kick").map((hit) => hit.lane);
  // A row down is a lane higher (red on top, green at the bottom).
  const across = pads.length ? Math.min(Math.max(drag.deltaRow, -Math.min(...pads)), 3 - Math.max(...pads)) : 0;
  return { shift, across };
}
