"use strict";

// Long-song sliding-window regression suite: songs over a model's beat limit
// (1280) or token limit (8192) chart end to end, and songs under it keep the
// exact single-pass path.
//
//   node engine/test/sliding-window-long-songs.cjs [--models <folder>] [--skip-onnx] [--baseline-dir <dir>] [--only unit|f3|bass|drums|ar|sections|inpaint|vocals]
//
// The unit part needs no models. The ONNX part runs the real models from
// engine/models-onnx (and the user's models folder for fretformer-v2):
//   - <=1280-beat invariance: a short song's tokens are deterministic and the
//     windowed machinery never engages; the ears' windowed call is bit for bit
//     the single call under the limit; with --baseline-dir, tokens are
//     compared against files captured before the windowed code existed.
//   - >1280-beat end to end: F3 guitar + sections, bass, drums (exact stream
//     round trip), the AR transcriber past both the beat and the token limit,
//     standalone songSections, windowed Regenerate at a beat past 1280 for
//     both inpaint modes, and the vocals ears' chunked encoder.
//
// Prints one PASS/FAIL line per test; exits 1 when any fails.

const fs = require("fs");
const path = require("path");
require("../lib/onnx/sessionLoader.cjs");
const onnxLib = require("../lib/onnx/index.cjs");
const slidingWindow = require("../lib/onnx/slidingWindow.mjs");
const beatDiffusion = require("../lib/onnx/beatDiffusion.mjs");
const sectionModel = require("../lib/onnx/sectionModel.mjs");
const vocalLm = require("../lib/onnx/vocalLm.mjs");
const transcribeLib = require("../lib/onnx/transcribe.mjs");
const runtime = require("../lib/onnx/runtime.mjs");
const drumTokens = require("../lib/onnx/drumTokens.mjs");

const ENGINE_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.join(ENGINE_ROOT, "..");
const DEFAULT_MODEL_ROOTS = [
  path.join(ENGINE_ROOT, "models-onnx"),
  path.join(process.env.HOME || "", ".local/share/autochart/models"),
];

// ---------------------------------------------------------------- harness

const results = [];
let failures = 0;

