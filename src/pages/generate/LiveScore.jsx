import { useEffect, useMemo, useRef, useState } from "react";
import { FRET_COLORS, OPEN_NOTE_COLOR } from "../../data/notePalette.js";
import { sectionKind } from "./edit/editRegions.js";
import { progressAt } from "./liveScore.js";

// The live score of a beat-diffusion run (liveScore.js): the whole song as
// rows of bars, read like a page, drawn in the piano roll's style (lanes
// green to orange from the top). Until the beat is found the rows are cut by
// time: the waveform lights up as the stems are separated, and a caret
// follows the beat finder; then the rows settle into bars. Beats the model
// hasn't settled are dimmed; each pass's proposals show faintly in them, and
// committed notes pop in wherever they land. While the song is planned,
// sections, solos and star power grow behind a caret; a revision's bars get
// the Fill-in sweep. Everything moves at the real speed of the run;
// animations only ease what already happened. Draws at most 30 times a
// second and stops when idle.

const SP_COLOR = "#36c5f0";
const SOLO_COLOR = "#9a6bff";
const FORCE_OUTLINE = "rgba(255,255,255,0.96)";
const FRAME_MS = 1000 / 30;
const POP_MS = 260;
const FADE_MS = 220;
const GHOST_FADE_MS = 160;
const GRID_FADE_MS = 450;
const PREP_BEAT_S = 0.5;
const SECTION_H = 15;
const ROW_GAP = 9;
const GUTTER = 46;
// room above the rows for the board's buttons
const TOP_INSET = 44;

