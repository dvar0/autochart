import { useEffect, useRef } from "react";
import { DRUM_COLORS, FRET_COLORS, KICK_COLOR, OPEN_NOTE_COLOR, STEM_COLORS } from "../../data/notePalette.js";
import { sectionKind } from "./edit/editRegions.js";
import { progressAt, STEM_LANES } from "./liveScore.js";

// The song while a run gets ready (liveScore.js): rows of time, read like a
// page. The mix starts as one grey waveform; as the separation gets through
// it, each bar springs apart into five colored lanes, the real stems. Then the
// beat finder makes a pass and leaves its beats under the rows; the diffusion
// beat finder lights one window of the song at a time instead and its beats
// pop in across the window, the surest first, as it commits them. A diffusion
// model (liveDiffusion.js) keeps the board: its writer goes through the song,
// laying down sections and star power while the stems fold back into a quiet
// waveform; then every beat's proposal shows at once, faintly, and settles into
// notes pass by pass, wherever the model is surest. Between passes the
// proposals it is likeliest to set next glow brighter as the next pass nears;
// unsure proposals shimmer and changed ones flash, so the model is seen
// making up its mind; each beat it sets locks in with a flash, the surest
// first. A revision lifts the weak bars' notes out, sweeps the song while it
// checks, and flashes the rewrites that came out different. A drum run's board
// has the same rows with four pad lanes instead of five frets (red on top):
// toms as blocks, cymbals as taller round pills in a lighter shade, and each
// kick a column down the whole row under the pads, as on the highway; a kick
// lands with a thump that pushes out through the row, a cymbal with a ring, a
// tom with a quick strike. Everything moves at the
// real speed of the run; animations only ease what already happened. Draws at
// most 60 times a second, 30 where a frame is costly, and stops when idle: on a
// slow device the board shares the CPU with the run.

// Each lane's mark, on a 24 unit square: filled shapes, rounded lines, and thin
// lines for what only holds the rest up.
export const STEM_ICONS = {
  vocals: {
    fill: "M12 1.5a4.5 4.5 0 0 1 4.5 4.5v5.5a4.5 4.5 0 0 1-9 0V6A4.5 4.5 0 0 1 12 1.5z",
    line: "M4.8 11a7.2 7.2 0 0 0 14.4 0M12 18.5v3.2M8.2 22h7.6",
  },
  guitar: {
    fill: "M14.03 10.55C13.74 10.34 13.32 10.17 12.96 10.15L12.81 10.14C12.45 10.12 11.95 10.16 11.56 10.26L11.41 10.3C11.02 10.4 10.63 10.78 10.45 11.25L9.81 12.87C9.41 13.86 8.53 14.87 7.59 15.38L0.26 19.47C-0.7 20 -0.64 20.57 0.42 20.88L11.63 24.15C12.48 24.4 13.2 24 13.42 23.13L14.5 18.91C14.68 18.23 15.14 17.45 15.67 16.97L20.1 12.89C20.73 12.32 20.58 11.98 19.73 12.02L16.85 12.22C16.23 12.25 15.71 12.13 15.56 11.92L15.33 11.61C15.27 11.53 15.19 11.45 15.12 11.39ZM8.34 19.64L10.86 15.28C10.86 15.28 10.86 15.28 10.86 15.28L12.81 16.4C12.81 16.4 12.81 16.4 12.81 16.4L10.29 20.77C10.29 20.77 10.29 20.77 10.29 20.77L8.34 19.64C8.34 19.64 8.34 19.64 8.34 19.64ZM18.34 3.47C18.25 3.45 18.19 3.38 18.18 3.28L18.08 1.89C18.05 1.62 18.22 1.36 18.48 1.26L22.54 -0.2C23.11 -0.4 23.76 -0.34 24.16 -0.02L24.3 0.1C24.7 0.4 24.68 0.83 24.25 1.14L22.04 2.78C21.67 3.07 21.21 3.37 20.88 3.53L20.35 3.82C20.27 3.86 20.16 3.88 20.07 3.86Z",
    line: "M13.71 12.21L19.37 2.94",
  },
  other: {
    fill: "M3.15 19.84C2.53 18.12 3.79 16.09 5.97 15.3C8.15 14.51 10.42 15.25 11.05 16.96C11.67 18.68 10.41 20.71 8.23 21.5C6.05 22.29 3.78 21.55 3.15 19.84Z",
    line: "M9.95 17.4L9.95 2.6C10.4 6 16.6 6.8 16.6 11.6",
  },
  bass: {
    fill: "M14.94 10.71C14.42 9.1 14.39 7.27 15.34 5.49C17.09 6.92 17.63 8.29 18.04 9.65C18.59 10.9 20.95 9.93 23.25 12.48C25.84 15.36 25.04 18.97 22.81 20.99C20.57 23 16.89 23.42 14.3 20.54C12 17.98 13.5 16.05 12.23 14.89C11.52 14.37 10.74 14.26 9.83 13C11.08 12.33 12.45 11.8 13.41 12.09ZM15.2 17.42L20.06 13.05L21.67 14.84L16.81 19.21ZM2.5 -0.54L3.52 -1.46C3.94 -1.84 4.6 -1.8 4.98 -1.38L6.59 0.41C6.97 0.83 6.94 1.48 6.51 1.86L5.49 2.78C5.07 3.16 4.41 3.13 4.03 2.71L2.42 0.92C2.04 0.5 2.08 -0.16 2.5 -0.54Z",
    line: "M14.18 11.4L4.97 1.17",
  },
  drums: {
    fill: "M5.5 16.6C5.5 13.010050000000001 8.41005 10.100000000000001 12 10.100000000000001C15.58995 10.100000000000001 18.5 13.010050000000001 18.5 16.6C18.5 20.189950000000003 15.58995 23.1 12 23.1C8.41005 23.1 5.5 20.189950000000003 5.5 16.6ZM7.0 16.6C7.0 13.838500000000002 9.2385 11.600000000000001 12 11.600000000000001C14.7615 11.600000000000001 17.0 13.838500000000002 17.0 16.6C17.0 19.3615 14.7615 21.6 12 21.6C9.2385 21.6 7.0 19.3615 7.0 16.6ZM8.1 16.6C8.1 14.44603 9.846029999999999 12.700000000000001 12 12.700000000000001C14.153970000000001 12.700000000000001 15.9 14.44603 15.9 16.6C15.9 18.753970000000002 14.153970000000001 20.5 12 20.5C9.846029999999999 20.5 8.1 18.753970000000002 8.1 16.6ZM5.09 6.75L8.9 4.97C9.54 4.67 10.32 4.95 10.62 5.6L11.34 7.14C11.64 7.79 11.36 8.57 10.71 8.87L6.91 10.64C6.26 10.95 5.48 10.66 5.18 10.02L4.46 8.48C4.16 7.83 4.44 7.05 5.09 6.75ZM18.91 6.75L15.1 4.97C14.46 4.67 13.68 4.95 13.38 5.6L12.66 7.14C12.36 7.79 12.64 8.57 13.29 8.87L17.09 10.64C17.74 10.95 18.52 10.66 18.82 10.02L19.54 8.48C19.84 7.83 19.56 7.05 18.91 6.75ZM-0.77 3.79C-1.11 3.84 -1.19 3.3 -0.85 3.2C0.68 2.58 1.56 1.65 2.55 1.51C3.54 1.37 4.64 2.02 6.28 2.2C6.63 2.2 6.71 2.74 6.36 2.79ZM24.77 3.79C25.11 3.84 25.19 3.3 24.85 3.2C23.32 2.58 22.44 1.65 21.45 1.51C20.46 1.37 19.36 2.02 17.72 2.2C17.37 2.2 17.29 2.74 17.64 2.79Z",
    line: "",
    thin: "M2.7 3L2.7 19.6M2.7 19.6L0.9 23M2.7 19.6L4.5 23M21.3 3L21.3 19.6M21.3 19.6L23.1 23M21.3 19.6L19.5 23",
  },
};
const iconPaths = {};
function stemIcon(name) {
  const icon = STEM_ICONS[name];
  iconPaths[name] ||= { fill: new Path2D(icon.fill), line: new Path2D(icon.line), thin: icon.thin && new Path2D(icon.thin) };
  return iconPaths[name];
}

