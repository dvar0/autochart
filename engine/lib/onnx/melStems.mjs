// Stem separation by a mel stem model: a small model that hears the mix and
// writes each stem's mel spectrogram as a mask on the mix's own mel. It makes
// no stem audio; its mels are the stem mel tables the transcriber reads (see
// melTables.mjs). Stems to listen to come from the same masks over the mix
// (renderStem).
//
// Recipe (models manifest stages.stems, format "mel_stems_v1"):
//   - the mix as stereo at 22,050 Hz, scaled to targetRms over the whole song;
//   - input features: STFT nFft 4096 / hop 512 (periodic Hann, frame i centered
//     on sample i*512, zero padding) of left, right and (left - right)/2, a
//     256-band slaney mel of the power, 10*log10, (dB - dbMean) / dbStd,
//     clamped to +-clamp;
//   - the graph runs on windows of `window` frames overlapping by `overlap`;
//     each frame comes from the window whose middle it is nearest (the cut
//     sits in the middle of each overlap); a song shorter than a window is
//     zero-padded to one;
//   - stem models with `fullInput` also read the mix's 80-band mel (the
//     transcriber's mel graph) per window: dB relative to the song's loudest
//     frame, clipped to [fullDbFloor, 0], fullDbFloor past the song's end;
//   - stem dB = mix dB + 10*log10(sigmoid(logit)) on the mix's 80-band mel
//     (the transcriber's mel graph), so the stems share the mix's reference.
// The training side's whole-song inference follows the same steps, so the
// note models hear what the app feeds them.

import { createPowerSpectrum } from "./stft.mjs";
import { melFrequencies } from "./stemRender.mjs";
import { createSession, tensor, runSession, graphPath, sessionDevice } from "./runtime.mjs";
import { fusedAttentionGraph } from "./fusedAttention.mjs";

export const MEL_STEMS_FORMAT = "mel_stems_v1";
const DB_PER_LOG = 10 / Math.LN10;

export function stemStage(manifest) {
  const stage = manifest?.stages?.stems;
  return stage && typeof stage === "object" ? stage : null;
}

// Whether the model's stems come from a mel stem model instead of Demucs.
export function usesMelStems(manifest) {
  return stemStage(manifest)?.format === MEL_STEMS_FORMAT;
}

export function melStemsRecipe(manifest) {
  const stage = stemStage(manifest);
  if (!stage || stage.format !== MEL_STEMS_FORMAT) throw new Error("This model has no mel stem stage.");
  const num = (key, fallback) => {
    const value = Number(stage[key] ?? fallback);
    if (!Number.isFinite(value)) throw new Error(`stems.${key} must be a number`);
    return value;
  };
  const recipe = {
    model: String(stage.model || "mel-stems"),
    stems: Array.isArray(stage.stems) ? stage.stems.map(String) : [],
    stemFold: stage.stemFold && typeof stage.stemFold === "object" ? stage.stemFold : {},
    sampleRate: num("sampleRate", 22050),
    hop: num("hop", 512),
    nFft: num("nFft", 4096),
    inputBands: num("inputBands", 256),
    outputBands: num("outputBands", 80),
    targetRms: num("targetRms", 0.1),
    dbMean: num("dbMean", -10),
    dbStd: num("dbStd", 16),
    clamp: num("clamp", 5),
    window: num("window", 1024),
    overlap: num("overlap", 256),
    input: String(stage.input || "features"),
    output: String(stage.output || "logits"),
    fullInput: stage.fullInput ? String(stage.fullInput) : null,
    fullDbFloor: num("fullDbFloor", -80),
  };
  if (!recipe.stems.length) throw new Error("stems.stems must list the stem model's stems");
  if (recipe.overlap < 0 || recipe.overlap >= recipe.window) throw new Error("stems.overlap must be under stems.window");
  return recipe;
}


// librosa.filters.mel(sr, n_fft, n_mels) (slaney scale and norm, fmax sr/2),
// in float32 as librosa returns it, kept sparse: each band's first bin and weights.
export function slaneyMelBank(sampleRate, nFft, nMels) {
  const bins = nFft / 2 + 1;
  const edges = melFrequencies(nMels + 2, sampleRate / 2);
  const bands = [];
  for (let m = 0; m < nMels; m += 1) {
    const lo = edges[m], mid = edges[m + 1], hi = edges[m + 2];
    const enorm = 2 / (hi - lo);
    let first = -1;
    const weights = [];
    for (let k = 0; k < bins; k += 1) {
      const f = (k * sampleRate) / nFft;
      const w = Math.max(0, Math.min((f - lo) / (mid - lo), (hi - f) / (hi - mid)));
      if (w > 0) {
        if (first < 0) first = k;
        weights.length = k - first;
        weights.push(Math.fround(w * enorm));
      }
    }
    bands.push({ first: Math.max(first, 0), weights: Float64Array.from(weights, (w) => w || 0) });
  }
  return bands;
}

