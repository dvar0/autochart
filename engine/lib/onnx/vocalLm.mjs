// The vocals language model: a speech recognizer taught to write a song's
// vocals chart. The song is cut into ~24 s segments (vocalLmAudio.mjs); for
// each, the model hears the segment's vocal and reads the pasted lyrics with
// the last two lines it wrote, then writes the lines sung in the segment, and
// then the segment's notes beat by beat, each sung note followed by its
// syllable. It decodes greedily; lines that run on (a loop) are written again
// at rising temperature, and so is a chart with no notes under lines with
// words. The aligner then re-places the segment's syllables at the times its
// lines are sung (vocalAlign.mjs). When the notes stop short of the lines,
// the segment ends at the first word they didn't finish and the next segment
// starts there, so the model hears that word again.
//
// Graphs (models manifest roles): lm-speech-encoder (log-mel -> frames that
// stand in for the prompt's audio pads), lm-ears (the 7-channel beat mels ->
// a state per beat, added to every chart token of that beat), lm-decoder
// (embeddings + KV cache -> the vocal tokens' logits and the last hidden
// state), lm-text-head (hidden -> every token's logits; only read where text
// may come next) and lm-aligner. Token embeddings are the text head's own
// 8-bit rows (tied weights), read from its weights file.
// Free of Node APIs: shared with the browser engine.

import { createGraphSession, hardwareThreads, readModelBytes, runSession, sessionDevice, tensor } from "./runtime.mjs";
import { createTokenizer } from "./qwenTokenizer.mjs";
import { asrFrames, cutSegments, logMel128, nextCut, segmentClip, vocalEnergy, vocalWave16 } from "./vocalLmAudio.mjs";
import { beatIndex, endSegment, letters, loadAligner, oneVoice, segmentAligner, similarity, slotSeconds } from "./vocalAlign.mjs";
import { keepGivenWords } from "./givenLyrics.mjs";
import { makeRng } from "./transcribe.mjs";
import { MAX_LONG_SONG_BEATS, windowParams, windowSchedule, sliceBeatMel } from "./slidingWindow.mjs";

export const VOCAL_LM_FORMAT = "vocal_lm_v1";
const LAYERS = 28;
const KV_HEADS = 8;
const HEAD_DIM = 128;
const TEXT_END = 151643; // ids below are plain text
const AUDIO_PAD = 151676;
const FIRST_VOCAL = 151705;
const N_VOCAL = 184;
// Vocal token indexes (id - FIRST_VOCAL).
const V = { beat: 0, phrase: 1, onset: 2, talky: 3, chart: 5, end: 6, pos: 7, note: 55, slide: 104, len: 153, src: 181 };
const N_POS = 48;
const N_PITCH = 49;
const N_LEN = 28;
const PITCH_LO = 36;
const TICKS_PER_BEAT = 48;
const LEN_TICKS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 14, 16, 20, 24, 28, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 240, 288, 384];
const SOURCES = ["official", "custom", "timing"];
// What the prompt calls each language. Japanese lyrics are romaji, and those
// songs were labelled Spanish; "Japanese" would let the model write kana,
// which the aligner can't read. Change the ja value to try another name.
export const LM_PROMPT_LANGUAGE = { en: "English", es: "Spanish", pt: "Portuguese", ja: "Spanish" };
export const LM_LANGUAGES = { en: "English", es: "Spanish", pt: "Portuguese" };
const FALLBACK_TEMPERATURES = [0.2, 0.4, 0.6, 0.8, 1.0];

export function isVocalLmModel(manifest) {
  return manifest?.stages?.vocalLm?.format === VOCAL_LM_FORMAT;
}

function lmStage(manifest) {
  const stage = manifest.stages.vocalLm;
  return {
    maxLyricsTokens: Number(stage.maxLyricsTokens || 900),
    maxLines: Number(stage.maxLines || 250),
    maxStall: Number(stage.maxStall || 300),
    maxTokens: Number(stage.maxTokens || 6000),
    hidden: Number(stage.hidden || 1024),
    tokenizer: stage.tokenizer,
    embed: stage.embed,
  };
}

const isPos = (v) => v >= V.pos && v < V.pos + N_POS;
const isNote = (v) => v >= V.note && v < V.note + N_PITCH;
const isSlide = (v) => v >= V.slide && v < V.slide + N_PITCH;
const isLen = (v) => v >= V.len && v < V.len + N_LEN;

// Which vocal tokens each grammar state allows, and whether text may come.
function grammar() {
  const mask = (pred) => Uint8Array.from({ length: N_VOCAL }, (_, v) => (pred(v) ? 1 : 0));
  const head = (v) => v === V.onset || v === V.talky || isNote(v) || isSlide(v);
  return {
    asr: { vocal: mask((v) => v === V.chart), text: true },
    beat: { vocal: mask((v) => isPos(v) || v === V.beat), text: false, after: true },
    pos: { vocal: mask((v) => head(v) || v === V.phrase), text: false },
    phrase: { vocal: mask(head), text: false },
    head: { vocal: mask(isLen), text: false },
    text0: { vocal: mask(() => false), text: true },
    text: { vocal: mask((v) => isPos(v) || v === V.beat), text: true, after: true },
  };
}
const GRAMMAR = grammar();