function hexToRgb(color) {
  const hex = String(color || "").trim();
  const full = hex.length === 4 ? `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}` : hex;
  const n = full.startsWith("#") ? Number.parseInt(full.slice(1), 16) : NaN;
  if (!Number.isFinite(n)) return [255, 255, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function alpha(color, amount) {
  const [r, g, b] = hexToRgb(color);
  return `rgba(${r},${g},${b},${amount})`;
}

function mixWithWhite(color, amount) {
  const [r, g, b] = hexToRgb(color);
  const mix = (value) => Math.round(value + (255 - value) * amount).toString(16).padStart(2, "0");
  return `#${mix(r)}${mix(g)}${mix(b)}`;
}

function fmtTime(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function sectionTitle(type) {
  const name = String(type || "section").replace(/_/g, " ");
  return name.charAt(0).toUpperCase() + name.slice(1);
}

const easeOut = (x) => 1 - (1 - x) ** 3;

const ENV_RATE = 100;

// The song's loudness every 10 ms.
function envelopeOf(buffer) {
  const channels = [];
  for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c += 1) channels.push(buffer.getChannelData(c));
  const length = channels[0]?.length || 0;
  const hop = buffer.sampleRate / ENV_RATE;
  const rms = new Float32Array(Math.ceil(length / hop));
  for (let f = 0; f < rms.length; f += 1) {
    const s0 = Math.floor(f * hop);
    const s1 = Math.min(length, Math.floor((f + 1) * hop));
    const stride = Math.max(1, Math.floor((s1 - s0) / 48));
    let sum = 0;
    let count = 0;
    for (let i = s0; i < s1; i += stride) {
      let v = 0;
      for (const data of channels) v += data[i];
      v /= channels.length;
      sum += v * v;
      count += 1;
    }
    rms[f] = Math.sqrt(sum / Math.max(1, count));
  }
  return { rate: ENV_RATE, rms, duration: buffer.duration };
}

// The board gets the song as encoded file bytes (the highway decodes its own
// copy); decode each file once, as the stem waveforms do, and keep only its
// loudness.
const envelopes = new WeakMap();
function songEnvelope(data) {
  if (!data || typeof data !== "object") return Promise.resolve(null);
  if (typeof data.getChannelData === "function") return Promise.resolve(envelopeOf(data));
  if (envelopes.has(data)) return envelopes.get(data);
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass || typeof data.slice !== "function") return Promise.resolve(null);
  const ctx = new AudioContextClass();
  const promise = ctx.decodeAudioData(data.slice(0))
    .then(envelopeOf)
    .catch(() => null)
    .finally(() => ctx.close?.().catch?.(() => {}));
  envelopes.set(data, promise);
  return promise;
}

// The song's loudness per beat (6 bins a beat), 0..1, for the faint waveform
// behind the lanes. `offset` moves beat times into the audio's timeline.
function beatWave(env, beatTimes, nBeats, offset) {
  if (!env || !beatTimes?.length || !nBeats) return null;
  const BINS = 6;
  const { rate, rms } = env;
  const out = new Float32Array(nBeats * BINS);
  for (let b = 0; b < nBeats; b += 1) {
    const t0 = beatTimes[b] + offset;
    const t1 = (beatTimes[b + 1] ?? beatTimes[b] + 0.5) + offset;
    for (let k = 0; k < BINS; k += 1) {
      const f0 = Math.max(0, Math.floor((t0 + ((t1 - t0) * k) / BINS) * rate));
      const f1 = Math.min(rms.length, Math.max(f0 + 1, Math.floor((t0 + ((t1 - t0) * (k + 1)) / BINS) * rate)));
      if (f1 <= f0) continue;
      let sum = 0;
      for (let f = f0; f < f1; f += 1) sum += rms[f] * rms[f];
      out[b * BINS + k] = Math.sqrt(sum / (f1 - f0));
    }
  }
  const sorted = Array.from(out).sort((a, b) => a - b);
  const peak = sorted[Math.floor(sorted.length * 0.98)] || 1;
  for (let i = 0; i < out.length; i += 1) out[i] = Math.min(1, out[i] / peak) ** 0.75;
  return { bins: BINS, data: out };
}

// Before the beat is found the rows are cut by time: even half-second steps
// in groups of four, so they come out about as long as the bars will be.
function prepGrid(duration) {
  const nBeats = Math.max(1, Math.ceil(duration / PREP_BEAT_S));
  const beatTimes = Array.from({ length: nBeats + 1 }, (_, i) => i * PREP_BEAT_S);
  const bars = [];
  for (let s = 0; s < nBeats; s += 4) bars.push([s, Math.min(nBeats, s + 4)]);
  return { nBeats, beatTimes, bars, real: false };
}

// Rows of K bars, K picked so lanes and beats both get as much room as the
// board allows.
function layoutScore(score, W, H) {
  const bars = score.bars;
  const n = score.nBeats;
  const padT = TOP_INSET;
  const padB = 12;
  const padR = 14;
  let best = null;
  for (const K of [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32]) {
    const rows = [];
    for (let i = 0; i < bars.length; i += K) rows.push({ start: bars[i][0], end: bars[Math.min(bars.length, i + K) - 1][1], bar0: i });
    const maxBeats = Math.max(1, ...rows.map((row) => row.end - row.start));
    const ppb = (W - GUTTER - padR) / maxBeats;
    const pitch = (H - padT - padB + ROW_GAP) / rows.length;
    const laneH = Math.min(24, (pitch - SECTION_H - ROW_GAP) / 5.9);
    const fit = Math.min(laneH, ppb * 0.6);
    if (laneH >= 3 && (!best || fit > best.fit)) best = { rows, ppb, laneH, fit };
    if (K >= bars.length) break;
  }
  if (!best) {
    const rows = [{ start: 0, end: n, bar0: 0 }];
    best = { rows, ppb: (W - GUTTER - padR) / Math.max(1, n), laneH: 3, fit: 0 };
  }
  const laneH = best.laneH;
  const stripH = Math.max(6, Math.min(14, Math.round(laneH * 0.9)));
  const pitch = SECTION_H + laneH * 5 + stripH + ROW_GAP;
  const rowOf = new Int32Array(Math.max(1, n));
  best.rows.forEach((row, i) => {
    row.index = i;
    row.y = padT + i * pitch;
    row.laneY = row.y + SECTION_H;
    row.stripY = row.laneY + laneH * 5;
    for (let b = row.start; b < row.end; b += 1) rowOf[b] = i;
  });
  const headH = Math.max(2.5, Math.round(laneH * 0.78 * 2) / 2);
  const noteW = Math.max(2, Math.round(Math.min(laneH * 0.56, best.ppb * 0.22) * 2) / 2);
  return { W, H, n, rows: best.rows, rowOf, ppb: best.ppb, laneH, stripH, headH, noteW, x0: GUTTER };
}

const beatX = (L, row, beat) => L.x0 + (beat - row.start) * L.ppb;

// Calls fn(row, x0, x1) for each row a beat range [a, b) crosses.
function eachSegment(L, a, b, fn) {
  if (!(b > a)) return;
  let r = L.rowOf[Math.max(0, Math.min(L.n - 1, Math.floor(a)))];
  while (r < L.rows.length && a < b) {
    const row = L.rows[r];
    const e = Math.min(b, row.end);
    if (e > a) fn(row, beatX(L, row, a), beatX(L, row, e));
    a = Math.max(a, row.end);
    r += 1;
  }
}

function themeOf(canvas) {
  const app = canvas.closest(".ac-app");
  const dark = (app?.dataset.theme || "dark") === "dark";
  const vars = getComputedStyle(app || document.documentElement);
  const v = (name, fallback) => vars.getPropertyValue(name).trim() || fallback;
  return {
    dark,
    key: app?.dataset.theme || "dark",
    surface: v("--surface", dark ? "#313a52" : "#f7f7ff"),
    surface2: v("--surface-2", dark ? "#3d4761" : "#e3e7f4"),
    borderSoft: v("--border-soft", dark ? "#404b66" : "#c7cfe7"),
    textDim: v("--text-dim", dark ? "#95a0bb" : "#535a7c"),
    textFaint: v("--text-faint", dark ? "#8893b0" : "#5e6589"),
    purple: v("--purple", dark ? "#b4befe" : "#4a4585"),
    purpleBri: v("--purple-bri", dark ? "#c6cffe" : "#6860b5"),
    orange: v("--orange", "#ea76cb"),
    font: v("--font-ui", "system-ui, sans-serif"),
    top: dark ? "#252d40" : v("--surface", "#f7f7ff"),
    ink: dark ? "#e8ecfa" : "#2b2f4d",
    tapOutline: dark ? "#8af3ff" : "#0f92b3",
  };
}

// The piano roll's note head, pre-drawn once per color and kind.
function headSprite(cache, color, kind, L, theme, dpr) {
  const key = `${color}|${kind}`;
  if (cache.has(key)) return cache.get(key);
  const w = L.noteW;
  const h = L.headH;
  const pad = 3;
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil((w + pad * 2) * dpr);
  canvas.height = Math.ceil((h + pad * 2) * dpr);
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  const tap = kind === "tap";
  const force = kind === "hopo";
  const fill = force ? mixWithWhite(color, 0.38) : color;
  const r = Math.min(6, w / 2, h / 2);
  const grad = ctx.createLinearGradient(0, pad, 0, pad + h);
  grad.addColorStop(0, alpha(fill, tap ? 0.68 : 0.98));
  grad.addColorStop(1, alpha(fill, tap ? 0.38 : 0.72));
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.roundRect(pad, pad, w, h, r);
  ctx.fill();
  // small heads keep the outline thin, or a HOPO reads as a ring
  const small = w < 7;
  ctx.strokeStyle = tap ? theme.tapOutline : force ? (small ? "rgba(255,255,255,0.6)" : FORCE_OUTLINE) : "rgba(0,0,0,0.28)";
  ctx.lineWidth = tap || force ? (small ? 1 : 2.2) : 1;
  ctx.stroke();
  if (w >= 7 && h >= 9) {
    ctx.fillStyle = tap ? "rgba(255,255,255,0.12)" : force ? "rgba(255,255,255,0.34)" : "rgba(255,255,255,0.22)";
    ctx.beginPath();
    ctx.roundRect(pad + 2, pad + 2, w - 4, Math.min(3, h * 0.18), 2);
    ctx.fill();
  }
  const sprite = { canvas, w: w + pad * 2, h: h + pad * 2 };
  cache.set(key, sprite);
  return sprite;
}

// A soft cyan glow behind star power notes, like the highway's star notes.
function glowSprite(cache, L, dpr) {
  if (cache.has("glow")) return cache.get("glow");
  const size = Math.max(L.headH, L.noteW) * 1.7;
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(size * dpr);
  canvas.height = Math.ceil(size * dpr);
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, alpha(SP_COLOR, 0.42));
  grad.addColorStop(0.5, alpha(SP_COLOR, 0.12));
  grad.addColorStop(1, alpha(SP_COLOR, 0));
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const sprite = { canvas, w: size, h: size };
  cache.set("glow", sprite);
  return sprite;
}