// The gain that brings the song to the recipe's RMS (both channels together).
export function levelGain(left, right, targetRms) {
  let sum = 0;
  for (let i = 0; i < left.length; i += 1) sum += left[i] * left[i] + right[i] * right[i];
  const rms = Math.sqrt(sum / Math.max(1, 2 * left.length));
  return targetRms / Math.max(rms, 1e-6);
}

// [{ start, keepFrom, keepTo }]: each window reads frames [start, start + window)
// and keeps [keepFrom, keepTo).
export function windowPlan(frames, window, overlap) {
  if (frames <= window) return [{ start: 0, keepFrom: 0, keepTo: frames }];
  const step = window - overlap;
  const starts = [];
  for (let s = 0; s < frames - window; s += step) starts.push(s);
  starts.push(frames - window);
  return starts.map((start, i) => ({
    start,
    keepFrom: i === 0 ? 0 : Math.floor((starts[i - 1] + window + start) / 2),
    keepTo: i === starts.length - 1 ? frames : Math.floor((start + window + starts[i + 1]) / 2),
  }));
}

// Input features (3, inputBands, frames), laid out band-major per stream.
// left/right: the song at the recipe's rate, already scaled by gain.
export function melStemsFeatures(left, right, frames, recipe, gain = 1) {
  const { nFft, hop, inputBands, dbMean, dbStd, clamp } = recipe;
  const bins = nFft / 2 + 1;
  const bank = slaneyMelBank(recipe.sampleRate, nFft, inputBands);
  const power = createPowerSpectrum(nFft);
  const spectrum = new Float64Array(bins);
  const half = nFft / 2;
  const span = (frames - 1) * hop + nFft;
  const padded = new Float32Array(span);
  const out = new Float32Array(3 * inputBands * frames);
  const n = Math.min(left.length, span - half);
  for (let stream = 0; stream < 3; stream += 1) {
    padded.fill(0);
    for (let i = 0; i < n; i += 1) {
      const l = left[i] * gain, r = right[i] * gain;
      padded[half + i] = stream === 0 ? l : stream === 1 ? r : 0.5 * (l - r);
    }
    const base = stream * inputBands * frames;
    for (let t = 0; t < frames; t += 1) {
      power(padded, t * hop, spectrum);
      for (let m = 0; m < inputBands; m += 1) {
        const { first, weights } = bank[m];
        let sum = 0;
        for (let j = 0; j < weights.length; j += 1) sum += weights[j] * spectrum[first + j];
        const db = 10 * Math.log10(Math.max(Math.fround(sum), 1e-10));
        const v = (db - dbMean) / dbStd;
        out[base + m * frames + t] = v > clamp ? clamp : v < -clamp ? -clamp : v;
      }
    }
  }
  return out;
}

function sliceWindow(features, frames, start, window, bands, out) {
  for (let c = 0; c < 3 * bands; c += 1) {
    out.set(features.subarray(c * frames + start, c * frames + start + window), c * window);
  }
  return out;
}

// The mix mel's window for a fullInput stem model: (bands, window) dB relative
// to refDb, clipped to [floor, 0], floor past the song's last frame.
export function mixWindow(mel, bands, frames, start, window, refDb, floor, out) {
  out.fill(floor);
  const n = Math.max(0, Math.min(window, frames - start));
  for (let m = 0; m < bands; m += 1) {
    const src = m * frames + start;
    const dst = m * window;
    for (let t = 0; t < n; t += 1) {
      const v = mel[src + t] - refDb;
      out[dst + t] = v > 0 ? 0 : v < floor ? floor : v;
    }
  }
  return out;
}

// stem dB = mix dB + 10*log10(sigmoid(logit)).
export function maskDb(fullDb, logit) {
  const logSigmoid = logit < 0 ? logit - Math.log1p(Math.exp(logit)) : -Math.log1p(Math.exp(-logit));
  return fullDb + DB_PER_LOG * logSigmoid;
}

// Power-sums dB mels: the fold of several stems into one channel.
function foldDb(parts, length) {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    let p = 0;
    for (const part of parts) p += 10 ** (part[i] / 10);
    out[i] = 10 * Math.log10(Math.max(p, 1e-30));
  }
  return out;
}

// On the CPU with fused attention (fusedAttention.mjs), and on the browser's
// WebGPU too: there each layer's attention keeps one score table instead of
// two, so a window needs ~0.3 GB less GPU memory (~2.7 GB in all for the run
// instead of ~3.3 on an 8 GB laptop, where the plain graph ran out), for
// about 1.5x the time a window. The desktop's WebGPU runs the plain graph.
export async function loadMelStemsSession(manifest, device = "cpu", log = null) {
  const fused = { name: "fused-attention", rewrite: fusedAttentionGraph };
  return createSession(graphPath(manifest, "mel-stems"), { device, log, cpuGraph: fused, browserGpuGraph: fused });
}