function halfToFloat(h) {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const f = h & 0x3ff;
  if (e === 0) return s * 2 ** -14 * (f / 1024);
  if (e === 31) return f ? NaN : s * Infinity;
  return s * 2 ** (e - 15) * (1 + f / 1024);
}

// Pasted lyrics -> lines: LRC time tags and tag lines dropped, blank lines out.
export function lyricLines(text) {
  const lines = [];
  for (const raw of String(text || "").replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.replace(/^\s*(\[\d+:\d+(?:[.:]\d+)?\]\s*)+/, "").trim();
    if (/^\[(ar|ti|al|by|offset|length|re|ve):/.test(line)) continue;
    if (line) lines.push(line);
  }
  return lines;
}

// The loaded model: sessions, tokenizer and the tied embedding rows.
export async function loadVocalLm(manifest, device, log = null) {
  const stage = lmStage(manifest);
  const [vocab, merges, added] = await Promise.all(
    [stage.tokenizer.vocab, stage.tokenizer.merges, stage.tokenizer.added].map(async (file) =>
      new TextDecoder().decode(await readModelBytes(manifest, file))),
  );
  const tokenizer = createTokenizer({ vocab: JSON.parse(vocab), merges, added: JSON.parse(added) });
  const e = stage.embed;
  const blocks = Number(e.blocks);
  const blockSize = Number(e.blockSize);
  const scaleBytes = await readModelBytes(manifest, e.file, Number(e.scales.offset), Number(e.scales.length));
  const scaleHalf = new Uint16Array(scaleBytes.buffer, scaleBytes.byteOffset, scaleBytes.byteLength / 2);
  const zeroPoints = await readModelBytes(manifest, e.file, Number(e.zeroPoints.offset), Number(e.zeroPoints.length));
  const rowBytes = blocks * blockSize;
  const rows = new Map();
  // Every id's row, read once: (q - zero point) * scale per block.
  async function embedRows(ids) {
    const missing = [...new Set(ids)].filter((id) => !rows.has(id));
    await Promise.all(missing.map(async (id) => {
      const q = await readModelBytes(manifest, e.file, Number(e.weights.offset) + id * rowBytes, rowBytes);
      const row = new Float32Array(rowBytes);
      for (let b = 0; b < blocks; b += 1) {
        const scale = halfToFloat(scaleHalf[id * blocks + b]);
        const zp = zeroPoints[id * blocks + b];
        for (let j = 0; j < blockSize; j += 1) row[b * blockSize + j] = (q[b * blockSize + j] - zp) * scale;
      }
      rows.set(id, row);
    }));
    return ids.map((id) => rows.get(id));
  }

  // On the CPU, one thread per core runs the decoder fastest.
  const threads = Math.max(1, Math.floor(hardwareThreads() / 2));
  const textHead = await createGraphSession(manifest, "lm-text-head", { device, log, threads });
  const onGpu = sessionDevice(textHead, device) === "webgpu";
  const preferredOutputLocation = {};
  for (let i = 0; i < LAYERS; i += 1) {
    preferredOutputLocation[`present.${i}.key`] = "gpu-buffer";
    preferredOutputLocation[`present.${i}.value`] = "gpu-buffer";
  }
  const decoder = await createGraphSession(manifest, "lm-decoder", {
    device: onGpu ? device : "cpu", log, threads, ...(onGpu ? { preferredOutputLocation } : {}),
  });
  const encoder = await createGraphSession(manifest, "lm-speech-encoder", { device, log, threads });
  const ears = await createGraphSession(manifest, "lm-ears", { device, log });
  const deviceOf = sessionDevice(decoder, device);
  return { manifest, stage, tokenizer, embedRows, sessions: { textHead, decoder, encoder, ears }, device: deviceOf };
}

const emptyKv = () => tensor("float16", new Uint16Array(0), [1, KV_HEADS, 0, HEAD_DIM]);

// A CPU fp16 output read back as a Float16Array can't be fed again
// (onnxruntime-node reads it as empty); the same bytes as Uint16Array can.
function feedable(t) {
  if (t.location && t.location !== "cpu") return t;
  const d = t.data;
  if (d instanceof Uint16Array) return t;
  return tensor("float16", new Uint16Array(d.buffer, d.byteOffset, d.length), t.dims);
}

function disposePast(past) {
  for (const t of Object.values(past)) if (t.location === "gpu-buffer") t.dispose();
}

// One decoder run. A state is { past, length, vocal, hidden, keep }; the
// previous state's cache is freed unless it is kept (a fallback restarts from it).
class LmDecoder {
  constructor(lm) {
    this.lm = lm;
    this.calls = 0;
  }

  async run(prev, embeds, count) {
    const pastLength = prev ? prev.length : 0;
    const feeds = {
      inputs_embeds: tensor("float32", embeds, [1, count, this.lm.stage.hidden]),
      attention_mask: tensor("int64", new BigInt64Array(pastLength + count).fill(1n), [1, pastLength + count]),
      position_ids: tensor("int64", BigInt64Array.from({ length: count }, (_, i) => BigInt(pastLength + i)), [1, count]),
    };
    for (let i = 0; i < LAYERS; i += 1) {
      for (const kv of ["key", "value"]) {
        feeds[`past_key_values.${i}.${kv}`] = prev ? prev.past[`${i}.${kv}`] : emptyKv();
      }
    }
    const out = await runSession(this.lm.sessions.decoder, feeds);
    this.calls += 1;
    if (prev && !prev.keep) disposePast(prev.past);
    const past = {};
    for (let i = 0; i < LAYERS; i += 1) {
      for (const kv of ["key", "value"]) past[`${i}.${kv}`] = feedable(out[`present.${i}.${kv}`]);
    }
    return {
      past,
      length: pastLength + count,
      vocal: Float32Array.from(await out.vocal_logits.getData()),
      hidden: Float32Array.from(await out.last_hidden.getData()),
      keep: false,
      text: null,
    };
  }

  async step(prev, id, beat = -1, audio = null) {
    const [row] = await this.lm.embedRows([id]);
    let x = row;
    if (audio && id >= FIRST_VOCAL && beat >= 0) {
      const { hidden } = this.lm.stage;
      x = Float32Array.from(row);
      for (let j = 0; j < hidden; j += 1) x[j] += audio[beat * hidden + j];
    }
    return this.run(prev, x, 1);
  }

  async textLogits(state) {
    if (!state.text) {
      const out = await runSession(this.lm.sessions.textHead, { hidden: tensor("float32", state.hidden, [1, 1, this.lm.stage.hidden]) });
      state.text = await out.logits.getData();
    }
    return state.text;
  }

  // The next token under a grammar state: greedy at temperature 0, else sampled.
  async choose(state, rule, { temperature = 0, rng = null, lastPos = -1 } = {}) {
    const allowed = (v) => rule.vocal[v] && !(rule.after && isPos(v) && v - V.pos <= lastPos);
    const text = rule.text ? await this.textLogits(state) : null;
    if (!(temperature > 0)) {
      let best = -1;
      let bestValue = -Infinity;
      if (text) {
        for (let id = 0; id < TEXT_END; id += 1) if (text[id] > bestValue) { bestValue = text[id]; best = id; }
      }
      for (let v = 0; v < N_VOCAL; v += 1) {
        if (allowed(v) && state.vocal[v] > bestValue) { bestValue = state.vocal[v]; best = FIRST_VOCAL + v; }
      }
      return best;
    }
    let peak = -Infinity;
    if (text) for (let id = 0; id < TEXT_END; id += 1) if (text[id] > peak) peak = text[id];
    for (let v = 0; v < N_VOCAL; v += 1) if (allowed(v) && state.vocal[v] > peak) peak = state.vocal[v];
    let total = 0;
    const textWeights = text ? new Float64Array(TEXT_END) : null;
    if (text) for (let id = 0; id < TEXT_END; id += 1) total += (textWeights[id] = Math.exp((text[id] - peak) / temperature));
    const vocalWeights = new Float64Array(N_VOCAL);
    for (let v = 0; v < N_VOCAL; v += 1) if (allowed(v)) total += (vocalWeights[v] = Math.exp((state.vocal[v] - peak) / temperature));
    let r = rng.nextFloat() * total;
    if (text) {
      for (let id = 0; id < TEXT_END; id += 1) {
        r -= textWeights[id];
        if (r <= 0) return id;
      }
    }
    let last = -1;
    for (let v = 0; v < N_VOCAL; v += 1) {
      if (!vocalWeights[v]) continue;
      last = FIRST_VOCAL + v;
      r -= vocalWeights[v];
      if (r <= 0) return last;
    }
    return last;
  }
}

// The prompt's ids: the system text, the audio pads, then the answer's start.
function promptIds(tokenizer, system, nAudio, language) {
  return [
    ...tokenizer.encode(`<|im_start|>system\n${system}<|im_end|>\n<|im_start|>user\n<|audio_start|>`),
    ...new Array(nAudio).fill(AUDIO_PAD),
    ...tokenizer.encode(`<|audio_end|><|im_end|>\n<|im_start|>assistant\nlanguage${language ? ` ${language}<asr_text>` : ""}`),
  ];
}

// "" without lyrics; else the lyrics (at most maxLyricsTokens) and the last
// two lines written before the segment.
function systemText(tokenizer, lyrics, previous, maxTokens) {
  if (!lyrics) return "";
  const text = tokenizer.decode(tokenizer.encode(lyrics.join("\n")).slice(0, maxTokens));
  return `Lyrics:\n${text}\nPrevious:\n${previous.length ? previous.join("\n") : "(start)"}`;
}

async function promptEmbeds(lm, ids, frames) {
  const rows = await lm.embedRows(ids.filter((id) => id !== AUDIO_PAD));
  const { hidden } = lm.stage;
  const x = new Float32Array(ids.length * hidden);
  let r = 0;
  let f = 0;
  ids.forEach((id, i) => {
    if (id === AUDIO_PAD) {
      x.set(frames.subarray(f * hidden, (f + 1) * hidden), i * hidden);
      f += 1;
    } else {
      x.set(rows[r], i * hidden);
      r += 1;
    }
  });
  return x;
}

async function encodeSpeech(lm, clip) {
  const { mel, frames } = logMel128(clip);
  const out = await runSession(lm.sessions.encoder, { mel: tensor("float32", mel, [1, 128, frames]) });
  const data = Float32Array.from(await out.frames.getData());
  const n = out.frames.dims[0];
  if (n !== asrFrames(frames)) throw new Error(`vocal LM: the speech encoder gave ${n} frames for ${frames} mel frames`);
  return { frames: data, count: n };
}

// Chart ids (from the first BEAT) -> notes [slot, length, pitch, kind,
// phrase] and each note's text piece (null for slides): a note needs a POS,
// a missing LEN means one beat, a note stops at the next.
export function parseLmChart(ids, decode) {
  const grid = [];
  const pieces = [];
  let b = -1;
  let pos = null;
  let phrase = false;
  let text = null;
  const flush = () => {
    if (text && text.length && pieces.length) pieces[pieces.length - 1] = decode(text);
    text = null;
  };
  for (let i = 0; i < ids.length; i += 1) {
    const t = ids[i];
    if (t < FIRST_VOCAL) {
      if (text) text.push(t);
      continue;
    }
    flush();
    const v = t - FIRST_VOCAL;
    if (v === V.beat) {
      b += 1;
      pos = null;
      phrase = false;
    } else if (v === V.end) {
      break;
    } else if (isPos(v)) {
      pos = v - V.pos;
      phrase = false;
    } else if (v === V.phrase) {
      phrase = true;
    } else if (pos != null && b >= 0 && (v === V.onset || v === V.talky || isNote(v) || isSlide(v))) {
      const kind = v === V.onset ? "onset" : v === V.talky ? "talky" : isSlide(v) ? "slide" : "sung";
      const pitch = kind === "slide" ? PITCH_LO + v - V.slide : kind === "sung" ? PITCH_LO + v - V.note : 0;
      let length = kind === "onset" ? 0 : TICKS_PER_BEAT;
      if (kind !== "onset" && i + 1 < ids.length && isLen(ids[i + 1] - FIRST_VOCAL)) {
        length = LEN_TICKS[ids[i + 1] - FIRST_VOCAL - V.len];
        i += 1;
      }
      grid.push([b * TICKS_PER_BEAT + pos, length, pitch, kind, phrase]);
      pieces.push(kind === "slide" ? null : " la");
      if (kind !== "slide") text = [];
      pos = null;
      phrase = false;
    }
  }
  flush();
  for (let k = 0; k < grid.length - 1; k += 1) {
    const [s, len, , kind] = grid[k];
    if (kind !== "onset" && s + len > grid[k + 1][0]) grid[k][1] = Math.max(1, grid[k + 1][0] - s);
  }
  return { grid, pieces };
}

// Text pieces -> Rock Band lyrics: "Hel-", "lo"; slides "+", talky notes "#".
export function piecesToLyrics(pieces, kinds) {
  return pieces.map((p, k) => {
    if (kinds[k] === "slide" || p == null) return "+";
    let s = p.trim() || "la";
    let next = null;
    for (let j = k + 1; j < pieces.length; j += 1) {
      if (kinds[j] !== "slide" && pieces[j] != null) {
        next = pieces[j];
        break;
      }
    }
    // A word that goes on joins with "-"; a hyphen the word itself has
    // ("good-" before "bye") is Rock Band's "=".
    if (next != null && !next.startsWith(" ")) s = s.endsWith("-") ? `${s.slice(0, -1)}=` : `${s}-`;
    return s + (kinds[k] === "talky" ? "#" : "");
  });
}

// The live board's notes for one beat: [position, pitch, length, kind
// (0 sung, 1 slide, 2 talky, 3 onset), phrase] and each note's syllable.
const BOARD_KIND = { sung: 0, slide: 1, talky: 2, onset: 3 };
function boardBeats(grid, pieces, from, to) {
  const beats = new Map();
  grid.forEach((g, k) => {
    const beat = Math.floor(g[0] / TICKS_PER_BEAT);
    if (beat < from || beat >= to) return;
    if (!beats.has(beat)) beats.set(beat, [[], []]);
    const [notes, words] = beats.get(beat);
    notes.push([g[0] - beat * TICKS_PER_BEAT, g[2], g[1], BOARD_KIND[g[3]], g[4] ? 1 : 0]);
    words.push(pieces[k] == null ? "" : pieces[k]);
  });
  const set = [];
  for (let b = from; b < to; b += 1) {
    const [notes, words] = beats.get(b) || [[], []];
    set.push([b, notes, words]);
  }
  return set;
}

// The language the vocal sounds like (English, Spanish or Portuguese): the
// model's own pick after "language" on the segment with the most vocal.
async function guessLanguage(lm, decoder, { y16, beatTimes, segments, energyAt, lyrics }) {
  let best = 0;
  let bestEnergy = -Infinity;
  segments.forEach(([b0, b1], i) => {
    const e = energyAt(beatTimes[b0], beatTimes[b1]);
    if (e > bestEnergy) { bestEnergy = e; best = i; }
  });
  const [b0, b1] = segments[best];
  const speech = await encodeSpeech(lm, segmentClip(y16, beatTimes[b0], beatTimes[b1]));
  const system = systemText(lm.tokenizer, lyrics, [], lm.stage.maxLyricsTokens);
  const ids = promptIds(lm.tokenizer, system, speech.count, "");
  const state = await decoder.run(null, await promptEmbeds(lm, ids, speech.frames), ids.length);
  const text = await decoder.textLogits(state);
  disposePast(state.past);
  let pick = "en";
  let value = -Infinity;
  for (const [code, name] of Object.entries(LM_LANGUAGES)) {
    const [id] = lm.tokenizer.encode(` ${name}`);
    if (text[id] > value) { value = text[id]; pick = code; }
  }
  return pick;
}

// The ears' beat states for a song's beat_mel [1, nBeats, C, 80, 32]: one call
// when the song fits the graph's beat limit (bit for bit what the model ran
// before), else bar-aligned windows with overlap, each window's interior
// kept and its overlap edges (where a window's attention runs out) dropped:
// the boundary beats come from the window that centers them.
export async function earsAudioStates(lm, { beatMel, beatMelShape, nBeats, maxBeats, log = null }) {
  const channels = beatMelShape[2];
  if (nBeats <= maxBeats) {
    const out = await runSession(lm.sessions.ears, {
      beat_mel: tensor("float32", beatMel, beatMelShape),
    });
    return Float32Array.from(await out.audio.getData(true));
  }
  if (nBeats > MAX_LONG_SONG_BEATS) throw new Error(`vocal LM: ${nBeats} beats is over the ${MAX_LONG_SONG_BEATS}-beat limit`);
  const { windowSize, overlap } = windowParams(nBeats, { windowSize: 1024, overlap: 128, lookahead: 0 }, maxBeats);
  const windows = windowSchedule(nBeats, { windowSize, overlap, lookahead: 0 });
  const half = Math.floor(overlap / 2 / 4) * 4;
  let states = null;
  let hidden = 0;
  let keepFrom = 0;
  for (const w of windows) {
    const slice = sliceBeatMel(beatMel, channels, w.offset, w.winLen);
    const out = await runSession(lm.sessions.ears, {
      beat_mel: tensor("float32", slice, [1, w.winLen, channels, 80, 32]),
    });
    const data = Float32Array.from(await out.audio.getData(true));
    hidden = out.audio.dims[1];
    if (!states) states = new Float32Array(nBeats * hidden);
    const keepEnd = w.isFinal ? nBeats : Math.max(w.newStart, w.winEnd - half);
    states.set(data.subarray((keepFrom - w.offset) * hidden, (keepEnd - w.offset) * hidden), keepFrom * hidden);
    keepFrom = keepEnd;
  }
  if (log) log(`vocal LM: ears states over ${windows.length} windows of ${windowSize} beats`);
  return states;
}

// A whole take. Inputs: the mix (22.05 kHz mono), the vocal and mix mels
// (dB, [nMels * nFrames]), the beat grid and the beat mels for the ears.
// settings: { lyrics (text), language ("en" | "es" | "pt" | "ja" | "" to guess), seed,
// exact (the pasted words replace the ones the model wrote) }.
// live: the board's events (lmEvents); onProgress({ fraction, phase }).
// y16, audioStates: the vocal at 16 kHz and the ears' beat states, when the
// caller already has them.
// trace (tests): each segment's { index, system, prompt, lineIds, chartIds }.
export async function writeVocalTake({
  manifest, device, mono, vocalDb, fullDb, nMels, nFrames, beatTimes: allBeatTimes, nBeats, beatMel, beatMelShape,
  settings = {}, log = null, onDevice = null, live = null, onProgress = null, trace = null, y16: givenY16 = null, audioStates = null,
}) {
  const say = (m) => { if (log) log(m); };
  const t0 = Date.now();
  live?.phase("load");
  const lm = await loadVocalLm(manifest, device, log);
  if (onDevice) onDevice(lm.device);
  const aligner = segmentAligner(await loadAligner(manifest, device, log));
  say(`vocal LM: decoder on ${lm.device}, loaded in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  live?.phase("hear");
  const beatTimes = allBeatTimes.subarray(0, nBeats + 1);
  const y16 = givenY16 || vocalWave16({ mono, vocalDb, fullDb, nMels, nFrames });
  const energy = vocalEnergy(vocalDb, nMels, nFrames);
  const fps = 22050 / 512;
  const energyAt = (a, b) => {
    const i0 = Math.max(0, Math.floor(a * fps));
    const i1 = Math.min(energy.length, Math.ceil(b * fps));
    let sum = 0;
    for (let i = i0; i < i1; i += 1) sum += energy[i];
    return sum / Math.max(1, i1 - i0);
  };
  const audio = audioStates || await earsAudioStates(lm, {
    beatMel, beatMelShape, nBeats,
    maxBeats: Number(manifest.stages.transcriber?.modelConfig?.maxBeats || 1280),
    log: say,
  });
  const lyrics = settings.lyrics ? lyricLines(settings.lyrics) : null;
  const hasLyrics = Boolean(lyrics && lyrics.length);
  const decoder = new LmDecoder(lm);
  let language = LM_PROMPT_LANGUAGE[settings.language] ? settings.language : "";
  const planInfo = () => ({ lyrics: hasLyrics, language, guessed: !settings.language || !LM_PROMPT_LANGUAGE[settings.language] });
  // the segments as cut with no restarts (each restart re-cuts the rest)
  const firstPlan = cutSegments(beatTimes, nBeats, energy);
  live?.plan(firstPlan, { lyrics: hasLyrics, language });
  if (!language) {
    live?.phase("language");
    language = await guessLanguage(lm, decoder, { y16, beatTimes, segments: firstPlan, energyAt, lyrics: hasLyrics ? lyrics : null });
    say(`vocal LM: the vocal sounds ${LM_LANGUAGES[language]}`);
    live?.plan(firstPlan, planInfo());
  }
  const languageName = LM_PROMPT_LANGUAGE[language];
  const { tokenizer, stage } = lm;
  const lineTexts = (ids) => tokenizer.decode(ids).split("\n").map((s) => s.trim()).filter(Boolean);
  const rng = makeRng(Number(settings.seed) || 0);
  const tDecode = Date.now();
  let tokenCount = 0;
  let reached = 0;
  const progress = (b0, b1, beat, phase) => {
    if (!onProgress) return;
    const within = phase === "lines" ? 0.1 : 0.1 + 0.9 * Math.min(1, (beat - b0) / Math.max(1, b1 - b0));
    // a restart hears some beats again: the bar doesn't go back
    reached = Math.max(reached, Math.min(1, (b0 + within * (b1 - b0)) / nBeats));
    onProgress({ fraction: reached, phase, beat: phase === "lines" ? b0 : beat });
  };

  // The pasted lyrics as the prompt sees them: all of them when they fit
  // maxLyricsTokens, else a window from a few lines before the line the
  // take has reached (cursor).
  const lineTokens = hasLyrics ? lyrics.map((line) => tokenizer.encode(line).length + 1) : [];
  const fitsWhole = lineTokens.reduce((n, x) => n + x, 0) <= stage.maxLyricsTokens;
  const lyricWindow = (cursor) => {
    if (!hasLyrics || fitsWhole) return hasLyrics ? lyrics : null;
    const from = Math.max(0, cursor - 4);
    let n = 0;
    let to = from;
    while (to < lyrics.length && n + lineTokens[to] <= stage.maxLyricsTokens) n += lineTokens[to++];
    return lyrics.slice(from, to);
  };
  // The cursor past each newly written line that matches one of the next 8 pasted lines.
  const advance = (cursor, newLines) => {
    for (const line of newLines) {
      let best = 0;
      let at = -1;
      for (let i = cursor; i < Math.min(lyrics.length, cursor + 8); i += 1) {
        const r = similarity(letters(line), letters(lyrics[i]));
        if (r > best) { best = r; at = i; }
      }
      if (at >= 0 && best >= 0.6) cursor = at + 1;
    }
    return cursor;
  };

  // One segment's lines and notes.
  const writeSegment = async (si, b0, b1, system) => {
    const speech = await encodeSpeech(lm, segmentClip(y16, beatTimes[b0], beatTimes[b1]));
    const ids = promptIds(tokenizer, system, speech.count, languageName);
    const x = await promptEmbeds(lm, ids, speech.frames);
    const seconds = beatTimes[b1] - beatTimes[b0] + 0.5;
    const cap = Math.min(stage.maxLines, Math.trunc(6 * seconds) + 16);

    const writeLines = async (temperature, sampler) => {
      let state = await decoder.run(null, x, ids.length);
      const lines = [];
      live?.segment(si, "lines");
      for (;;) {
        if (lines.length >= cap) return { lines, capped: true, state };
        const t = await decoder.choose(state, GRAMMAR.asr, { temperature, rng: sampler });
        if (t === FIRST_VOCAL + V.chart) return { lines, capped: false, state };
        lines.push(t);
        live?.lines(si, () => tokenizer.decode(lines));
        state = await decoder.step(state, t);
      }
    };
    let written1 = await writeLines(0, null);
    let linesFallback = 0;
    if (written1.capped) {
      let best = { ...written1, temperature: 0 };
      for (const temperature of FALLBACK_TEMPERATURES) {
        live?.segment(si, "retry-lines");
        const again = await writeLines(temperature, rng);
        if (!again.capped) {
          disposePast(best.state.past);
          best = { ...again, temperature };
          break;
        }
        if (again.lines.length < best.lines.length) {
          disposePast(best.state.past);
          best = { ...again, temperature };
        } else {
          disposePast(again.state.past);
        }
      }
      written1 = best;
      linesFallback = best.temperature;
    }
    const lineIds = written1.lines;
    live?.lines(si, () => tokenizer.decode(lineIds), true);
    // <|vchart|> <|vsrc_official|>, then the chart from a forced BEAT.
    let state = await decoder.step(written1.state, FIRST_VOCAL + V.chart);
    state = await decoder.step(state, FIRST_VOCAL + V.src + SOURCES.indexOf("official"));
    state.keep = true;
    const start = state;

    const writeChart = async (temperature, sampler) => {
      live?.segment(si, "notes");
      const out = [];
      let mode = "pre";
      let beat = b0;
      let lastPos = -1;
      let since = 0;
      let beatFrom = 0;
      let st = start;
      const beatDone = () => {
        const { grid, pieces } = parseLmChart([FIRST_VOCAL + V.beat, ...out.slice(beatFrom), FIRST_VOCAL + V.end], (t) => tokenizer.decode(t));
        live?.beat(beat, grid, pieces);
        progress(b0, b1, beat + 1, "notes");
      };
      const forced = [FIRST_VOCAL + V.beat];
      const finish = () => {
        if (st !== start) disposePast(st.past);
        out.push(FIRST_VOCAL + V.end);
        return out;
      };
      for (let n = 0; n < stage.maxTokens; n += 1) {
        const t = forced.length ? forced.shift() : await decoder.choose(st, GRAMMAR[mode], { temperature, rng: sampler, lastPos });
        const v = t - FIRST_VOCAL;
        if (t >= FIRST_VOCAL && v === V.beat) {
          if (mode === "pre") {
            mode = "beat";
          } else {
            beatDone();
            beat += 1;
            if (beat >= b1) return finish();
            mode = "beat";
          }
          lastPos = -1;
          since = 0;
          beatFrom = out.length + 1;
        } else if (t >= FIRST_VOCAL && isPos(v)) {
          lastPos = v - V.pos;
          mode = "pos";
        } else if (t >= FIRST_VOCAL && v === V.phrase) {
          mode = "phrase";
        } else if (t >= FIRST_VOCAL && (isNote(v) || isSlide(v) || v === V.talky)) {
          mode = "head";
        } else if (t >= FIRST_VOCAL && v === V.onset) {
          mode = "text0";
        } else if (t >= FIRST_VOCAL && isLen(v)) {
          mode = out.length && isSlide(out[out.length - 1] - FIRST_VOCAL) ? "beat" : "text0";
        } else {
          mode = "text";
        }
        since += 1;
        if (since > stage.maxStall) {
          beatDone();
          return finish();
        }
        out.push(t);
        const next = await decoder.step(st, t, beat, audio);
        st = next;
        tokenCount += 1;
      }
      beatDone();
      return finish();
    };
    const hasHead = (ids2) => ids2.some((t) => {
      const v = t - FIRST_VOCAL;
      return t >= FIRST_VOCAL && (v === V.onset || v === V.talky || isNote(v) || isSlide(v));
    });
    let chartIds = await writeChart(0, null);
    let chartFallback = 0;
    // one word is enough to write the notes again
    const hasWords = tokenizer.decode(lineIds).split(/\s+/).some((w) => /\p{L}/u.test(w));
    if (hasWords && !hasHead(chartIds)) {
      for (const temperature of FALLBACK_TEMPERATURES) {
        live?.segment(si, "retry-notes");
        const again = await writeChart(temperature, rng);
        if (hasHead(again)) {
          chartIds = again;
          chartFallback = temperature;
          break;
        }
      }
    }
    disposePast(start.past);
    tokenCount += lineIds.length;
    trace?.({ index: si, system, prompt: ids, lineIds, chartIds, frames: speech.count });
    return { lineIds, chartIds, linesFallback, chartFallback, seconds };
  };

  // The segments one after another; each ends where endSegment says
  // (vocalAlign.mjs), the next one starting there.
  const segments = [];
  const perSegment = [];
  const written = [];
  const grid = [];
  const pieces = [];
  let alignFailed = false;
  let restarts = 0;
  let cursor = 0;
  let ownFrom = 0;
  let midline = false;
  for (let b0 = 0; b0 < nBeats;) {
    const b1 = nextCut(beatTimes, nBeats, energy, b0);
    const si = segments.length;
    segments.push([b0, b1]);
    live?.plan([...segments, ...cutSegments(beatTimes, nBeats, energy, b1)], planInfo());
    const tSeg = Date.now();
    live?.segment(si, "listen");
    progress(b0, b1, b0, "lines");
    const system = systemText(tokenizer, lyricWindow(cursor), written.slice(-2), stage.maxLyricsTokens);
    const seg = await writeSegment(si, b0, b1, system);
    const lines = lineTexts(seg.lineIds);
    const raw = parseLmChart(seg.chartIds, (t) => tokenizer.decode(t));
    live?.segment(si, "align");
    const end = await endSegment({
      aligner, y16, beatTimes, nBeats, b0, b1, lines, ownFrom, midline,
      grid: raw.grid.map((x) => [x[0] + b0 * TICKS_PER_BEAT, ...x.slice(1)]), pieces: raw.pieces,
    });
    if (end.alignError && !alignFailed) say(`vocal LM: aligner failed (${String(end.alignError?.message || end.alignError).split("\n")[0]}); keeping the model's placement`);
    alignFailed ||= Boolean(end.alignError);
    const fromBeat = beatIndex(beatTimes, ownFrom + 1e-6);
    grid.push(...end.grid);
    pieces.push(...end.pieces);
    ownFrom = end.cutAt;
    midline = end.midline;
    if (end.next < b1) restarts += 1;
    written.push(...end.lines);
    if (hasLyrics) cursor = advance(cursor, end.lines);
    perSegment.push({ from: beatTimes[b0], to: beatTimes[b1], next: beatTimes[end.next], why: end.why, lines, linesFallback: seg.linesFallback, chartFallback: seg.chartFallback });
    // the board: what this segment keeps, placed
    live?.aligned(boardBeats(grid, pieces, fromBeat, b1), [fromBeat, b1]);
    say(`vocal LM: segment ${si + 1} (${beatTimes[b0].toFixed(1)}-${beatTimes[b1].toFixed(1)} s): ${seg.lineIds.length}+${seg.chartIds.length} tokens in ${((Date.now() - tSeg) / 1000).toFixed(1)}s${seg.linesFallback ? `, lines again at T=${seg.linesFallback}` : ""}${seg.chartFallback ? `, notes again at T=${seg.chartFallback}` : ""}; ${end.why}`);
    b0 = end.next;
  }
  const decodeSeconds = (Date.now() - tDecode) / 1000;

  // In time order, one voice. A restart can land inside a held syllable: the
  // notes before the new segment's first syllable come out without text; they
  // carry on the syllable before them (slides), or go when nothing is sung just before.
  const order = grid.map((_, i) => i).sort((a, b) => grid[a][0] - grid[b][0]);
  const sorted = oneVoice(order.map((i) => [...grid[i]]));
  const sortedPieces = order.map((i) => pieces[i]);
  const times = sorted.map((x) => slotSeconds(x[0], beatTimes));
  const kept = [];
  sorted.forEach((x, i) => {
    if (x[3] !== "slide" && !(sortedPieces[i] || "").trim()) {
      const last = kept[kept.length - 1];
      if (last == null || times[i] - times[last] >= 1.5 || sorted[last][3] === "talky") return;
      x[3] = "slide";
      x[4] = false;
    }
    kept.push(i);
  });
  let take = { grid: kept.map((i) => sorted[i]), pieces: kept.map((i) => sortedPieces[i]) };
  let exact = null;
  if (hasLyrics && settings.exact) {
    const { changed, removed, missing, ...words } = keepGivenWords({ ...take, lines: lyrics });
    take = words;
    exact = { changed, removed, missing };
    say(`vocal LM: ${changed} words put back as pasted, ${removed} stray ones removed, ${missing} pasted words with no notes`);
  }
  // the last word on the board
  live?.aligned(boardBeats(take.grid, take.pieces, 0, nBeats), [0, nBeats]);
  onProgress?.({ fraction: 1, phase: "align", beat: nBeats });
  say(`vocal LM: ${take.grid.length} notes, ${segments.length} segments (${restarts} restarts), ${tokenCount} tokens in ${decodeSeconds.toFixed(1)}s (${decoder.calls} decoder calls, ${aligner.calls} aligner clips)`);
  const kinds = take.grid.map((x) => x[3]);
  return {
    grid: take.grid,
    lyrics: piecesToLyrics(take.pieces, kinds),
    pieces: take.pieces,
    segments: perSegment,
    language,
    lyricsGiven: hasLyrics,
    exact,
    stats: { tokens: tokenCount, decoderCalls: decoder.calls, decodeSeconds, seconds: (Date.now() - t0) / 1000 },
    device: lm.device,
  };
}

// The live board's events for a take (see liveDiffusion.js): the segments,
// what each is doing, the lines as they are typed, each beat's notes and
// syllables as they are written, and each segment's re-placed notes.
export function lmEvents(onDiffusion) {
  if (!onDiffusion) return null;
  const lineTimes = new Map();
  return {
    phase(name) {
      onDiffusion({ kind: "lm-phase", phase: name });
    },
    plan(segments, info) {
      onDiffusion({ kind: "lm-plan", segments, ...info });
    },
    segment(index, phase) {
      onDiffusion({ kind: "lm-segment", index, phase });
    },
    // text() is only called when this update is sent (at most ~12 a second).
    lines(index, text, final = false) {
      const now = Date.now();
      if (!final && now - (lineTimes.get(index) || 0) < 80) return;
      lineTimes.set(index, now);
      onDiffusion({ kind: "lm-lines", index, text: text(), final });
    },
    beat(beat, grid, pieces) {
      const set = boardBeats(grid.map((g) => [g[0] + beat * TICKS_PER_BEAT, ...g.slice(1)]), pieces, beat, beat + 1);
      onDiffusion({ kind: "step", set, ghosts: [] });
    },
    // range: the beats [from, to) the set covers (one segment).
    aligned(set, range) {
      onDiffusion({ kind: "lm-aligned", set, range });
    },
  };
}

export { slotSeconds };