function drawWave(ctx, L, row, wave, fill) {
  const { laneH } = L;
  const x0 = beatX(L, row, row.start);
  const x1 = beatX(L, row, row.end);
  const mid = row.laneY + laneH * 2.5;
  const amp = laneH * 2.3;
  const step = L.ppb / wave.bins;
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.moveTo(x0, mid);
  for (let b = row.start; b < row.end; b += 1) {
    for (let k = 0; k < wave.bins; k += 1) ctx.lineTo(beatX(L, row, b) + (k + 0.5) * step, mid - wave.data[b * wave.bins + k] * amp);
  }
  ctx.lineTo(x1, mid);
  for (let b = row.end - 1; b >= row.start; b -= 1) {
    for (let k = wave.bins - 1; k >= 0; k -= 1) ctx.lineTo(beatX(L, row, b) + (k + 0.5) * step, mid + wave.data[b * wave.bins + k] * amp);
  }
  ctx.closePath();
  ctx.fill();
}

// The waveform as it looks once the stems are separated (as it stays), on its
// own layer.
function drawLitWave(ctx, L, theme, wave) {
  if (!wave) return;
  for (const row of L.rows) drawWave(ctx, L, row, wave, alpha(theme.textDim, theme.dark ? 0.16 : 0.13));
}

