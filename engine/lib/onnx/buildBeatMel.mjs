// Beat-aligned mel pipeline (mirrors the training-time feature recipe).
// v1: mel on six monos (full + four stems + non_drums = bass+vocals+other); non_drums
// only supplies shared ref_db and is dropped before the stack. Output stacks
// CHANNEL_ORDER -> [n_beats, 5, 80, 32]. Other models pass their own
// channelOrder/refOnlyMixes from the models manifest (six-stem models: six input channels,
// no reference-only mix -> [n_beats, 6, 80, 32]). Beat windows: 32 points at
// t_i + (j+0.5)/32*(t_{i+1}-t_i), fractional frame + linear interp (Python parity).

import { createSession, tensor, runSession } from "./runtime.mjs";
import { graphPath } from "./runtime.mjs";
import { roundMelTables, tableChannels, melRecipe } from "./melTables.mjs";

const CHANNEL_ORDER = ["full", "drums", "bass", "vocals", "other"];
const TRANSCRIBER_MEL_HOP = 512;
const DEFAULT_MEL_CHUNK_FRAMES = 16384; // ~6.3 min at hop=512 (~5.5 min at hop=441); bounds GPU Conv1d VRAM on hour+ audio
const DEFAULT_MEL_MARGIN_FRAMES = 4; // >= ceil((n_fft / 2) / hop) for n_fft<=2048, hop>=441
const FRAME_DURATION = 512 / 22050; // 0.023219954648526078
const FRAMES_PER_BEAT = 32;
const MEL_DB_FLOOR = -80.0;
const MEL_DB_OFFSET = 40.0;
const MEL_DB_SCALE = 40.0;

async function loadMelSession(manifest, device = "cpu") {
  return createSession(graphPath(manifest, "transcriber-mel"), { device });
}

// Runs a purely local STFT->mel ONNX graph (Pad -> Conv1d -> MatMul -> Log)
// in frame-aligned chunks when the audio exceeds `chunkFrames`, so hour-long
// songs don't allocate multi-GB Conv1d scratch buffers on WebGPU. Songs up to
// `chunkFrames` take the exact single-pass path.
async function runChunkedMelGraph(session, mono, {
  outName = "mel_db",
  layout = "MT", // "MT" -> [nMels, nFrames], "TM" -> [..., nFrames, nMels]
  hop = TRANSCRIBER_MEL_HOP,
  chunkFrames = DEFAULT_MEL_CHUNK_FRAMES,
  marginFrames = DEFAULT_MEL_MARGIN_FRAMES,
} = {}) {
  const L = mono.length;
  const totalFrames = hop > 0 && L > 0 ? Math.floor(L / hop) + 1 : 0;
  if (!(hop > 0) || totalFrames <= chunkFrames) {
    const wavT = tensor("float32", mono, [mono.length]);
    try {
      const out = await runSession(session, { wav: wavT });
      const t = out[outName];
      const dims = t.dims;
      const mel = await t.getData(true);
      if (layout === "MT") {
        return { mel, nMels: dims[0], nFrames: dims[1] };
      }
      return { mel, nFrames: dims[dims.length - 2], nMels: dims[dims.length - 1] };
    } finally {
      wavT.dispose?.();
    }
  }

  let nMels = 0;
  let merged = null;
  for (let f0 = 0; f0 < totalFrames; f0 += chunkFrames) {
    const f1 = Math.min(totalFrames, f0 + chunkFrames);
    const leftM = f0 === 0 ? 0 : marginFrames;
    const isLast = f1 >= totalFrames;
    const srcStart = (f0 - leftM) * hop;
    const srcEnd = isLast ? L : Math.min(L, (f1 + marginFrames) * hop);
    const sub = mono.subarray(srcStart, srcEnd);
    const wavT = tensor("float32", sub, [sub.length]);
    let data;
    let dims;
    try {
      const out = await runSession(session, { wav: wavT });
      const t = out[outName];
      dims = t.dims;
      data = await t.getData(true);
    } finally {
      wavT.dispose?.();
    }
    const keep = f1 - f0;
    if (layout === "MT") {
      const M = dims[0];
      const Tc = dims[1];
      if (!merged) {
        nMels = M;
        merged = new Float32Array(M * totalFrames);
      }
      for (let m = 0; m < M; m += 1) {
        const rowOff = m * Tc + leftM;
        merged.set(data.subarray(rowOff, rowOff + keep), m * totalFrames + f0);
      }
    } else {
      const Tc = dims[dims.length - 2];
      const M = dims[dims.length - 1];
      if (!merged) {
        nMels = M;
        merged = new Float32Array(totalFrames * M);
      }
      const copyFrames = Math.min(keep, Math.max(0, Tc - leftM));
      merged.set(data.subarray(leftM * M, (leftM + copyFrames) * M), f0 * M);
    }
  }
  return { mel: merged, nMels, nFrames: totalFrames };
}

