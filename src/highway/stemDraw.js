// Drawing a stem flat along a timeline (the edit rolls and the vocals stage):
// time runs left to right, the stem's loudness or waveform mirrored about a
// center line, in the stage's stem style (stemStyle.js).

import { barSecondsFor, stemBars } from "./stemGraph.js";

function hexToRgb(color) {
  const hex = String(color || "").trim();
  const full = hex.length === 4
    ? `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`
    : hex;
  const n = full.startsWith("#") ? Number.parseInt(full.slice(1), 16) : NaN;
  if (!Number.isFinite(n)) return [255, 255, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function alpha(color, amount) {
  const [r, g, b] = hexToRgb(color);
  return `rgba(${r},${g},${b},${amount})`;
}

export function mixWithWhite(color, amount) {
  const [r, g, b] = hexToRgb(color);
  const mix = (value) => Math.round(value + (255 - value) * amount).toString(16).padStart(2, "0");
  return `#${mix(r)}${mix(g)}${mix(b)}`;
}

export function drawRoundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fill();
}

// The stem picked on the stage across the lanes (time runs with the roll), in
// the stage's style (stemStyle.js), so notes can be lined up with it. stem:
// { graph, offset, wave } from StageStems.
export function drawStemWave(ctx, stem, style, tempoMap, tickToX, startTick, endTick, top, height, dark) {
  const graph = stem?.graph;
  if (!graph || !tempoMap) return;
  const cy = top + height / 2;
  const amp = height * 0.46;
  const t0 = tempoMap.tickToSeconds(Math.max(0, startTick));
  const t1 = tempoMap.tickToSeconds(endTick);
  const xAt = (seconds) => tickToX(tempoMap.secondsToTick(seconds));
  const fs = graph.frameSeconds;
  const first = Math.max(0, Math.floor((t0 + stem.offset) / fs) - 1);
  const last = Math.min(graph.nFrames - 1, Math.ceil((t1 + stem.offset) / fs) + 1);
  if (last <= first) return;
  ctx.save();

  const shape = (xs, ws, fill, edge) => {
    if (xs.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(xs[0], cy - ws[0]);
    for (let i = 1; i < xs.length; i += 1) ctx.lineTo(xs[i], cy - ws[i]);
    for (let i = xs.length - 1; i >= 0; i -= 1) ctx.lineTo(xs[i], cy + ws[i]);
    ctx.closePath();
    ctx.fillStyle = alpha(graph.color, fill);
    ctx.fill();
    if (edge) {
      ctx.strokeStyle = alpha(graph.color, edge);
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  };
  const hits = (core) => {
    for (let f = first; f <= last; f += 1) {
      const k = graph.onset[f];
      if (k < 0.15) continue;
      const x = Math.round(xAt(f * fs - stem.offset)) + 0.5;
      const h = amp * (0.35 + 0.6 * k);
      const glow = ctx.createLinearGradient(0, cy - h, 0, cy + h);
      glow.addColorStop(0, alpha(graph.color, 0));
      glow.addColorStop(0.5, alpha(graph.color, (dark ? 0.35 : 0.45) + 0.45 * k));
      glow.addColorStop(1, alpha(graph.color, 0));
      ctx.strokeStyle = glow;
      ctx.lineWidth = 1.5 + k * (core ? 2 : 1);
      ctx.beginPath();
      ctx.moveTo(x, cy - h);
      ctx.lineTo(x, cy + h);
      ctx.stroke();
      if (core) {
        ctx.fillStyle = alpha(mixWithWhite(graph.color, 0.25), 0.9 + 0.1 * k);
        drawRoundRect(ctx, x - 2, cy - h * 0.4, 4, h * 0.8, 2);
      }
    }
  };

  if (style === "wave" && stem.wave) {
    const w = stem.wave;
    const i0 = Math.max(0, Math.floor((t0 + w.offset) * w.rate) - 1);
    const i1 = Math.min(w.peaks.length - 1, Math.ceil((t1 + w.offset) * w.rate) + 1);
    const xs = [];
    const ws = [];
    for (let i = i0; i <= i1; i += 1) {
      xs.push(xAt(i / w.rate - w.offset));
      ws.push(amp * (0.01 + 0.99 * w.peaks[i]));
    }
    shape(xs, ws, dark ? 0.22 : 0.26, dark ? 0.5 : 0.6);
  } else if ((style === "bars" || style === "finebars") && stem.wave) {
    for (const bar of stemBars(stem.wave, t0, t1, barSecondsFor(style))) {
      const x0 = xAt(bar.start);
      const x1 = xAt(bar.end);
      const f = Math.round((bar.start + stem.offset) / fs);
      const hit = f >= 0 && f < graph.nFrames ? Math.max(graph.onset[f], graph.onset[f - 1] || 0) : 0;
      const span = x1 - x0;
      const bw = span < 3 ? span : span * 0.66;
      const h = amp * (0.015 + 0.985 * bar.value);
      ctx.fillStyle = alpha(hit > 0.3 ? mixWithWhite(graph.color, 0.3) : graph.color, (dark ? 0.24 : 0.3) + 0.36 * bar.value + 0.15 * hit);
      if (bw >= 3) drawRoundRect(ctx, x0 + (span - bw) / 2, cy - h, bw, h * 2, Math.min(bw / 2, h, 3));
      else ctx.fillRect(x0, cy - h, Math.max(0.6, bw), h * 2);
    }
  } else if (style === "bars" || style === "finebars") {
    const STEP = 2;
    for (let f = first - (first % STEP); f <= last; f += STEP) {
      let level = 0;
      let hit = 0;
      for (let i = f; i < f + STEP && i < graph.nFrames; i += 1) {
        level = Math.max(level, graph.level[i]);
        hit = Math.max(hit, graph.onset[i]);
      }
      if (level < 0.04) continue;
      const x0 = xAt(f * fs - stem.offset);
      const x1 = xAt((f + STEP) * fs - stem.offset);
      const bw = Math.max(1, (x1 - x0) * 0.62);
      const h = amp * (0.04 + 0.96 * Math.pow(level, 1.4));
      ctx.fillStyle = alpha(hit > 0.3 ? mixWithWhite(graph.color, 0.35) : graph.color, (dark ? 0.2 : 0.26) + 0.35 * level + 0.2 * hit);
      drawRoundRect(ctx, x0 + (x1 - x0 - bw) / 2, cy - h, bw, h * 2, Math.min(bw / 2, h));
    }
  } else {
    const xs = [];
    const ws = [];
    const thin = style === "pulses";
    for (let f = first; f <= last; f += 1) {
      xs.push(xAt(f * fs - stem.offset));
      ws.push(amp * (thin ? 0.01 + 0.08 * Math.pow(graph.level[f], 1.2) : 0.015 + 0.985 * Math.pow(graph.level[f], 1.5)));
    }
    shape(xs, ws, thin ? (dark ? 0.35 : 0.4) : dark ? 0.16 : 0.2, thin ? 0 : dark ? 0.42 : 0.55);
    hits(thin);
  }
  ctx.restore();
}
