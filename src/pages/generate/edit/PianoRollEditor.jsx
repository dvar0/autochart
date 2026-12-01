import { useCallback, useEffect, useRef } from "react";
import useAppTheme from "../../../hooks/useAppTheme.js";
import { FRET_COLORS, OPEN_NOTE_COLOR } from "../../../data/notePalette.js";
import { snapTicks } from "./chartEditor.js";
import { usePlayhead } from "./useEditWorkspace.js";
import {
  BAR_ROW_H, BOX_SELECT_MIN_DRAG, EDGE_GRAB, SCROLLBAR_H, SECTION_ROW_H, isLoopMarkDrag, laneHeightFor, loopMarkDragFor, loopMarkDragMove, loopMarkEdgeAt,
  loopMarkIndexAt, loopMarkPreview, markNumberColor, paintBackdrop, paintBarNumbers, paintBoxSelect, paintGrid, rowGemWidths, paintLoopBracket, paintPickBlock, paintPickGrips, paintPlayhead, paintRulerBase, sameSpan,
  paintSections, paintStripNote, readRollColors, sizeRollCanvas, startBarNumbers, useRollFrame,
} from "./rollFrame.js";
import {
  barIndexAt,
  extendToEnd,
  moveRegion,
  nearestBarLine,
  paintRegions,
  regionsCover,
  regionsOverlap,
  resizeRegion,
  resizedSpan,
  shiftSpan,
  snapSpanToBars,
  songEndBarTick,
} from "./editRegions.js";
import { t } from "../../../i18n/index.js";
import { DIFF } from "../../../data/difficultyMetadata.js";
import { useStageStems } from "../StageStems.jsx";
import { alpha, drawRoundRect, drawStemWave, mixWithWhite } from "../../../highway/stemDraw.js";
import { stemStyleFor, useStemStyles } from "../../../highway/stemStyle.js";
import { GHOST_ALPHA, PASTE_ALPHA } from "../../../highway/drumPick.js";

const NO_MARKS = [];

// Canvas-based piano roll. The editor doc (ticks) is the source of truth; this
// component renders a virtualized horizontal timeline and translates pointer
// gestures into committed reducer actions (one per gesture). Live drag state is
// kept in a ref and drawn directly, so pointermove never spams the reducer.
//
// `mode` follows the screen's tab. "regen": bars are painted like steps in a
// step sequencer. A drag that starts on unpicked bars adds them (merging with
// any area it touches); one that starts on picked bars removes them; a click
// toggles one bar; right-drag always removes. Each picked area shows as a block
// in the bar row: drag it to move it, drag its grips to stretch it. Clicking a
// section name is handled by the screen. Past each area's end sits an arrow
// that stretches it to the end of the song (hover shows how far). Notes
// can't be touched. "edit":
// click empty space to add a note (a ghost shows where; with something
// selected the click clears it instead), drag empty space to select notes,
// drag a note to move it, drag the handle past its right end to stretch a
// sustain, right-click or right-drag to delete (one fret of a chord at a
// time). Open notes live in their own row under the frets, their bar drawn
// through the frets as in game. A click on the bar row seeks,
// a drag along it marks bars to loop (purple blocks with grips, moved,
// stretched and right-drag removed like Inpaint's picks).

const SP_H = 20;
const SOLO_H = 20;
const SUSTAIN_GRAB = 7;

// Each gem's drawn width, by "id:lane" ("open" for an open note): the full
// width, narrowed in a tight run (rowGemWidths). Kept until the notes, zoom
// or size change.
function gemWidths(cache, notes, ppt, full) {
  const c = cache.current;
  if (c && c.notes === notes && c.ppt === ppt && c.full === full) return c.map;
  const rows = new Map();
  for (const note of notes) {
    for (const lane of note.open ? ["open"] : note.lanes) {
      if (!rows.has(lane)) rows.set(lane, []);
      rows.get(lane).push(note);
    }
  }
  const map = new Map();
  for (const [lane, list] of rows) {
    list.sort((a, b) => a.tick - b.tick);
    const widths = rowGemWidths(list.map((note) => note.tick), ppt, full);
    list.forEach((note, i) => map.set(`${note.id}:${lane}`, widths[i]));
  }
  cache.current = { notes, ppt, full, map };
  return map;
}
const SELECTION_GRAB = 6;
const REGION_MIN_DRAG = 4;
// A press on a note only moves it past this many pixels, so a click with a
// shaky hand stays a click.
const MOVE_MIN_DRAG = 3;
// The "to the end" arrow just past a picked area's end, in the bar row.
const EXTEND_GAP = 8;
const EXTEND_W = 22;

const LANE_COLORS = FRET_COLORS;
const OPEN_COLOR = OPEN_NOTE_COLOR;
const SP_COLOR = "#36c5f0";
const SOLO_COLOR = "#9a6bff";
// The rows: five frets, then the open notes.
const OPEN_ROW = 5;
const ROWS = 6;
const rowOf = (lane) => (lane === "open" ? OPEN_ROW : lane);

// Lanes stay compact: height adds no information, width does, so the roll
// spends the screen on bars instead of taller rows.
function layoutFor(laneH) {
  const rulerH = SECTION_ROW_H + BAR_ROW_H;
  const noteAreaH = laneH * ROWS;
  const spY = rulerH + noteAreaH;
  const soloY = spY + SP_H;
  return {
    laneH,
    rulerH,
    noteAreaH,
    spY,
    soloY,
    editorH: soloY + SOLO_H,
    totalH: soloY + SOLO_H + SCROLLBAR_H,
    headH: Math.round(laneH * 0.62),
    noteW: Math.round(laneH * 0.36),
    tailH: Math.round(laneH * 0.22),
  };
}