async function runMelGraph(session, mono) {
  return runChunkedMelGraph(session, mono, {
    outName: "mel_db",
    layout: "MT",
    hop: TRANSCRIBER_MEL_HOP,
  });
}

function normalizeMelDb(mel) {
  const out = new Float32Array(mel.length);
  for (let i = 0; i < mel.length; i += 1) {
    let v = mel[i];
    if (v < MEL_DB_FLOOR) v = MEL_DB_FLOOR;
    else if (v > 0) v = 0;
    out[i] = (v + MEL_DB_OFFSET) / MEL_DB_SCALE;
  }
  return out;
}

function beatMelWindowsForChannel(mel, nMels, nFrames, beatTimes) {
  const nBeats = beatTimes.length - 1;
  const out = new Float32Array(nBeats * nMels * FRAMES_PER_BEAT);
  const offsets = new Float64Array(FRAMES_PER_BEAT);
  for (let j = 0; j < FRAMES_PER_BEAT; j += 1) {
    offsets[j] = (j + 0.5) / FRAMES_PER_BEAT;
  }
  for (let beat = 0; beat < nBeats; beat += 1) {
    const start = beatTimes[beat];
    const end = beatTimes[beat + 1];
    const span = end - start;
    for (let j = 0; j < FRAMES_PER_BEAT; j += 1) {
      const f = (start + offsets[j] * span) / FRAME_DURATION;
      const idx0raw = Math.floor(f);
      let idx0 = idx0raw;
      if (idx0 < 0) idx0 = 0;
      else if (idx0 > nFrames - 1) idx0 = nFrames - 1;
      let idx1 = idx0 + 1;
      if (idx1 < 0) idx1 = 0;
      else if (idx1 > nFrames - 1) idx1 = nFrames - 1;
      const frac = f - idx0raw;
      const w0 = 1 - frac;
      const w1 = frac;
      const outOff = (beat * nMels) * FRAMES_PER_BEAT + j;
      for (let m = 0; m < nMels; m += 1) {
        const mIdx0 = m * nFrames + idx0;
        const mIdx1 = m * nFrames + idx1;
        out[outOff + m * FRAMES_PER_BEAT] = mel[mIdx0] * w0 + mel[mIdx1] * w1;
      }
    }
  }
  return out;
}

// v1 adds a bass+vocals+other mix that only feeds the shared dB reference.
// Models whose manifest sets stages.transcriber.refOnlyMixes ({} for the six-stem models)
// take the reference from their input channels alone.
const DEFAULT_REF_ONLY_MIXES = Object.freeze({ non_drums: ["bass", "vocals", "other"] });

// The stem channels' mel tables (see melTables.mjs), rounded as they are
// stored. Every channel, the mix included, is padded to the longest one.
async function stemMelTables({
  melSession,
  fullMono22050,
  stemMonos22050,
  channelOrder = CHANNEL_ORDER,
  refOnlyMixes = DEFAULT_REF_ONLY_MIXES,
  recipe = melRecipe(null),
  log = null,
}) {
  const stemNames = channelOrder.filter((name) => name !== "full");
  const channels = {};
  for (const name of stemNames) {
    const mono = stemMonos22050[name];
    if (!mono) throw new Error(`buildBeatMel: missing ${name} channel audio`);
    channels[name] = mono;
  }
  let commonLen = fullMono22050.length;
  for (const name of stemNames) commonLen = Math.max(commonLen, channels[name].length);

  function padded(ch) {
    if (ch.length === commonLen) return ch;
    const out = new Float32Array(commonLen);
    out.set(ch, 0);
    return out;
  }
  const channelList = stemNames.map((name) => [name, padded(channels[name])]);
  for (const [mixName, parts] of Object.entries(refOnlyMixes || {})) {
    const mix = new Float32Array(commonLen);
    for (const name of parts) {
      const ch = channels[name] || stemMonos22050[name];
      if (!ch) throw new Error(`buildBeatMel: reference mix ${mixName} needs missing channel ${name}`);
      for (let i = 0; i < ch.length; i += 1) mix[i] += ch[i];
    }
    channelList.push([mixName, mix]);
  }

  const mels = {};
  for (const [name, mono] of channelList) {
    if (log) log(`  mel: graph on channel ${name} (${mono.length} samples = ${(mono.length / 22050).toFixed(1)}s)`);
    mels[name] = await runMelGraph(melSession, mono);
    if (mels[name].nMels !== 80) throw new Error(`transcriber mel: expected 80 mels, got ${mels[name].nMels}`);
  }
  return roundMelTables(mels, {
    recipe,
    channels: tableChannels(channelOrder, refOnlyMixes),
    samples: commonLen,
  });
}