// The stem model's stem mels over a song.
//   left/right: the mix at recipe.sampleRate; fullMel: the transcriber mel
//   graph's output for the mix ({ mel, nMels, nFrames }, dB);
//   channels: the stem channels to return (folds per recipe.stemFold);
//   gain: the input gain (default: the song leveled to recipe.targetRms);
//   fullRefDb: the mix mel's 0 dB for fullInput stem models (default: its
//   loudest value, the reference the note models' mels share).
// Returns { mels: { [channel]: { mel, nMels, nFrames } }, device }.
// onWindow({ index, total, from, to, stems }) after each window, with the
// frames it settled ([from, to)) and those frames' stem dB per stem.
export async function separateMelStems({
  manifest, session = null, device = "cpu", left, right, fullMel, channels = null, gain = null, fullRefDb = null, log = null, onWindow = null,
}) {
  const recipe = melStemsRecipe(manifest);
  if (fullMel.nMels !== recipe.outputBands) {
    throw new Error(`mel stems: the mix mel has ${fullMel.nMels} bands, the stem model writes ${recipe.outputBands}`);
  }
  const frames = fullMel.nFrames;
  const featureFrames = Math.max(frames, recipe.window);
  const t0 = Date.now();
  const inputGain = gain ?? levelGain(left, right, recipe.targetRms);
  const features = melStemsFeatures(left, right, featureFrames, recipe, inputGain);
  if (log) log(`mel stems: features for ${frames} frames in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  const sess = session || await loadMelStemsSession(manifest, device);
  const executionProvider = sessionDevice(sess, device);
  const nStems = recipe.stems.length;
  const bandsOut = recipe.outputBands;
  const stemDb = recipe.stems.map(() => new Float32Array(bandsOut * frames));
  const plan = windowPlan(featureFrames, recipe.window, recipe.overlap);
  const input = new Float32Array(3 * recipe.inputBands * recipe.window);
  const mixInput = recipe.fullInput ? new Float32Array(bandsOut * recipe.window) : null;
  let refDb = fullRefDb;
  if (mixInput && refDb == null) {
    refDb = -Infinity;
    for (let i = 0; i < fullMel.mel.length; i += 1) if (fullMel.mel[i] > refDb) refDb = fullMel.mel[i];
  }
  const t1 = Date.now();
  for (let w = 0; w < plan.length; w += 1) {
    const { start, keepFrom, keepTo } = plan[w];
    sliceWindow(features, featureFrames, start, recipe.window, recipe.inputBands, input);
    const feeds = { [recipe.input]: tensor("float32", input, [1, 3, recipe.inputBands, recipe.window]) };
    if (mixInput) {
      mixWindow(fullMel.mel, bandsOut, frames, start, recipe.window, refDb, recipe.fullDbFloor, mixInput);
      feeds[recipe.fullInput] = tensor("float32", mixInput, [1, bandsOut, recipe.window]);
    }
    const out = await runSession(sess, feeds);
    const logits = await out[recipe.output].getData(true);
    const from = Math.min(keepFrom, frames);
    const to = Math.min(keepTo, frames);
    for (let s = 0; s < nStems; s += 1) {
      const dst = stemDb[s];
      for (let m = 0; m < bandsOut; m += 1) {
        const src = (s * bandsOut + m) * recipe.window - start;
        for (let t = from; t < to; t += 1) {
          dst[m * frames + t] = maskDb(fullMel.mel[m * frames + t], logits[src + t]);
        }
      }
    }
    if (onWindow) onWindow({ index: w + 1, total: plan.length, from, to, stems: Object.fromEntries(recipe.stems.map((name, s) => [name, stemDb[s]])), frames });
  }
  if (log) log(`mel stems: ${plan.length} windows on ${executionProvider} in ${((Date.now() - t1) / 1000).toFixed(1)}s`);

  const byName = Object.fromEntries(recipe.stems.map((name, s) => [name, stemDb[s]]));
  const wanted = channels || recipe.stems;
  const mels = {};
  for (const name of wanted) {
    let mel = byName[name];
    const fold = recipe.stemFold[name];
    if (Array.isArray(fold) && fold.length) {
      const parts = fold.map((part) => {
        if (!byName[part]) throw new Error(`mel stems: stems.stemFold.${name} names unknown stem ${part}`);
        return byName[part];
      });
      mel = parts.length === 1 ? parts[0] : foldDb(parts, bandsOut * frames);
    }
    if (!mel) throw new Error(`mel stems: the model reads ${name}, the stem model writes ${recipe.stems.join(", ")}`);
    mels[name] = { mel, nMels: bandsOut, nFrames: frames };
  }
  return { mels, device: executionProvider, model: recipe.model };
}

// Stems to listen to come from stemRender.mjs.
export { melFrequencies, renderStem } from "./stemRender.mjs";