// Lanes, grid, waveform and row labels: everything that doesn't change while
// the run goes. A time grid (before the beat is found) has no beat lines.
function drawBackground(ctx, W, H, theme) {
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, theme.top);
  bg.addColorStop(1, theme.surface2);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
}

function drawBase(ctx, L, grid, theme, wave) {
  const { W, H, laneH } = L;
  drawBackground(ctx, W, H, theme);
  const barStart = new Uint8Array(L.n + 1);
  for (const [s] of grid.bars) barStart[s] = 1;
  for (const row of L.rows) {
    const x0 = beatX(L, row, row.start);
    const x1 = beatX(L, row, row.end);
    const w = x1 - x0;
    // the section track and the star power / solo rails
    ctx.fillStyle = alpha(theme.borderSoft, theme.dark ? 0.32 : 0.45);
    ctx.beginPath();
    ctx.roundRect(x0, row.y + 2, w, SECTION_H - 5, 4);
    ctx.fill();
    for (let lane = 0; lane < 5; lane += 1) {
      const y = row.laneY + lane * laneH;
      ctx.fillStyle = lane % 2 === 0
        ? (theme.dark ? "rgba(255,255,255,0.018)" : "rgba(255,255,255,0.22)")
        : (theme.dark ? "rgba(255,255,255,0.045)" : "rgba(74,69,133,0.035)");
      ctx.fillRect(x0, y, w, laneH);
    }
    if (wave) {
      const strength = grid.real ? (theme.dark ? 0.16 : 0.13) : (theme.dark ? 0.06 : 0.05);
      drawWave(ctx, L, row, wave, alpha(theme.textDim, strength));
    }
    ctx.strokeStyle = alpha(theme.borderSoft, theme.dark ? 0.6 : 0.75);
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let lane = 1; lane < 5; lane += 1) {
      const y = Math.round(row.laneY + lane * laneH) - 0.5;
      ctx.moveTo(x0, y);
      ctx.lineTo(x1, y);
    }
    ctx.stroke();
    // time and, once the beat is known, the bar number in the gutter
    ctx.textAlign = "right";
    ctx.textBaseline = "top";
    ctx.fillStyle = theme.textDim;
    ctx.font = `600 10.5px ${theme.font}`;
    ctx.fillText(fmtTime(grid.beatTimes[row.start]), GUTTER - 8, row.laneY);
    if (!grid.real) continue;
    if (L.ppb >= 6) {
      ctx.strokeStyle = theme.dark ? "rgba(255,255,255,0.075)" : "rgba(74,69,133,0.065)";
      ctx.beginPath();
      for (let b = row.start + 1; b < row.end; b += 1) {
        if (barStart[b]) continue;
        const x = Math.round(beatX(L, row, b)) + 0.5;
        ctx.moveTo(x, row.laneY);
        ctx.lineTo(x, row.stripY);
      }
      ctx.stroke();
    }
    ctx.strokeStyle = alpha(theme.purple, theme.dark ? 0.42 : 0.28);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let b = row.start; b <= row.end; b += 1) {
      if (!barStart[b] && b !== row.end) continue;
      const x = Math.round(beatX(L, row, b)) + 0.5;
      ctx.moveTo(x, row.laneY);
      ctx.lineTo(x, row.stripY);
    }
    ctx.stroke();
    if (laneH * 5 >= 26) {
      ctx.fillStyle = alpha(theme.textFaint, 0.8);
      ctx.font = `500 9.5px ${theme.font}`;
      ctx.fillText(`bar ${row.bar0 + 1}`, GUTTER - 8, row.laneY + 13);
    }
  }
}

