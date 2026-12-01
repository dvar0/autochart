import { useCallback, useEffect, useMemo, useRef } from "react";
import useAppTheme from "../../../hooks/useAppTheme.js";
import { DRUM_COLORS, KICK_COLOR } from "../../../data/notePalette.js";
import { DIFF } from "../../../data/difficultyMetadata.js";
import { t } from "../../../i18n/index.js";
import { stemStyleFor, useStemStyles } from "../../../highway/stemStyle.js";
import { alpha, drawRoundRect, drawStemWave, mixWithWhite } from "../../../highway/stemDraw.js";
import { GHOST_ALPHA, GHOST_NOTE, ACCENT_NOTE, PASTE_ALPHA } from "../../../highway/drumPick.js";
import { snapTicks } from "../edit/chartEditor.js";
import {
  barIndexAt, moveRegion, nearestBarLine, paintRegions, regionsCover, regionsOverlap, resizeRegion, resizedSpan, shiftSpan, snapSpanToBars,
} from "../edit/editRegions.js";
import {
  BAR_ROW_H, BOX_SELECT_MIN_DRAG, EDGE_GRAB, SCROLLBAR_H, SECTION_ROW_H, isLoopMarkDrag, laneHeightFor, loopMarkDragFor, loopMarkDragMove,
  loopMarkEdgeAt, loopMarkIndexAt, loopMarkPreview, markNumberColor, paintBackdrop, paintBarNumbers, paintBoxSelect, paintGrid, paintLoopBracket, paintPickBlock, paintPickGrips, sameSpan,
  paintPlayhead, paintRulerBase, paintSections, paintStripNote, readRollColors, sizeRollCanvas, startBarNumbers, useRollFrame,
} from "../edit/rollFrame.js";
import { useStageStems } from "../StageStems.jsx";
import { DRUM_ROWS, canCymbal, laneOfRow, rowOfLane } from "./useDrumEditor.js";

// The drums Edit tab's roll, a sibling of the guitar piano roll: the same
// ruler (sections, bars), grid, playhead and scrolling, with a row for each
// pad and the kick, and strips under the rows for star power, drum fills,
// rolls, swells and solos. Red's row is on top, green's at the bottom. A tom is a bar and a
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

const STRIP_H = 20;
const MOVE_MIN_DRAG = 3;

const SP_COLOR = "#36c5f0";
const FILL_COLOR = "#ff5fa2";
const ROLL_COLOR = "#f5a524";
const SWELL_COLOR = "#2fc9a0";
const SOLO_COLOR = "#9a6bff";
const STRIPS = [
  { id: "sp", kind: "starPower", label: "SP", color: SP_COLOR },
  { id: "fill", kind: "fills", label: "FILL", color: FILL_COLOR },
  { id: "roll", kind: "rolls", label: "ROLL", color: ROLL_COLOR },
  { id: "swell", kind: "swells", label: "SWELL", color: SWELL_COLOR },
  { id: "solo", kind: "solos", label: "SOLO", color: SOLO_COLOR },
];
export const STRIP_COLORS = Object.freeze({ starPower: SP_COLOR, fills: FILL_COLOR, rolls: ROLL_COLOR, swells: SWELL_COLOR, solos: SOLO_COLOR });
// As on the highway: a ghost is smaller and hushed (a darker, plain pad, no
// light along its top), an accent larger and lit with a chevron on its face.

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
const baseOf = (o) => {
  const lifted = o.accent ? mixHex(o.color, "#ffffff", 0.1) : o.ghost ? mixHex(o.color, INK, 0.3) : o.color;
  return o.hover && !o.selected ? mixHex(lifted, "#ffffff", 0.25) : lifted;
};
const edgeOf = (o) => mixHex(o.color, INK, o.dark ? 0.55 : 0.42);
const shadeOf = (ctx, o, top, bottom, color = baseOf(o)) => {
  const g = ctx.createLinearGradient(0, top, 0, bottom);
  g.addColorStop(0, mixHex(color, "#ffffff", o.ghost ? 0.06 : 0.2));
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
  if (o.h >= 8 && !o.ghost) {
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
  if (o.accent) {
    // An accent's rim: a thin light line just inside the edge.
    ctx.save();
    ctx.beginPath();
    trace(ctx);
    ctx.clip();
    ctx.beginPath();
    trace(ctx);
    ctx.strokeStyle = "rgba(255,255,255,0.5)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.restore();
  }
}
// An accent's chevron, pointing up: a clean white V with a faint darker copy
// a hair below it, so it shows on a light pad too. Its stroke scales with the
// pad.
function accentChevron(ctx, x, y, w, h, o) {
  const width = Math.max(1.3, h * 0.5);
  const trace = (dy) => {
    ctx.beginPath();
    ctx.moveTo(x - w, y + h + dy);
    ctx.lineTo(x, y - h + dy);
    ctx.lineTo(x + w, y + h + dy);
  };
  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.lineWidth = width;
  trace(Math.max(0.6, width * 0.4));
  ctx.strokeStyle = "rgba(" + hexRgb(mixHex(o.color, INK, 0.6)).join(",") + ",0.55)";
  ctx.stroke();
  trace(0);
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();
  ctx.restore();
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
  if (o.accent && w >= 12) {
    accentChevron(ctx, x, y, w * 0.25, h * 0.12, o);
    return;
  }
  ctx.beginPath();
  ctx.arc(x, y, Math.max(1.5, Math.min(w, h) * 0.14), 0, TAU);
  ctx.fillStyle = mixHex(o.color, "#ffffff", o.ghost ? 0.3 : 0.55);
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
    if (o.accent && h >= 9) accentChevron(ctx, x, y - h * 0.04, Math.min(w * 0.2, h * 0.5), h * 0.17, o);
  },
  cymbal: cymbalDisc,
};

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


