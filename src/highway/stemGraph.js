// A stem drawn on the highway, from its separation's mel tables
// (shared/stemTables.js stemPowers): what the renderer needs to
// lay the stem under the notes, one row per table frame.
//
//   level  how loud the stem is (0..1 against its own loud parts)
//   onset  how sharply it just got louder (0..1), so hits read as lines
//
// Built once per stem pick, in a worker (stemLook.worker.js); the renderer
// only reads it.

export const STEM_FRAME_SECONDS = 512 / 22050;
const LEVEL_RANGE_DB = 32;
const MEL_RANGE_DB = 58;
// Waveform peaks (the "wave" and "bars" styles): one per PEAK_SIZE samples of
// the stem at the tables' 22,050 Hz, so exactly 210 a second.
export const PEAK_SIZE = 105;

// The value `share` of the frames stay under; a long list (every mel band of
// every frame) is read from an even sample of it, which lands within a hair.
const PERCENTILE_SAMPLE = 65536;
function percentile(values, share) {
  const step = Math.max(1, Math.floor(values.length / PERCENTILE_SAMPLE));
  const sorted = (step > 1 ? Float32Array.from({ length: Math.ceil(values.length / step) }, (_, i) => values[i * step]) : Float32Array.from(values)).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] || 0;
}

// powers: { nMels, nFrames, mix, stems } from stemPowers; ids: the picked
// stem ids, or ["mix"]. Their power adds up, as heard together.
export function buildStemGraph(powers, ids, color = null) {
  const { nMels, nFrames } = powers;
  const sources = ids.map((id) => (id === "mix" ? powers.mix : powers.stems[id])).filter(Boolean);
  if (!sources.length || !nFrames) return null;
  const power = new Float32Array(nMels * nFrames);
  for (const source of sources) for (let i = 0; i < power.length; i += 1) power[i] += source[i];
  return stemGraphFromPower(power, nMels, nFrames, color);
}

// The same graph from the stems' summed power per (band, frame), band-major
// (stemGains.js scanStemPower). `power` is turned into dB in place, so a long
// song's graph needs no second array that size.
export function stemGraphFromPower(power, nMels, nFrames, color = null) {
  if (!nFrames) return null;
  // Loudness per frame, and the bands' dB for the flux and the graph.
  const db = power;
  const frameDb = new Float32Array(nFrames);
  for (let f = 0; f < nFrames; f += 1) {
    let sum = 0;
    for (let m = 0; m < nMels; m += 1) {
      const p = power[m * nFrames + f];
      sum += p;
      db[m * nFrames + f] = 10 * Math.log10(p + 1e-12);
    }
    frameDb[f] = 10 * Math.log10(sum + 1e-12);
  }
  const top = percentile(frameDb, 0.995);
  const level = new Float32Array(nFrames);
  for (let f = 0; f < nFrames; f += 1) {
    level[f] = Math.max(0, Math.min(1, (frameDb[f] - (top - LEVEL_RANGE_DB)) / LEVEL_RANGE_DB));
  }

  // Spectral flux: how much the bands rose since the frame before, less the
  // flux around it, so a hit stands out from a busy passage.
  const bandTop = percentile(db, 0.995);
  const floor = bandTop - MEL_RANGE_DB;
  const flux = new Float32Array(nFrames);
  for (let f = 1; f < nFrames; f += 1) {
    let rise = 0;
    for (let m = 0; m < nMels; m += 1) {
      const a = Math.max(floor, db[m * nFrames + f - 1]);
      const b = Math.max(floor, db[m * nFrames + f]);
      if (b > a) rise += b - a;
    }
    flux[f] = rise / nMels;
  }
  const onset = new Float32Array(nFrames);
  const SPAN = 8;
  let windowSum = 0;
  for (let f = 0; f < Math.min(nFrames, SPAN); f += 1) windowSum += flux[f];
  for (let f = 0; f < nFrames; f += 1) {
    const add = f + SPAN;
    const drop = f - SPAN - 1;
    if (add < nFrames) windowSum += flux[add];
    if (drop >= 0) windowSum -= flux[drop];
    const count = Math.min(nFrames - 1, add) - Math.max(0, drop + 1) + 1;
    onset[f] = Math.max(0, flux[f] - (windowSum / count) * 1.25);
  }
  // Only a frame that tops its neighbors is a hit; the rest of a rise isn't.
  const peaks = new Float32Array(nFrames);
  for (let f = 1; f < nFrames - 1; f += 1) {
    if (onset[f] > 0 && onset[f] >= onset[f - 1] && onset[f] > onset[f + 1]) peaks[f] = onset[f];
  }
  const nonzero = Array.from(peaks).filter((v) => v > 0);
  const onsetTop = nonzero.length ? percentile(nonzero, 0.9) : 1;
  for (let f = 0; f < nFrames; f += 1) peaks[f] = Math.min(1, peaks[f] / (onsetTop || 1));

  return {
    color,
    frameSeconds: STEM_FRAME_SECONDS,
    nFrames,
    level,
    onset: peaks,
  };
}

// Peaks scaled 0..1 against the loud parts (in place).
export function normalizePeaks(peaks) {
  const top = percentile(peaks, 0.995) || 1;
  for (let i = 0; i < peaks.length; i += 1) peaks[i] = Math.min(1, peaks[i] / top);
  return peaks;
}

// How loud each row is per table frame, 0..1 against the song's loud parts
// (40 dB below them is 0), for the stem chips' meters.
export function stemLevels(powers, ids) {
  const { nMels, nFrames } = powers;
  const out = {};
  let top = -Infinity;
  for (const id of ids) {
    const power = id === "mix" ? powers.mix : powers.stems[id];
    if (!power) continue;
    const db = new Float32Array(nFrames);
    for (let f = 0; f < nFrames; f += 1) {
      let sum = 0;
      for (let m = 0; m < nMels; m += 1) sum += power[m * nFrames + f];
      db[f] = 10 * Math.log10(sum + 1e-12);
      if (db[f] > top) top = db[f];
    }
    out[id] = db;
  }
  for (const db of Object.values(out)) {
    for (let f = 0; f < db.length; f += 1) db[f] = Math.max(0, Math.min(1, (db[f] - (top - 40)) / 40));
  }
  return out;
}

// Bars from waveform peaks, on a fixed grid so they don't shimmer as they
// scroll: { start, end, value } in chart seconds, value 0..1 from the
// loudest and the average peak in the bar. "finebars" are narrower.
export function barSecondsFor(style) {
  return style === "finebars" ? 0.012 : 0.02;
}
export function stemBars(wave, fromSeconds, toSeconds, barSeconds) {
  const n = Math.max(1, Math.round(barSeconds * wave.rate));
  const k0 = Math.max(0, Math.floor(((fromSeconds + wave.offset) * wave.rate) / n));
  const k1 = Math.ceil(((toSeconds + wave.offset) * wave.rate) / n);
  const bars = [];
  for (let k = k0; k <= k1; k += 1) {
    const i0 = k * n;
    if (i0 >= wave.peaks.length) break;
    const i1 = Math.min(wave.peaks.length, i0 + n);
    let peak = 0;
    let sum = 0;
    for (let i = i0; i < i1; i += 1) {
      peak = Math.max(peak, wave.peaks[i]);
      sum += wave.peaks[i];
    }
    const value = 0.6 * peak + 0.4 * (sum / (i1 - i0));
    if (value < 0.02) continue;
    bars.push({ start: i0 / wave.rate - wave.offset, end: i1 / wave.rate - wave.offset, value });
  }
  return bars;
}