// Section spans [start, end, type, count] from the written structure lane.
function sectionSpans(score, upTo) {
  const spans = [];
  const counts = {};
  let prev = -1;
  for (let b = 0; b < Math.min(upTo, score.marks.length); b += 1) {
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

function drawFrame(ctx, L, score, theme, base, sprites, t, dpr) {
  const { laneH } = L;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(base, 0, 0);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const phase = score.phase;
  const layingOut = phase === "layout" || phase === "loading";
  // the writer's caret, eased between batches at the rate it has been going
  const caret = layingOut
    ? Math.min(score.nBeats, score.written + Math.min(8, Math.max(0, (t - score.writtenAt) * score.layoutRate)))
    : score.written;
  const shownTo = phase === "loading" ? 0 : Math.max(score.written, Math.floor(caret));

  // solo and star power: a tint over the lanes and a pill on the rails, as on the roll
  const solos = soloSpans(score, shownTo);
  const stars = (score.stars || []).map(([a, b]) => [a, Math.min(b, Math.max(shownTo, a))]).filter(([a, b]) => b > a);
  const railH = (L.stripH - 3) / 2;
  const drawRange = (spans, color, rail) => {
    for (const [a, b] of spans) {
      eachSegment(L, a, b, (row, x0, x1) => {
        ctx.fillStyle = alpha(color, theme.dark ? 0.1 : 0.08);
        ctx.fillRect(x0, row.laneY, x1 - x0, laneH * 5);
        const y = row.stripY + 1.5 + rail * (railH + 1);
        const grad = ctx.createLinearGradient(0, y, 0, y + railH);
        grad.addColorStop(0, alpha(color, 0.9));
        grad.addColorStop(1, alpha(color, 0.6));
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.roundRect(x0 + 0.5, y, Math.max(1, x1 - x0 - 1), railH, railH / 2);
        ctx.fill();
      });
    }
  };
  drawRange(solos, SOLO_COLOR, 1);
  drawRange(stars, SP_COLOR, 0);
  const inStar = new Uint8Array(score.nBeats);
  for (const [a, b] of stars) for (let i = a; i < b; i += 1) inStar[i] = 1;

  // sections, filled in up to the caret
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  for (const [a, b, type, count] of sectionSpans(score, layingOut ? caret : score.nBeats)) {
    const color = sectionKind(type).color;
    let first = true;
    eachSegment(L, a, b, (row, x0, x1) => {
      ctx.fillStyle = alpha(color, theme.dark ? 0.42 : 0.34);
      ctx.beginPath();
      ctx.roundRect(x0 + 1, row.y + 2, Math.max(1, x1 - x0 - 2), SECTION_H - 5, 4);
      ctx.fill();
      if (x1 - x0 > 30) {
        ctx.fillStyle = first ? theme.ink : alpha(theme.ink, 0.55);
        ctx.font = `700 9.5px ${theme.font}`;
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0, row.y, x1 - x0 - 3, SECTION_H);
        ctx.clip();
        ctx.fillText(`${sectionTitle(type)}${count > 1 ? ` ${count}` : ""}`, x0 + 6, row.y + SECTION_H / 2 - 0.5);
        ctx.restore();
      }
      first = false;
    });
  }

  // beats not settled yet are slightly dimmed
  const dimAlpha = 0.3;
  const fillLanes = (row, x0, x1) => ctx.fillRect(x0, row.laneY, x1 - x0, laneH * 5);
  for (let b = 0; b < score.nBeats;) {
    if (score.notes[b] == null) {
      let e = b + 1;
      while (e < score.nBeats && score.notes[e] == null) e += 1;
      ctx.fillStyle = alpha(theme.top, dimAlpha);
      eachSegment(L, b, e, fillLanes);
      b = e;
    } else {
      // a beat that just settled clears over a moment
      const age = t - score.setAt[b];
      if (age < FADE_MS) {
        ctx.fillStyle = alpha(theme.top, dimAlpha * (1 - Math.max(0, age) / FADE_MS));
        eachSegment(L, b, b + 1, fillLanes);
      }
      b += 1;
    }
  }
  // every bar being checked: one pass of light across the rows
  if (phase === "check" && t - score.phaseAt < 900) {
    const p = (t - score.phaseAt) / 900;
    for (const row of L.rows) {
      const x0 = beatX(L, row, row.start);
      const x1 = beatX(L, row, row.end);
      const sweep = x0 + p * (x1 - x0);
      const grad = ctx.createLinearGradient(sweep - 60, 0, sweep + 60, 0);
      grad.addColorStop(0, alpha(theme.purpleBri, 0));
      grad.addColorStop(0.5, alpha(theme.purpleBri, theme.dark ? 0.16 : 0.12));
      grad.addColorStop(1, alpha(theme.purpleBri, 0));
      ctx.fillStyle = grad;
      ctx.fillRect(Math.max(x0, sweep - 60), row.laneY, Math.min(120, x1 - Math.max(x0, sweep - 60)), laneH * 5);
    }
  }

  // a revision's bars: the Fill-in sweep in the app's accent
  const redraw = score.redraw;
  if (redraw) {
    const a = easeOut(Math.min(1, (t - redraw.at) / 200));
    const band = (spans, dashed) => {
      for (const [s, e] of spans) {
        eachSegment(L, s, e, (row, x0, x1) => {
          const w = x1 - x0;
          ctx.fillStyle = alpha(theme.orange, (theme.dark ? 0.12 : 0.1) * a);
          ctx.fillRect(x0, row.laneY, w, laneH * 5);
          if (dashed) {
            ctx.strokeStyle = alpha(theme.orange, 0.85 * a);
            ctx.lineWidth = 1.5;
            ctx.setLineDash([5, 4]);
            ctx.strokeRect(Math.round(x0) + 1.5, row.laneY + 1.5, Math.round(w) - 3, laneH * 5 - 3);
            ctx.setLineDash([]);
          } else {
            ctx.fillStyle = alpha(theme.orange, 0.9 * a);
            ctx.fillRect(x0, row.laneY, 2, laneH * 5);
            ctx.fillRect(x1 - 2, row.laneY, 2, laneH * 5);
          }
          const sweep = x0 + (((t - redraw.at) / 900) % 1) * w;
          const grad = ctx.createLinearGradient(sweep - 50, 0, sweep + 50, 0);
          grad.addColorStop(0, alpha(theme.orange, 0));
          grad.addColorStop(0.5, alpha(theme.orange, (theme.dark ? 0.24 : 0.18) * a));
          grad.addColorStop(1, alpha(theme.orange, 0));
          ctx.fillStyle = grad;
          const gx = Math.max(x0, sweep - 50);
          ctx.fillRect(gx, row.laneY, Math.max(0, Math.min(sweep + 50, x1) - gx), laneH * 5);
        });
      }
    };
    band(redraw.picked, false);
    band(redraw.repeats, true);
  }

  // notes: what a revision took away, this pass's proposals, the settled notes
  const tailH = Math.max(1.5, laneH * 0.22);
  const laneY = (row, lane) => row.laneY + lane * laneH + laneH / 2;
  const drawNotes = (beat, notes, opacity, scale, glow) => {
    const row = L.rows[L.rowOf[beat]];
    const bx = beatX(L, row, beat);
    for (const [pos, mask, sustain, flags] of notes) {
      const x = bx + (pos / 48) * L.ppb;
      const kind = flags & 2 ? "tap" : flags & 1 ? "hopo" : "plain";
      ctx.globalAlpha = opacity;
      if (mask === 0) {
        const barW = Math.max(2, Math.round(L.noteW * 0.5));
        if (sustain > 0) {
          ctx.fillStyle = alpha(OPEN_NOTE_COLOR, 0.22);
          eachSegment(L, beat + pos / 48, beat + (pos + sustain) / 48, (r, x0, x1) => ctx.fillRect(x0, r.laneY + 2, x1 - x0, laneH * 5 - 4));
        }
        ctx.fillStyle = alpha(OPEN_NOTE_COLOR, 0.9);
        ctx.beginPath();
        const h = (laneH * 5 - 4) * scale;
        ctx.roundRect(x - (barW * scale) / 2, row.laneY + laneH * 2.5 - h / 2, barW * scale, h, (barW * scale) / 2);
        ctx.fill();
        continue;
      }
      for (let lane = 0; lane < 5; lane += 1) {
        if (!(mask & (1 << lane))) continue;
        const color = FRET_COLORS[lane];
        if (sustain > 0) {
          ctx.fillStyle = alpha(color, 0.45);
          eachSegment(L, beat + pos / 48, beat + (pos + sustain) / 48, (r, x0, x1) => {
            ctx.beginPath();
            ctx.roundRect(x0, laneY(r, lane) - tailH / 2, x1 - x0, tailH, tailH / 2);
            ctx.fill();
          });
        }
        const cy = laneY(row, lane);
        if (glow) {
          const g = sprites.glow;
          ctx.drawImage(g.canvas, x - g.w / 2, cy - g.h / 2, g.w, g.h);
        }
        const s = headSprite(sprites.heads, color, kind, L, theme, dpr);
        ctx.drawImage(s.canvas, x - (s.w * scale) / 2, cy - (s.h * scale) / 2, s.w * scale, s.h * scale);
      }
    }
    ctx.globalAlpha = 1;
  };
  for (let b = 0; b < score.nBeats; b += 1) {
    if (score.prev[b]?.length) drawNotes(b, score.prev[b], 0.22, 1, false);
  }
  const ghostIn = Math.min(1, (t - score.ghostAt) / GHOST_FADE_MS);
  for (let b = 0; b < score.nBeats; b += 1) {
    const ghost = score.ghosts[b];
    if (!ghost || !ghost[0].length || score.notes[b]) continue;
    drawNotes(b, ghost[0], (0.14 + 0.26 * Math.exp(Math.max(-4, ghost[1]))) * ghostIn, 0.9, false);
  }
  for (let b = 0; b < score.nBeats; b += 1) {
    const notes = score.notes[b];
    if (!notes?.length) continue;
    const age = t - score.setAt[b];
    if (age < POP_MS) {
      const p = Math.max(0, age) / POP_MS;
      drawNotes(b, notes, Math.min(1, p * 3), 1 + 0.45 * (1 - easeOut(p)), inStar[b] === 1);
    } else {
      drawNotes(b, notes, 1, 1, inStar[b] === 1);
    }
  }

  // the writer's caret while the song is planned
  if (layingOut && phase === "layout" && caret < score.nBeats) drawCaret(ctx, L, caret, theme);
}

// A caret at a song position: the layout writer, the separation, the beat finder.
function drawCaret(ctx, L, pos, theme) {
  const row = L.rows[L.rowOf[Math.max(0, Math.min(L.n - 1, Math.floor(pos)))]];
  const x = beatX(L, row, Math.min(pos, row.end));
  const left = beatX(L, row, row.start);
  const glow = ctx.createLinearGradient(x - 24, 0, x, 0);
  glow.addColorStop(0, alpha(theme.purpleBri, 0));
  glow.addColorStop(1, alpha(theme.purpleBri, theme.dark ? 0.22 : 0.16));
  ctx.fillStyle = glow;
  ctx.fillRect(Math.max(left, x - 24), row.y, Math.min(24, x - left), row.stripY + L.stripH - row.y);
  ctx.fillStyle = theme.purpleBri;
  ctx.fillRect(x - 1, row.y, 2, row.stripY + L.stripH - row.y);
  ctx.beginPath();
  ctx.roundRect(x - 4, row.y, 8, SECTION_H - 3, 4);
  ctx.fill();
}

// Before the beat is found: the waveform lights up as far as the separation
// has got, and a caret follows whichever stage is working through the song.
function drawPrepFrame(ctx, L, score, base, lit, t, dpr, theme) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(base, 0, 0);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const split = progressAt(score.split, t) * L.n;
  if (lit && split > 0) {
    eachSegment(L, 0, split, (row, x0, x1) => {
      const h = L.laneH * 5;
      ctx.drawImage(lit, x0 * dpr, row.laneY * dpr, (x1 - x0) * dpr, h * dpr, x0, row.laneY, x1 - x0, h);
    });
  }
  if (score.prep === "split" && score.split && split < L.n) drawCaret(ctx, L, split, theme);
  if (score.prep === "beat" && score.beat) {
    const found = progressAt(score.beat, t) * L.n;
    if (found < L.n) drawCaret(ctx, L, found, theme);
  }
}

