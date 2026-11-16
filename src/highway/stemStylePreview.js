// Small drawings of the stem styles for the Highway settings: a made-up
// stretch of the stem (hits for drums, phrases for a voice, notes for the
// rest) drawn the way that style draws it on the highway, time running up
// the middle of the board.

const RATE = 120; // peaks per second of the made-up audio
const SECONDS = 1.6;

function random(seed) {
  let x = seed;
  return () => {
    x = (x * 1664525 + 1013904223) % 4294967296;
    return x / 4294967296;
  };
}

// { peaks, level, hits } for a kind of stem, 0..1 each.
function sample(stemId) {
  const n = Math.round(RATE * SECONDS);
  const rand = random(stemId.length * 7919 + 17);
  const peaks = new Float32Array(n);
  const hits = new Float32Array(n);
  const attack = (at, strength, decay) => {
    hits[at] = Math.max(hits[at], strength);
    for (let i = at; i < n; i += 1) {
      const v = strength * Math.exp(-(i - at) / decay);
      if (v < 0.01) break;
      peaks[i] = Math.max(peaks[i], v);
    }
  };
  if (stemId === "drums") {
    for (let beat = 0; beat < 4; beat += 1) attack(Math.round((beat * 0.4 + 0.06) * RATE), beat % 2 ? 0.7 : 1, 6);
    for (let beat = 0; beat < 4; beat += 1) attack(Math.round((beat * 0.4 + 0.26) * RATE), 0.35, 3);
  } else if (stemId === "vocals") {
    for (const [start, end] of [[0.08, 0.62], [0.82, 1.5]]) {
      const a = Math.round(start * RATE);
      const b = Math.round(end * RATE);
      hits[a] = 0.7;
      for (let i = a; i < b; i += 1) {
        const x = (i - a) / (b - a);
        peaks[i] = Math.sin(Math.PI * x) ** 0.6 * (0.75 + 0.25 * Math.sin(i / 3));
      }
    }
  } else {
    for (let note = 0; note < 4; note += 1) attack(Math.round((note * 0.38 + 0.05) * RATE), 0.65 + 0.35 * rand(), 30);
  }
  for (let i = 0; i < n; i += 1) peaks[i] = Math.min(1, peaks[i] * (0.82 + 0.18 * rand()));
  // The level is the peaks smoothed, as the mel frames are.
  const level = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    let sum = 0;
    let count = 0;
    for (let j = Math.max(0, i - 3); j <= Math.min(n - 1, i + 3); j += 1) { sum += peaks[j]; count += 1; }
    level[i] = sum / count;
  }
  return { peaks, level, hits };
}

function rgb(color) {
  const hex = String(color || "#ffffff").replace("#", "");
  const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
  const value = parseInt(full, 16) || 0;
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

// A shape mirrored around the middle: widths[i] at row i, from the bottom up.
function fillShape(ctx, cx, rowY, widths, color, { fill = 0.42, edge = 0.7 } = {}) {
  ctx.beginPath();
  widths.forEach((w, i) => (i ? ctx.lineTo(cx - w, rowY(i)) : ctx.moveTo(cx - w, rowY(i))));
  for (let i = widths.length - 1; i >= 0; i -= 1) ctx.lineTo(cx + widths[i], rowY(i));
  ctx.closePath();
  ctx.globalAlpha = fill;
  ctx.fillStyle = color;
  ctx.fill();
  if (edge) {
    ctx.globalAlpha = edge;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function drawHits(ctx, cx, rowY, hits, half, color, { min = 0.3, width = 0.7, core = false } = {}) {
  hits.forEach((hit, i) => {
    if (hit < min) return;
    const w = half * width * (0.45 + 0.55 * hit);
    const y = rowY(i);
    ctx.globalAlpha = 0.35 + 0.5 * hit;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(cx - w, y - 2, w * 2, 4, 2);
    ctx.fill();
    if (core) {
      ctx.globalAlpha = 0.9;
      ctx.fillStyle = "#fff";
      ctx.beginPath();
      ctx.roundRect(cx - w * 0.55, y - 0.75, w * 1.1, 1.5, 1);
      ctx.fill();
    }
  });
  ctx.globalAlpha = 1;
}

export function drawStemStylePreview(canvas, style, stemId, color) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const { peaks, level, hits } = sample(stemId);
  const n = peaks.length;
  const cx = width / 2;
  const half = width / 2 - 4;
  const rowY = (i) => height - (i / (n - 1)) * height;

  if (style === "wave") {
    fillShape(ctx, cx, rowY, Array.from(peaks, (v) => half * (0.01 + 0.66 * v)), color);
  } else if (style === "ribbon") {
    fillShape(ctx, cx, rowY, Array.from(level, (v) => half * (0.02 + 0.62 * v ** 1.5)), color, { fill: 0.4, edge: 0.6 });
    drawHits(ctx, cx, rowY, hits, half, color);
  } else if (style === "bars" || style === "finebars") {
    const step = style === "finebars" ? 7 : 12;
    const [r, g, b] = rgb(color);
    for (let i = 0; i + step <= n; i += step) {
      let peak = 0;
      let sum = 0;
      let hit = 0;
      for (let j = i; j < i + step; j += 1) { peak = Math.max(peak, peaks[j]); sum += peaks[j]; hit = Math.max(hit, hits[j]); }
      const value = 0.6 * peak + 0.4 * (sum / step);
      if (value < 0.02) continue;
      const y0 = rowY(i);
      const y1 = rowY(i + step);
      const h = (y0 - y1) * 0.66;
      const w = half * (0.015 + 0.64 * value);
      const lift = Math.min(1, hit * 1.2) * 0.5;
      const mix = (c) => Math.round(c + (255 - c) * lift);
      ctx.globalAlpha = 0.35 + 0.5 * value + 0.15 * hit;
      ctx.fillStyle = `rgb(${mix(r)},${mix(g)},${mix(b)})`;
      ctx.beginPath();
      ctx.roundRect(cx - w, y1 + (y0 - y1 - h) / 2, w * 2, h, Math.min(h / 2, w, 2));
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  } else {
    fillShape(ctx, cx, rowY, Array.from(level, (v) => half * (0.008 + 0.06 * v ** 1.2)), color, { fill: 0.55, edge: 0 });
    drawHits(ctx, cx, rowY, hits, half, color, { min: 0.12, width: 0.85, core: true });
  }
}