const INK = "#e8ecfa";
const MIX_COLOR = "rgba(149,160,187,0.42)";
const TIME_COLOR = "#8893b0";
const PANEL_COLOR = "rgba(255,255,255,0.035)";
const HUSH_COLOR = "rgba(149,160,187,0.11)";
const SP_COLOR = "#36c5f0";
const SOLO_COLOR = "#9a6bff";
const REDRAW_COLOR = "198,207,254";

const FRAME_MS = 1000 / 60;
const SLOW_FRAME_MS = 1000 / 30;
const COSTLY_DRAW_MS = 3;
const POP_MS = 380;
const TICK_POP_MS = 300;
const MIX_FADE_MS = 300;
const HUSH_MS = 460;
const NOTE_POP_MS = 300;
const NOTE_SCATTER_MS = 90;
const GHOST_MS = 130;
const FLASH_MS = 700;
const FRESH_MS = 380;
const LIFT_MS = 520;
const CHECK_LOOP_MS = 1500;
const REDRAW_HEX = "#c6cffe";
const SHIMMER_MS = 1700;
// A proposal under this (mean token log-probability) shimmers.
const UNSURE = -0.8;
// How long a step's lock-ins ripple out, at most.
const RIPPLE_MS = 480;
const SWEEP_MS = 520;
const TRACK = 16;
// The stage's top bar (.live-stage-head, 48px) and a little air under it.
const TOP = 54;
const BOTTOM = 14;
const RAIL = 9;
const ICON_PITCH = 11;

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const lerp = (a, b, k) => a + (b - a) * k;
const easeOut = (x) => 1 - (1 - x) ** 3;
const easeOutBack = (x) => {
  const k = x - 1;
  return 1 + 2.2 * k * k * k + 1.2 * k * k;
};