const easing = (progress, t) => Boolean(progress) && t - progress.at < progress.dur;

// Whether a frame drawn now would differ from the last one.
function animating(score, t) {
  if (!score) return false;
  if (score.phase === "prep") return easing(score.split, t) || easing(score.beat, t);
  if (score.phase !== "done") return true;
  return t - score.updatedAt < POP_MS + FADE_MS;
}

export default function LiveScore({ score, audioBuffer = null, audioOffset = 0 }) {
  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const scoreRef = useRef(score);
  scoreRef.current = score;
  // The song's loudness and the offset that goes with that audio: the board
  // keeps the last one while a new file decodes.
  const [audio, setAudio] = useState(null);
  useEffect(() => {
    let live = true;
    songEnvelope(audioBuffer).then((env) => { if (live && env) setAudio({ env, offset: audioOffset }); });
    return () => { live = false; };
  }, [audioBuffer, audioOffset]);
  // Before the beat is found, rows of time over the song's length (half
  // seconds, so a rebuild only comes with a real change).
  const prepSeconds = score?.nBeats
    ? 0
    : Math.round(2 * (score?.duration || (audio ? Math.max(0, audio.env.duration - audio.offset) : 0))) / 2;
  const grid = useMemo(() => {
    if (score?.nBeats) return { nBeats: score.nBeats, beatTimes: score.beatTimes, bars: score.bars, real: true };
    return prepSeconds > 0 ? prepGrid(prepSeconds) : null;
  }, [score?.nBeats, score?.beatTimes, score?.bars, prepSeconds]);
  const wave = useMemo(
    () => beatWave(audio?.env, grid?.beatTimes, grid?.nBeats, audio?.offset || 0),
    [audio, grid]
  );
  const viewRef = useRef({ grid, wave });
  viewRef.current = { grid, wave };
  const stateRef = useRef({ dirty: true });
  stateRef.current.dirty = true;

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return undefined;
    const st = stateRef.current;
    let frame = 0;
    let last = -Infinity;
    let base = null;
    let lit = null;
    let baseKey = "";
    let layout = null;
    let theme = null;
    let sprites = null;
    // the time rows fade into bars when the beat is found
    let fade = null;
    const tick = (t) => {
      frame = requestAnimationFrame(tick);
      const current = scoreRef.current;
      const { grid: g, wave: w } = viewRef.current;
      if (!current) return;
      const fading = fade && t - fade.at < GRID_FADE_MS;
      if (!st.dirty && !fading && !animating(current, t)) return;
      if (t - last < FRAME_MS - 2) return;
      last = t;
      st.dirty = false;
      const W = wrap.clientWidth;
      const H = wrap.clientHeight;
      if (W < 40 || H < 40) return;
      const dpr = window.devicePixelRatio || 1;
      const app = canvas.closest(".ac-app");
      const key = `${W}|${H}|${dpr}|${app?.dataset.theme || ""}`;
      if (!g) {
        // the song's length isn't known yet: just the board
        canvas.width = Math.floor(W * dpr);
        canvas.height = Math.floor(H * dpr);
        canvas.style.width = `${W}px`;
        canvas.style.height = `${H}px`;
        const ctx = canvas.getContext("2d");
        ctx.scale(dpr, dpr);
        drawBackground(ctx, W, H, themeOf(canvas));
        base = null;
        return;
      }
      if (key !== baseKey || !base || base.__wave !== w || base.__grid !== g) {
        if (base && !base.__grid.real && g.real && key === baseKey) {
          const from = document.createElement("canvas");
          from.width = canvas.width;
          from.height = canvas.height;
          from.getContext("2d").drawImage(canvas, 0, 0);
          fade = { from, at: t };
        }
        baseKey = key;
        theme = themeOf(canvas);
        layout = layoutScore(g, W, H);
        canvas.width = Math.floor(W * dpr);
        canvas.height = Math.floor(H * dpr);
        canvas.style.width = `${W}px`;
        canvas.style.height = `${H}px`;
        base = document.createElement("canvas");
        base.width = canvas.width;
        base.height = canvas.height;
        base.__wave = w;
        base.__grid = g;
        const bctx = base.getContext("2d");
        bctx.scale(dpr, dpr);
        drawBase(bctx, layout, g, theme, w);
        lit = null;
        if (!g.real && w) {
          lit = document.createElement("canvas");
          lit.width = canvas.width;
          lit.height = canvas.height;
          const lctx = lit.getContext("2d");
          lctx.scale(dpr, dpr);
          drawLitWave(lctx, layout, theme, w);
        }
        sprites = { heads: new Map(), glow: null };
        sprites.glow = glowSprite(new Map(), layout, dpr);
      }
      const ctx = canvas.getContext("2d");
      if (g.real) drawFrame(ctx, layout, current, theme, base, sprites, t, dpr);
      else drawPrepFrame(ctx, layout, current, base, lit, t, dpr, theme);
      if (fade) {
        const p = (t - fade.at) / GRID_FADE_MS;
        if (p >= 1) fade = null;
        else {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.globalAlpha = 1 - easeOut(p);
          ctx.drawImage(fade.from, 0, 0);
          ctx.globalAlpha = 1;
        }
      }
    };
    frame = requestAnimationFrame(tick);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => { st.dirty = true; });
    observer?.observe(wrap);
    const app = canvas.closest(".ac-app");
    const themeObserver = app && typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => { baseKey = ""; st.dirty = true; })
      : null;
    themeObserver?.observe(app, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      themeObserver?.disconnect();
    };
  }, []);

  return (
    <div className="live-score" ref={wrapRef}>
      <canvas ref={canvasRef} aria-hidden="true" />
    </div>
  );
}