function record(name, ok, info = "") {
  results.push({ name, ok });
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info ? `  ${info}` : ""}`);
}

function assert(name, cond, info = "") {
  if (!cond) throw new Error(`${name}${info ? `: ${info}` : ""}`);
}

async function test(name, fn) {
  try {
    await fn();
    record(name, true);
  } catch (error) {
    record(name, false, String(error && error.message || error).split("\n")[0]);
  }
}

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(name);
const ONLY = arg("--only");

// ---------------------------------------------------------------- synth

// Deterministic synthetic audio: an LCG-seeded mix of a sweeping tone and
// noise, the same for every run, so every check is reproducible.
function synthMono(seed, n) {
  const out = new Float32Array(n);
  let a = (Math.imul(seed, 2654435761) >>> 0) || 1;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i < n; i += 1) {
    const t = i / 22050;
    const env = 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / 4);
    const tone = 0.3 * Math.sin(2 * Math.PI * (110 + 60 * Math.sin((2 * Math.PI * t) / 23.7)) * t);
    out[i] = 0.25 * env * tone + 0.05 * (next() * 2 - 1);
  }
  return out;
}

const BEAT_SEC = 0.5;
function beatTimesOf(nBeats) {
  const times = new Float64Array(nBeats + 1);
  for (let i = 0; i <= nBeats; i += 1) times[i] = i * BEAT_SEC;
  return times;
}

function modelRoots() {
  const asked = arg("--models");
  if (asked) return [path.resolve(asked)];
  return DEFAULT_MODEL_ROOTS;
}

function manifestFolder(root, folder) {
  const direct = path.join(root, folder);
  const nested = path.join(root, "models", folder);
  // a usable model folder has its manifest and at least one graph; some dev
  // trees also hold a manifest-only stub, which never stands in for the real one
  const usable = (dir) => {
    if (!fs.existsSync(path.join(dir, "manifest.json"))) return false;
    try {
      return fs.readdirSync(dir).some((f) => f.endsWith(".onnx"));
    } catch {
      return false;
    }
  };
  if (usable(direct)) return direct;
  if (usable(nested)) return nested;
  return null;
}

async function loadManifest(folder) {
  const root = modelRoots().find((r) => manifestFolder(r, folder) != null);
  assert("model manifest found", root, `${folder} not under ${modelRoots().join(", ")}`);
  const job = { engine: { modelsFolder: root }, generator: { models: { onnxFolder: folder } } };
  const manifest = await onnxLib.loadModelsManifest(REPO_ROOT, job);
  manifest.folder = manifestFolder(root, folder);
  return manifest;
}

function hasModel(folder) {
  return modelRoots().some((r) => manifestFolder(r, folder) != null);
}

function stemMonos(manifest, nSamples) {
  const order = manifest.stages.transcriber.channelOrder;
  const monos = {};
  order.forEach((name, k) => { if (name !== "full") monos[name] = synthMono(101 + k, nSamples); });
  return monos;
}

const SETTINGS = {
  difficulty: "hard", temperature: 0, topP: 1.0, seed: 1234, guidanceScale: 1.0,
  knobs: {}, knobsActive: false, solos: true, sectionModel: true, smoothing: false,
};

// A model's transcription over synthetic audio, with its partial-chart stream
// and (for beat-diffusion models) the live board's events collected.
async function transcribeSynthetic(folder, nBeats, { onDiffusion = null, audioSeed = 7 } = {}) {
  const manifest = await loadManifest(folder);
  const fullMono = synthMono(audioSeed, Math.round((nBeats * BEAT_SEC + 0.25) * 22050));
  const partials = [];
  const diffusion = [];
  const result = await onnxLib.transcribe({
    manifest, device: "cpu", settings: SETTINGS,
    knobNames: (manifest.stages.transcriber.vocab && manifest.stages.transcriber.vocab.DESCRIPTOR_NAMES) || onnxLib.DESCRIPTOR_NAMES,
    fullMono, stemMonos: stemMonos(manifest, fullMono.length), melTables: null,
    audioDuration: nBeats * BEAT_SEC + 0.25,
    beatTimes: beatTimesOf(nBeats), resolution: 192,
    log: null,
    onPartial: (p) => partials.push({ committedBeats: p.committedBeats, done: p.done }),
    ...(onDiffusion ? { onDiffusion: (event) => diffusion.push(event) } : {}),
  });
  const chart = onnxLib.chartFromTokens({
    tokens: result.tokens, structure: result.structure, nBeats: result.nBeats,
    resolution: 192, syncLines: result.syncLines, offset: 0,
    metadata: { title: "T", artist: "A", charter: "C" }, difficulty: SETTINGS.difficulty,
    chartFormat: onnxLib.chartFormatOf(manifest), instrument: result.instrument || "guitar",
    tokenFormat: onnxLib.drumTokenFormatOf(manifest),
  });
  return { manifest, result, chart, partials, diffusion };
}

function issuesZero(issues) {
  return !issues.orphanModifiers && !issues.orphanPositions && !issues.notesWithoutPosition && !issues.duplicatePositions;
}

function monotonic(partials) {
  let last = -1;
  for (const p of partials) {
    if (p.committedBeats < last) return false;
    last = Math.max(last, p.committedBeats);
  }
  return true;
}

const countBeatsIn = (tokens) => tokens.reduce((n, t) => (t === onnxLib.BEAT_TOKEN ? n + 1 : n), 0);

// ---------------------------------------------------------------- legacy reference

// The full-matrix structureHints exactly as it was before the bounded
// long-song path landed: at or under HINT_EXACT_MAX_BEATS (2048) beats the
// current implementation must reproduce these hints bit for bit.

const LEGACY_NOVELTY_WINDOWS = [8, 16, 32];
const LEGACY_REPEAT_WINDOW = 16;
const LEGACY_REPEAT_MIN_GAP = 16;
const LEGACY_PART_WINDOW = 8;
const LEGACY_PART_COUNTS = [4, 8];
const LEGACY_KMEANS_ROUNDS = 12;
const LEGACY_HINT_DIM = LEGACY_NOVELTY_WINDOWS.length + 3 + LEGACY_PART_COUNTS.reduce((a, b) => a + b, 0);
const lfround = Math.fround;

function legacyUnitRows32(f, n, d) {
  const out = new Float32Array(n * d);
  for (let i = 0; i < n; i += 1) {
    let s = 0;
    for (let k = 0; k < d; k += 1) s += f[i * d + k] * f[i * d + k];
    const norm = Math.max(lfround(Math.sqrt(s)), 1e-6);
    for (let k = 0; k < d; k += 1) out[i * d + k] = lfround(f[i * d + k] / norm);
  }
  return out;
}

function legacyUnitRows64(x, n, d) {
  for (let i = 0; i < n; i += 1) {
    let s = 0;
    for (let k = 0; k < d; k += 1) s += x[i * d + k] * x[i * d + k];
    const norm = Math.max(Math.sqrt(s), 1e-6);
    for (let k = 0; k < d; k += 1) x[i * d + k] /= norm;
  }
  return x;
}

function legacyCumRows32(f, n, d) {
  const total = new Float32Array((n + 1) * d);
  for (let i = 0; i < n; i += 1) {
    for (let k = 0; k < d; k += 1) total[(i + 1) * d + k] = lfround(total[i * d + k] + f[i * d + k]);
  }
  return total;
}

function legacyWindowMeans(total, d, lo, hi) {
  const n = lo.length;
  const out = new Float64Array(n * d);
  for (let i = 0; i < n; i += 1) {
    const count = Math.max(hi[i] - lo[i], 1);
    for (let k = 0; k < d; k += 1) out[i * d + k] = lfround(total[hi[i] * d + k] - total[lo[i] * d + k]) / count;
  }
  return out;
}

function legacyZscore(x) {
  let mean = 0;
  for (const v of x) mean += v;
  mean /= x.length;
  let varSum = 0;
  for (const v of x) varSum += (v - mean) * (v - mean);
  const std = Math.max(Math.sqrt(varSum / x.length), 1e-6);
  return x.map((v) => (v - mean) / std);
}

function legacyNovelty(total, n, d, window) {
  const idx = Array.from({ length: n }, (_, i) => i);
  const before = legacyUnitRows64(legacyWindowMeans(total, d, idx.map((b) => Math.max(b - window, 0)), idx), n, d);
  const after = legacyUnitRows64(legacyWindowMeans(total, d, idx, idx.map((b) => Math.min(b + window, n))), n, d);
  const change = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let s = 0;
    for (let k = 0; k < d; k += 1) s += before[i * d + k] * after[i * d + k];
    change[i] = 1 - s;
  }
  return legacyZscore(change);
}

function legacyPercentile(values, q) {
  const sorted = Float64Array.from(values).sort();
  const pos = (q / 100) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, sorted.length - 1);
  const t = pos - lo;
  const a = sorted[lo];
  const b = sorted[hi];
  return t >= 0.5 ? b - (b - a) * (1 - t) : a + (b - a) * t;
}

function legacyRepeatStrength(f, n, d) {
  const out = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
  if (n <= LEGACY_REPEAT_MIN_GAP + 1) return out;
  const sim = new Float32Array(n * n);
  for (let i = 0; i < n; i += 1) {
    const fi = i * d;
    for (let j = i + LEGACY_REPEAT_MIN_GAP; j < n; j += 1) {
      const fj = j * d;
      let s = 0;
      for (let k = 0; k < d; k += 1) s += f[fi + k] * f[fj + k];
      sim[i * n + j] = s;
    }
  }
  const bestEarlier = new Float32Array(n).fill(-1);
  const bestLater = new Float32Array(n).fill(-1);
  const half = LEGACY_REPEAT_WINDOW / 2;
  const count = ((n - LEGACY_REPEAT_MIN_GAP) * (n - LEGACY_REPEAT_MIN_GAP + 1)) / 2;
  const values = new Float64Array(count);
  const rows = new Int32Array(count);
  const lagOf = new Int32Array(count);
  let at = 0;
  const totalDiag = new Float32Array(n + 1);
  for (let lag = LEGACY_REPEAT_MIN_GAP; lag < n; lag += 1) {
    const m = n - lag;
    for (let i = 0; i < m; i += 1) totalDiag[i + 1] = lfround(totalDiag[i] + sim[i * n + i + lag]);
    for (let i = 0; i < m; i += 1) {
      const lo = Math.max(i - half, 0);
      const hi = Math.min(i + half, m);
      const smooth = (totalDiag[hi] - totalDiag[lo]) / (hi - lo);
      if (smooth > bestLater[i]) bestLater[i] = smooth;
      if (smooth > bestEarlier[i + lag]) bestEarlier[i + lag] = smooth;
      values[at] = smooth;
      rows[at] = i;
      lagOf[at] = lag;
      at += 1;
    }
  }
  const threshold = legacyPercentile(values, 85);
  const counts = new Float64Array(n);
  let level = 0;
  for (let k = 0; k < count; k += 1) {
    level += values[k];
    if (values[k] > threshold) {
      counts[rows[k]] += 1;
      counts[rows[k] + lagOf[k]] += 1;
    }
  }
  level /= count;
  const earlier = new Float32Array(n);
  const later = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    earlier[i] = i >= LEGACY_REPEAT_MIN_GAP ? bestEarlier[i] : level;
    later[i] = i < n - LEGACY_REPEAT_MIN_GAP ? bestLater[i] : level;
  }
  out[0] = legacyZscore(Float64Array.from(earlier));
  out[1] = legacyZscore(Float64Array.from(later));
  for (let i = 0; i < n; i += 1) out[2][i] = counts[i] / n;
  return out;
}

function legacyPartLetters(total, n, d, parts) {
  const idx = Array.from({ length: n }, (_, i) => i);
  const half = LEGACY_PART_WINDOW / 2;
  const x = legacyUnitRows64(legacyWindowMeans(total, d, idx.map((b) => Math.max(b - half, 0)), idx.map((b) => Math.min(b + half, n))), n, d);
  if (n <= parts) return idx;
  const dotRow = (i, c, cRow) => {
    let s = 0;
    for (let k = 0; k < d; k += 1) s += x[i * d + k] * c[cRow * d + k];
    return s;
  };
  const centers = [0];
  const nearest = new Float64Array(n);
  for (let i = 0; i < n; i += 1) nearest[i] = dotRow(i, x, 0);
  for (let p = 1; p < parts; p += 1) {
    let far = 0;
    for (let i = 1; i < n; i += 1) if (nearest[i] < nearest[far]) far = i;
    centers.push(far);
    for (let i = 0; i < n; i += 1) nearest[i] = Math.max(nearest[i], dotRow(i, x, far));
  }
  centers.sort((a, b) => a - b);
  const c = new Float64Array(parts * d);
  centers.forEach((row, k) => c.set(x.subarray(row * d, (row + 1) * d), k * d));
  let letters = new Int32Array(n);
  for (let round = 0; round < LEGACY_KMEANS_ROUNDS; round += 1) {
    for (let i = 0; i < n; i += 1) {
      let best = 0;
      let bestVal = -Infinity;
      for (let k = 0; k < parts; k += 1) {
        const v = dotRow(i, c, k);
        if (v > bestVal) {
          bestVal = v;
          best = k;
        }
      }
      letters[i] = best;
    }
    for (let k = 0; k < parts; k += 1) {
      const sum = new Float64Array(d);
      let members = 0;
      for (let i = 0; i < n; i += 1) {
        if (letters[i] !== k) continue;
        members += 1;
        for (let j = 0; j < d; j += 1) sum[j] += x[i * d + j];
      }
      if (!members) continue;
      let s = 0;
      for (let j = 0; j < d; j += 1) {
        sum[j] /= members;
        s += sum[j] * sum[j];
      }
      const norm = Math.max(Math.sqrt(s), 1e-6);
      for (let j = 0; j < d; j += 1) c[k * d + j] = sum[j] / norm;
    }
  }
  const order = new Map();
  for (const letter of letters) if (!order.has(letter)) order.set(letter, order.size);
  return Array.from(letters, (letter) => order.get(letter));
}

function legacyStructureHints(feats, n, d) {
  const mean = new Float32Array(d);
  for (let i = 0; i < n; i += 1) for (let k = 0; k < d; k += 1) mean[k] = lfround(mean[k] + feats[i * d + k]);
  const centered = new Float32Array(n * d);
  for (let k = 0; k < d; k += 1) mean[k] = lfround(mean[k] / n);
  for (let i = 0; i < n; i += 1) for (let k = 0; k < d; k += 1) centered[i * d + k] = lfround(feats[i * d + k] - mean[k]);
  const f = legacyUnitRows32(centered, n, d);
  const total = legacyCumRows32(f, n, d);
  const columns = LEGACY_NOVELTY_WINDOWS.map((w) => legacyNovelty(total, n, d, w));
  columns.push(...legacyRepeatStrength(f, n, d));
  for (const parts of LEGACY_PART_COUNTS) {
    const letters = legacyPartLetters(total, n, d, parts);
    for (let k = 0; k < parts; k += 1) columns.push(letters.map((l) => (Math.min(l, parts - 1) === k ? 1 : 0)));
  }
  const out = new Float32Array(n * LEGACY_HINT_DIM);
  columns.forEach((col, c) => {
    for (let i = 0; i < n; i += 1) out[i * LEGACY_HINT_DIM + c] = col[i];
  });
  return out;
}

// Deterministic float32 feature matrix from an LCG (values in [-1, 1]).
function synthFeats(seed, n, d) {
  let a = (Math.imul(seed, 2654435761) >>> 0) || 1;
  const out = new Float32Array(n * d);
  for (let i = 0; i < out.length; i += 1) {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    out[i] = (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  }
  return out;
}

// ---------------------------------------------------------------- unit tests

async function unitTests() {
  await test("windowCommitLocal: an early EOS does not skip beats", () => {
    // non-final window [768, 1792), commit target 1664, lookahead 128
    const base = { offset: 768, winLen: 1024, cutNext: 1664, isFinal: false, lookahead: 128 };
    const early = transcribeLib.windowCommitLocal({ ...base, decodedBeats: 400, endedEOS: true });
    assert("early EOS keeps the beats written, bar-aligned", early === 400, String(early));
    const unaligned = transcribeLib.windowCommitLocal({ ...base, decodedBeats: 403, endedEOS: true });
    assert("early EOS drops the partial bar", unaligned === 400, String(unaligned));
    const lookahead = transcribeLib.windowCommitLocal({ ...base, decodedBeats: 1000, endedEOS: true });
    assert("EOS in the lookahead commits the chunk", lookahead === 896, String(lookahead));
    const limited = transcribeLib.windowCommitLocal({ ...base, decodedBeats: 700, endedEOS: false });
    assert("a token limit leaves the lookahead to the next window", limited === 700 - 128, String(limited));
    const finalEarly = transcribeLib.windowCommitLocal({ ...base, isFinal: true, cutNext: 1700, winLen: 932, decodedBeats: 500, endedEOS: true });
    assert("a final window's early EOS does not pretend the song is done", finalEarly === 500, String(finalEarly));
  });

  await test("windowSchedule: bar-aligned offsets and exact tiling (diffusion shape)", () => {
    const N = 1718;
    const windows = slidingWindow.windowSchedule(N, { windowSize: 1024, overlap: 512, lookahead: 0 });
    assert("covers the song", windows.length > 1 && windows[windows.length - 1].winEnd === N);
    const { overlap } = slidingWindow.windowParams(N, { windowSize: 1024, overlap: 512, lookahead: 0 }, 1280);
    let prevEnd = 0;
    const committed = new Uint8Array(N);
    for (const w of windows) {
      assert("offset bar-aligned", w.offset % 4 === 0, `offset ${w.offset}`);
      assert("window within the song", w.offset < w.winEnd && w.winEnd <= N);
      assert("new region starts where the previous committed", w.newStart === prevEnd, `${w.newStart} vs ${prevEnd}`);
      const commitEnd = w.isFinal ? w.winEnd : w.cutNext;
      for (let b = Math.max(w.newStart, prevEnd); b < commitEnd; b += 1) {
        assert("beat committed once", !committed[b], `beat ${b} twice`);
        committed[b] = 1;
      }
      prevEnd = commitEnd;
    }
    assert("every beat committed", committed.every((v) => v === 1));
    assert("overlap honored", overlap === 512 && windows[1].offset === windows[0].winEnd - 512);
  });

  await test("windowSchedule: lookahead commits short of the window end (sections/AR shape)", () => {
    const windows = slidingWindow.windowSchedule(1718, { windowSize: 1024, overlap: 512, lookahead: 256 });
    assert("four windows", windows.length === 4, JSON.stringify(windows.map((w) => [w.offset, w.winEnd])));
    assert("cut leaves the lookahead", windows[0].cutNext === 768 && windows[1].cutNext === 1024 && windows[2].cutNext === 1280);
    assert("final commits all", windows[3].isFinal && windows[3].cutNext === 1718);
    assert("offsets bar-aligned", windows.every((w) => w.offset % 4 === 0));
    const windows2 = slidingWindow.windowSchedule(1700, { windowSize: 1024, overlap: 128, lookahead: 128 });
    assert("ar shape", windows2.length === 2 && windows2[0].offset === 0 && windows2[1].offset === 768, JSON.stringify(windows2.map((w) => w.offset)));
  });

  await test("windowSchedule: a song that fits one window gets exactly one", () => {
    const w = slidingWindow.windowSchedule(600, { windowSize: 1024, overlap: 512, lookahead: 0 });
    assert("single window", w.length === 1 && w[0].offset === 0 && w[0].isFinal && w[0].cutNext === 600);
    const s = slidingWindow.windowSchedule(1000, { windowSize: 1024, overlap: 512, lookahead: 256 });
    assert("single lookahead window", s.length === 1 && s[0].isFinal && s[0].cutNext === 1000);
  });

  await test("windowFront: the write front a windowed run reports", () => {
    const N = 1718;
    const windows = slidingWindow.windowSchedule(N, { windowSize: 1024, overlap: 512, lookahead: 0 });
    assert("more than one window", windows.length > 1);
    let prev = 0;
    for (const w of windows) {
      const atStart = beatDiffusion.windowFront(w, 0, N);
      const atEnd = beatDiffusion.windowFront(w, 1, N);
      assert("a window's start front is its newStart", atStart === w.newStart, `${atStart} vs ${w.newStart}`);
      assert("a window's end front is its winEnd", atEnd === w.winEnd, `${atEnd} vs ${w.winEnd}`);
      assert("the front never goes backwards", atStart >= prev && atEnd >= prev, `${prev} -> ${atStart}`);
      prev = atEnd;
    }
    assert("the front reaches the song's end", prev === N, String(prev));
    assert("clamped to the song", beatDiffusion.windowFront({ newStart: 0, winEnd: 4096 }, 1, N) === N);
    assert("never negative", beatDiffusion.windowFront({ newStart: -8, winEnd: 8 }, 0, N) === 0);
    assert("half-way through a window is mid-stretch", beatDiffusion.windowFront({ newStart: 1024, winEnd: 1536 }, 0.5, 16384) === 1280);
    assert("the local fraction is clamped", beatDiffusion.windowFront({ newStart: 0, winEnd: 100 }, 1.7, 16384) === 100);
  });

  await test("windowParams: small model caps shrink the shape and keep bar alignment", () => {
    const p = slidingWindow.windowParams(0, { windowSize: 1024, overlap: 512, lookahead: 256 }, 512);
    assert("window clamped to the model", p.windowSize === 512);
    assert("overlap halved", p.overlap === 256, JSON.stringify(p));
    assert("lookahead leaves room", p.lookahead + p.overlap < p.windowSize);
    assert("bar aligned", [p.windowSize, p.overlap, p.lookahead].every((x) => x % 4 === 0));
  });

  await test("centeredWindow: covers the hole, bar-aligned, wide enough context", () => {
    const w = slidingWindow.centeredWindow(1400, 1408, 1700, 1024, { context: 128 });
    assert("covers the hole", w.offset <= 1400 && w.offset + w.winLen >= 1408, JSON.stringify(w));
    assert("bar aligned", w.offset % 4 === 0 && w.winLen % 4 === 0);
    assert("window size honored", w.winLen <= 1024);
    const a = slidingWindow.centeredWindow(0, 8, 1700, 1024, { context: 128 });
    assert("start hole starts at 0", a.offset === 0);
    const b = slidingWindow.centeredWindow(1692, 1700, 1700, 1024, { context: 128 });
    assert("end hole reaches the end", b.offset + b.winLen === 1700);
    let threw = false;
    try { slidingWindow.centeredWindow(0, 1025, 1700, 1024, { context: 128 }); } catch { threw = true; }
    assert("oversized hole refused", threw);
  });

  await test("centeredWindow: never drops a beat of the hole", () => {
    // A song whose beat count isn't a whole number of bars, with the hole on
    // its last beat: the window used to end at the last whole bar.
    const tail = slidingWindow.centeredWindow(1693, 1701, 1701, 1024, { context: 128 });
    assert("last beat kept", tail.offset + tail.winLen === 1701, JSON.stringify(tail));
    // A hole almost as wide as the window: the context pad used to pull the
    // window a bar back, past the hole's last beat.
    const wide = slidingWindow.centeredWindow(504, 1525, 4000, 1024, { context: 128 });
    assert("wide hole kept", wide.offset <= 504 && wide.offset + wide.winLen >= 1525, JSON.stringify(wide));
    // Counted from the start of its first bar (500), this one is 1025 beats.
    let threw = false;
    try { slidingWindow.centeredWindow(503, 1525, 4000, 1024, { context: 128 }); } catch { threw = true; }
    assert("a hole wider than the window from its bar is refused", threw);
    let checked = 0;
    for (const N of [1025, 1026, 1027, 1700, 1701, 1703, 2050, 3001]) {
      for (let start = 0; start < N; start += 37) {
        for (const width of [1, 3, 8, 129, 511, 1019, 1021, 1024]) {
          const end = Math.min(N, start + width);
          if (end - slidingWindow.barAlignDown(start) > 1024) continue;
          const w = slidingWindow.centeredWindow(start, end, N, 1024, { context: 128 });
          const ok = w.offset % 4 === 0 && w.offset <= start && w.offset + w.winLen >= end
            && w.winLen <= 1024 && w.offset + w.winLen <= N;
          if (!ok) throw new Error(`hole [${start}, ${end}) of ${N} beats got ${JSON.stringify(w)}`);
          checked += 1;
        }
      }
    }
    assert("swept windows", checked > 1000, String(checked));
  });

  await test("groupHoles: holes that share a window group", () => {
    const holes = [[100, 108], [120, 128], [1400, 1408]];
    const groups = slidingWindow.groupHoles(holes, 1700, 1024, { context: 128 });
    assert("two groups", groups.length === 2, JSON.stringify(groups.map((g) => g.holes.map((h) => h.i))));
    assert("indices kept", groups[0].holes.map((h) => h.i).join(",") === "0,1" && groups[1].holes[0].i === 2);
    // the span is from the group's first hole, not the previous hole's end:
    // these two fit a window each and not together
    const wide = slidingWindow.groupHoles([[0, 600], [700, 1300]], 1700, 1024, { context: 128 });
    assert("a span wider than the window stays split", wide.length === 2, JSON.stringify(wide.map((g) => [g.spanStart, g.spanEnd])));
  });

  await test("sectionModel windowPrefix: open state carries, nothing duplicates", () => {    const committed = [
      [3 + 4, 16],          // a section starts at 16
      [14, 640],             // SOLO_START at 640, still open
      [16, 700],             // STAR_START (k=0) at 700, still open
    ];
    const out = sectionModel.windowPrefix(committed, 768, 896);
    assert("carried section, solo and star injected at 0",
      out.injected.length === 3
      && out.injected[0][0] === 3 + 4 && out.injected[1][0] === 14 && out.injected[2][0] === 16,
      JSON.stringify(out.injected));
    assert("carried state reported", out.state.soloOpen === true && out.state.starToken === 16 && out.state.section === 3 + 4);
    assert("no committed events before the cut", out.prefix.length === 3);
    const closed = sectionModel.windowPrefix([[3 + 4, 16], [24, 700], [15, 780]], 768, 896);
    assert("solo over, star closed", closed.injected.length === 1 && closed.state.soloOpen === false && closed.state.starToken === null);
    // a marker the window itself places at its local 0 is not duplicated
    const restated = sectionModel.windowPrefix([[16, 700], [3 + 2, 768]], 768, 896);
    assert("restated section wins over the carried one", restated.injected.length === 1 && restated.injected[0][0] === 16, JSON.stringify(restated.injected));
    assert("prefix holds the restated section then the carried star, in grammar order",
      restated.prefix.length === 2 && restated.prefix[0][0] === 3 + 2 && restated.prefix[1][0] === 16,
      JSON.stringify(restated.prefix));
    // grammar order: solo end rank first, sections, solo start, star
    const messy = sectionModel.windowPrefix([[3 + 4, 16], [14, 300], [16, 310]], 400, 500);
    assert("open solo and star carried", messy.injected.some((e) => e[0] === 14) && messy.injected.some((e) => e[0] === 16));
  });

  await test("sectionWindowParams: 1024/256/256 windows advance 512 beats", () => {
    const p = sectionModel.sectionWindowParams(1280);
    assert("window shape", p.windowSize === 1024 && p.overlap === 256 && p.lookahead === 256, JSON.stringify(p));
    const windows = slidingWindow.windowSchedule(1718, p);
    assert("three windows for 1718 beats", windows.length === 3, JSON.stringify(windows.map((w) => [w.offset, w.winEnd, w.cutNext])));
    assert("offsets advance 512 beats", windows[1].offset === 512 && windows[2].offset === 1024);
    assert("cuts leave the 256-beat lookahead", windows[0].cutNext === 768 && windows[1].cutNext === 1280 && windows[2].cutNext === 1718 && windows[2].isFinal);
    // the committed chunks tile the song exactly once, new region starts where the previous committed
    let prevEnd = 0;
    const committed = new Uint8Array(1718);
    for (const w of windows) {
      assert("new region starts where the previous committed", w.newStart === prevEnd, `${w.newStart} vs ${prevEnd}`);
      const commitEnd = w.isFinal ? w.winEnd : w.cutNext;
      for (let b = w.newStart; b < commitEnd; b += 1) {
        assert("beat committed once", !committed[b], `beat ${b} twice`);
        committed[b] = 1;
      }
      prevEnd = commitEnd;
    }
    assert("every beat committed", committed.every((v) => v === 1));
    const big = slidingWindow.windowSchedule(slidingWindow.MAX_LONG_SONG_BEATS, p);
    assert("16384 beats in 31 windows", big.length === 31, String(big.length));
    assert("step stays 512 across the song", big.every((w, i) => i === 0 || w.offset - big[i - 1].offset === 512));
    assert("last window final and whole", big[big.length - 1].isFinal && big[big.length - 1].winEnd === slidingWindow.MAX_LONG_SONG_BEATS);
  });

  await test("windowedSectionTakes: tier caps, small requests and greedy preserved", () => {
    const t = sectionModel.windowedSectionTakes;
    assert("greedy stays 1", t(1, 1) === 1 && t(1, 31) === 1);
    assert("<=4 windows cap at 16", t(32, 1) === 16 && t(32, 4) === 16);
    assert("<=12 windows cap at 8", t(32, 5) === 8 && t(32, 12) === 8);
    assert("beyond 12 windows cap at 4", t(32, 13) === 4 && t(32, 31) === 4);
    assert("an explicitly small request wins", t(8, 3) === 8 && t(16, 5) === 8 && t(3, 40) === 3);
    assert("degenerate input floors at 1", t(0, 10) === 1 && Number.isNaN(Number("x")) && t(NaN, 10) === 1);
  });

  await test("structureHints: bit-identical to the full-matrix reference at or under 2048 beats", () => {
    assert("hint dim unchanged", sectionModel.HINT_DIM === LEGACY_HINT_DIM);
    for (const [n, d] of [[97, 37], [1280, 512], [2048, 64], [2048, 512]]) {
      const feats = synthFeats(1234 + n, n, d);
      const got = sectionModel.structureHints(feats, n, d);
      const want = legacyStructureHints(feats, n, d);
      assert("same length", got.length === want.length && got.length === n * LEGACY_HINT_DIM);
      let bad = -1;
      for (let i = 0; i < want.length; i += 1) if (got[i] !== want[i]) { bad = i; break; }
      assert(`bit-identical n=${n} d=${d}`, bad < 0, bad >= 0 ? `first diff at ${bad}: ${got[bad]} vs ${want[bad]}` : "");
    }
  });

  await test("structureHints: n=16384 finishes in <2s and <200MB (bench 1280/1718/2048/4096/16384)", () => {
    const d = 512;
    const shareCol = LEGACY_NOVELTY_WINDOWS.length + 2; // hint column 5: share of the song that matches
    const bench = (n) => {
      const feats = synthFeats(99 + n, n, d);
      const before = process.memoryUsage();
      const t0 = Date.now();
      const hints = sectionModel.structureHints(feats, n, d);
      const ms = Date.now() - t0;
      const after = process.memoryUsage();
      let finite = true;
      for (let i = 0; i < hints.length; i += 1) if (!Number.isFinite(hints[i])) { finite = false; break; }
      // hint column 5 per beat: finite and in [0, 1], with overall / edge /
      // interior means (edges are within REPEAT_MAX_LAG of the song ends)
      let inRange = true;
      let sum = 0;
      const edge = Math.min(sectionModel.REPEAT_MAX_LAG, Math.floor(n / 4));
      let edgeSum = 0;
      let interiorSum = 0;
      for (let b = 0; b < n; b += 1) {
        const v = hints[b * sectionModel.HINT_DIM + shareCol];
        if (!Number.isFinite(v) || v < 0 || v > 1) inRange = false;
        sum += v;
        if (b < edge || b >= n - edge) edgeSum += v; else interiorSum += v;
      }
      return {
        n, ms, finite, rssDelta: after.rss - before.rss, hints,
        shareInRange: inRange,
        shareMean: sum / n,
        edgeMean: edgeSum / (2 * edge),
        interiorMean: interiorSum / (n - 2 * edge),
      };
    };
    const r1280 = bench(1280);
    const r1718 = bench(1718);
    const r2048 = bench(2048);
    const r4096 = bench(4096);
    const r16384 = bench(16384);
    console.log(`      (structureHints bench: n=1280 ${r1280.ms}ms, n=1718 ${r1718.ms}ms, n=2048 ${r2048.ms}ms, n=4096 ${r4096.ms}ms, n=16384 ${r16384.ms}ms, n=16384 rss delta ${(r16384.rssDelta / 1048576).toFixed(1)}MB)`);
    console.log(`      (match share, hint col ${shareCol}: n=1280 shareMean ${r1280.shareMean.toFixed(4)}, n=2048 shareMean ${r2048.shareMean.toFixed(4)}, n=4096 shareMean ${r4096.shareMean.toFixed(4)} (edge ${r4096.edgeMean.toFixed(4)}, interior ${r4096.interiorMean.toFixed(4)}), n=16384 shareMean ${r16384.shareMean.toFixed(4)} (edge ${r16384.edgeMean.toFixed(4)}, interior ${r16384.interiorMean.toFixed(4)}))`);
    assert("all finite", [r1280, r1718, r2048, r4096, r16384].every((r) => r.finite));
    assert("n=16384 under 2s", r16384.ms < 2000, `${r16384.ms}ms`);
    assert("n=16384 under 200MB rss", r16384.rssDelta < 200 * 1048576, `${(r16384.rssDelta / 1048576).toFixed(1)}MB`);
    assert("shape", r16384.hints.length === 16384 * sectionModel.HINT_DIM);
    // past the exact limit the bounded path runs; hint column 5 must stay on
    // the exact path's [0, 1] scale with mean ~0.15, not collapse toward 0
    // as n grows (a counts[i] / n regression would land near 0.002-0.02 here)
    for (const r of [r4096, r16384]) {
      assert(`n=${r.n} match share finite in [0,1]`, r.shareInRange);
      assert(`n=${r.n} match share mean in [0.08, 0.25]`, r.shareMean >= 0.08 && r.shareMean <= 0.25, `mean ${r.shareMean.toFixed(4)}`);
      assert(`n=${r.n} interior share mean not collapsed`, r.interiorMean >= 0.04, `interior ${r.interiorMean.toFixed(4)}`);
      assert(`n=${r.n} edge share mean not collapsed`, r.edgeMean >= 0.04, `edge ${r.edgeMean.toFixed(4)}`);
    }
    // past the exact limit the bounded path runs; it must stay sane, not match the reference
    const over = sectionModel.structureHints(synthFeats(7, 2049, 64), 2049, 64);
    assert("n=2049 bounded path finite", over.length === 2049 * sectionModel.HINT_DIM && over.every((v) => Number.isFinite(v)));
  });

  await test("chartLengthWarnings: completed windowed charts warn nothing", () => {
    const manifest = { stages: { transcriber: { modelConfig: { maxBeats: 1280, maxTokens: 8192 } } } };
    const beatTimes = beatTimesOf(1700);
    const tokens = [onnxLib.BOS_TOKEN, 1, ...new Array(1700).fill(0).flatMap(() => [onnxLib.BEAT_TOKEN, 64]) , onnxLib.EOS_TOKEN];
    const out = onnxLib.chartLengthWarnings({ manifest, tokens, nBeats: 1700, beatTimes, audioDuration: 1700 * BEAT_SEC });
    assert("no warnings", out.warnings.length === 0 && out.chartedUntil === null, JSON.stringify(out.warnings));
  });

  await test("chartLengthWarnings: the sanity cap and an early cutoff still warn", () => {
    const manifest = { stages: { transcriber: { modelConfig: { maxBeats: 1280, maxTokens: 8192 } } } };
    const beatTimes = beatTimesOf(20000);
    const full = [onnxLib.BOS_TOKEN, 1, ...new Array(slidingWindow.MAX_LONG_SONG_BEATS).fill(0).flatMap(() => [onnxLib.BEAT_TOKEN, 64]), onnxLib.EOS_TOKEN];
    const capped = onnxLib.chartLengthWarnings({ manifest, tokens: full, nBeats: slidingWindow.MAX_LONG_SONG_BEATS, beatTimes, audioDuration: 20000 * BEAT_SEC });
    assert("sanity cap warns", capped.warnings.length === 1, JSON.stringify(capped.warnings));
    assert("reason is the engine cap", /engine charts at most 16384/.test(capped.warnings[0]), capped.warnings[0]);
    const short = new Array(8192).fill(64);
    short[0] = onnxLib.BOS_TOKEN;
    for (let b = 0; b < 1200; b += 1) short.push(onnxLib.BEAT_TOKEN);
    const early = onnxLib.chartLengthWarnings({
      manifest, tokens: short, nBeats: 1280, beatTimes: beatTimesOf(1500), audioDuration: 1500 * BEAT_SEC,
    });
    assert("early cutoff warns", early.warnings.length === 1 && /at most 8192 tokens/.test(early.warnings[0]), JSON.stringify(early.warnings));
  });
}

// ---------------------------------------------------------------- invariance

async function invarianceTests() {
  const baselineDir = arg("--baseline-dir");
  const shortSong = 600;

  await test("invariance: F3 guitar under the limit is deterministic and never windowed", async () => {
    const first = await transcribeSynthetic("f3-guitar-1", shortSong);
    assert("short song", first.result.nBeats === shortSong);
    assert("no issues", issuesZero(first.chart.issues));
    const second = await transcribeSynthetic("f3-guitar-1", shortSong);
    assert("bit-identical rerun", JSON.stringify(Array.from(first.result.tokens)) === JSON.stringify(Array.from(second.result.tokens)));
    if (baselineDir) {
      const ref = JSON.parse(fs.readFileSync(path.join(baselineDir, "f3-guitar-600-tokens.json"), "utf8"));
      assert("bit-identical to the pre-windowing baseline", JSON.stringify(ref) === JSON.stringify(Array.from(first.result.tokens)));
    }
  });

  await test("invariance: Fretformer 2 under the limit is deterministic and never windowed", async () => {
    // The pre-windowing baseline was captured with synthMono(11). Seed 7 is
    // the other models' audio; comparing F2 against that file cannot match.
    const first = await transcribeSynthetic("fretformer-v2", shortSong, { audioSeed: 11 });
    assert("short song", first.result.nBeats === shortSong);
    assert("ended with EOS", first.result.tokens[first.result.tokens.length - 1] === onnxLib.EOS_TOKEN);
    const second = await transcribeSynthetic("fretformer-v2", shortSong, { audioSeed: 11 });
    assert("bit-identical rerun", JSON.stringify(Array.from(first.result.tokens)) === JSON.stringify(Array.from(second.result.tokens)));
    if (baselineDir) {
      const ref = JSON.parse(fs.readFileSync(path.join(baselineDir, "fretformer-v2-600-tokens.json"), "utf8"));
      assert("bit-identical to the pre-windowing baseline", JSON.stringify(ref) === JSON.stringify(Array.from(first.result.tokens)));
    }
  });

  await test("invariance: earsAudioStates is the single ears call under the limit", async () => {
    const manifest = await loadManifest("vocals-1.7b-1");
    const channels = manifest.stages.transcriber.channelOrder.length;
    const nBeats = 900;
    const per = channels * 80 * 32;
    const beatMel = synthMono(31, nBeats * per);
    const session = await runtime.createGraphSession(manifest, "lm-ears", { device: "cpu" });
    const direct = await runtime.runSession(session, {
      beat_mel: runtime.tensor("float32", beatMel, [1, nBeats, channels, 80, 32]),
    });
    const directData = Float32Array.from(await direct.audio.getData(true));
    const states = await vocalLm.earsAudioStates(
      { sessions: { ears: session } },
      { beatMel, beatMelShape: [1, nBeats, channels, 80, 32], nBeats, maxBeats: 1280 },
    );
    assert("same length", states.length === directData.length);
    assert("bit-identical", states.every((v, i) => v === directData[i]));
  });
}

// ---------------------------------------------------------------- long songs

const LONG = 1700;

async function f3GuitarLong(charts) {
  await test("F3 guitar >1280 beats: sections + notes, clean seams", async () => {
    const { result, chart, partials, diffusion } = await transcribeSynthetic("f3-guitar-1", LONG, { onDiffusion: () => {} });
    assert("all beats", result.nBeats === LONG && countBeatsIn(result.tokens) === LONG);
    assert("no issues", issuesZero(chart.issues));
    assert("notes written", chart.noteLineCount > 100);
    assert("monotonic partials", monotonic(partials) && partials.length > 0);
    assert("board events flowed", diffusion.length > 0);
    // onDiffusion is the live board's stream: a step is committed notes (`set`)
    // and still-hidden proposals (`ghosts`), both already in song beats.
    for (const event of diffusion) {
      if (event.kind === "step") {
        for (const [beat] of [...event.set, ...event.ghosts]) {
          assert("board beats are global", beat >= 0 && beat < LONG, `beat ${beat}`);
        }
      } else if (event.kind === "redraw") {
        for (const [start, end] of [...event.picked, ...event.repeats]) {
          assert("redraw spans are global", start >= 0 && end <= LONG, `${start}-${end}`);
        }
      }
    }
    const structure = onnxLib.decodeStructure(result.tokens, result.structure);
    assert("sections written", structure.sections.length >= 4, JSON.stringify(structure.sections));
    const earlyOutro = structure.sections.some(([beat, name]) => name === "outro" && beat < LONG * 0.75);
    assert("no premature outro", !earlyOutro, JSON.stringify(structure.sections));
    assert("star power present", (chart.structureMarks.starPower || []).length > 0);
    for (const [first, last] of chart.structureMarks.starPower || []) assert("star phrase ordered", first <= last);
    charts.f3 = chart;
  });
}

async function f3BassLong() {
  await test("F3 bass >1280 beats: 0 decode issues", async () => {
    const { result, chart, partials } = await transcribeSynthetic("f3-bass-1", LONG);
    assert("all beats", result.nBeats === LONG && countBeatsIn(result.tokens) === LONG);
    assert("no issues", issuesZero(chart.issues));
    assert("monotonic partials", monotonic(partials));
  });
}

async function f3DrumsLong() {
  await test("F3 drums >1280 beats: exact stream round trip", async () => {
    const { result, chart, partials } = await transcribeSynthetic("f3-drums-1", LONG);
    assert("all beats", result.nBeats === LONG && countBeatsIn(result.tokens) === LONG);
    assert("no issues", issuesZero(chart.issues));
    assert("monotonic partials", monotonic(partials));
    const beats = drumTokens.splitDrumStream(result.tokens);
    assert("every beat split", beats.length === LONG);
    let hits = 0;
    const positions = new Set();
    let dup = 0;
    for (const [beat, tokens] of beats.entries()) {
      for (const [pos] of drumTokens.drumBeatHits(tokens)) {
        hits += 1;
        const key = `${beat}:${pos}`;
        if (positions.has(key)) dup += 1;
        positions.add(key);
      }
    }
    assert("no duplicate positions", dup === 0);
    assert("drums written", hits > 0);
  });
}

async function sectionsLong() {
  await test("standalone songSections >1280 beats", async () => {
    const manifest = await loadManifest("f3-guitar-1");
    const fullMono = synthMono(7, Math.round((LONG * BEAT_SEC + 0.25) * 22050));
    const melTables = await onnxLib.makeMelTables({ manifest, fullMono, stemMonos: stemMonos(manifest, fullMono.length), log: null });
    const list = await onnxLib.songSections({
      manifest, device: "cpu", fullMono, melTables,
      audioDuration: LONG * BEAT_SEC + 0.25,
      beatTimes: beatTimesOf(LONG), resolution: 192, seed: 5,
      log: null,
    });
    assert("sections written (null means over-limit fallback)", Array.isArray(list) && list.length >= 4, JSON.stringify(list && list.length));
    let last = -1;
    for (const item of list) {
      assert("ascending times", item.timeSec > last, JSON.stringify(item));
      last = item.timeSec;
    }
    assert("covers the whole song", list[list.length - 1].timeSec > LONG * BEAT_SEC * 0.75);
  });
}

async function sectionsLongWindowed() {
  await test("windowed sections >1280 beats with takes=32: 512-beat step, adaptive takes, clean seams", async () => {
    const manifest = await loadManifest("f3-guitar-1");
    const fullMono = synthMono(7, Math.round((LONG * BEAT_SEC + 0.25) * 22050));
    const melTables = await onnxLib.makeMelTables({ manifest, fullMono, stemMonos: stemMonos(manifest, fullMono.length), log: null });
    const logs = [];
    const list = await onnxLib.songSections({
      manifest, device: "cpu", fullMono, melTables,
      audioDuration: LONG * BEAT_SEC + 0.25,
      beatTimes: beatTimesOf(LONG), resolution: 192, seed: 5,
      log: (m) => logs.push(String(m)),
    });
    assert("sections written", Array.isArray(list) && list.length >= 4, JSON.stringify(list && list.length));
    // 1700 beats at a 512-beat step: [0,1024)->[0,768), [512,1536)->[768,1280), [1024,1700) final
    assert("three 512-step windows", logs.some((l) => /\(3 windows,/.test(l)), logs.filter((l) => /windows/.test(l)).join(" | "));
    assert("adaptive takes logged (16 of 32 for 3 windows)", logs.some((l) => /16 takes per window of 32/.test(l)), logs.filter((l) => /takes per window/.test(l)).join(" | "));
    let last = -1;
    for (const item of list) {
      assert("ascending times", item.timeSec > last, JSON.stringify(item));
      last = item.timeSec;
    }
    assert("covers the whole song", list[list.length - 1].timeSec > LONG * BEAT_SEC * 0.75);
    const earlyOutro = list.some((it) => /outro/i.test(it.name) && it.timeSec < LONG * BEAT_SEC * 0.75);
    assert("no premature outro (clean seams)", !earlyOutro, JSON.stringify(list));
  });
}

async function arLong(charts) {
  await test("Fretformer 2 AR >1280 beats and >8192 tokens", async () => {
    const { result, chart, partials } = await transcribeSynthetic("fretformer-v2", LONG);
    assert("all beats", result.nBeats === LONG && countBeatsIn(result.tokens) === LONG);
    assert("over the token limit in total", result.tokens.length > 8192, `${result.tokens.length} tokens`);
    assert("single EOS at the end", result.tokens[result.tokens.length - 1] === onnxLib.EOS_TOKEN
      && result.tokens.indexOf(onnxLib.EOS_TOKEN) === result.tokens.length - 1);
    assert("no issues", issuesZero(chart.issues));
    assert("monotonic partials", monotonic(partials) && partials.length > 0);
    const structure = onnxLib.decodeStructure(result.tokens, result.structure);
    const earlyOutro = structure.sections.some(([beat, name]) => name === "outro" && beat < LONG * 0.75);
    assert("no premature outro", !earlyOutro, JSON.stringify(structure.sections));
    charts.f2 = chart;
  });

  await test("chunked prefill: the parity gate decides per decoder graph", async () => {
    // The exported decoder_step graphs attend to the past only (no causal
    // mask within a batch of new rows), so the probe must keep them on 1-by-1;
    // a graph that does support multi-token feeds would pass parity and get
    // the chunk. Either way the probe's answer must match the logits.
    const manifest = await loadManifest("fretformer-v2");
    const decoderSession = await transcribeLib.loadDecoderSession(manifest, "cpu");
    const encoderSession = await transcribeLib.loadEncoderSessions(manifest, "cpu");
    const { prefixBiasOf } = await onnxLib.prefixBiasMaker(manifest);
    const stage = manifest.stages.transcriber;
    const prefixTokens = [onnxLib.BOS_TOKEN, onnxLib.difficultyToken("hard")];
    for (let k = 0; k < onnxLib.N_DESCRIPTORS; k += 1) prefixTokens.push(onnxLib.descriptorToken(k, onnxLib.DESC_AUTO_BIN));
    prefixTokens.push(...onnxLib.structurePrefixTokens(stage.structure || null, { solos: true }));
    const nBeats = 64;
    const per = 6 * 80 * 32;
    const beatMel = synthMono(3, nBeats * per);
    const ctx = await transcribeLib.runEncoder(encoderSession, beatMel, new Uint8Array(nBeats).fill(1), nBeats);
    const probe = await transcribeLib.prefillChunkProbe(decoderSession, ctx, prefixBiasOf(prefixTokens), prefixTokens, { chunk: 256 });
    assert("probe answers", probe >= 1);
    console.log(`      (this decoder graph: chunked prefill ${probe > 1 ? `supported, chunk x${probe}` : "unsupported, 1-by-1 (correct: no intra-chunk attention)"})`);
    for (const t of [ctx.alignedMemory, ctx.crossK, ctx.crossV, ctx.memInvalid]) onnxLib.disposeGpuTensor(t);
  });
}

async function inpaintLong(charts) {
  const region = { startTick: 1400 * 192, endTick: 1408 * 192 };
  const seed = 77;
  const settings = { difficulty: "hard", temperature: 0, topP: 1, seed, guidanceScale: 1, knobs: {}, knobsActive: false, solos: true };

  await test("windowed Regenerate (beat diffusion) past beat 1280", async () => {
    if (!charts.f3) throw new Error("needs the F3 long chart (run --only f3 first)");
    const manifest = await loadManifest("f3-guitar-1");
    const fullMono = synthMono(7, Math.round((LONG * BEAT_SEC + 0.25) * 22050));
    const melTables = await onnxLib.makeMelTables({ manifest, fullMono, stemMonos: stemMonos(manifest, fullMono.length), log: null });
    const out = await onnxLib.inpaintChart({
      manifest, device: "cpu", settings, knobs: {},
      knobNames: (manifest.stages.transcriber.vocab && manifest.stages.transcriber.vocab.DESCRIPTOR_NAMES) || onnxLib.DESCRIPTOR_NAMES,
      seed, chartText: charts.f3.text, difficulty: "hard",
      regions: [region], tries: 1, fullMono, melTables, log: null,
    });
    assert("kept the song length", out.nBeats === LONG);
    const hole = out.inpaint.regions[0];
    assert("region in global ticks", hole.startTick === region.startTick && hole.endTick === region.endTick);
    const lines = hole.tries[hole.chosen].noteLines;
    assert("notes refilled", Array.isArray(lines) && lines.length > 0);
    for (const [tick] of lines) assert("lines in the hole", tick >= region.startTick && tick < region.endTick, `tick ${tick}`);
    assert("spliced chart keeps the Hard track", out.chartText.includes("[HardSingle]"));
    assert("refilled note is in the chart", lines.some(([tick, type, sustain]) => out.chartText.includes(`${tick} = N ${type} ${sustain}`)));
  });

  await test("windowed Regenerate (fill-in-the-middle) past beat 1280", async () => {
    if (!charts.f2) throw new Error("needs the F2 long chart (run --only ar first)");
    const manifest = await loadManifest("fretformer-v2-inpaint");
    const fullMono = synthMono(7, Math.round((LONG * BEAT_SEC + 0.25) * 22050));
    const melTables = await onnxLib.makeMelTables({ manifest, fullMono, stemMonos: stemMonos(manifest, fullMono.length), log: null });
    const out = await onnxLib.inpaintChart({
      manifest, device: "cpu", settings, knobs: {},
      knobNames: onnxLib.DESCRIPTOR_NAMES,
      seed, chartText: charts.f2.text, difficulty: "hard",
      regions: [region], tries: 1, fullMono, melTables, log: null,
    });
    assert("kept the song length", out.nBeats === LONG);
    const hole = out.inpaint.regions[0];
    assert("region in global beats", hole.startTick === region.startTick && hole.endTick === region.endTick);
    const lines = hole.tries[hole.chosen].noteLines;
    assert("notes refilled", Array.isArray(lines) && lines.length > 0);
    for (const [tick] of lines) assert("lines in the hole", tick >= region.startTick && tick < region.endTick, `tick ${tick}`);
    assert("seams scored", out.inpaint.holes[0].seams.every((s) => Number.isFinite(s)));
  });
}

async function vocalsLong() {
  await test("vocals lm-ears chunked encoder >1280 beats", async () => {
    const manifest = await loadManifest("vocals-1.7b-1");
    const channels = manifest.stages.transcriber.channelOrder.length;
    const nBeats = 1700;
    const per = channels * 80 * 32;
    const beatMel = synthMono(31, nBeats * per);
    const session = await runtime.createGraphSession(manifest, "lm-ears", { device: "cpu" });
    const states = await vocalLm.earsAudioStates(
      { sessions: { ears: session } },
      { beatMel, beatMelShape: [1, nBeats, channels, 80, 32], nBeats, maxBeats: 1280 },
    );
    // one state row per beat, all finite
    const single = await runtime.runSession(session, {
      beat_mel: runtime.tensor("float32", sliceOf(beatMel, channels, 0, 1024), [1, 1024, channels, 80, 32]),
    });
    const hidden = single.audio.dims[1];
    assert("shape", states.length === nBeats * hidden, `${states.length} vs ${nBeats * hidden}`);
    let finite = true;
    for (let i = 0; i < states.length; i += 1) if (!Number.isFinite(states[i])) { finite = false; break; }
    assert("finite", finite);
  });
}

function sliceOf(beatMel, channels, offset, len) {
  const per = channels * 80 * 32;
  return beatMel.subarray(offset * per, (offset + len) * per);
}

// ---------------------------------------------------------------- main

async function main() {
  console.log("sliding-window long-song suite");
  await unitTests();
  const onnxReady = ["f3-guitar-1", "f3-bass-1", "f3-drums-1", "fretformer-v2", "fretformer-v2-inpaint", "vocals-1.7b-1"].every(hasModel);
  const want = (section) => !ONLY || ONLY === section;
  if (ONLY === "unit") {
    // the unit tests alone
  } else if (flag("--skip-onnx")) {
    console.log("SKIP  ONNX tests (--skip-onnx)");
  } else if (!onnxReady) {
    console.log("SKIP  ONNX tests (the model folders are not on disk; pass --models <folder> to point at them)");
  } else {
    const charts = {};
    if (want("invariance")) await invarianceTests();
    if (want("f3")) await f3GuitarLong(charts);
    if (want("bass")) await f3BassLong();
    if (want("drums")) await f3DrumsLong();
    if (want("sections")) { await sectionsLong(); await sectionsLongWindowed(); }
    if (want("ar")) await arLong(charts);
    if (want("inpaint")) {
      if (ONLY === "inpaint" && (!charts.f3 || !charts.f2)) {
        throw new Error("--only inpaint needs the long charts first: run without --only, or --only f3 then --only ar");
      }
      await inpaintLong(charts);
    }
    if (want("vocals")) await vocalsLong();
  }
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed${failures ? `, ${failures} FAILED` : ""}`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => { console.error("SUITE ERROR:", error); process.exit(1); });