function tint(hex, amount) {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${amount})`;
}

function lighter(hex, amount) {
  const n = Number.parseInt(hex.slice(1), 16);
  const mix = (v) => Math.round(v + (255 - v) * amount);
  return `rgb(${mix((n >> 16) & 255)},${mix((n >> 8) & 255)},${mix(n & 255)})`;
}

function fmtTime(seconds) {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// As many rows as make both the lanes and the time as roomy as they can be.
// A drum or bass run has no section track (those models write no song
// sections), and drum hits come closer together than a guitar's notes, so a
// drum run leans toward more, wider-reaching rows.
function layoutRows(seconds, W, H, track = 0, part = "guitar") {
  const drums = part === "drums";
  const narrow = W < 560;
  const gutter = narrow ? 46 : 52;
  const padR = narrow ? 10 : 16;
  const gap = narrow ? 10 : 14;
  if (part !== "guitar") track = 0;
  const rowW = W - gutter - padR;
  const topPad = TOP;
  const room = H - topPad - BOTTOM + gap;
  let best = null;
  for (let count = 1; count <= 16; count += 1) {
    const laneH = Math.min(26, (room / count - gap - RAIL - track) / 5);
    if (laneH < 4) break;
    const fit = Math.min(laneH / 16, (rowW * count) / seconds / (drums ? 24 : 16));
    if (!best || fit > best.fit) best = { count, laneH, fit };
  }
  const { count, laneH } = best || { count: 1, laneH: 4 };
  const pitchWanted = narrow ? 4 : 5;
  const barsPerRow = Math.max(4, Math.floor(rowW / pitchWanted));
  const pitch = rowW / barsPerRow;
  const rowH = laneH * 5 + RAIL + gap + track;
  const top = topPad + Math.max(0, (room - rowH * count) / 2);
  const rows = Array.from({ length: count }, (_, i) => {
    const y = top + i * rowH + track;
    return { index: i, trackY: y - track, y, stripY: y + laneH * 5 };
  });
  const pps = (rowW * count) / seconds;
  return {
    W, H, gutter, rowW, rows, laneH, pitch, barsPerRow, track,
    noteH: Math.max(2, Math.round(laneH * 0.74 * 2) / 2),
    noteW: Math.max(2, Math.min(laneH * 0.62, pps * 0.12)),
    barW: Math.max(2, Math.round(pitch * 0.62)),
    nBars: barsPerRow * count,
    rowSeconds: seconds / count,
    barSeconds: seconds / (barsPerRow * count),
  };
}

const barRow = (L, bar) => L.rows[Math.floor(bar / L.barsPerRow)];
const barX = (L, bar) => L.gutter + ((bar % L.barsPerRow) + 0.5) * L.pitch;

// A bar's level, 0..1: the loudest of the frames it covers mixed with their mean.
function barLevel(levels, rate, t0, t1) {
  if (!levels) return 0;
  const f0 = Math.floor(t0 * rate);
  const f1 = Math.max(f0 + 1, Math.ceil(t1 * rate));
  let sum = 0;
  let peak = 0;
  let count = 0;
  for (let f = f0; f < f1 && f < levels.length; f += 1) {
    const v = levels[f] / 255;
    sum += v;
    if (v > peak) peak = v;
    count += 1;
  }
  return count ? (sum / count + peak) / 2 : 0;
}

function capsule(ctx, x, y, h, w) {
  const height = Math.max(w, h);
  ctx.roundRect(x - w / 2, y - height / 2, w, height, w / 2);
}

function newLayer(canvas, dpr) {
  const layer = document.createElement("canvas");
  layer.width = canvas.width;
  layer.height = canvas.height;
  const ctx = layer.getContext("2d");
  ctx.scale(dpr, dpr);
  return { canvas: layer, ctx };
}

function drawBase(ctx, L, font) {
  for (const row of L.rows) {
    if (L.track) {
      ctx.fillStyle = PANEL_COLOR;
      ctx.beginPath();
      ctx.roundRect(L.gutter - 4, row.trackY, L.rowW + 8, L.track - 4, (L.track - 4) / 2);
      ctx.fill();
    }
    ctx.fillStyle = PANEL_COLOR;
    ctx.beginPath();
    ctx.roundRect(L.gutter - 4, row.y, L.rowW + 8, L.laneH * 5, 8);
    ctx.fill();
    if (row.index) drawTime(ctx, L, row, font);
  }
}

function drawTime(ctx, L, row, font) {
  ctx.fillStyle = TIME_COLOR;
  ctx.font = `600 10.5px ${font}`;
  ctx.textAlign = "right";
  ctx.textBaseline = "top";
  ctx.fillText(fmtTime(row.index * L.rowSeconds), L.gutter - 10, row.y + 1);
}

// The first row's gutter: its time until the lanes split, then each lane's
// icon, which springs out with the first bar. On a cramped board they keep a
// readable spacing and let their color say which lane is whose.
function drawFirstGutter(ctx, L, font, k) {
  const row = L.rows[0];
  if (k < 1) {
    ctx.globalAlpha = 1 - clamp01(k * 3);
    drawTime(ctx, L, row, font);
  }
  if (k > 0) {
    const mid = row.y + L.laneH * 2.5;
    const out = easeOutBack(k);
    const pitch = Math.max(L.laneH, ICON_PITCH);
    const size = Math.min(18, pitch - 1.5);
    ctx.globalAlpha = clamp01(k * 4);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    STEM_LANES.forEach((name, lane) => {
      const icon = stemIcon(name);
      ctx.save();
      ctx.translate(L.gutter - 10 - size, lerp(mid, mid + (lane - 2) * pitch, out) - size / 2);
      ctx.scale(size / 24, size / 24);
      ctx.fillStyle = STEM_COLORS[name] || INK;
      ctx.strokeStyle = ctx.fillStyle;
      if (icon.thin) {
        ctx.lineWidth = 1.7;
        ctx.stroke(icon.thin);
      }
      ctx.fill(icon.fill, "evenodd");
      ctx.lineWidth = 2.5;
      ctx.stroke(icon.line);
      ctx.restore();
    });
  }
  ctx.globalAlpha = 1;
}

function drawMix(ctx, L, levels, rate) {
  ctx.fillStyle = MIX_COLOR;
  ctx.beginPath();
  const room = L.laneH * 5 - 6;
  for (let bar = 0; bar < L.nBars; bar += 1) {
    const level = barLevel(levels, rate, bar * L.barSeconds, (bar + 1) * L.barSeconds);
    capsule(ctx, barX(L, bar), barRow(L, bar).y + L.laneH * 2.5, room * level, L.barW);
  }
  ctx.fill();
}

// One stem's piece of a bar, `k` of the way out of the mix (1 = settled).
function drawStemBar(ctx, L, stems, rate, bar, k, startH) {
  const row = barRow(L, bar);
  const x = barX(L, bar);
  const mid = row.y + L.laneH * 2.5;
  const out = easeOutBack(k);
  const grow = easeOut(k);
  STEM_LANES.forEach((name, lane) => {
    const level = barLevel(stems[name], rate, bar * L.barSeconds, (bar + 1) * L.barSeconds);
    const laneMid = row.y + (lane + 0.5) * L.laneH;
    const quiet = level < 0.06;
    ctx.globalAlpha = (quiet ? 0.28 : 0.72 + 0.28 * level) * clamp01(k * 4);
    ctx.fillStyle = STEM_COLORS[name] || INK;
    ctx.beginPath();
    capsule(ctx, x, lerp(mid, laneMid, out), lerp(startH, (L.laneH - 2) * level, grow), L.barW);
    ctx.fill();
  });
  ctx.globalAlpha = 1;
}

function drawTick(ctx, L, tick, scale) {
  const r = Math.min(L.rows.length - 1, Math.floor(tick.t / L.rowSeconds));
  const row = L.rows[r];
  const x = L.gutter + ((tick.t - r * L.rowSeconds) / L.rowSeconds) * L.rowW;
  const y = row.stripY + RAIL / 2 + 0.5;
  ctx.fillStyle = tick.down ? INK : "rgba(232,236,250,0.42)";
  ctx.beginPath();
  if (tick.down) {
    const w = 3 * scale;
    const h = 7 * scale;
    ctx.roundRect(x - w / 2, y - h / 2, w, h, w / 2);
  } else {
    ctx.arc(x, y, 1.5 * scale, 0, Math.PI * 2);
  }
  ctx.fill();
}

// A diffusion run's beats on the rows, which stay cut by time so nothing moves.
function beatTime(score, beat) {
  const at = Math.max(0, Math.min(score.nBeats, beat));
  const b = Math.floor(at);
  const t0 = score.beatTimes[b] ?? 0;
  const t1 = score.beatTimes[b + 1] ?? t0 + 0.5;
  return t0 + (t1 - t0) * (at - b);
}

// Calls fn(row, x0, x1) for each row a stretch of time crosses.
function eachSpan(L, t0, t1, fn) {
  let r = Math.max(0, Math.floor(t0 / L.rowSeconds));
  for (; r < L.rows.length; r += 1) {
    const start = r * L.rowSeconds;
    if (start >= t1) break;
    const a = Math.max(t0, start);
    const b = Math.min(t1, start + L.rowSeconds);
    if (b > a) fn(L.rows[r], L.gutter + ((a - start) / L.rowSeconds) * L.rowW, L.gutter + ((b - start) / L.rowSeconds) * L.rowW);
  }
}

function timeX(L, t) {
  const r = Math.min(L.rows.length - 1, Math.max(0, Math.floor(t / L.rowSeconds)));
  return { row: L.rows[r], x: L.gutter + ((t - r * L.rowSeconds) / L.rowSeconds) * L.rowW };
}

// `ghost`: a proposal, not yet set (drums draw its kicks as a faint line).
function drawBeatNotes(ctx, L, score, beat, notes, scale = 1, ghost = false) {
  if (score.instrument === "drums") {
    drawDrumNotes(ctx, L, score, beat, notes, scale, ghost);
    return;
  }
  const r = Math.min(L.noteW, L.noteH) / 2;
  for (const [pos, mask, sustain, flags] of notes) {
    const { row, x } = timeX(L, beatTime(score, beat + pos / 48));
    if (mask === 0) {
      const h = (L.laneH * 5 - 4) * scale;
      const w = Math.max(2, L.noteW * 0.6) * scale;
      ctx.fillStyle = OPEN_NOTE_COLOR;
      ctx.beginPath();
      ctx.roundRect(x - w / 2, row.y + L.laneH * 2.5 - h / 2, w, h, w / 2);
      ctx.fill();
      continue;
    }
    for (let lane = 0; lane < 5; lane += 1) {
      if (!(mask & (1 << lane))) continue;
      const color = FRET_COLORS[lane];
      if (sustain > 0) {
        const tail = Math.max(1.5, L.laneH * 0.24);
        ctx.fillStyle = tint(color, 0.45);
        eachSpan(L, beatTime(score, beat + pos / 48), beatTime(score, beat + (pos + sustain) / 48), (spanRow, x0, x1) => {
          ctx.beginPath();
          ctx.roundRect(x0, spanRow.y + (lane + 0.5) * L.laneH - tail / 2, x1 - x0, tail, tail / 2);
          ctx.fill();
        });
      }
      const w = L.noteW * scale;
      const h = L.noteH * scale;
      ctx.fillStyle = flags & 1 ? lighter(color, 0.42) : color;
      ctx.beginPath();
      ctx.roundRect(x - w / 2, row.y + (lane + 0.5) * L.laneH - h / 2, w, h, r * scale);
      ctx.fill();
      if (flags & 2 && L.noteW >= 4) {
        ctx.strokeStyle = "rgba(255,255,255,0.85)";
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }
  }
}

// Drum mode. The row's height is split into four pad lanes; the kick has no
// lane, it runs the whole height under them, as on the highway.
const KICK = 16;
const DOUBLE_KICK = 8;
const isCymbal = (lane, flags) => lane > 0 && Boolean(flags & (1 << (lane - 1)));

// Sized like the guitar notes: a pad is as wide as a fret note and a little
// taller (four lanes share the five frets' height); a cymbal is wider and
// taller still, so the hi-hat and ride read at a glance.
function drumGeometry(L) {
  const H = L.laneH * 5;
  const padH = H / 4;
  return {
    H,
    padH,
    padY: (row, lane) => row.y + (lane + 0.5) * padH,
    kickW: Math.max(1.5, L.noteW * 0.5),
    tomW: L.noteW,
    tomH: Math.max(3, padH * 0.74),
    cymW: Math.max(2, L.noteW * 1.1),
    cymH: Math.max(4, padH * 0.9),
  };
}

function drawKick(ctx, G, x, row, flags, scale, ghost = false) {
  if (ghost) {
    // a proposed kick: a hairline, so a page of proposals doesn't bury the pads
    const alpha = ctx.globalAlpha;
    ctx.globalAlpha = alpha * 0.4;
    ctx.fillStyle = KICK_COLOR;
    ctx.fillRect(x - 0.5, row.y + 2, 1, G.H - 4);
    ctx.globalAlpha = alpha;
    return;
  }
  const w = G.kickW * scale;
  const h = (G.H - 3) * (0.55 + 0.45 * scale);
  const y = row.y + G.H / 2 - h / 2;
  // a little see-through, so the pads drawn over it stay in front
  const alpha = ctx.globalAlpha;
  ctx.globalAlpha = alpha * 0.7;
  ctx.fillStyle = KICK_COLOR;
  ctx.beginPath();
  ctx.roundRect(x - w / 2, y, w, h, w / 2);
  ctx.fill();
  ctx.globalAlpha = alpha;
  // 2x kick: a dark seam down the middle, as on the highway
  if (flags & DOUBLE_KICK && w >= 2.5) {
    ctx.fillStyle = "rgba(10,12,24,0.55)";
    ctx.fillRect(x - 0.5, y + 1, 1, h - 2);
  }
}

function drawPad(ctx, G, x, y, lane, cymbal, scale) {
  const color = DRUM_COLORS[lane];
  // a cymbal: a round-ended pill in a lighter shade, a bit taller; a tom: a
  // solid block in the pad's own color
  const w = (cymbal ? G.cymW : G.tomW) * scale;
  const h = (cymbal ? G.cymH : G.tomH) * scale;
  ctx.fillStyle = cymbal ? lighter(color, 0.35) : color;
  ctx.beginPath();
  ctx.roundRect(x - w / 2, y - h / 2, w, h, cymbal ? w / 2 : Math.min(1.5, w / 3));
  ctx.fill();
}

function drawDrumNotes(ctx, L, score, beat, notes, scale = 1, ghost = false) {
  const G = drumGeometry(L);
  for (const [pos, pads, , flags] of notes) {
    if (pads & KICK) {
      const { row, x } = timeX(L, beatTime(score, beat + pos / 48));
      drawKick(ctx, G, x, row, flags, scale, ghost);
    }
  }
  for (const [pos, pads, , flags] of notes) {
    const { row, x } = timeX(L, beatTime(score, beat + pos / 48));
    for (let lane = 0; lane < 4; lane += 1) {
      if (pads & (1 << lane)) drawPad(ctx, G, x, G.padY(row, lane), lane, isCymbal(lane, flags), scale);
    }
  }
}

// A drum beat landing, `f` of the way through its flash: each kick thumps
// (the bar pushes a pulse out through the row and lights the column), each
// cymbal rings out, each tom gives a short strike. `color` overrides the
// pads' own colors (a revision's rewrite).
const HIT_MS = 420;

function drawDrumHit(ctx, L, score, beat, notes, flashF, amount = 1, color = null) {
  // the strike is quicker than the glow under it
  const f = clamp01((flashF * FLASH_MS) / HIT_MS);
  if (f >= 1 || amount <= 0) return;
  const G = drumGeometry(L);
  const fade = (1 - f) ** 2 * amount;
  const out = easeOut(f);
  ctx.lineWidth = 1.5;
  for (const [pos, pads, , flags] of notes) {
    const { row, x } = timeX(L, beatTime(score, beat + pos / 48));
    if (pads & KICK) {
      const reach = G.kickW / 2 + 3 + 14 * out;
      const wash = ctx.createLinearGradient(x - reach, 0, x + reach, 0);
      const kick = color || KICK_COLOR;
      wash.addColorStop(0, tint(kick, 0));
      wash.addColorStop(0.5, tint(kick, 0.28 * fade));
      wash.addColorStop(1, tint(kick, 0));
      ctx.fillStyle = wash;
      ctx.fillRect(x - reach, row.y, reach * 2, G.H);
    }
    for (let lane = 0; lane < 4; lane += 1) {
      if (!(pads & (1 << lane))) continue;
      const y = G.padY(row, lane);
      const hue = color || lighter(DRUM_COLORS[lane], 0.25);
      ctx.strokeStyle = hue.startsWith("#") ? tint(hue, 0.6 * fade) : hue.replace("rgb(", "rgba(").replace(")", `,${0.6 * fade})`);
      ctx.beginPath();
      if (isCymbal(lane, flags)) {
        // a cymbal rings out wide
        ctx.ellipse(x, y, G.cymW / 2 + 2 + 9 * out, G.cymH / 2 + 4 * out, 0, 0, Math.PI * 2);
      } else {
        const w = G.tomW + 2 + 5 * out;
        const h = G.tomH + 2 + 3 * out;
        ctx.roundRect(x - w / 2, y - h / 2, w, h, Math.min(w, h) / 2);
      }
      ctx.stroke();
    }
  }
}

// Soft light around notes: a blurred dot per color, drawn once and stretched
// over each note head with "lighter", so it reads as the note glowing.
const glowSprites = new Map();
function glowSprite(color) {
  let sprite = glowSprites.get(color);
  if (sprite) return sprite;
  sprite = document.createElement("canvas");
  sprite.width = 64;
  sprite.height = 64;
  const ctx = sprite.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 64, 64);
  // bright in the middle, gone at the edge
  ctx.globalCompositeOperation = "destination-in";
  const fall = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  fall.addColorStop(0, "rgba(0,0,0,1)");
  fall.addColorStop(0.35, "rgba(0,0,0,0.45)");
  fall.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = fall;
  ctx.fillRect(0, 0, 64, 64);
  glowSprites.set(color, sprite);
  return sprite;
}

// A beat's notes glowing: `amount` is the light, `spread` (0..1) how far it
// reaches; `color` overrides the notes' own colors.
function drawBeatGlow(ctx, L, score, beat, notes, amount, spread = 0, color = null) {
  if (amount <= 0.003) return;
  const w = L.noteW * (3 + 5 * spread) + 6;
  const h = L.noteH * (1.8 + 1.4 * spread) + 4;
  ctx.globalAlpha = Math.min(1, amount);
  if (score.instrument === "drums") {
    const G = drumGeometry(L);
    const h = G.padH * (1.4 + 0.9 * spread);
    for (const [pos, pads] of notes) {
      const { row, x } = timeX(L, beatTime(score, beat + pos / 48));
      if (pads & KICK) {
        const tall = G.H + 4 + h * 0.3;
        ctx.drawImage(glowSprite(color || KICK_COLOR), x - w * 0.4, row.y + G.H / 2 - tall / 2, w * 0.8, tall);
      }
      for (let lane = 0; lane < 4; lane += 1) {
        if (pads & (1 << lane)) ctx.drawImage(glowSprite(color || DRUM_COLORS[lane]), x - w / 2, G.padY(row, lane) - h / 2, w, h);
      }
    }
    ctx.globalAlpha = 1;
    return;
  }
  for (const [pos, mask] of notes) {
    const { row, x } = timeX(L, beatTime(score, beat + pos / 48));
    if (mask === 0) {
      const tall = L.laneH * 5 + 4 + h * 0.4;
      ctx.drawImage(glowSprite(color || OPEN_NOTE_COLOR), x - w / 2, row.y + L.laneH * 2.5 - tall / 2, w, tall);
      continue;
    }
    for (let lane = 0; lane < 5; lane += 1) {
      if (!(mask & (1 << lane))) continue;
      ctx.drawImage(glowSprite(color || FRET_COLORS[lane]), x - w / 2, row.y + (lane + 0.5) * L.laneH - h / 2, w, h);
    }
  }
  ctx.globalAlpha = 1;
}

function sectionSpans(score, upTo) {
  const spans = [];
  const counts = {};
  let prev = -1;
  const end = Math.min(upTo, score.marks.length);
  for (let b = 0; b < end; b += 1) {
    const [label, start] = score.marks[b];
    if (label >= 0 && (start || label !== prev)) {
      if (spans.length) spans[spans.length - 1][1] = b;
      const type = score.sectionTypes[label] || "section";
      counts[type] = (counts[type] || 0) + 1;
      spans.push([b, upTo, type, counts[type]]);
    }
    prev = label;
  }
  return spans;
}

function soloSpans(score, upTo) {
  const spans = [];
  let open = -1;
  const end = Math.min(upTo, score.marks.length);
  for (let b = 0; b < end; b += 1) {
    const solo = score.marks[b][2];
    if (solo && open < 0) open = b;
    if (!solo && open >= 0) { spans.push([open, b]); open = -1; }
  }
  if (open >= 0) spans.push([open, upTo]);
  return spans;
}

// What the writer has laid down so far: section pills over the rows, and star
// power and solos as a wash over the lanes with a stripe under them.
function drawStructure(ctx, L, score, upTo, font) {
  const wash = (spans, color, strength) => {
    for (const [a, b] of spans) {
      eachSpan(L, beatTime(score, a), beatTime(score, b), (row, x0, x1) => {
        ctx.fillStyle = tint(color, strength);
        ctx.beginPath();
        ctx.roundRect(x0, row.y, x1 - x0, L.laneH * 5, 6);
        ctx.fill();
        ctx.fillStyle = tint(color, 0.8);
        ctx.beginPath();
        ctx.roundRect(x0 + 1, row.stripY + 3, Math.max(2, x1 - x0 - 2), 3, 1.5);
        ctx.fill();
      });
    }
  };
  wash(soloSpans(score, upTo), SOLO_COLOR, 0.13);
  wash((score.stars || []).map(([a, b]) => [a, Math.min(b, upTo)]).filter(([a, b]) => b > a), SP_COLOR, 0.13);
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.font = `600 9.5px ${font}`;
  for (const [a, b, type, count] of sectionSpans(score, upTo)) {
    const color = sectionKind(type).color;
    const name = String(type).replace(/_/g, " ");
    const label = `${name.charAt(0).toUpperCase()}${name.slice(1)}${count > 1 ? ` ${count}` : ""}`;
    let labeled = false;
    eachSpan(L, beatTime(score, a), beatTime(score, b), (row, x0, x1) => {
      const h = L.track - 4;
      const w = Math.max(3, x1 - x0 - 2);
      ctx.fillStyle = tint(color, 0.46);
      ctx.beginPath();
      ctx.roundRect(x0 + 1, row.trackY, w, h, h / 2);
      ctx.fill();
      if (!labeled && w > 30) {
        labeled = true;
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0 + 1, row.trackY, w - 3, h);
        ctx.clip();
        ctx.fillStyle = INK;
        ctx.fillText(label, x0 + 7, row.trackY + h / 2 + 0.5);
        ctx.restore();
      }
    });
  }
}

// The working position: a chunky line down the row.
function drawCaret(ctx, L, pos) {
  const bars = pos * L.nBars;
  const r = Math.min(L.rows.length - 1, Math.floor(bars / L.barsPerRow));
  const row = L.rows[r];
  const x = L.gutter + (bars / L.barsPerRow - r) * L.rowW;
  ctx.fillStyle = INK;
  ctx.beginPath();
  ctx.roundRect(x - 1.5, row.y - 4, 3, L.laneH * 5 + 8, 1.5);
  ctx.fill();
}

export default function LiveScore({ map, score = null, writer = false, part = "guitar", leaving = false }) {
  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const mapRef = useRef(map);
  mapRef.current = map;
  const scoreRef = useRef(score);
  scoreRef.current = score;
  const writerRef = useRef(writer);
  writerRef.current = writer;
  const partRef = useRef(part);
  partRef.current = part;

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return undefined;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const font = getComputedStyle(wrap).getPropertyValue("--font-mono").trim() || "monospace";
    const uiFont = getComputedStyle(wrap).getPropertyValue("--font-ui").trim() || "sans-serif";
    let frame = 0;
    let last = { t: -Infinity, updatedAt: -1 };
    let dirty = true;
    let drawCost = 0;
    let key = "";
    let L = null;
    let base = null;
    let mix = null;
    let bars = null;
    let ticksLayer = null;
    let mixOf = null;
    // What has been shown so far: bars settled or springing, beats likewise.
    let barsShown = 0;
    let barsActive = [];
    let ticks = [];
    let ticksOf = null;
    let ticksShown = 0;
    let ticksActive = [];
    // The diffusion beat finder's current window: when each of its beats showed.
    let windowTicks = new Map();
    let windowIndex = -1;
    let windowBusyUntil = 0;
    let onlyDowns = false;
    let namesAt = null;
    let namesSettled = false;
    let gutter = null;
    // The stems folding away, and what a diffusion run has drawn over them.
    let hush = null;
    let hushed = 0;
    let hushActive = [];
    let quietAt = null;
    let quietDone = false;
    let structure = null;
    let structureKey = "";
    let ghosts = null;
    let oldGhosts = null;
    // unsure proposals, in three layers that shimmer out of step; and the
    // proposals that changed this step, which flash
    let shimmer = [];
    let fresh = null;
    let freshAt = -Infinity;
    let ghostsOf = null;
    let ghostsAt = -Infinity;
    let notes = null;
    let old = null;
    let oldOf = null;
    let shown = [];
    let pops = [];
    let scoreOf = null;

    const resetScore = () => {
      if (!L) return;
      for (const layer of [structure, ghosts, oldGhosts, notes, old, fresh, ...shimmer]) layer.ctx.clearRect(0, 0, L.W, L.H);
      structureKey = "";
      ghostsOf = null;
      ghostsAt = -Infinity;
      oldOf = null;
      shown = [];
      pops = [];
    };

    const rebuild = (current, W, H, dpr) => {
      key = `${W}|${H}|${dpr}|${current.seconds}|${writerRef.current}|${partRef.current}`;
      canvas.width = Math.floor(W * dpr);
      canvas.height = Math.floor(H * dpr);
      canvas.style.width = `${W}px`;
      canvas.style.height = `${H}px`;
      L = layoutRows(current.seconds, W, H, writerRef.current ? TRACK : 0, partRef.current);
      base = newLayer(canvas, dpr);
      drawBase(base.ctx, L, font);
      mix = newLayer(canvas, dpr);
      drawMix(mix.ctx, L, current.mix, current.rate);
      mixOf = current.mix;
      bars = newLayer(canvas, dpr);
      ticksLayer = newLayer(canvas, dpr);
      gutter = newLayer(canvas, dpr);
      hush = newLayer(canvas, dpr);
      structure = newLayer(canvas, dpr);
      ghosts = newLayer(canvas, dpr);
      oldGhosts = newLayer(canvas, dpr);
      shimmer = [newLayer(canvas, dpr), newLayer(canvas, dpr), newLayer(canvas, dpr)];
      fresh = newLayer(canvas, dpr);
      notes = newLayer(canvas, dpr);
      old = newLayer(canvas, dpr);
      barsShown = 0;
      barsActive = [];
      ticksOf = null;
      namesAt = null;
      namesSettled = false;
      hushed = 0;
      hushActive = [];
      quietAt = null;
      quietDone = false;
      resetScore();
    };

    // The dim bar a stem bar folds into.
    const drawHushBar = (ctx, current, bar, amount = 1) => {
      const level = barLevel(current.mix, current.rate, bar * L.barSeconds, (bar + 1) * L.barSeconds);
      const row = barRow(L, bar);
      ctx.globalAlpha = amount;
      ctx.fillStyle = HUSH_COLOR;
      ctx.beginPath();
      capsule(ctx, barX(L, bar), row.y + L.laneH * 2.5, (L.laneH * 5 - 6) * level, L.barW);
      ctx.fill();
      ctx.globalAlpha = 1;
    };

    // Bakes a beat's notes; a redraw takes notes away, so it repaints the layer.
    const readScore = (s, t, instant) => {
      if (scoreOf !== s.beatTimes) {
        scoreOf = s.beatTimes;
        resetScore();
      }
      let removed = shown.length !== s.nBeats;
      if (removed) shown = new Array(s.nBeats).fill(null);
      for (let b = 0; b < s.nBeats && !removed; b += 1) {
        if (shown[b] && !s.notes[b]) removed = true;
      }
      if (removed) {
        notes.ctx.clearRect(0, 0, L.W, L.H);
        pops = [];
        for (let b = 0; b < s.nBeats; b += 1) {
          shown[b] = s.notes[b] && (shown[b] || instant) ? s.notes[b] : null;
          if (shown[b]) drawBeatNotes(notes.ctx, L, s, b, shown[b]);
        }
      }
      // This step's beats lock in one after another, the surest first,
      // spread over part of the time a step takes.
      const landed = [];
      for (let b = 0; b < s.nBeats; b += 1) {
        if (!s.notes[b] || shown[b] === s.notes[b]) continue;
        shown[b] = s.notes[b];
        if (instant) drawBeatNotes(notes.ctx, L, s, b, s.notes[b]);
        else landed.push(b);
      }
      if (landed.length) {
        landed.sort((a, b) => (s.sureness[b] || 0) - (s.sureness[a] || 0) || a - b);
        const ripple = reduced ? 0 : Math.max(NOTE_SCATTER_MS, Math.min(RIPPLE_MS, (s.pace || 0) * 0.45));
        landed.forEach((b, i) => {
          pops.push({ beat: b, notes: s.notes[b], at: t + (landed.length > 1 ? (ripple * i) / (landed.length - 1) : 0), baked: false, rewritten: s.rewritten[b] });
        });
      }
      if (oldOf !== s.prev) {
        oldOf = s.prev;
        old.ctx.clearRect(0, 0, L.W, L.H);
        for (let b = 0; b < s.nBeats; b += 1) if (s.prev[b]?.length) drawBeatNotes(old.ctx, L, s, b, s.prev[b]);
      }
      if (ghostsOf !== s.ghosts) {
        ghostsOf = s.ghosts;
        [ghosts, oldGhosts] = [oldGhosts, ghosts];
        ghostsAt = instant ? -Infinity : t;
        freshAt = instant ? -Infinity : t;
        for (const layer of [ghosts, fresh, ...shimmer]) layer.ctx.clearRect(0, 0, L.W, L.H);
        for (let b = 0; b < s.nBeats; b += 1) {
          const ghost = s.ghosts[b];
          if (!ghost || !ghost[0].length) continue;
          // the surer the model is of a proposal, the more it shows
          const unsure = !reduced && ghost[1] < UNSURE;
          const ctx = unsure ? shimmer[((b * 2654435761) >>> 0) % 3].ctx : ghosts.ctx;
          ctx.globalAlpha = 0.16 + 0.34 * Math.exp(Math.max(-4, ghost[1]));
          drawBeatNotes(ctx, L, s, b, ghost[0], 0.82, true);
          ctx.globalAlpha = 1;
          if (s.ghostChangedAt[b] === s.stepAt) drawBeatNotes(fresh.ctx, L, s, b, ghost[0], 0.82, true);
        }
      }
    };

    const readTicks = (current) => {
      if (ticksOf === current.beats) return;
      ticksOf = current.beats;
      // Each downbeat marks the beat it falls on.
      ticks = current.beats.map((t) => ({ t, down: false }));
      let at = 0;
      for (const t of current.downbeats) {
        while (at + 1 < ticks.length && Math.abs(ticks[at + 1].t - t) <= Math.abs(ticks[at].t - t)) at += 1;
        if (ticks.length) ticks[at].down = true;
      }
      // Spaced too tightly to tell apart, only the downbeats show.
      const gap = ticks.length > 1 ? (ticks[ticks.length - 1].t - ticks[0].t) / (ticks.length - 1) : 1;
      onlyDowns = (gap / L.rowSeconds) * L.rowW < 4;
      if (onlyDowns) ticks = ticks.filter((tick) => tick.down);
      // The final grid replaces the rough beats: what the pass has reached stays shown.
      const ctx = ticksLayer.ctx;
      ctx.clearRect(0, 0, L.W, L.H);
      ticksShown = 0;
      ticksActive = [];
      const reached = reachedSeconds(current, performance.now());
      while (ticksShown < ticks.length && ticks[ticksShown].t <= reached) {
        drawTick(ctx, L, ticks[ticksShown], 1);
        ticksShown += 1;
      }
    };

    // How far the beats are settled: the pass's position, or for the diffusion
    // finder the end of its last finished window (its beats already showed).
    const reachedSeconds = (current, t) => (current.windowed
      ? (current.gridFinal ? current.seconds : current.beatReached)
      : progressAt(current.beat, t) * current.seconds);

    const tick = (t) => {
      frame = requestAnimationFrame(tick);
      const current = mapRef.current;
      if (!current || !current.seconds) return;
      const splitting = t - (current.split?.at ?? -1e9) < (current.split?.dur ?? 0) + 60;
      const beating = t - (current.beat?.at ?? -1e9) < (current.beat?.dur ?? 0) + 60;
      const fadingIn = t - (current.mixAt ?? -1e9) < MIX_FADE_MS;
      const s = scoreRef.current?.nBeats ? scoreRef.current : null;
      const warm = current.phase === "warm" && !reduced && (!s || s.phase === "loading");
      const working = Boolean(s) && ["layout", "check", "redraw", "draft"].includes(s.phase);
      const busy = hushActive.length || pops.length || t - ghostsAt < GHOST_MS || t - freshAt < FRESH_MS || (quietAt !== null && !quietDone);
      const moving = busy || working;
      if (!dirty && !splitting && !beating && !fadingIn && !warm && !moving && !barsActive.length && !ticksActive.length && t > windowBusyUntil && current.updatedAt === last.updatedAt && (s?.updatedAt ?? 0) === last.scoreAt) return;
      // Between passes only the glow and shimmer move: 30 frames a second is plenty.
      const calm = !busy && !splitting && !beating && !barsActive.length && !ticksActive.length && s && (s.phase === "draft" || s.phase === "redraw");
      if (t - last.t < (drawCost > COSTLY_DRAW_MS || calm ? SLOW_FRAME_MS : FRAME_MS) - 2) return;
      const drawStart = performance.now();
      last = { t, updatedAt: current.updatedAt, scoreAt: s?.updatedAt ?? 0 };
      dirty = false;
      const W = wrap.clientWidth;
      const H = wrap.clientHeight;
      if (W < 40 || H < 40) return;
      const dpr = window.devicePixelRatio || 1;
      // A board that opens mid-run or resizes shows what has happened, without replaying it.
      const nowKey = `${W}|${H}|${dpr}|${current.seconds}|${writerRef.current}|${partRef.current}`;
      const instant = reduced || !L || key !== nowKey;
      if (key !== nowKey) rebuild(current, W, H, dpr);
      if (mixOf !== current.mix) {
        mix.ctx.clearRect(0, 0, L.W, L.H);
        drawMix(mix.ctx, L, current.mix, current.rate);
        mixOf = current.mix;
      }

      const splitPos = current.stems ? progressAt(current.split, t) : 0;
      const available = Math.min(L.nBars, Math.floor(current.stemFrames / current.rate / L.barSeconds));
      const reachedBars = Math.min(available, Math.floor(splitPos * L.nBars));
      const startH = L.laneH * 1.2;
      while (barsShown < reachedBars) {
        if (barsShown < hushed) {
          barsShown += 1;
          continue;
        }
        if (!instant) barsActive.push({ bar: barsShown, at: t });
        else drawStemBar(bars.ctx, L, current.stems, current.rate, barsShown, 1, 0);
        barsShown += 1;
      }
      if (namesAt === null && barsShown > 0) namesAt = instant ? t - POP_MS : t;

      readTicks(current);
      const beatPos = progressAt(current.beat, t);
      const reachedTime = reachedSeconds(current, t);
      while (ticksShown < ticks.length && ticks[ticksShown].t <= reachedTime) {
        if (reduced || current.windowed) drawTick(ticksLayer.ctx, L, ticks[ticksShown], 1);
        else ticksActive.push({ tick: ticks[ticksShown], at: t });
        ticksShown += 1;
      }

      // A diffusion run: the writer's position, and the stems folding behind it.
      const laying = s?.phase === "layout";
      const caretBeat = !s ? 0 : laying
        ? Math.min(s.nBeats, s.written + Math.min(8, Math.max(0, (t - s.writtenAt) * s.layoutRate)))
        : s.written;
      if (s) {
        readScore(s, t, instant);
        const upTo = s.phase === "loading" ? 0 : laying ? caretBeat : s.nBeats;
        const nextKey = `${Math.floor(upTo)}|${s.stars?.length || 0}`;
        if (nextKey !== structureKey) {
          structureKey = nextKey;
          structure.ctx.clearRect(0, 0, L.W, L.H);
          drawStructure(structure.ctx, L, s, upTo, uiFont);
        }
        const hushTo = s.phase === "loading" ? 0
          : laying ? Math.floor((beatTime(s, caretBeat) / current.seconds) * L.nBars)
          : L.nBars;
        if (hushTo > 0 && quietAt === null) quietAt = instant ? t - POP_MS : t;
        while (hushed < hushTo) {
          const bar = hushed;
          hushed += 1;
          const row = barRow(L, bar);
          const wasShown = bar < barsShown;
          bars.ctx.clearRect(barX(L, bar) - L.pitch / 2, row.y - 2, L.pitch, L.laneH * 5 + 4);
          barsActive = barsActive.filter((item) => item.bar !== bar);
          if (instant || !wasShown) drawHushBar(hush.ctx, current, bar);
          else hushActive.push({ bar, at: t });
        }
      }

      const ctx = canvas.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const px = (fn) => {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        fn();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      };
      // The first row's gutter: the time, the stems' icons while they show,
      // then the time again once they have folded away.
      if (quietAt !== null) {
        const k = 1 - clamp01((t - quietAt) / POP_MS);
        if (k <= 0) {
          if (!quietDone) {
            gutter.ctx.clearRect(0, 0, L.W, L.H);
            drawFirstGutter(gutter.ctx, L, font, 0);
            quietDone = true;
          }
        } else {
          drawFirstGutter(ctx, L, font, namesAt === null ? 0 : k);
        }
      } else if (!namesSettled) {
        const k = namesAt === null ? 0 : clamp01((t - namesAt) / POP_MS);
        if (k >= 1) {
          drawFirstGutter(gutter.ctx, L, font, 1);
          namesSettled = true;
        } else {
          drawFirstGutter(ctx, L, font, k);
        }
      }
      px(() => {
        ctx.drawImage(base.canvas, 0, 0);
        if (namesSettled || quietDone) {
          if (quietAt === null || quietDone) ctx.drawImage(gutter.canvas, 0, 0);
        }
        if (s) ctx.drawImage(structure.canvas, 0, 0);
      });
      // The grey mix, only where the stems haven't reached yet.
      ctx.globalAlpha = clamp01((t - (current.mixAt ?? 0)) / MIX_FADE_MS);
      const shownW = (Math.max(barsShown, hushed) / L.barsPerRow);
      for (const row of L.rows) {
        const done = clamp01(shownW - row.index);
        if (done >= 1) continue;
        const x = L.gutter + done * L.rowW;
        const w = L.W - x;
        ctx.drawImage(mix.canvas, x * dpr, (row.y - 2) * dpr, w * dpr, (L.laneH * 5 + 4) * dpr, x, row.y - 2, w, L.laneH * 5 + 4);
      }
      ctx.globalAlpha = 1;
      px(() => {
        ctx.drawImage(hush.canvas, 0, 0);
        ctx.drawImage(bars.canvas, 0, 0);
        ctx.drawImage(ticksLayer.canvas, 0, 0);
      });
      hushActive = hushActive.filter((item) => {
        const k = clamp01((t - item.at) / HUSH_MS);
        if (k >= 1) {
          drawHushBar(hush.ctx, current, item.bar);
          drawHushBar(ctx, current, item.bar);
          return false;
        }
        drawHushBar(ctx, current, item.bar, k);
        drawStemBar(ctx, L, current.stems, current.rate, item.bar, 1 - easeOut(k), 0);
        return true;
      });

      barsActive = barsActive.filter((item) => {
        const k = clamp01((t - item.at) / POP_MS);
        if (k >= 1) {
          drawStemBar(bars.ctx, L, current.stems, current.rate, item.bar, 1, 0);
          drawStemBar(ctx, L, current.stems, current.rate, item.bar, 1, 0);
          return false;
        }
        drawStemBar(ctx, L, current.stems, current.rate, item.bar, k, startH);
        return true;
      });
      ticksActive = ticksActive.filter((item) => {
        const k = clamp01((t - item.at) / TICK_POP_MS);
        if (k >= 1) {
          drawTick(ticksLayer.ctx, L, item.tick, 1);
          drawTick(ctx, L, item.tick, 1);
          return false;
        }
        drawTick(ctx, L, item.tick, 1 + 1.4 * (1 - easeOut(k)));
        return true;
      });

      // The diffusion beat finder's window: a soft band over the stretch it
      // decides, and the beats it has committed there so far popping in.
      const win = current.windowed && !current.gridFinal && current.phase === "beat" ? current.beatWindow : null;
      if (win) {
        if (win.index !== windowIndex) {
          windowIndex = win.index;
          windowTicks = new Map();
        }
        const a = instant ? 1 : easeOut(clamp01((t - win.at) / 200));
        eachSpan(L, win.from, win.to, (row, x0, x1) => {
          ctx.beginPath();
          ctx.roundRect(x0, row.y - 2, x1 - x0, L.laneH * 5 + RAIL + 4, 6);
          ctx.fillStyle = `rgba(${REDRAW_COLOR},${(win.settled ? 0.04 : 0.08) * a})`;
          ctx.fill();
          ctx.strokeStyle = `rgba(${REDRAW_COLOR},${(win.settled ? 0.2 : 0.45) * a})`;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        });
        if (!win.settled) {
          const downs = new Set(win.downbeats);
          for (const time of win.beats) {
            const down = downs.has(time);
            if (onlyDowns && !down) continue;
            if (!windowTicks.has(time)) {
              windowTicks.set(time, instant || reduced ? t - TICK_POP_MS : t);
              windowBusyUntil = Math.max(windowBusyUntil, t + TICK_POP_MS + 20);
            }
            const k = clamp01((t - windowTicks.get(time)) / TICK_POP_MS);
            drawTick(ctx, L, { t: time, down }, 1 + 1.4 * (1 - easeOut(k)));
          }
        }
        if (a < 1) windowBusyUntil = Math.max(windowBusyUntil, t + 40);
      }

      if (s) {
        // A revision's bars: a band around what goes back to the model, what it
        // was faintly inside, and one pass of light when every bar is scored.
        const redraw = s.redraw;
        if (redraw) {
          const a = easeOut(clamp01((t - redraw.at) / 200));
          const band = (spans, fill, stroke) => {
            for (const [from, to] of spans) {
              eachSpan(L, beatTime(s, from), beatTime(s, to), (row, x0, x1) => {
                ctx.beginPath();
                ctx.roundRect(x0, row.y, x1 - x0, L.laneH * 5, 6);
                ctx.fillStyle = `rgba(${REDRAW_COLOR},${fill * a})`;
                ctx.fill();
                if (stroke) {
                  ctx.strokeStyle = `rgba(${REDRAW_COLOR},${stroke * a})`;
                  ctx.lineWidth = 1.5;
                  ctx.stroke();
                }
              });
            }
          };
          band(redraw.repeats, 0.07, 0);
          band(redraw.picked, 0.13, 0.75);
        }
        // Checking: a thin line scans the song, again and again until the check
        // is in, and the notes it passes light up behind it.
        if (s.phase === "check") {
          const p = reduced ? clamp01((t - s.phaseAt) / SWEEP_MS) : ((t - s.phaseAt) % CHECK_LOOP_MS) / CHECK_LOOP_MS;
          const x = L.gutter + p * L.rowW;
          const trail = Math.min(90, L.rowW * 0.08);
          for (const row of L.rows) {
            px(() => {
              ctx.globalCompositeOperation = "lighter";
              const slices = 6;
              for (let i = 0; i < slices; i += 1) {
                const x1 = Math.max(L.gutter, x - (trail * i) / slices);
                const x0 = Math.max(L.gutter, x - (trail * (i + 1)) / slices);
                if (x1 <= x0) continue;
                ctx.globalAlpha = 0.55 * (1 - i / slices) ** 2;
                const sx = x0 * dpr;
                const sy = row.y * dpr;
                const sw = (x1 - x0) * dpr;
                const sh = L.laneH * 5 * dpr;
                ctx.drawImage(notes.canvas, sx, sy, sw, sh, sx, sy, sw, sh);
              }
              ctx.globalAlpha = 1;
              ctx.globalCompositeOperation = "source-over";
            });
            const grad = ctx.createLinearGradient(x - trail * 0.5, 0, x + 2, 0);
            grad.addColorStop(0, `rgba(${REDRAW_COLOR},0)`);
            grad.addColorStop(1, `rgba(${REDRAW_COLOR},0.07)`);
            ctx.fillStyle = grad;
            ctx.fillRect(Math.max(L.gutter, x - trail * 0.5), row.y, Math.min(trail * 0.5, x - L.gutter) + 2, L.laneH * 5);
            ctx.fillStyle = `rgba(${REDRAW_COLOR},0.6)`;
            ctx.fillRect(x - 0.75, row.y, 1.5, L.laneH * 5);
          }
        }
        // What a revision took away, lifted out and faint; this pass's
        // proposals, the unsure ones shimmering and the changed ones flashing;
        // the notes.
        px(() => {
          const lift = reduced || !s.redraw ? 1 : easeOut(clamp01((t - s.redraw.at) / LIFT_MS));
          ctx.globalAlpha = 0.2 + 0.8 * (1 - lift);
          ctx.drawImage(old.canvas, 0, -Math.sin(Math.PI * lift) * L.laneH * 0.35 * dpr);
          const fade = reduced ? 1 : clamp01((t - ghostsAt) / GHOST_MS);
          if (fade < 1) {
            ctx.globalAlpha = 1 - fade;
            ctx.drawImage(oldGhosts.canvas, 0, 0);
          }
          ctx.globalAlpha = fade;
          ctx.drawImage(ghosts.canvas, 0, 0);
          shimmer.forEach((layer, i) => {
            const wave = reduced ? 1 : 0.6 + 0.4 * (0.5 + 0.5 * Math.sin((2 * Math.PI * t) / SHIMMER_MS + i * 2.1));
            ctx.globalAlpha = fade * wave;
            ctx.drawImage(layer.canvas, 0, 0);
          });
          const flash = reduced ? 0 : 1 - clamp01((t - freshAt) / FRESH_MS);
          if (flash > 0) {
            ctx.globalCompositeOperation = "lighter";
            ctx.globalAlpha = 0.45 * flash * flash;
            ctx.drawImage(fresh.canvas, 0, 0);
            ctx.globalCompositeOperation = "source-over";
          }
          ctx.globalAlpha = 1;
          ctx.drawImage(notes.canvas, 0, 0);
        });
        // The proposals the next pass will likely set, glowing up as it nears.
        if (!reduced && s.next.length && (s.phase === "draft" || s.phase === "redraw")) {
          const x = clamp01((t - s.stepAt) / (s.pace || 700));
          const g = x * x * (3 - 2 * x) * (0.88 + 0.12 * Math.sin(t / 160));
          ctx.globalCompositeOperation = "lighter";
          for (const b of s.next) {
            const ghost = s.ghosts[b];
            if (!ghost || !ghost[0].length) continue;
            drawBeatGlow(ctx, L, s, b, ghost[0], 0.22 * g, 0.1);
          }
          ctx.globalCompositeOperation = "source-over";
          for (const b of s.next) {
            const ghost = s.ghosts[b];
            if (!ghost || !ghost[0].length) continue;
            ctx.globalAlpha = 0.25 + 0.6 * g;
            drawBeatNotes(ctx, L, s, b, ghost[0], 0.82 + 0.12 * g, true);
          }
          ctx.globalAlpha = 1;
        }
        // Lock-ins: the notes spring in, with a flash that fades after them.
        // A rewrite that came out different flashes in the revision's color; one
        // that came back the same barely does.
        pops = pops.filter((pop) => {
          const k = clamp01((t - pop.at) / NOTE_POP_MS);
          if (k <= 0) {
            // still waiting its turn: its proposal holds on, at full glow
            const ghost = s.ghosts[pop.beat] || null;
            if (!ghost) {
              ctx.globalAlpha = 0.6;
              drawBeatNotes(ctx, L, s, pop.beat, pop.notes, 0.9);
              ctx.globalAlpha = 1;
            }
            return true;
          }
          if (k >= 1 && !pop.baked) {
            drawBeatNotes(notes.ctx, L, s, pop.beat, pop.notes);
            drawBeatNotes(ctx, L, s, pop.beat, pop.notes);
            pop.baked = true;
          } else if (!pop.baked) {
            ctx.globalAlpha = clamp01(k * 3);
            drawBeatNotes(ctx, L, s, pop.beat, pop.notes, 0.4 + 0.6 * easeOutBack(k));
            ctx.globalAlpha = 1;
          }
          // The note lands hot and cools: its own light blooms out and fades,
          // and the head itself burns brighter for a moment.
          const f = reduced ? 1 : clamp01((t - pop.at) / FLASH_MS);
          if (f < 1) {
            const cool = (1 - f) ** 2;
            const amount = pop.rewritten === false ? 0.25 : 1;
            ctx.globalCompositeOperation = "lighter";
            drawBeatGlow(ctx, L, s, pop.beat, pop.notes, 0.75 * cool * amount, easeOut(f), pop.rewritten ? REDRAW_HEX : null);
            ctx.globalAlpha = 0.6 * (1 - f) ** 3 * amount;
            drawBeatNotes(ctx, L, s, pop.beat, pop.notes);
            ctx.globalAlpha = 1;
            ctx.globalCompositeOperation = "source-over";
            if (s.instrument === "drums") drawDrumHit(ctx, L, s, pop.beat, pop.notes, f, amount, pop.rewritten ? REDRAW_HEX : null);
          }
          return !pop.baked || f < 1;
        });
        if (laying && caretBeat < s.nBeats) drawCaret(ctx, L, beatTime(s, caretBeat) / current.seconds);
      }
      if (current.phase === "split" && current.split && splitPos < 1) drawCaret(ctx, L, splitPos);
      if (current.phase === "beat" && current.beat && beatPos < 1 && !current.windowed) drawCaret(ctx, L, beatPos);
      // Waiting on the model: the beats count along at the song's own speed.
      if (warm && ticks.length > 1) {
        const song = ((t - current.phaseAt) / 1000 + ticks[0].t) % current.seconds;
        let lo = 0;
        let hi = ticks.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (ticks[mid].t <= song) lo = mid;
          else hi = mid - 1;
        }
        const since = song - ticks[lo].t;
        drawTick(ctx, L, { t: ticks[lo].t, down: true }, 1 + 0.9 * (1 - clamp01(since / 0.28)));
      }
      drawCost = drawCost * 0.9 + (performance.now() - drawStart) * 0.1;
    };

    frame = requestAnimationFrame(tick);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => { dirty = true; });
    observer?.observe(wrap);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, []);

  return (
    <div className={"live-score" + (leaving ? " is-leaving" : "")} ref={wrapRef}>
      <canvas ref={canvasRef} aria-hidden="true" />
    </div>
  );
}