// One note's body as the guitar roll draws it, shared with the drums roll so
// both read as one family: a vertical gradient of the lane's color, a hairline
// outline, a lit stripe along the top, and the selected look (a white ring
// with a purple hairline). `trace` adds the note's outline to the path (a
// pill for guitar, other shapes for drums); `box` is where it sits. Tap and
// HOPO are guitar's own marks: a tap is hollow with a cyan edge, a HOPO has
// a white dot, like the cap of the highway's HOPO gem. `stripe: false`
// leaves out the lit stripe (the purple hairline then follows the outline)
// for shapes too small to carry one.
export function paintNoteBody(ctx, trace, box, color, { selected = false, tap = false, hopo = false, dark = false, purple = "#4a4585", stripe = true } = {}) {
  const { x, y, w, h } = box;
  const fillColor = color;
  const tapOutline = dark ? "#8af3ff" : "#0f92b3";
  const grad = ctx.createLinearGradient(0, y, 0, y + h);
  grad.addColorStop(0, alpha(fillColor, tap ? 0.68 : 0.98));
  grad.addColorStop(1, alpha(fillColor, tap ? 0.38 : 0.72));
  ctx.fillStyle = grad;
  ctx.beginPath();
  trace(ctx);
  ctx.fill();
  ctx.strokeStyle = selected ? "#ffffff" : tap ? tapOutline : "rgba(0,0,0,0.28)";
  ctx.lineWidth = selected ? 2.5 : tap ? 2.2 : 1;
  ctx.stroke();
  if (hopo) {
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(x + w / 2, y + h / 2 + 1, Math.max(2.5, Math.min(w, h) * 0.24), 0, Math.PI * 2);
    ctx.fill();
  }
  if (!stripe) {
    // No stripe to carry the purple hairline: it goes along the outline itself.
    if (selected) {
      ctx.strokeStyle = alpha(purple, dark ? 0.95 : 0.85);
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    return;
  }
  ctx.fillStyle = tap ? "rgba(255,255,255,0.12)" : "rgba(255,255,255,0.22)";
  drawRoundRect(ctx, x + 3, y + 3, w - 6, 3, 3);
  if (selected) {
    ctx.strokeStyle = alpha(purple, dark ? 0.95 : 0.85);
    ctx.lineWidth = 1;
    ctx.stroke();
  }
}

function regionAtY(L, y) {
  if (y < SECTION_ROW_H) return { type: "sections" };
  if (y < SECTION_ROW_H + BAR_ROW_H) return { type: "bars" };
  if (y < L.spY) {
    const row = Math.max(0, Math.min(OPEN_ROW, Math.floor((y - L.rulerH) / L.laneH)));
    return { type: "note", lane: row === OPEN_ROW ? "open" : row };
  }
  if (y < L.soloY) return { type: "sp" };
  return { type: "solo" };
}

// The picked areas as a drag in progress would leave them, or null when no
// drag is changing them. `active` is the area being moved or stretched and
// `origin` where a moved one started; the roll and the song strip draw both.
function selectionPreview(drag, bars, regions) {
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

function laneCenterY(L, lane) {
  return L.rulerH + rowOf(lane) * L.laneH + L.laneH / 2;
}

export default function PianoRollEditor({
  project,
  mode = "edit",
  bars = [],
  sections = [],
  regions = [],
  onPickSection,
  onBoxSelect,
  onClearSelection,
  onSetSelection,
  onPreviewSelection,
  songEndTick = 0,
  pending = null,
  loops = [],
  activeLoop = -1,
  loopMarks = NO_MARKS,
  onSetLoopMarks,
  apiRef,
  onViewChange,
  playheadStore,
  snap,
  playing,
  onSeek,
  phrasesFrom = "",
  noteKinds = null,
  newType = "strum",
  newNoteKind = null,
  paste = null,
}) {
  const { editor, applyEditorChange } = project;
  // The star power and solo strips stay editable but dim, with a note on
  // where they come from, when the final chart takes them from another take.
  const phraseName = phrasesFrom ? DIFF[phrasesFrom]?.name || phrasesFrom : "";
  const spNote = phraseName ? t("Final chart uses {difficulty}'s star power", { difficulty: phraseName }) : "";
  const soloNote = phraseName ? t("Final chart uses {difficulty}'s solos", { difficulty: phraseName }) : "";
  const phraseNoteRef = useRef({ spNote, soloNote });
  phraseNoteRef.current = { spNote, soloNote };
  const playhead = usePlayhead(playheadStore);
  const doc = editor.doc;
  const {
    pxPerBeat, pxPerTick, layout, rootRef, containerRef, canvasRef, scrollLeftRef, pxPerBeatRef, layoutRef, docRef,
    drawRef, scheduleDraw, onScroll, toLocal,
  } = useRollFrame({
    doc,
    unitFor: laneHeightFor,
    layoutFor,
    fit: (width) => Math.max(32, Math.min(72, Math.round(width / 32))),
    apiRef,
    onViewChange,
  });
  const dragRef = useRef(null);
  const hoverRef = useRef(null);
  const pointerRef = useRef(null);

  // Fresh-prop refs so the once-bound pointer handlers never read stale state.
  const editorRef = useRef(editor);
  const viewRef = useRef({ mode, bars, sections, regions, pending, loops, activeLoop, loopMarks, songEnd: 0, noteKinds, newType, newNoteKind, paste });
  const snapRef = useRef(snap);
  const gemCacheRef = useRef(null);
  const playheadRef = useRef(playhead);
  editorRef.current = editor;
  snapRef.current = snap;
  playheadRef.current = playhead;
  viewRef.current = { mode, bars, sections, regions, pending, loops, activeLoop, loopMarks, songEnd: songEndBarTick(bars, songEndTick), noteKinds, newType, newNoteKind, paste };

  // The stem picked on the stage, drawn faintly behind the lanes.
  const stems = useStageStems(project, {
    takeLead: Number(project.audioLeadInSeconds) || 0,
    chartOffset: Number(project.track?.song?.offset) || 0,
    audio: false,
  });
  const stemStyle = stemStyleFor(useStemStyles(), stems.stemGraph?.ids);
  const stemRef = useRef(null);
  stemRef.current = stems.stemGraph;
  const stemStyleRef = useRef(stemStyle);
  stemStyleRef.current = stemStyle;

  const resolution = doc?.resolution || 192;

  const snapTick = useCallback(
    (tick) => {
      const step = snapTicks(docRef.current?.resolution || 192, snapRef.current);
      if (!step) return Math.max(0, Math.round(tick));
      return Math.max(0, Math.round(tick / step) * step);
    },
    []
  );

  const lastTick = (() => {
    if (!doc) return resolution * 16;
    let max = resolution * 8;
    for (const note of doc.notes) {
      const sustain = Math.max(0, ...Object.values(note.sustainsByLane), 0);
      max = Math.max(max, note.tick + sustain);
    }
    for (const range of doc.ranges) max = Math.max(max, range.endTick);
    if (doc.durationSec) max = Math.max(max, doc.tempoMap.secondsToTick(doc.durationSec));
    return max + resolution * 8;
  })();
  const contentWidth = Math.max(1200, lastTick * pxPerTick);

  // Where each picked area's "to the end" arrow sits (canvas x). An area that
  // already reaches the end, or has a neighbour too close behind it, has none.
  function extendChips() {
    const view = viewRef.current;
    const activeDoc = docRef.current;
    if (view.mode !== "regen" || !activeDoc) return [];
    const ppt = pxPerBeatRef.current / (activeDoc.resolution || 192);
    const toX = (tick) => tick * ppt - scrollLeftRef.current;
    const out = [];
    view.regions.forEach((region, index) => {
      if (region.endTick >= view.songEnd) return;
      const x = toX(region.endTick) + EXTEND_GAP;
      const next = view.regions[index + 1];
      if (next && toX(next.startTick) < x + EXTEND_W + 6) return;
      out.push({ index, x });
    });
    return out;
  }

  // ---- drawing ----
  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    const activeDoc = docRef.current;
    if (!canvas || !container || !activeDoc) return;
    const L = layoutRef.current;
    const view = viewRef.current;
    const scrollLeft = scrollLeftRef.current;
    const ppt = pxPerBeatRef.current / (activeDoc.resolution || 192);
    const viewW = container.clientWidth || 1;
    const editorH = L.editorH;
    const ctx = sizeRollCanvas(canvas, viewW, L.totalH, scrollLeft);
    if (!ctx) return;
    const c = readRollColors(canvas);
    const { dark, surface, textDim, purple, purpleBri, orange } = c;

    const tickToX = (tick) => tick * ppt - scrollLeft;
    const startTick = scrollLeft / ppt;
    const endTick = (scrollLeft + viewW) / ppt;
    // Note selection belongs to the Edit tab; Inpaint doesn't show it.
    const sel = new Set(view.mode === "edit" ? editorRef.current.selectedNoteIds : []);
    const rangeSel = new Set(view.mode === "edit" ? editorRef.current.selectedRangeIds : []);
    const drag = dragRef.current;
    const pendingJob = view.pending;
    const inPending = (tick) => pendingJob?.regions.some((r) => tick >= r.startTick && tick < r.endTick);

    paintBackdrop(ctx, c, viewW, L, L.laneH, ROWS);

    drawStemWave(ctx, stemRef.current, stemStyleRef.current, activeDoc.tempoMap, tickToX, startTick, endTick, L.rulerH, 5 * L.laneH, dark);

    paintGrid(ctx, c, tickToX, startTick, endTick, ppt, activeDoc.resolution, snapTicks(activeDoc.resolution, snapRef.current), view.bars, L.rulerH, editorH);

    // Redo regions: selected (solid purple) and in-flight (sweeping).
    const drawRegionBand = (region, fill, edge) => {
      const x = tickToX(region.startTick);
      const w = (region.endTick - region.startTick) * ppt;
      if (x > viewW || x + w < 0) return;
      ctx.fillStyle = fill;
      ctx.fillRect(x, L.rulerH, w, L.noteAreaH);
      ctx.fillStyle = edge;
      ctx.fillRect(x, L.rulerH, 2, L.noteAreaH);
      ctx.fillRect(x + w - 2, L.rulerH, 2, L.noteAreaH);
    };
    const preview = selectionPreview(drag, view.bars, view.regions);
    const shownRegions = preview?.regions || view.regions;
    // While an area is being moved or stretched it turns a lighter lilac,
    // and a dashed outline stays where a moved one started.
    const lifted = mixWithWhite(purpleBri, 0.4);
    const isLifted = (region) => Boolean(preview?.active && regionsOverlap(region, preview.active));
    for (const region of shownRegions) {
      if (isLifted(region)) drawRegionBand(region, alpha(lifted, dark ? 0.34 : 0.3), lifted);
      else drawRegionBand(region, alpha(purpleBri, dark ? 0.24 : 0.14), alpha(purpleBri, 0.9));
    }
    const drawOrigin = (top, height) => {
      if (!preview?.origin) return;
      const x = tickToX(preview.origin.startTick);
      const w = (preview.origin.endTick - preview.origin.startTick) * ppt;
      ctx.strokeStyle = alpha(purpleBri, 0.85);
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(Math.round(x) + 1.5, top + 1.5, Math.round(w) - 3, height - 3);
      ctx.setLineDash([]);
    };
    drawOrigin(L.rulerH, L.noteAreaH);
    if (pendingJob) {
      const now = performance.now();
      for (const region of pendingJob.regions) {
        drawRegionBand(region, alpha(orange, dark ? 0.1 : 0.08), alpha(orange, 0.9));
        const x = tickToX(region.startTick);
        const w = (region.endTick - region.startTick) * ppt;
        const sweep = x + ((now / 900) % 1) * w;
        const grad = ctx.createLinearGradient(sweep - 60, 0, sweep + 60, 0);
        grad.addColorStop(0, alpha(orange, 0));
        grad.addColorStop(0.5, alpha(orange, dark ? 0.22 : 0.16));
        grad.addColorStop(1, alpha(orange, 0));
        ctx.fillStyle = grad;
        ctx.fillRect(Math.max(x, sweep - 60), L.rulerH, Math.min(120, x + w - Math.max(x, sweep - 60)), L.noteAreaH);
      }
    }
    // What a paint stroke (or a click, on hover) would add or remove.
    const eraseRed = "#e5484d";
    const drawPaintHint = (span, erase) => {
      const x = tickToX(span.startTick);
      const w = (span.endTick - span.startTick) * ppt;
      if (x > viewW || x + w < 0) return;
      ctx.fillStyle = erase ? alpha(eraseRed, dark ? 0.2 : 0.14) : alpha(purpleBri, dark ? 0.14 : 0.1);
      ctx.fillRect(x, L.rulerH, w, L.noteAreaH);
      if (w < 18) return;
      const cx = x + w / 2;
      const cy = L.rulerH + 12;
      ctx.fillStyle = erase ? eraseRed : purpleBri;
      ctx.beginPath();
      ctx.arc(cx, cy, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#fff";
      ctx.fillRect(cx - 4, cy - 1, 8, 2);
      if (!erase) ctx.fillRect(cx - 1, cy - 4, 2, 8);
    };
    // Only Inpaint's unpicking washes the lanes; the Edit tab's loop mark
    // shows its erase in the ruler alone, as on the other rolls.
    if (drag?.kind === "paint" && drag.erase && drag.moved) {
      drawPaintHint(snapSpanToBars(view.bars, drag.anchorTick, drag.curTick), true);
    } else if (!drag && hoverRef.current?.paint) {
      drawPaintHint(hoverRef.current.paint, hoverRef.current.paint.erase);
    }

    // Range bands (star power / solo) drawn behind notes plus on their lanes.
    const drawRange = (range, color, laneY, laneH) => {
      const x = tickToX(range.startTick);
      const w = (range.endTick - range.startTick) * ppt;
      const selected = rangeSel.has(range.id);
      const visibleW = Math.max(1, w);
      ctx.fillStyle = alpha(color, dark ? 0.12 : 0.09);
      ctx.fillRect(x, L.rulerH, w, L.noteAreaH);
      const grad = ctx.createLinearGradient(0, laneY, 0, laneY + laneH);
      grad.addColorStop(0, alpha(color, selected ? 0.48 : 0.34));
      grad.addColorStop(1, alpha(color, selected ? 0.30 : 0.20));
      ctx.fillStyle = grad;
      drawRoundRect(ctx, x, laneY + 3, visibleW, laneH - 6, 5);
      ctx.strokeStyle = color;
      ctx.lineWidth = selected ? 2 : 1;
      ctx.strokeRect(Math.round(x) + 0.5, laneY + 3.5, Math.round(visibleW), laneH - 7);
    };
    // The final chart takes its star power and solos from another take: dim.
    ctx.globalAlpha = phraseNoteRef.current.spNote ? 0.4 : 1;
    for (const range of activeDoc.ranges) {
      if (drag?.kind === "erase" && drag.rangeIds?.has(range.id)) continue;
      const drawData = drag?.kind === "erase" && drag.rangeCuts?.has(range.id)
        ? { ...range, endTick: drag.rangeCuts.get(range.id) }
        : range;
      if (drawData.endTick <= drawData.startTick) continue;
      if (drawData.endTick < startTick || drawData.startTick > endTick) continue;
      if (drawData.kind === "starPower") drawRange(drawData, SP_COLOR, L.spY, SP_H);
      else drawRange(drawData, SOLO_COLOR, L.soloY, SOLO_H);
    }
    ctx.globalAlpha = 1;
    if (phraseNoteRef.current.spNote) {
      paintStripNote(ctx, c, phraseNoteRef.current.spNote, L.spY, SP_H);
      paintStripNote(ctx, c, phraseNoteRef.current.soloNote, L.soloY, SOLO_H);
    }

    // Notes (with live drag transform applied).
    const moveDelta = drag?.kind === "move" ? { tick: drag.deltaTick, lane: drag.deltaLane } : null;
    const sustainOverride = drag?.kind === "sustain" ? { id: drag.noteId, sustain: drag.sustain } : null;
    const eraseOverride = drag?.kind === "erase" ? drag : null;
    const gems = gemWidths(gemCacheRef, activeDoc.notes, ppt, L.noteW);
    const drawNoteHead = (x, y, color, selected, kind, w = L.noteW) => {
      const h = L.headH;
      paintNoteBody(
        ctx,
        (c) => c.roundRect(x - w / 2, y - h / 2, w, h, Math.min(6, w / 2)),
        { x: x - w / 2, y: y - h / 2, w, h },
        color,
        { selected, tap: kind === "tap", hopo: kind === "hopo", dark, purple },
      );
    };
    // The open note: a slim bar down through the frets into its own row.
    const drawOpenBar = (x, selected, kind, w) => {
      const barW = Math.max(6, Math.round(L.noteW * 0.5));
      ctx.fillStyle = alpha(OPEN_COLOR, 0.9);
      ctx.strokeStyle = selected ? "#fff" : kind === "tap" ? (dark ? "#8af3ff" : "#0f92b3") : "rgba(0,0,0,0.3)";
      ctx.lineWidth = selected ? 2.5 : kind === "tap" ? 2.2 : 1;
      drawRoundRect(ctx, x - barW / 2, L.rulerH + 4, barW, L.noteAreaH - 8, barW / 2);
      ctx.stroke();
      drawNoteHead(x, laneCenterY(L, "open"), OPEN_COLOR, selected, kind, w);
    };
    // The sustain handle: a grip just past a note's right end.
    const drawHandle = (x, cy) => {
      ctx.fillStyle = dark ? "#ffffff" : "#2b2f4d";
      drawRoundRect(ctx, x + 2, cy - L.headH / 2 + 3, 4, L.headH - 6, 2);
    };
    const kindOf = (note) => view.noteKinds?.get(note.id)?.kind || (note.tap ? "tap" : "strum");
    const sustainFor = (note, lane) => {
      if (eraseOverride?.sustainCuts?.has(note.id)) return eraseOverride.sustainCuts.get(note.id);
      if (sustainOverride?.id === note.id) return sustainOverride.sustain;
      return note.open ? note.sustainsByLane.open || 0 : note.sustainsByLane[lane] || 0;
    };
    const drawNote = (note) => {
      if (eraseOverride?.noteIds?.has(note.id)) return;
      const moved = moveDelta && sel.has(note.id);
      const baseTick = note.tick + (moved ? moveDelta.tick : 0);
      const headX = tickToX(baseTick);
      if (headX < -200 || headX > viewW + 200) return;
      const selected = sel.has(note.id);
      const kind = kindOf(note);
      if (note.open) {
        const sustain = sustainFor(note, "open");
        if (sustain > 0) {
          ctx.fillStyle = alpha(OPEN_COLOR, 0.22);
          drawRoundRect(ctx, headX, L.rulerH + 4, sustain * ppt, L.noteAreaH - 8, 4);
        }
        drawOpenBar(headX, selected, kind, gems.get(`${note.id}:open`));
        if (selected) drawHandle(Math.max(headX + (gems.get(`${note.id}:open`) ?? L.noteW) / 2, headX + sustain * ppt), laneCenterY(L, "open"));
        return;
      }
      const cut = eraseOverride?.laneCuts?.get(note.id);
      for (const lane of note.lanes) {
        if (cut?.has(lane)) continue;
        const drawLane = moved ? Math.max(0, Math.min(4, lane + moveDelta.lane)) : lane;
        const cy = laneCenterY(L, drawLane);
        const sustain = sustainFor(note, lane);
        if (sustain > 0) {
          const tailGrad = ctx.createLinearGradient(headX, 0, headX + sustain * ppt, 0);
          tailGrad.addColorStop(0, alpha(LANE_COLORS[drawLane], 0.58));
          tailGrad.addColorStop(1, alpha(LANE_COLORS[drawLane], 0.24));
          ctx.fillStyle = tailGrad;
          drawRoundRect(ctx, headX, cy - L.tailH / 2, sustain * ppt, L.tailH, L.tailH / 2);
        }
        drawNoteHead(headX, cy, LANE_COLORS[drawLane], selected, kind, gems.get(`${note.id}:${lane}`));
        if (selected && !moved) drawHandle(Math.max(headX + (gems.get(`${note.id}:${lane}`) ?? L.noteW) / 2, headX + sustain * ppt), cy);
      }
    };
    // Areas being regenerated show only the notes streaming in.
    for (const note of activeDoc.notes) if (!(pendingJob && inPending(note.tick))) drawNote(note);
    for (const note of pendingJob?.notes || []) drawNote(note);

    // A paste being placed: the copied notes, faint, from where the pointer
    // (or the playhead) puts the first one, with their sustains.
    if (view.paste) {
      const from = view.paste.pos.current;
      ctx.globalAlpha = PASTE_ALPHA;
      for (const item of view.paste.items) {
        const x = tickToX(from + item.tick);
        if (x < -200 || x > viewW + 200) continue;
        const kind = item.kind || (item.tap ? "tap" : "strum");
        if (item.open) {
          const sustain = item.sustainsByLane?.open || 0;
          if (sustain > 0) {
            ctx.fillStyle = alpha(OPEN_COLOR, 0.22);
            drawRoundRect(ctx, x, L.rulerH + 4, sustain * ppt, L.noteAreaH - 8, 4);
          }
          drawOpenBar(x, false, kind);
          continue;
        }
        for (const lane of item.lanes) {
          const cy = laneCenterY(L, lane);
          const sustain = item.sustainsByLane?.[lane] || 0;
          if (sustain > 0) {
            ctx.fillStyle = alpha(LANE_COLORS[lane], 0.45);
            drawRoundRect(ctx, x, cy - L.tailH / 2, sustain * ppt, L.tailH, L.tailH / 2);
          }
          drawNoteHead(x, cy, LANE_COLORS[lane], false, kind);
        }
      }
      ctx.globalAlpha = 1;
      // Where the first note lands, a line down the lanes.
      const anchorX = tickToX(from);
      ctx.strokeStyle = alpha(purpleBri, 0.8);
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(anchorX, L.rulerH);
      ctx.lineTo(anchorX, L.rulerH + L.noteAreaH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Ghost note under the pointer: where a click would add one.
    const hover = hoverRef.current;
    if (!drag && !view.paste && hover?.ghost) {
      const { tick, lane } = hover.ghost;
      const x = tickToX(tick);
      const kind = view.newNoteKind ? view.newNoteKind(tick, lane) : "strum";
      ctx.globalAlpha = GHOST_ALPHA;
      if (lane === "open") drawOpenBar(x, false, kind);
      else drawNoteHead(x, laneCenterY(L, lane), LANE_COLORS[lane], false, kind);
      ctx.globalAlpha = 1;
    }
    // The sustain handle on the hovered note's right end.
    if (!drag && !view.paste && hover?.handle) drawHandle(hover.handle.x, hover.handle.cy);

    // Pending range preview.
    if (drag?.kind === "range") {
      const x = tickToX(Math.min(drag.startTick, drag.curTick));
      const w = Math.abs(drag.curTick - drag.startTick) * ppt;
      ctx.fillStyle = alpha(drag.kind2 === "solo" ? SOLO_COLOR : SP_COLOR, 0.24);
      ctx.fillRect(x, L.rulerH, w, L.noteAreaH);
    }

    // Pending box-select preview.
    if (drag?.kind === "boxSelect") paintBoxSelect(ctx, c, drag, L.rulerH, L.spY);

    // Ruler: section row on top, bar numbers below.
    paintRulerBase(ctx, c, viewW);

    // Regenerated areas get an orange edge along the top of the lanes (faint
    // while showing the original). Tries are switched from the side panel.
    for (const redo of activeDoc.redos || []) {
      const x = tickToX(redo.region.startTick);
      const w = (redo.region.endTick - redo.region.startTick) * ppt;
      if (x > viewW || x + w < 0) continue;
      ctx.fillStyle = alpha(orange, redo.active < 0 ? 0.35 : 0.95);
      ctx.fillRect(x, L.rulerH, w, 4);
    }

    paintSections(ctx, c, view.sections, tickToX, viewW, shownRegions);

    // Bar numbers; thin out when bars get narrow.
    const every = startBarNumbers(ctx, view.bars, activeDoc.resolution, ppt);
    drawOrigin(SECTION_ROW_H, BAR_ROW_H);
    const marks = view.mode === "edit" ? view.loopMarks : NO_MARKS;
    const markDrag = isLoopMarkDrag(drag) ? drag : null;
    const shownMarks = markDrag ? (loopMarkPreview(markDrag, view.bars, marks) || marks) : marks;
    for (const region of shownRegions) paintPickBlock(ctx, region, tickToX, isLifted(region) ? lifted : alpha(purpleBri, 0.9));
    for (const mark of shownMarks) paintPickBlock(ctx, mark, tickToX, alpha(purpleBri, 0.9));
    paintBarNumbers(ctx, c, view.bars, tickToX, viewW, every, shownMarks.length ? markNumberColor(c, shownMarks) : (barTick) => {
      const selected = shownRegions.some((r) => barTick >= r.startTick && barTick < r.endTick);
      const onLifted = selected && preview?.active && barTick >= preview.active.startTick && barTick < preview.active.endTick;
      return onLifted ? "#2b2f4d" : selected ? "#fff" : textDim;
    });

    // Loop brackets along the bottom of the bar row; the playing one is
    // solid, the others wait faintly. A mark's own loop shows under its block,
    // and hides while the mark is dragged (the loop isn't there yet).
    view.loops.forEach((loop, index) => {
      if (markDrag && marks.some((mark) => sameSpan(loop, mark))) return;
      paintLoopBracket(ctx, loop, tickToX, viewW, index === view.activeLoop ? orange : alpha(orange, 0.4));
    });
    for (const mark of shownMarks) paintPickGrips(ctx, mark, tickToX, viewW, purpleBri);

    // Grips on the selection's ends in the bar row, where nothing covers
    // them: drag one to stretch the span, drag the span itself to move it.
    for (const region of shownRegions) paintPickGrips(ctx, region, tickToX, viewW, purpleBri);

    // "To the end" arrows. Hovering one outlines what it would add.
    if (!drag) {
      const hoverExtend = hoverRef.current?.extend;
      extendChips().forEach(({ index, x }) => {
        const on = hoverExtend === index;
        if (on) {
          const from = tickToX(view.regions[index].endTick);
          const to = tickToX(view.songEnd);
          ctx.fillStyle = alpha(purpleBri, dark ? 0.12 : 0.08);
          ctx.fillRect(from, L.rulerH, to - from, L.noteAreaH);
          ctx.strokeStyle = alpha(purpleBri, 0.9);
          ctx.lineWidth = 1.5;
          ctx.setLineDash([6, 4]);
          ctx.strokeRect(Math.round(from) + 0.5, SECTION_ROW_H + 2.5, Math.round(to - from) - 1, L.rulerH - SECTION_ROW_H + L.noteAreaH - 4);
          ctx.setLineDash([]);
        }
        ctx.fillStyle = on ? purpleBri : surface;
        drawRoundRect(ctx, x, SECTION_ROW_H + 2, EXTEND_W, BAR_ROW_H - 4, 6);
        ctx.strokeStyle = purpleBri;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        const cy = SECTION_ROW_H + BAR_ROW_H / 2;
        const cx = x + EXTEND_W / 2;
        ctx.strokeStyle = on ? "#fff" : purpleBri;
        ctx.lineWidth = 2;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(cx - 6, cy);
        ctx.lineTo(cx + 2, cy);
        ctx.moveTo(cx - 1, cy - 3.5);
        ctx.lineTo(cx + 2.5, cy);
        ctx.lineTo(cx - 1, cy + 3.5);
        ctx.moveTo(cx + 5.5, cy - 5);
        ctx.lineTo(cx + 5.5, cy + 5);
        ctx.stroke();
        ctx.lineCap = "butt";
      });
    }

    // Playhead.
    const playTick = activeDoc.tempoMap.secondsToTick(playheadRef.current.time);
    paintPlayhead(ctx, c, tickToX(playTick), viewW, editorH);
  }, []);

  drawRef.current = draw;

  // Redraw on any state that affects the picture.
  const theme = useAppTheme();
  useEffect(() => {
    scheduleDraw();
  }, [stems.stemGraph, stemStyle, doc, editor.revision, editor.selectedNoteIds, editor.selectedRangeIds, playhead, snap, pxPerBeat, layout, mode, bars, sections, regions, pending, loops, activeLoop, loopMarks, theme, spNote, soloNote, noteKinds, newType, paste, scheduleDraw]);

  // Keep the sweep animating while a redo is in flight.
  useEffect(() => {
    if (!pending) return undefined;
    let frame = 0;
    const tick = () => {
      draw();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [pending, draw]);

  // Follow the playhead while playing. Paused, the view goes to it when the
  // time moves out of sight (song map, keys, wheel), so a click in the roll
  // never slides it, and scrolling the roll by hand leaves it where it is. Held off
  // during an active drag gesture.
  const followedTimeRef = useRef(NaN);
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !doc || dragRef.current) return;
    const moved = playhead.time !== followedTimeRef.current;
    followedTimeRef.current = playhead.time;
    if (!playing && !moved) return;
    const playTick = doc.tempoMap.secondsToTick(playhead.time);
    const px = playTick * pxPerTick - container.scrollLeft;
    const viewW = container.clientWidth;
    const [lo, hi] = playing ? [0.15, 0.75] : [0, 1];
    if (px < viewW * lo || px > viewW * hi) {
      container.scrollLeft = Math.max(0, playTick * pxPerTick - viewW * 0.3);
    }
  }, [playhead, playing, doc, pxPerTick]);

  // ---- pointer interactions ----
  const xToTick = (x) => Math.max(0, (scrollLeftRef.current + x) / pxPerTick);
  const xOfTick = (tick) => tick * pxPerTick - scrollLeftRef.current;
  const timeAtTick = (tick) => doc.tempoMap.tickToSeconds(tick);

  // `placing`: a click may add a note, so on a grid whose step is narrower
  // than the gem a note only counts when the pointer's grid spot is its own.
  const hitTest = (localX, localY, placing = false) => {
    const activeDoc = docRef.current;
    const L = layoutRef.current;
    const ppt = pxPerBeatRef.current / (activeDoc.resolution || 192);
    const tickToX = (tick) => tick * ppt - scrollLeftRef.current;
    // Ranges on their dedicated strips (with edge resize handles).
    const region = regionAtY(L, localY);
    if (region.type === "sp" || region.type === "solo") {
      const kind = region.type === "sp" ? "starPower" : "solo";
      for (const range of activeDoc.ranges) {
        if (range.kind !== kind) continue;
        const x1 = tickToX(range.startTick);
        const x2 = tickToX(range.endTick);
        if (localX >= x1 - EDGE_GRAB && localX <= x2 + EDGE_GRAB) {
          if (Math.abs(localX - x1) <= EDGE_GRAB) return { range, part: "start" };
          if (Math.abs(localX - x2) <= EDGE_GRAB) return { range, part: "end" };
          return { range, part: "body" };
        }
      }
      return null;
    }
    if (region.type !== "note") return null;
    const gems = gemWidths(gemCacheRef, activeDoc.notes, ppt, L.noteW);
    const step = placing ? snapTicks(activeDoc.resolution || 192, snapRef.current) : 0;
    const pointerSpot = step ? snapTick(xToTick(localX)) : 0;
    let tailHit = null;
    // Open notes are picked in their own row only, like the drums' kick.
    for (const note of activeDoc.notes) {
      const headX = tickToX(note.tick);
      if (headX < localX - L.noteW - SUSTAIN_GRAB - 8 && !Object.values(note.sustainsByLane).some((len) => len > 0)) continue;
      const lanes = note.open ? ["open"] : note.lanes;
      for (const lane of lanes) {
        const cy = laneCenterY(L, lane);
        if (Math.abs(localY - cy) > L.laneH / 2 - 2) continue;
        const sustain = note.sustainsByLane[lane] || 0;
        const gemW = gems.get(`${note.id}:${lane}`) ?? L.noteW;
        const headRight = headX + gemW / 2;
        // Crowded: the grid's step is within the gem's (or its handle's) reach.
        const other = step > 0 && pointerSpot !== snapTick(note.tick);
        const spotIsOther = other && step * ppt < gemW + 2;
        const handleCrowded = other && step * ppt < gemW + 2 * SUSTAIN_GRAB;
        const tailEndX = (note.tick + sustain) * ppt - scrollLeftRef.current;
        const endX = Math.max(headRight, tailEndX);
        // The head moves the note; the handle just past its right end (or
        // the sustain's) stretches it, outside the head so it never steals
        // a move.
        if (Math.abs(localX - headX) <= gemW / 2 + 1) {
          if (spotIsOther) continue;
          return { note, part: "head", lane, endX, cy };
        }
        // On a fine grid a note without a sustain has no handle over the
        // spots near it, so the spot just behind it takes a new note.
        const grab = handleCrowded && sustain <= 0 ? 0 : SUSTAIN_GRAB;
        // A head anywhere under the pointer beats a handle.
        if (!tailHit && localX > headRight && localX <= endX + grab) tailHit = { note, part: "tail", lane, endX, cy };
      }
    }
    return tailHit;
  };

  const noteIdsInBox = (drag) => {
    const activeDoc = docRef.current;
    if (!activeDoc) return [];
    const L = layoutRef.current;
    const ppt = pxPerBeatRef.current / (activeDoc.resolution || 192);
    const left = Math.min(drag.startX, drag.curX);
    const right = Math.max(drag.startX, drag.curX);
    const top = Math.max(L.rulerH, Math.min(drag.startY, drag.curY));
    const bottom = Math.min(L.spY, Math.max(drag.startY, drag.curY));
    if (right - left < BOX_SELECT_MIN_DRAG || bottom - top < BOX_SELECT_MIN_DRAG) return [];

    const tickToX = (tick) => tick * ppt - scrollLeftRef.current;
    const ids = [];
    for (const note of activeDoc.notes) {
      const x = tickToX(note.tick);
      if (x + L.noteW / 2 < left || x - L.noteW / 2 > right) continue;
      const hitLane = (note.open ? ["open"] : note.lanes).some((lane) => {
        const cy = laneCenterY(L, lane);
        const headTop = cy - L.headH / 2;
        const headBottom = cy + L.headH / 2;
        return headBottom >= top && headTop <= bottom;
      });
      if (hitLane) ids.push(note.id);
    }
    return ids;
  };

  const markEraseRange = (drag, range, localX) => {
    if (drag.rangeIds.has(range.id)) return false;
    const endTick = snapTick(xToTick(localX));
    if (endTick <= range.startTick) {
      drag.rangeIds.add(range.id);
      drag.rangeCuts.delete(range.id);
      drag.changed = true;
      return true;
    }
    if (endTick >= range.endTick) return false;
    const current = drag.rangeCuts.get(range.id);
    if (current == null || endTick < current) {
      drag.rangeCuts.set(range.id, endTick);
      drag.changed = true;
      return true;
    }
    return false;
  };

  const markEraseHit = (drag, localX, localY) => {
    const hit = hitTest(localX, localY);
    if (hit?.range) {
      return markEraseRange(drag, hit.range, localX);
    }
    if (!hit?.note) {
      const region = regionAtY(layoutRef.current, localY);
      if (region.type !== "note") return false;
      const tick = xToTick(localX);
      let changed = false;
      for (const range of docRef.current?.ranges || []) {
        if (tick < range.startTick || tick > range.endTick || drag.rangeIds.has(range.id)) continue;
        changed = markEraseRange(drag, range, localX) || changed;
      }
      return changed;
    }
    if (hit.part === "tail") {
      if (drag.noteIds.has(hit.note.id)) return false;
      const sustain = Math.max(0, snapTick(xToTick(localX)) - hit.note.tick);
      const current = drag.sustainCuts.get(hit.note.id);
      if (current == null || sustain < current) {
        drag.sustainCuts.set(hit.note.id, sustain);
        drag.changed = true;
        return true;
      }
      return false;
    }
    if (drag.noteIds.has(hit.note.id)) return false;
    // A chord loses only the fret under the pointer; its last fret takes it.
    if (!hit.note.open && hit.note.lanes.length > 1) {
      const cut = drag.laneCuts.get(hit.note.id) || new Set();
      if (cut.has(hit.lane)) return false;
      cut.add(hit.lane);
      if (cut.size < hit.note.lanes.length) {
        drag.laneCuts.set(hit.note.id, cut);
        drag.changed = true;
        return true;
      }
      drag.laneCuts.delete(hit.note.id);
    }
    drag.noteIds.add(hit.note.id);
    drag.sustainCuts.delete(hit.note.id);
    drag.changed = true;
    return true;
  };

  const markErasePath = (drag, localX, localY) => {
    const fromX = drag.lastX ?? localX;
    const fromY = drag.lastY ?? localY;
    const dx = localX - fromX;
    const dy = localY - fromY;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / (layoutRef.current.noteW / 2)));
    let changed = false;
    for (let i = 0; i <= steps; i += 1) {
      const step = i / steps;
      changed = markEraseHit(drag, fromX + dx * step, fromY + dy * step) || changed;
    }
    drag.lastX = localX;
    drag.lastY = localY;
    if (changed) scheduleDraw();
  };

  const newEraseDrag = (x, y) => ({ kind: "erase", noteIds: new Set(), laneCuts: new Map(), rangeIds: new Set(), sustainCuts: new Map(), rangeCuts: new Map(), lastX: x, lastY: y, changed: false });

  // Grip of a selected span under the pointer (in the bar row); dragging it
  // stretches or shrinks the span to another bar line.
  const selectionEdgeAt = (x) => {
    const ppt = pxPerBeatRef.current / (docRef.current?.resolution || 192);
    const list = viewRef.current.regions;
    for (let index = 0; index < list.length; index += 1) {
      for (const edge of ["start", "end"]) {
        const edgeTick = edge === "start" ? list[index].startTick : list[index].endTick;
        if (Math.abs(x - (edgeTick * ppt - scrollLeftRef.current)) <= SELECTION_GRAB) return { index, edge };
      }
    }
    return null;
  };

  // Selected span under the pointer, by index.
  const selectionBodyAt = (x) => {
    const tick = xToTick(x);
    const index = viewRef.current.regions.findIndex((r) => tick >= r.startTick && tick < r.endTick);
    return index < 0 ? null : index;
  };

  // Hover feedback: a ghost note where a click would add one (only when
  // nothing is selected, since that click deselects instead), a stretch
  // handle on note ends, and a cursor that says what a drag would do.
  const updateHover = (x, y) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const region = regionAtY(layoutRef.current, y);
    // Placing a paste: the copy follows the pointer along the lanes, on the
    // grid; nothing else lights up.
    const placingPaste = viewRef.current.paste;
    if (placingPaste && region.type !== "sections" && region.type !== "bars") {
      canvas.style.cursor = "copy";
      const at = snapTick(xToTick(x));
      if (hoverRef.current) hoverRef.current = null;
      if (placingPaste.pos.current !== at) {
        placingPaste.pos.current = at;
        scheduleDraw();
      }
      return;
    }
    let next = null;
    let cursor = "default";
    const regen = viewRef.current.mode === "regen";
    const chip = regen && region.type === "bars" ? extendChips().find((c) => x >= c.x && x <= c.x + EXTEND_W) : null;
    if (chip) {
      next = { extend: chip.index };
      cursor = "pointer";
    } else if (region.type === "bars") {
      if (regen) {
        cursor = selectionEdgeAt(x) ? "ew-resize" : selectionBodyAt(x) != null ? "grab" : "pointer";
      } else {
        // The loop mark's grips and body, in Edit.
        const marks = viewRef.current.loopMarks;
        cursor = loopMarkEdgeAt(marks, x, xOfTick) ? "ew-resize" : loopMarkIndexAt(marks, xToTick(x)) >= 0 ? "grab" : "pointer";
      }
    } else if (regen && region.type !== "sections") {
      if (selectionEdgeAt(x)) {
        cursor = "ew-resize";
      } else {
        const tick = xToTick(x);
        const bar = snapSpanToBars(viewRef.current.bars, tick, tick + 1);
        next = { paint: { ...bar, erase: regionsCover(viewRef.current.regions, bar) } };
        cursor = "crosshair";
      }
    } else if (region.type === "note") {
      const hit = hitTest(x, y, true);
      if (hit?.part === "tail") {
        next = { handle: { x: hit.endX, cy: hit.cy } };
        cursor = "ew-resize";
      } else if (hit?.note) {
        next = { handle: { x: hit.endX, cy: hit.cy } };
        cursor = "grab";
      } else {
        const ed = editorRef.current;
        const view = viewRef.current;
        if (!ed.selectedNoteIds.length && !ed.selectedRangeIds.length && !view.regions.length && !view.pending) {
          next = { ghost: { tick: snapTick(xToTick(x)), lane: region.lane } };
          cursor = "pointer";
        }
      }
    } else if (region.type === "sections") {
      cursor = "pointer";
    } else if (region.type === "sp" || region.type === "solo") {
      const hit = hitTest(x, y);
      cursor = hit?.range ? (hit.part === "body" ? "grab" : "ew-resize") : "copy";
    }
    canvas.style.cursor = cursor;
    const prev = hoverRef.current;
    const same = prev?.ghost && next?.ghost
      ? prev.ghost.tick === next.ghost.tick && prev.ghost.lane === next.ghost.lane
      : prev?.handle && next?.handle
        ? prev.handle.x === next.handle.x && prev.handle.cy === next.handle.cy
        : prev?.paint && next?.paint
          ? prev.paint.startTick === next.paint.startTick && prev.paint.erase === next.paint.erase
          : prev?.extend != null && next?.extend != null
            ? prev.extend === next.extend
            : !prev && !next;
    if (!same) {
      hoverRef.current = next;
      scheduleDraw();
    }
  };

  const onPointerLeave = () => {
    pointerRef.current = null;
    if (!hoverRef.current) return;
    hoverRef.current = null;
    scheduleDraw();
  };

  // Switching paste placing on/off updates a stationary pointer's cursor and
  // ghost, and clears stale note handles immediately.
  const pasting = Boolean(paste);
  useEffect(() => {
    hoverRef.current = null;
    if (pointerRef.current && !dragRef.current) {
      updateHover(pointerRef.current.x, pointerRef.current.y);
    } else if (!pasting && canvasRef.current) {
      canvasRef.current.style.cursor = "default";
    }
    scheduleDraw();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pasting]);

  const onPointerDown = (e) => {
    if (!doc || (e.button !== 0 && e.button !== 2)) return;
    canvasRef.current.setPointerCapture(e.pointerId);
    hoverRef.current = null;
    const { x, y } = toLocal(e);
    const region = regionAtY(layoutRef.current, y);
    const tick = xToTick(x);
    const erasing = e.button === 2;
    const regen = mode === "regen";

    // Placing a paste: a click puts it down here, a right-click lets go.
    // The ruler and section row keep working (to go somewhere first).
    if (paste && (erasing || (region.type !== "sections" && region.type !== "bars"))) {
      dragRef.current = { kind: "noop" };
      if (erasing) paste.cancel();
      else paste.commit(snapTick(tick));
      return;
    }

    if (erasing && regen && region.type !== "sections") {
      dragRef.current = { kind: "paint", erase: true, anchorTick: tick, curTick: tick, startX: x, moved: false, clickToggles: true };
      return;
    }
    if (erasing && (regen || region.type === "sections")) {
      dragRef.current = { kind: "noop" };
      return;
    }

    if (region.type === "sections") {
      const section = sections.find((s) => tick >= s.startTick && tick < s.endTick);
      if (section) {
        onPickSection?.(section);
      } else {
        onSeek(timeAtTick(tick));
      }
      dragRef.current = { kind: "noop" };
      return;
    }

    // The Edit tab's bar row: a drag along it marks bars to loop; a plain
    // click still seeks. On the mark itself, grips stretch it and its body
    // moves it.
    if (!regen && region.type === "bars") {
      dragRef.current = loopMarkDragFor(loopMarks, tick, xOfTick, x, erasing);
      if (dragRef.current.kind === "loopMove") canvasRef.current.style.cursor = "grabbing";
      scheduleDraw();
      return;
    }

    // Inpaint tab: grips stretch the selection anywhere; the bar-row block
    // moves it; any other drag (or click) below the ruler picks bars.
    if (regen && region.type !== "bars") {
      const edge = selectionEdgeAt(x);
      if (edge) {
        dragRef.current = { kind: "selectionResize", ...edge, curTick: edge.edge === "start" ? regions[edge.index].startTick : regions[edge.index].endTick };
        scheduleDraw();
        return;
      }
      const erase = regionsCover(regions, snapSpanToBars(bars, tick, tick + 1));
      dragRef.current = { kind: "paint", erase, anchorTick: tick, curTick: tick, startX: x, moved: false, clickToggles: true };
      scheduleDraw();
      return;
    }

    if (region.type === "bars") {
      const chip = extendChips().find((c) => x >= c.x && x <= c.x + EXTEND_W);
      if (chip) {
        onSetSelection?.(extendToEnd(bars, regions, songEndTick, chip.index));
        dragRef.current = { kind: "noop" };
        return;
      }
      const edge = selectionEdgeAt(x);
      if (edge) {
        dragRef.current = { kind: "selectionResize", ...edge, curTick: edge.edge === "start" ? regions[edge.index].startTick : regions[edge.index].endTick };
        scheduleDraw();
        return;
      }
      const index = selectionBodyAt(x);
      if (index != null) {
        dragRef.current = { kind: "selectionMove", index, startTick: tick, curTick: tick, startX: x, moved: false };
        canvasRef.current.style.cursor = "grabbing";
        return;
      }
      dragRef.current = { kind: "paint", erase: false, anchorTick: tick, curTick: tick, startX: x, moved: false };
      return;
    }

    const hit = hitTest(x, y, !erasing);

    // Right button erases whatever the pointer sweeps over.
    if (erasing) {
      const drag = newEraseDrag(x, y);
      markErasePath(drag, x, y);
      dragRef.current = drag;
      return;
    }

    // Range strips: create / resize / move / select.
    if (region.type === "sp" || region.type === "solo") {
      const kind = region.type === "sp" ? "starPower" : "solo";
      if (hit?.range) {
        applyEditorChange({ type: "select", rangeIds: [hit.range.id], additive: e.shiftKey });
        if (hit.part === "body") {
          dragRef.current = { kind: "rangeMove", id: hit.range.id, startTick: tick, origStart: hit.range.startTick, origEnd: hit.range.endTick };
        } else {
          dragRef.current = { kind: "rangeResize", id: hit.range.id, edge: hit.part, otherTick: hit.part === "start" ? hit.range.endTick : hit.range.startTick };
        }
        return;
      }
      dragRef.current = { kind: "range", kind2: kind, startTick: snapTick(tick), curTick: snapTick(tick) };
      return;
    }

    // Note area.
    if (hit?.note) {
      const alreadySelected = editor.selectedNoteIds.includes(hit.note.id);
      if (!alreadySelected || e.shiftKey) {
        applyEditorChange({ type: "select", noteIds: [hit.note.id], additive: e.shiftKey });
      }
      if (hit.part === "tail") {
        dragRef.current = { kind: "sustain", noteId: hit.note.id, headTick: hit.note.tick, sustain: hit.note.sustainsByLane[hit.lane] ?? hit.note.sustainsByLane.open ?? 0 };
      } else {
        const ids = alreadySelected ? editor.selectedNoteIds : [hit.note.id];
        dragRef.current = { kind: "move", ids, grabId: hit.note.id, wasSelected: alreadySelected && !e.shiftKey, startX: x, startY: y, startTick: tick, startLane: region.lane, deltaTick: 0, deltaLane: 0, moved: false };
      }
      return;
    }
    // Empty space: becomes a box select once dragged, otherwise a click
    // (add a note, or deselect if something is selected).
    dragRef.current = { kind: "emptyPress", startX: x, startY: y, curX: x, curY: y, additive: e.shiftKey, tick: snapTick(tick), lane: region.lane };
    scheduleDraw();
  };

  // Tells the screen how a drag would leave the picked areas, so the song
  // strip follows it live. Only sent when the result changes bar-wise.
  const previewKeyRef = useRef("");
  const reportPreview = (drag) => {
    const next = selectionPreview(drag, bars, regions);
    const key = next ? JSON.stringify(next) : "";
    if (key === previewKeyRef.current) return;
    previewKeyRef.current = key;
    onPreviewSelection?.(next);
  };

  const onPointerMove = (e) => {
    const drag = dragRef.current;
    const { x, y } = toLocal(e);
    pointerRef.current = { x, y };
    if (!drag) {
      updateHover(x, y);
      return;
    }
    const tick = xToTick(x);
    if (isLoopMarkDrag(drag)) {
      loopMarkDragMove(drag, tick, bars, x);
      scheduleDraw();
      return;
    }
    if (drag.kind === "emptyPress") {
      if (Math.hypot(x - drag.startX, y - drag.startY) < BOX_SELECT_MIN_DRAG) return;
      drag.kind = "boxSelect";
      drag.moved = true;
    }
    if (drag.kind === "selectionResize") {
      drag.curTick = nearestBarLine(bars, tick);
      reportPreview(drag);
      scheduleDraw();
      return;
    }
    if (drag.kind === "selectionMove" || drag.kind === "paint") {
      drag.curTick = tick;
      drag.moved = drag.moved || Math.abs(x - drag.startX) >= REGION_MIN_DRAG;
      reportPreview(drag);
      scheduleDraw();
      return;
    }
    if (drag.kind === "move") {
      if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < MOVE_MIN_DRAG) return;
      const region = regionAtY(layoutRef.current, y);
      drag.deltaTick = snapTick(tick) - snapTick(drag.startTick);
      // Frets move across the fret rows; an open note stays open.
      const across = region.type === "note" && region.lane !== "open" && drag.startLane !== "open";
      drag.deltaLane = across ? region.lane - drag.startLane : drag.deltaLane;
      drag.moved = true;
      scheduleDraw();
      return;
    }
    if (drag.kind === "sustain") {
      drag.sustain = Math.max(0, snapTick(tick) - drag.headTick);
      scheduleDraw();
      return;
    }
    if (drag.kind === "erase") {
      markErasePath(drag, x, y);
      return;
    }
    if (drag.kind === "boxSelect") {
      drag.curX = x;
      drag.curY = y;
      drag.moved = drag.moved || Math.hypot(drag.curX - drag.startX, drag.curY - drag.startY) >= BOX_SELECT_MIN_DRAG;
      scheduleDraw();
      return;
    }
    if (drag.kind === "range" || drag.kind === "rangeResize" || drag.kind === "rangeMove") {
      drag.curTick = snapTick(tick);
      scheduleDraw();
    }
  };

  const onPointerUp = (e) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    reportPreview(null);
    try {
      canvasRef.current.releasePointerCapture(e.pointerId);
    } catch {
      /* pointer already released */
    }
    if (isLoopMarkDrag(drag)) {
      const spans = loopMarkPreview(drag, bars, loopMarks);
      if (drag.kind === "loopMove") canvasRef.current.style.cursor = "grab";
      if (spans) onSetLoopMarks?.(spans, drag.kind === "loopPaint" && !drag.erase);
      else if (!drag.moved && !drag.erase) {
        // A plain click: move the playhead.
        onSeek(timeAtTick(drag.anchorTick));
      }
    } else if (drag.kind === "selectionResize") {
      onSetSelection?.(resizeRegion(bars, regions, drag.index, drag.edge, drag.curTick));
    } else if (drag.kind === "selectionMove") {
      canvasRef.current.style.cursor = "grab";
      if (drag.moved) onSetSelection?.(moveRegion(bars, regions, drag.index, barIndexAt(bars, drag.curTick) - barIndexAt(bars, drag.startTick)));
      else onSeek(timeAtTick(drag.startTick));
    } else if (drag.kind === "paint") {
      if (drag.moved || drag.clickToggles) {
        onSetSelection?.(paintRegions(bars, regions, drag.anchorTick, drag.curTick, drag.erase));
      } else {
        onSeek(timeAtTick(drag.anchorTick));
      }
    } else if (drag.kind === "move" && drag.moved && (drag.deltaTick || drag.deltaLane)) {
      applyEditorChange({ type: "moveNotes", ids: drag.ids, deltaTick: drag.deltaTick, deltaLane: drag.deltaLane });
    } else if (drag.kind === "move") {
      // A click on one note of a picked group picks that note alone; a click
      // on the only picked note unpicks it.
      if (drag.wasSelected) {
        const many = editorRef.current.selectedNoteIds.length > 1;
        applyEditorChange({ type: "select", noteIds: many ? [drag.grabId] : [] });
      }
    } else if (drag.kind === "sustain") {
      applyEditorChange({ type: "setSustain", id: drag.noteId, sustain: drag.sustain });
    } else if (drag.kind === "emptyPress") {
      const ed = editorRef.current;
      if (ed.selectedNoteIds.length || ed.selectedRangeIds.length || regions.length) {
        onClearSelection?.();
      } else {
        applyEditorChange({ type: "addNote", tick: drag.tick, lane: drag.lane, sustain: 0, kind: viewRef.current.newType });
      }
    } else if (drag.kind === "erase") {
      if (drag.changed) {
        applyEditorChange({
          type: "eraseGesture",
          ids: [...drag.noteIds],
          laneCuts: [...drag.laneCuts].map(([id, lanes]) => ({ id, lanes: [...lanes] })),
          rangeIds: [...drag.rangeIds],
          sustainCuts: [...drag.sustainCuts].map(([id, sustain]) => ({ id, sustain })),
          rangeCuts: [...drag.rangeCuts].map(([id, endTick]) => ({ id, endTick })),
        });
      }
    } else if (drag.kind === "boxSelect") {
      const { x, y } = toLocal(e);
      drag.curX = x;
      drag.curY = y;
      const moved = drag.moved || Math.hypot(drag.curX - drag.startX, drag.curY - drag.startY) >= BOX_SELECT_MIN_DRAG;
      if (moved) onBoxSelect?.(noteIdsInBox(drag), drag.additive);
    } else if (drag.kind === "range") {
      const { x } = toLocal(e);
      const endTick = snapTick(xToTick(x));
      if (Math.abs(endTick - drag.startTick) >= 1) {
        applyEditorChange({ type: "addRange", kind: drag.kind2, startTick: drag.startTick, endTick });
      }
    } else if (drag.kind === "rangeResize") {
      applyEditorChange({ type: "updateRange", id: drag.id, startTick: drag.edge === "start" ? drag.curTick : drag.otherTick, endTick: drag.edge === "end" ? drag.curTick : drag.otherTick });
    } else if (drag.kind === "rangeMove") {
      const delta = drag.curTick - drag.startTick;
      if (delta) applyEditorChange({ type: "updateRange", id: drag.id, startTick: Math.max(0, drag.origStart + delta), endTick: Math.max(0, drag.origEnd + delta) });
    }
    scheduleDraw();
  };

  if (!doc) {
    return <div className="piano-roll-empty">{t("Pick a take and press Edit to open it here.")}</div>;
  }

  return (
    <div className="piano-roll" ref={rootRef}>
      <div className="piano-roll-side" aria-hidden="true">
        <div className="pr-ruler-spacer" style={{ height: layout.rulerH }} />
        {["G", "R", "Y", "B", "O"].map((label, lane) => (
          <div key={label} className="pr-lane-label" style={{ height: layout.laneH, "--lane": LANE_COLORS[lane] }}>
            <span />
          </div>
        ))}
        <div className="pr-lane-label is-bar" style={{ height: layout.laneH, "--lane": OPEN_COLOR }} title={t("Open notes")}>
          <span />
        </div>
        <div className={"pr-strip-label" + (spNote ? " is-dim" : "")} style={{ height: SP_H, color: SP_COLOR }}>SP</div>
        <div className={"pr-strip-label" + (soloNote ? " is-dim" : "")} style={{ height: SOLO_H, color: SOLO_COLOR }}>SOLO</div>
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
            onContextMenu={(e) => e.preventDefault()}
          />
        </div>
      </div>
    </div>
  );
}