// What a fill, a roll and a swell look like on the highway, in the strip:
// a fill's chevrons, a roll's slashes, a swell's hairpin opening to its end.
function stripPattern(ctx, strip, x, y, w, lifted) {
  if (w < 6) return;
  const top = y + 5;
  const bottom = y + STRIP_H - 5;
  const mid = (top + bottom) / 2;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x + 1, y + 3, Math.max(0, w - 2), STRIP_H - 6);
  ctx.clip();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = alpha(strip.color, lifted ? 0.95 : 0.85);
  ctx.fillStyle = alpha(strip.color, lifted ? 0.45 : 0.28);
  ctx.lineWidth = 1.6;
  if (strip.kind === "fills") {
    for (let cx = x + 8; cx < x + w - 3; cx += 11) {
      ctx.beginPath();
      ctx.moveTo(cx - 3, top);
      ctx.lineTo(cx, bottom - 1);
      ctx.lineTo(cx + 3, top);
      ctx.stroke();
    }
  } else if (strip.kind === "rolls") {
    for (let cx = x + 6; cx < x + w - 2; cx += 7) {
      ctx.beginPath();
      ctx.moveTo(cx - 2.5, bottom);
      ctx.lineTo(cx + 2.5, top);
      ctx.stroke();
    }
  } else if (strip.kind === "swells") {
    ctx.beginPath();
    ctx.moveTo(x + 2, mid - 1);
    ctx.lineTo(x + w - 2, top - 1);
    ctx.lineTo(x + w - 2, bottom + 1);
    ctx.lineTo(x + 2, mid + 1);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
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

// `phrasesFrom`: the difficulty whose take gives the final chart its star
// power, fills, rolls, swells and solos, when it isn't the one open here
// ("" otherwise). The strips stay editable, dim, with a note on each.
export default function DrumRoll({ project, ed, highwayRef, active, phrasesFrom = "" }) {
  const difficulty = phrasesFrom ? DIFF[phrasesFrom]?.name || phrasesFrom : "";
  const stripNotes = difficulty ? {
    sp: t("Final chart uses {difficulty}'s star power", { difficulty }),
    fill: t("Final chart uses {difficulty}'s fills", { difficulty }),
    roll: t("Final chart uses {difficulty}'s rolls", { difficulty }),
    swell: t("Final chart uses {difficulty}'s swells", { difficulty }),
    solo: t("Final chart uses {difficulty}'s solos", { difficulty }),
  } : null;
  const stripNotesKey = stripNotes ? Object.values(stripNotes).join("|") : "";
  const stripNotesRef = useRef(stripNotes);
  stripNotesRef.current = stripNotes;
  const doc = ed.doc;
  const {
    pxPerBeat, pxPerTick, layout, rootRef, containerRef, canvasRef, scrollLeftRef, pxPerBeatRef, layoutRef,
    drawRef, scheduleDraw, onScroll, toLocal,
  } = useRollFrame({
    doc,
    unitFor: rowsForViewport,
    layoutFor,
    fit: (width) => Math.max(48, Math.min(140, Math.round(width / 16))),
    apiRef: ed.rollApiRef,
    // A hit picked on the stage comes into view on the roll.
    extraApi: (containerRef, pxPerTick) => ({
      reveal(tick) {
        const container = containerRef.current;
        if (!container) return;
        const px = tick * pxPerTick;
        if (px < container.scrollLeft + 30 || px > container.scrollLeft + container.clientWidth - 30) {
          container.scrollTo({ left: Math.max(0, px - container.clientWidth * 0.3), behavior: "smooth" });
        }
      },
    }),
    onViewChange: ed.setView,
  });
  const dragRef = useRef(null);
  const hoverRef = useRef(null);
  const hoverHitRef = useRef(null);
  const pointerRef = useRef(null);
  const drawnTimeRef = useRef(-1);

  // Fresh-prop refs so the once-bound pointer handlers never read stale state.
  const edRef = useRef(ed);
  edRef.current = ed;

  const resolution = doc?.resolution || 192;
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
    const kind = hit.lane === "kick" ? L.kick : PAD_SHAPES.dims(L.rowH)[cymbal ? "cymbal" : "tom"];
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
    const ctx = sizeRollCanvas(canvas, viewW, L.totalH, scrollLeft);
    if (!ctx) return;
    const c = readRollColors(canvas);
    const { dark, borderSoft, purple, orange } = c;

    const toX = (tick) => tick * ppt - scrollLeft;
    const startTick = scrollLeft / ppt;
    const endTick = (scrollLeft + viewW) / ppt;
    const sel = e.selectedSet;
    const drag = dragRef.current;
    const regen = e.tab === "regen";
    const regions = regen ? e.regions : [];
    const pendingJob = e.pending;
    const inPending = (tick) => pendingJob?.regions.some((r) => tick >= r.startTick && tick < r.endTick);

    paintBackdrop(ctx, c, viewW, L, L.rowH);

    drawStemWave(ctx, stemRef.current, stemStyleRef.current, activeDoc.tempoMap, toX, startTick, endTick, L.rulerH, 5 * L.rowH, dark);

    paintGrid(ctx, c, toX, startTick, endTick, ppt, activeDoc.resolution, snapTicks(activeDoc.resolution, e.snap), e.bars, L.rulerH, L.editorH);

    // Inpaint's picked areas and the run in flight: a band over the rows, a
    // block in the bar row (below), grips on its ends. While an area is being
    // moved or stretched it turns a lighter lilac, and a dashed outline stays
    // where a moved one started.
    const drawRegionBand = (region, fill, edge) => {
      const x = toX(region.startTick);
      const w = (region.endTick - region.startTick) * ppt;
      if (x > viewW || x + w < 0) return;
      ctx.fillStyle = fill;
      ctx.fillRect(x, L.rulerH, w, L.spY - L.rulerH);
      ctx.fillStyle = edge;
      ctx.fillRect(x, L.rulerH, 2, L.spY - L.rulerH);
      ctx.fillRect(x + w - 2, L.rulerH, 2, L.spY - L.rulerH);
    };
    const preview = regen ? regionDragPreview(drag, e.bars, regions) : null;
    const shownRegions = preview?.regions || regions;
    const lifted = mixWithWhite(c.purpleBri, 0.4);
    const isLifted = (region) => Boolean(preview?.active && regionsOverlap(preview.active, region));
    if (regen) {
      // Regenerated areas get a subtle tint over the rows and an orange edge
      // along the top (faint while the original shows). Tries switch from the
      // rail.
      for (const redo of activeDoc.redos || []) {
        const x = toX(redo.region.startTick);
        const w = (redo.region.endTick - redo.region.startTick) * ppt;
        if (x > viewW || x + w < 0) continue;
        ctx.fillStyle = alpha(orange, dark ? 0.05 : 0.04);
        ctx.fillRect(x, L.rulerH, w, L.spY - L.rulerH);
        ctx.fillStyle = alpha(orange, redo.active < 0 ? 0.35 : 0.95);
        ctx.fillRect(x, L.rulerH, w, 4);
      }
      for (const region of shownRegions) {
        if (isLifted(region)) drawRegionBand(region, alpha(lifted, dark ? 0.34 : 0.3), lifted);
        else drawRegionBand(region, alpha(c.purpleBri, dark ? 0.24 : 0.14), alpha(c.purpleBri, 0.9));
      }
      if (preview?.origin) {
        const x = toX(preview.origin.startTick);
        const w = (preview.origin.endTick - preview.origin.startTick) * ppt;
        ctx.strokeStyle = alpha(c.purpleBri, 0.85);
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(Math.round(x) + 1.5, L.rulerH + 1.5, Math.round(w) - 3, L.spY - L.rulerH - 3);
        ctx.setLineDash([]);
      }
      if (pendingJob) {
        const now = performance.now();
        for (const region of pendingJob.regions) {
          drawRegionBand(region, alpha(orange, dark ? 0.1 : 0.08), alpha(orange, 0.9));
          const x = toX(region.startTick);
          const w = (region.endTick - region.startTick) * ppt;
          const sweep = x + ((now / 900) % 1) * w;
          const grad = ctx.createLinearGradient(sweep - 60, 0, sweep + 60, 0);
          grad.addColorStop(0, alpha(orange, 0));
          grad.addColorStop(0.5, alpha(orange, dark ? 0.22 : 0.16));
          grad.addColorStop(1, alpha(orange, 0));
          ctx.fillStyle = grad;
          ctx.fillRect(Math.max(x, sweep - 60), L.rulerH, Math.min(120, x + w - Math.max(x, sweep - 60)), L.spY - L.rulerH);
        }
      }
      // What an unpick drag (or a click, on hover) would take out.
      const drawPaintHint = (span, erase) => {
        const x = toX(span.startTick);
        const w = (span.endTick - span.startTick) * ppt;
        if (x > viewW || x + w < 0) return;
        if (!erase) return;
        ctx.fillStyle = alpha("#e5484d", dark ? 0.2 : 0.14);
        ctx.fillRect(x, L.rulerH, w, L.spY - L.rulerH);
      };
      if (drag?.kind === "paint" && drag.erase && drag.moved) {
        drawPaintHint(snapSpanToBars(e.bars, drag.anchorTick, drag.curTick), true);
      } else if (!drag && hoverRef.current?.paint) {
        drawPaintHint(hoverRef.current.paint, hoverRef.current.paint.erase);
      }
    }

    // Strips: star power, drum fills, rolls, swells, solos. A block also washes the rows
    // above it, so what it covers reads at a glance.
    const erasing = drag?.kind === "erase" ? drag : null;
    const rangeDrag = drag?.kind === "rangeMove" || drag?.kind === "rangeResize" ? drag : null;
    const drawRange = (range, strip, index, tickA, tickB, lifted = false) => {
      const x = toX(tickA);
      const w = (tickB - tickA) * ppt;
      if (x > viewW || x + w < 0) return;
      const y = L.stripY(index);
      // A block washes the rows it covers; a fill, roll or swell, which run long, only a little.
      const wash = strip.kind === "fills" || strip.kind === "rolls" || strip.kind === "swells" ? (dark ? 0.06 : 0.05) : dark ? 0.12 : 0.09;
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
      stripPattern(ctx, strip, x, y, w, lifted);
    };
    ctx.globalAlpha = stripNotesRef.current ? 0.4 : 1;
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
    ctx.globalAlpha = 1;
    if (stripNotesRef.current) STRIPS.forEach((strip, index) => paintStripNote(ctx, c, stripNotesRef.current[strip.id], L.stripY(index), STRIP_H));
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

    // A fill ends on the hit that activates star power: a hard line down the
    // rows where the fill ends and a crisp pink outline round that hit's top
    // pad, the one pad the highway marks too.
    for (const range of e.ranges) {
      if (range.kind !== "fills" || range.end < startTick - 8 || range.start > endTick) continue;
      const xEnd = toX(range.end);
      ctx.fillStyle = alpha(STRIP_COLORS.fills, 0.8);
      ctx.fillRect(xEnd - 0.75, L.rulerH, 1.5, L.noteAreaH);
      let lastTick = -1;
      for (const hit of e.hits) if (hit.tick >= range.start && hit.tick <= range.end) lastTick = Math.max(lastTick, hit.tick);
      if (lastTick < 0) continue;
      let top = null;
      for (const hit of e.hits) if (hit.tick === lastTick && hit.lane !== "kick" && (!top || hit.lane > top.lane)) top = hit;
      if (!top) continue;
      const cymbal = top.cymbal && canCymbal(top.lane);
      const size = sizeOf(top, cymbal);
      const scale = top.dynamic === "ghost" ? GHOST_NOTE.scale : top.dynamic === "accent" ? ACCENT_NOTE.scale : 1;
      const w = Math.max(4, Math.round(size.w * scale)) + 5;
      const h = Math.max(4, Math.round(size.h * scale)) + 5;
      const gx = toX(top.tick);
      const gy = rowCenterY(L, rowOfLane(top.lane));
      ctx.beginPath();
      if (cymbal) ctx.ellipse(gx, gy, w / 2, h / 2, 0, 0, TAU);
      else ctx.roundRect(gx - w / 2, gy - h / 2, w, h, Math.min(5, h * 0.36));
      ctx.strokeStyle = alpha(STRIP_COLORS.fills, 0.95);
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // ---- hits ----
    // A tom or cymbal is painted by the note style (above), in the pad's color.
    const paintPad = (hit, x, cy, a, selected, hovered, size) => {
      const cymbal = hit.lane !== "kick" && hit.cymbal && canCymbal(hit.lane);
      const draw = cymbal ? PAD_SHAPES.cymbal : PAD_SHAPES.tom;
      const ghostNote = hit.dynamic === "ghost";
      const accentNote = hit.dynamic === "accent";
      const scale = ghostNote ? GHOST_NOTE.scale : accentNote ? ACCENT_NOTE.scale : 1;
      const w = Math.max(4, Math.round(size.w * scale));
      const h = Math.max(4, Math.round(size.h * scale));
      if (ghostNote) a *= GHOST_NOTE.alpha;
      const o = { w, h, color: rowColor(hit.lane), selected, hover: hovered, dark, purple, accent: accentNote, ghost: ghostNote };
      if (a < 1) paintFaint(ctx, a, x, cy, w, h, (c, px, py) => draw(c, { ...o, x: px, y: py }));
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
    const placing = e.pasteGhost;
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
        // Bars being regenerated show their old hits dimmed under the new ones.
        const dim = pendingJob && inPending(hit.tick) ? 0.25 : 1;
        drawHit(hit, dim, sel.has(hit.id), hit.id === hoverHitRef.current && !drag && !placing);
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

    // The run in flight: the tries' hits streaming in, live.
    for (const hit of pendingJob?.hits || []) drawHit(hit, 1, false);

    // A paste being placed: the copied hits, faint, from where the pointer
    // (or the playhead) puts the first one.
    if (placing) {
      const from = placing.pos.current;
      const sorted = [...placing.items].sort((a, b) => (a.lane === "kick" ? 0 : 1) - (b.lane === "kick" ? 0 : 1));
      for (const hit of sorted) drawHit({ ...hit, id: undefined, tick: from + hit.tick }, PASTE_ALPHA, false);
      const anchorX = toX(from);
      ctx.strokeStyle = alpha(c.purpleBri, 0.8);
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(anchorX, L.rulerH);
      ctx.lineTo(anchorX, L.spY);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Ghost: what a click here would add.
    const hover = hoverRef.current;
    if (!drag && !placing && hover?.ghost) {
      const { tick, lane, cymbal, double } = hover.ghost;
      drawHit({ tick, lane, cymbal, double }, GHOST_ALPHA, false);
    }

    // Box select.
    if (drag?.kind === "boxSelect") paintBoxSelect(ctx, c, drag, L.rulerH, L.spY);

    // Ruler: section row on top, bar numbers below.
    paintRulerBase(ctx, c, viewW);
    paintSections(ctx, c, e.sections, toX, viewW, regen ? shownRegions : null);
    const markDrag = isLoopMarkDrag(drag) ? drag : null;
    const shownMarks = markDrag ? (loopMarkPreview(markDrag, e.bars, e.loopMarks) || e.loopMarks) : e.loopMarks;
    if (regen) {
      // The picked areas as blocks in the bar row, with grips on their ends:
      // drag a block to move it, a grip to stretch it.
      for (const region of shownRegions) paintPickBlock(ctx, region, toX, isLifted(region) ? lifted : alpha(c.purpleBri, 0.9));
      for (const region of shownRegions) paintPickGrips(ctx, region, toX, viewW, c.purpleBri);
    } else {
      for (const mark of shownMarks) paintPickBlock(ctx, mark, toX, alpha(c.purpleBri, 0.9));
    }
    paintBarNumbers(ctx, c, e.bars, toX, viewW, startBarNumbers(ctx, e.bars, activeDoc.resolution, ppt), regen
      ? (barTick) => (shownRegions.some((r) => barTick >= r.startTick && barTick < r.endTick) ? "#fff" : c.textDim)
      : shownMarks.length ? markNumberColor(c, shownMarks) : undefined);

    // The loop's bracket along the bottom of the bar row, under the mark's
    // block, as on Inpaint; hidden while the mark is dragged.
    for (const loop of e.loops) {
      if (!(markDrag && e.loopMarks.some((mark) => sameSpan(loop, mark)))) paintLoopBracket(ctx, loop, toX, viewW, orange);
    }
    if (!regen) for (const mark of shownMarks) paintPickGrips(ctx, mark, toX, viewW, c.purpleBri);

    // Playhead.
    const time = highwayRef.current?.getTime?.() ?? 0;
    drawnTimeRef.current = time;
    paintPlayhead(ctx, c, toX(activeDoc.tempoMap.secondsToTick(time)), viewW, L.editorH);
  }, [highwayRef]);
  drawRef.current = draw;

  // Redraw on any state that affects the picture.
  useEffect(() => {
    scheduleDraw();
  }, [stems.stemGraph, stemStyle, doc, ed.hits, ed.ranges, ed.selected, ed.snap, ed.loops, ed.loopMarks, ed.bars, ed.sections, ed.pasteGhost, ed.tab, ed.regions, ed.pending, pxPerBeat, layout, theme, stripNotesKey, scheduleDraw]);

  // The playhead follows the stage every frame. The roll follows it while it
  // plays; paused, it goes to it when the time moves out of sight (song map,
  // keys, wheel), so a click in the roll never slides it, and scrolling by
  // hand doesn't pull it back.
  // Kept across edits: a new doc (every edit makes one) isn't the time moving.
  const followedTimeRef = useRef(NaN);
  useEffect(() => {
    if (!active || !doc) return undefined;
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const h = highwayRef.current;
      const time = h?.getTime?.() ?? 0;
      // drawnTimeRef can already hold the new time (another redraw), so the
      // follow keeps its own last time.
      const moved = time !== followedTimeRef.current;
      followedTimeRef.current = time;
      if (time === drawnTimeRef.current && !moved && !edRef.current.pending) return;
      const container = containerRef.current;
      const playing = h?.isPlaying?.();
      if (container && (playing || moved) && !dragRef.current) {
        const ppt = pxPerBeatRef.current / doc.resolution;
        const px = doc.tempoMap.secondsToTick(time) * ppt - container.scrollLeft;
        const viewW = container.clientWidth;
        const [lo, hi] = playing ? [0.15, 0.75] : [0, 1];
        if (px < viewW * lo || px > viewW * hi) container.scrollLeft = Math.max(0, doc.tempoMap.secondsToTick(time) * ppt - viewW * 0.3);
      }
      draw();
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [active, doc, highwayRef, draw]);

  // ---- pointer interactions ----
  // `placing`: a click may add a hit, so on a grid whose step is narrower than
  // the hit a hit only counts when the pointer's grid spot is its own.
  const hitAtPoint = (x, y, placing = false) => {
    const e = edRef.current;
    const region = regionAtY(layoutRef.current, y);
    if (region.type !== "note") return null;
    const centerY = rowCenterY(layoutRef.current, region.row);
    const ppt = pxPerBeatRef.current / (e.doc?.resolution || 192);
    const around = (x + scrollLeftRef.current) / ppt;
    const step = placing && e.snap !== "off" ? snapTicks(e.doc?.resolution || 192, e.snap) : 0;
    const pointerSpot = step ? e.snapTick(around) : 0;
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
        if (step && step * ppt < hw * 2 && e.snapTick(hit.tick) !== pointerSpot) continue;
        if (lane !== "kick" && Math.abs(y - centerY) > Math.max(hh, layoutRef.current.rowH / 2 - 3)) continue;
        if (dx < bestDx) {
          bestDx = dx;
          best = hit;
        }
      }
      return best;
    };
    const lane = laneOfRow(region.row);
    return nearest(lane);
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

  // Inpaint's picked areas (regen tab): a grip on a span's end, or the span's
  // body in the bar row.
  const selectionEdgeAt = (x) => {
    const e = edRef.current;
    if (e.tab !== "regen") return null;
    const ppt = pxPerBeatRef.current / (e.doc?.resolution || 192);
    const list = e.regions;
    for (let index = 0; index < list.length; index += 1) {
      for (const edge of ["start", "end"]) {
        const edgeTick = edge === "start" ? list[index].startTick : list[index].endTick;
        if (Math.abs(x - (edgeTick * ppt - scrollLeftRef.current)) <= SELECTION_GRAB) return { index, edge };
      }
    }
    return null;
  };
  const selectionBodyAt = (x) => {
    const e = edRef.current;
    if (e.tab !== "regen") return null;
    const tick = xToTick(x);
    const index = e.regions.findIndex((r) => tick >= r.startTick && tick < r.endTick);
    return index < 0 ? null : index;
  };

  // Hover feedback: a ghost where a click would add a hit (only when nothing
  // is picked, since that click puts the pick down instead) and a cursor that
  // says what a drag would do.
  const updateHover = (x, y, alt) => {
    const e = edRef.current;
    if (!canvasRef.current || !e.doc) return;
    const region = regionAtY(layoutRef.current, y);
    // Placing a paste: the copy follows the pointer along the rows, on the
    // grid; nothing else lights up.
    if (e.pasteGhost && e.editable && region.type !== "sections" && region.type !== "bars") {
      setCursor("copy");
      const at = e.snapTick(xToTick(x));
      if (hoverRef.current || hoverHitRef.current != null) {
        hoverRef.current = null;
        hoverHitRef.current = null;
        scheduleDraw();
      }
      if (e.pasteGhost.pos.current !== at) {
        e.pasteGhost.pos.current = at;
        scheduleDraw();
      }
      return;
    }
    let next = null;
    let hovered = null;
    let cursor = "default";
    const regen = e.tab === "regen";
    if (region.type === "sections") cursor = "pointer";
    else if (region.type === "bars") {
      if (regen) {
        cursor = selectionEdgeAt(x) ? "ew-resize" : selectionBodyAt(x) != null ? "grab" : "pointer";
      } else {
        // The loop mark's grips and body.
        cursor = loopMarkEdgeAt(e.loopMarks, x, tickToX) ? "ew-resize" : loopMarkIndexAt(e.loopMarks, xToTick(x)) >= 0 ? "grab" : "pointer";
      }
    } else if (regen) {
      // Below the ruler on Inpaint, a drag picks bars: over picked bars (or
      // with the right button) it unpicks them.
      cursor = selectionEdgeAt(x) ? "ew-resize" : "crosshair";
      const tick = xToTick(x);
      const bar = snapSpanToBars(e.bars, tick, tick + 1);
      next = { paint: { ...bar, erase: regionsCover(e.regions, bar) } };
    }
    else if (!e.editable) cursor = "default";
    else if (region.type === "note") {
      const hit = hitAtPoint(x, y, true);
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
      : prev?.paint && next?.paint
        ? prev.paint.startTick === next.paint.startTick && prev.paint.endTick === next.paint.endTick && prev.paint.erase === next.paint.erase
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
    hoverHitRef.current = null;
    if (pointerRef.current && !dragRef.current) updateHover(pointerRef.current.x, pointerRef.current.y, pointerRef.current.alt);
    else if (!ed.pasteGhost) setCursor("default");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ed.hits, ed.selected, ed.editable, ed.snap, ed.pasteGhost, ed.tab, ed.regions]);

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

    // Placing a paste: a click puts it down here, a right-click lets go.
    // The ruler and section row keep working (to go somewhere first).
    if (ed.pasteGhost && ed.editable && (erasing || (region.type !== "sections" && region.type !== "bars"))) {
      dragRef.current = { kind: "noop" };
      if (erasing) ed.cancelPaste();
      else ed.commitPaste(ed.snapTick(tick));
      return;
    }

    if (region.type === "sections") {
      if (!erasing) {
        const section = ed.sections.find((s) => tick >= s.startTick && tick < s.endTick);
        if (section) ed.pickSection(section);
        else ed.seekTick(tick);
      }
      dragRef.current = { kind: "noop" };
      return;
    }
    if (region.type === "bars") {
      if (ed.tab === "regen") {
        // Inpaint's bar row: right-drag unpicks, a grip stretches an area,
        // its block moves it, anywhere else a drag picks bars (a click seeks).
        if (erasing) {
          dragRef.current = { kind: "paint", erase: true, anchorTick: tick, curTick: tick, startX: x, moved: false };
          scheduleDraw();
          return;
        }
        const edge = selectionEdgeAt(x);
        if (edge) {
          dragRef.current = { kind: "selectionResize", ...edge, curTick: edge.edge === "start" ? ed.regions[edge.index].startTick : ed.regions[edge.index].endTick };
          scheduleDraw();
          return;
        }
        const index = selectionBodyAt(x);
        if (index != null) {
          dragRef.current = { kind: "selectionMove", index, startTick: tick, curTick: tick, startX: x, moved: false };
          setCursor("grabbing");
          return;
        }
        dragRef.current = { kind: "paint", erase: false, anchorTick: tick, curTick: tick, startX: x, moved: false };
        return;
      }
      // A drag along the ruler marks bars to loop (right-drag removes them);
      // a plain click still seeks. On a span, grips stretch it and its body
      // moves it.
      dragRef.current = loopMarkDragFor(ed.loopMarks, tick, tickToX, x, erasing);
      if (dragRef.current.kind === "loopMove") setCursor("grabbing");
      scheduleDraw();
      return;
    }
    // On Inpaint, below the ruler the roll only picks bars: a drag paints them
    // in (or out, when it starts on picked bars or with the right button),
    // grips stretch a picked area, a click toggles one bar. Hit and strip
    // tools stay off.
    if (ed.tab === "regen") {
      if (erasing) {
        dragRef.current = { kind: "paint", erase: true, anchorTick: tick, curTick: tick, startX: x, moved: false, clickToggles: true };
        scheduleDraw();
        return;
      }
      const edge = selectionEdgeAt(x);
      if (edge) {
        dragRef.current = { kind: "selectionResize", ...edge, curTick: edge.edge === "start" ? ed.regions[edge.index].startTick : ed.regions[edge.index].endTick };
        scheduleDraw();
        return;
      }
      const erase = regionsCover(ed.regions, snapSpanToBars(ed.bars, tick, tick + 1));
      dragRef.current = { kind: "paint", erase, anchorTick: tick, curTick: tick, startX: x, moved: false, clickToggles: true };
      scheduleDraw();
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

    const hit = hitAtPoint(x, y, true);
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
    if (isLoopMarkDrag(drag)) {
      loopMarkDragMove(drag, tick, ed.bars, x);
      scheduleDraw();
      return;
    }
    if (drag.kind === "selectionResize") {
      drag.curTick = nearestBarLine(ed.bars, tick);
      scheduleDraw();
      return;
    }
    if (drag.kind === "selectionMove" || drag.kind === "paint") {
      drag.curTick = tick;
      drag.moved = drag.moved || Math.abs(x - drag.startX) >= REGION_MIN_DRAG;
      scheduleDraw();
      return;
    }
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
    if (isLoopMarkDrag(drag)) {
      const spans = loopMarkPreview(drag, ed.bars, ed.loopMarks);
      if (drag.kind === "loopMove") setCursor("grab");
      if (spans) ed.setLoopMarks(spans, drag.kind === "loopPaint" && !drag.erase);
      else if (!drag.moved && !drag.erase) {
        // A plain click: move the playhead.
        ed.seekTick(drag.anchorTick);
      }
    } else if (drag.kind === "selectionResize") {
      ed.setRegions(resizeRegion(ed.bars, ed.regions, drag.index, drag.edge, drag.curTick));
    } else if (drag.kind === "selectionMove") {
      if (drag.moved) ed.setRegions(moveRegion(ed.bars, ed.regions, drag.index, barIndexAt(ed.bars, drag.curTick) - barIndexAt(ed.bars, drag.startTick)));
      else ed.seekTick(drag.startTick);
    } else if (drag.kind === "paint") {
      if (drag.moved || drag.clickToggles) ed.setRegions(paintRegions(ed.bars, ed.regions, drag.anchorTick, drag.curTick, drag.erase));
      else ed.seekTick(drag.anchorTick);
    } else if (drag.kind === "seek") {
      ed.seekTick(drag.tick);
    } else if (drag.kind === "move") {
      if (drag.moved) {
        const { shift, across } = movePlan(drag, ed.hits);
        if (shift || across) ed.move(drag.ids, shift, across);
      } else if (drag.wasSelected) {
        // A click on one hit of a picked group picks it alone; a click on
        // the only picked hit unpicks it.
        if (ed.selected.length > 1) ed.select([drag.grabId]);
        else ed.clearSelection();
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
    const hit = hitAtPoint(x, y, true);
    if (!hit) return;
    ed.flip(hit.id);
    // The double-click's second press unpicked it; it ends picked.
    ed.select([hit.id]);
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
          <div key={lane} className={"pr-lane-label" + (lane === "kick" ? " is-bar" : "")} style={{ height: layout.rowH, "--lane": rowColor(lane) }}>
            <span />
          </div>
        ))}
        {STRIPS.map((strip) => (
          <div key={strip.id} className={"pr-strip-label" + (stripNotes ? " is-dim" : "")} style={{ height: STRIP_H, color: strip.color }}>{strip.label}</div>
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

// Grip reach on a picked area's ends, and the least a drag moves before it
// counts as a drag (a click with a shaky hand stays a click).
const SELECTION_GRAB = 6;
const REGION_MIN_DRAG = 4;

// The picked areas as an Inpaint drag in progress would leave them, or null
// when no drag is changing them. `active` is the area being moved or
// stretched, `origin` where a moved one started.
function regionDragPreview(drag, bars, regions) {
  if (drag?.kind === "selectionResize") {
    return {
      regions: resizeRegion(bars, regions, drag.index, drag.edge, drag.curTick),
      active: resizedSpan(bars, regions[drag.index], drag.edge, drag.curTick),
      origin: null,
    };
  }
  if (drag?.kind === "selectionMove" && drag.moved) {
    const delta = barIndexAt(bars, drag.curTick) - barIndexAt(bars, drag.startTick);
    return {
      regions: moveRegion(bars, regions, drag.index, delta),
      active: shiftSpan(bars, regions[drag.index], delta),
      origin: regions[drag.index],
    };
  }
  if (drag?.kind === "paint" && drag.moved) {
    return { regions: paintRegions(bars, regions, drag.anchorTick, drag.curTick, drag.erase), active: null, origin: null };
  }
  return null;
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