// melTables: the separation's stored tables; without them they are made
// from stemMonos22050 first. keepDb: channels whose mels come back as dB
// under the shared reference ([80 * nFramesFinal], before normalizing).
async function buildBeatMel({
  melSession,
  fullMono22050,
  stemMonos22050 = null,
  melTables = null,
  beatTimes,
  maxBeats = 1280,
  audioDuration = null,
  log = null,
  channelOrder = CHANNEL_ORDER,
  refOnlyMixes = DEFAULT_REF_ONLY_MIXES,
  keepDb = [],
}) {
  const tables = melTables || await stemMelTables({
    melSession, fullMono22050, stemMonos22050, channelOrder, refOnlyMixes, log,
  });
  // Tables may hold more (the stem model's listen-only stems); the model reads these.
  const expected = tableChannels(channelOrder, refOnlyMixes);
  if (expected.some((name) => !tables.mels[name])) {
    throw new Error(`buildBeatMel: stored mel tables hold ${tables.channels.join(", ")}, the model reads ${expected.join(", ")}`);
  }
  let full = fullMono22050;
  if (full.length < tables.samples) {
    full = new Float32Array(tables.samples);
    full.set(fullMono22050, 0);
  }
  if (log) log(`  mel: graph on channel full (${full.length} samples = ${(full.length / 22050).toFixed(1)}s)`);
  const fullMel = await runMelGraph(melSession, full);
  if (fullMel.nMels !== 80) throw new Error(`transcriber mel: expected 80 mels, got ${fullMel.nMels}`);
  const mels = { ...tables.mels, full: fullMel };
  let maxMel = -Infinity;
  for (const name of ["full", ...expected]) {
    const { mel } = mels[name];
    for (let i = 0; i < mel.length; i += 1) {
      if (mel[i] > maxMel) maxMel = mel[i];
    }
  }
  const refDb = maxMel;
  if (log) log(`  mel: shared ref_db=${refDb.toFixed(4)} dB`);

  let nFramesFinal = Infinity;
  for (const name of channelOrder) {
    if (mels[name].nFrames < nFramesFinal) nFramesFinal = mels[name].nFrames;
  }

  const normed = {};
  const db = {};
  for (const name of channelOrder) {
    const { mel, nFrames } = mels[name];
    const shared = new Float32Array(80 * nFramesFinal);
    for (let m = 0; m < 80; m += 1) {
      for (let t = 0; t < nFramesFinal; t += 1) {
        shared[m * nFramesFinal + t] = mel[m * nFrames + t] - refDb;
      }
    }
    normed[name] = normalizeMelDb(shared);
    if (keepDb.includes(name)) db[name] = shared;
  }

  let nBeats = beatTimes.length - 1;
  if (audioDuration != null && Number.isFinite(audioDuration)) {
    let capped = 0;
    for (let idx = 0; idx < beatTimes.length - 1; idx += 1) {
      if (beatTimes[idx + 1] <= audioDuration) capped = idx + 1;
      else break;
    }
    if (capped < nBeats) nBeats = capped;
  }
  if (nBeats > maxBeats) nBeats = maxBeats;
  if (nBeats < 1) {
    throw new Error(`buildBeatMel: n_beats < 1 (beatTimes.len=${beatTimes.length}, audioDur=${audioDuration})`);
  }
  if (log) log(`  beat_mel: n_beats=${nBeats} (max_beats=${maxBeats}, audio_dur=${audioDuration})`);

  const clippedBeats = beatTimes.length === nBeats + 1
    ? beatTimes
    : beatTimes.subarray ? beatTimes.subarray(0, nBeats + 1) : beatTimes.slice(0, nBeats + 1);

  const nChannels = channelOrder.length;
  const out = new Float32Array(nBeats * nChannels * 80 * FRAMES_PER_BEAT);
  const strideBeat = nChannels * 80 * FRAMES_PER_BEAT;
  const strideChannel = 80 * FRAMES_PER_BEAT;
  for (let c = 0; c < nChannels; c += 1) {
    const name = channelOrder[c];
    const channelMel = normed[name];
    const win = beatMelWindowsForChannel(channelMel, 80, nFramesFinal, clippedBeats);
    for (let beat = 0; beat < nBeats; beat += 1) {
      const dstOff = beat * strideBeat + c * strideChannel;
      out.set(win.subarray(beat * 80 * FRAMES_PER_BEAT, (beat + 1) * 80 * FRAMES_PER_BEAT), dstOff);
    }
  }

  const beatMask = new Uint8Array(nBeats).fill(1);
  return { beatMel: out, beatMask, nBeats, nChannels, nFramesFinal, refDb, melTables: tables, db };
}

export {
  buildBeatMel,
  stemMelTables,
  loadMelSession,
  runMelGraph,
  runChunkedMelGraph,
  normalizeMelDb,
  beatMelWindowsForChannel,
  CHANNEL_ORDER,
  DEFAULT_REF_ONLY_MIXES,
  DEFAULT_MEL_CHUNK_FRAMES,
  FRAME_DURATION,
  FRAMES_PER_BEAT,
};