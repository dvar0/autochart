// What the vocal language model hears, made the way its training data was:
//   - the vocal: the stem model's vocal mask (vocal mel over mix mel, per
//     band) spread over the mix's STFT bins and applied to it, back to a
//     waveform, at 16 kHz;
//   - the song cut into ~24 s segments, each ending at the quietest beat 18-26 s
//     after its start (the rest in one once 28 s or less is left), each
//     hearing its beats' audio and 0.5 s more;
//   - each segment's 128-band log-mel (Whisper's features: 25 ms Hann frames
//     every 10 ms, slaney mel to 8 kHz, log10, floored 8 under the clip's
//     loudest, (x + 4) / 4).
// Free of Node APIs: shared with the browser engine.

import { createStft } from "./stft.mjs";
import { slaneyMelBank } from "./stemStudent.mjs";
import { resampleChannel } from "./resample.mjs";

export const LM_SAMPLE_RATE = 16000;
const SR22 = 22050;
const HOP22 = 512;
const NFFT22 = 2048;
export const TAIL_S = 0.5;
const MIN_CLIP = LM_SAMPLE_RATE / 4;

// The vocal at 16 kHz from the mix (22.05 kHz mono) and the vocal and mix
// mels (dB, [nMels * nFrames], the same reference).
export function vocalWave16({ mono, vocalDb, fullDb, nMels, nFrames }) {
  const bins = NFFT22 / 2 + 1;
  // Each bin's share of each band: the mel filters over their sum at that bin.
  const bank = slaneyMelBank(SR22, NFFT22, nMels);
  const colSum = new Float64Array(bins);
  for (const { first, weights } of bank) {
    for (let j = 0; j < weights.length; j += 1) colSum[first + j] += weights[j];
  }
  const share = bank.map(({ first, weights }) => ({
    first,
    weights: Float64Array.from(weights, (w, j) => w / Math.max(colSum[first + j], 1e-9)),
  }));
  const lowBins = [];
  for (let k = 0; k < bins; k += 1) if (colSum[k] < 1e-9) lowBins.push(k);

  const stft = createStft(NFFT22, HOP22);
  const length = mono.length;
  const half = NFFT22 / 2;
  const frames = Math.min(Math.floor(length / HOP22) + 1, nFrames);
  const span = (frames - 1) * HOP22 + NFFT22;
  const padded = new Float32Array(Math.max(span, length + 2 * half));
  padded.set(mono, half);
  const acc = new Float64Array(span);
  const wsq = new Float64Array(span);
  const gain = new Float64Array(bins);
  const band = new Float64Array(nMels);
  for (let t = 0; t < frames; t += 1) {
    for (let m = 0; m < nMels; m += 1) {
      const r = 10 ** ((vocalDb[m * nFrames + t] - fullDb[m * nFrames + t]) / 10);
      band[m] = r < 0 ? 0 : r > 1 ? 1 : r;
    }
    gain.fill(0);
    for (let m = 0; m < nMels; m += 1) {
      const { first, weights } = share[m];
      for (let j = 0; j < weights.length; j += 1) gain[first + j] += weights[j] * band[m];
    }
    for (const k of lowBins) gain[k] = band[0];
    stft.forward(padded, t * HOP22);
    for (let k = 0; k < bins; k += 1) {
      const g = Math.sqrt(gain[k]);
      stft.xr[k] *= g;
      stft.xi[k] *= g;
    }
    stft.xi[0] = 0;
    stft.xi[bins - 1] = 0;
    stft.inverse();
    const off = t * HOP22;
    for (let j = 0; j < half; j += 1) {
      acc[off + 2 * j] += stft.re[j] * stft.synthWindow[2 * j];
      acc[off + 2 * j + 1] += stft.im[j] * stft.synthWindow[2 * j + 1];
    }
    for (let n = 0; n < NFFT22; n += 1) wsq[off + n] += stft.window[n] * stft.window[n];
  }
  const y = new Float32Array(length);
  const n = Math.min(length, span - half);
  for (let i = 0; i < n; i += 1) y[i] = acc[half + i] / (wsq[half + i] + 1e-11);
  return resampleChannel(y, SR22, LM_SAMPLE_RATE);
}

// Per mel frame, the vocal's mean band power (dB in, linear out), in float32
// as the reference sums it, so the segments end on the same beats.
export function vocalEnergy(vocalDb, nMels, nFrames) {
  const f = Math.fround;
  const out = new Float32Array(nFrames);
  for (let m = 0; m < nMels; m += 1) {
    for (let t = 0; t < nFrames; t += 1) out[t] = f(out[t] + f(10 ** f(vocalDb[m * nFrames + t] / 10)));
  }
  for (let t = 0; t < nFrames; t += 1) out[t] = f(out[t] / nMels);
  return out;
}

// Where a segment starting at beat b0 ends: the beat with the least vocal
// energy (over +-0.5 s) 18..26 s after its start, or the song's end once
// that is 28 s or less away.
export function nextCut(beatTimes, nBeats, energy, b0, { lo = 18, hi = 26, last = 28 } = {}) {
  const fps = SR22 / HOP22;
  const cs = new Float64Array(energy.length + 1);
  for (let i = 0; i < energy.length; i += 1) cs[i + 1] = Math.fround(cs[i] + energy[i]);
  const eAt = (t) => {
    const a = Math.trunc(Math.max(0, (t - 0.5) * fps));
    const b = Math.trunc(Math.min(energy.length, (t + 0.5) * fps));
    return (cs[b] - cs[a]) / Math.max(b - a, 1);
  };
  const t0 = beatTimes[b0];
  if (beatTimes[nBeats] - t0 <= last) return nBeats;
  let b1 = -1;
  let best = Infinity;
  for (let b = b0 + 1; b < nBeats; b += 1) {
    if (beatTimes[b] < t0 + lo || beatTimes[b] > t0 + hi) continue;
    const e = eAt(beatTimes[b]);
    if (e < best) {
      best = e;
      b1 = b;
    }
  }
  if (b1 >= 0) return b1;
  // Very slow beats: the first beat past lo.
  for (let b = b0 + 1; b < nBeats; b += 1) if (beatTimes[b] >= t0 + lo) return b;
  return nBeats;
}

// [b0, b1) beat ranges from beat `from` on, cut one after the other with nextCut.
export function cutSegments(beatTimes, nBeats, energy, from = 0) {
  const out = [];
  for (let b0 = from; b0 < nBeats;) {
    const b1 = nextCut(beatTimes, nBeats, energy, b0);
    out.push([b0, b1]);
    b0 = b1;
  }
  return out;
}

// The segment's audio: from t0 to t1 + the tail, at least a quarter second.
export function segmentClip(y16, t0, t1) {
  const a = Math.trunc(Math.max(0, t0) * LM_SAMPLE_RATE);
  const b = Math.trunc(Math.min(y16.length, (t1 + TAIL_S) * LM_SAMPLE_RATE));
  return b - a >= MIN_CLIP ? y16.subarray(a, b) : new Float32Array(MIN_CLIP);
}

// The speech encoder's frames for T log-mel frames: 13 per full second, and
// the rest's three stride-2 convolutions.
export function asrFrames(T) {
  const full = Math.floor(T / 100);
  const rem = T % 100;
  if (!rem) return 13 * full;
  const conv = (x) => Math.floor((x - 1) / 2) + 1;
  return 13 * full + conv(conv(conv(rem)));
}

// Complex FFT of any size whose factors are small (400 = 2^4 * 5^2), out of
// place, recursive decimation in time.
function createMixedFft(n) {
  const factors = [];
  let rest = n;
  for (const p of [4, 2, 3, 5]) {
    while (rest % p === 0) {
      factors.push(p);
      rest /= p;
    }
  }
  if (rest !== 1) throw new Error(`FFT size ${n} has a large prime factor`);
  const cos = new Float64Array(n);
  const sin = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = -Math.sin((2 * Math.PI * i) / n);
  }
  const tr = new Float64Array(8);
  const ti = new Float64Array(8);
  function rec(size, inRe, inIm, inOff, stride, outRe, outIm, outOff, level) {
    if (size === 1) {
      outRe[outOff] = inRe[inOff];
      outIm[outOff] = inIm[inOff];
      return;
    }
    const p = factors[level];
    const m = size / p;
    for (let q = 0; q < p; q += 1) rec(m, inRe, inIm, inOff + q * stride, stride * p, outRe, outIm, outOff + q * m, level + 1);
    const scale = n / size; // twiddle index step
    for (let k = 0; k < m; k += 1) {
      for (let q = 0; q < p; q += 1) {
        tr[q] = outRe[outOff + q * m + k];
        ti[q] = outIm[outOff + q * m + k];
      }
      for (let u = 0; u < p; u += 1) {
        const idx = k + u * m;
        let sr = 0;
        let si = 0;
        for (let q = 0; q < p; q += 1) {
          const w = ((q * idx) % size) * scale;
          const c = cos[w];
          const s = sin[w];
          sr += tr[q] * c - ti[q] * s;
          si += tr[q] * s + ti[q] * c;
        }
        outRe[outOff + idx] = sr;
        outIm[outOff + idx] = si;
      }
    }
  }
  return (inRe, inIm, outRe, outIm) => rec(n, inRe, inIm, 0, 1, outRe, outIm, 0, 0);
}

let whisperBank = null;

// Whisper's 128-band features of a 16 kHz clip: [128 * frames] (bands x
// frames, frames = samples / 160, rounded down).
export function logMel128(clip) {
  const nFft = 400;
  const hop = 160;
  const nMels = 128;
  const bins = nFft / 2 + 1;
  if (!whisperBank) whisperBank = slaneyMelBank(LM_SAMPLE_RATE, nFft, nMels);
  const fft = createMixedFft(nFft);
  const window = new Float64Array(nFft);
  for (let i = 0; i < nFft; i += 1) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / nFft);
  const len = clip.length;
  const pad = nFft / 2;
  // Reflect padding, as torch.stft's center=True.
  const at = (i) => {
    let j = i - pad;
    while (j < 0 || j >= len) j = j < 0 ? -j : 2 * (len - 1) - j;
    return clip[j];
  };
  const frames = Math.floor(len / hop); // the last centered frame is dropped
  const out = new Float32Array(nMels * frames);
  const re = new Float64Array(nFft);
  const im = new Float64Array(nFft);
  const xr = new Float64Array(nFft);
  const xi = new Float64Array(nFft);
  const power = new Float64Array(bins);
  let peak = -Infinity;
  for (let t = 0; t < frames; t += 1) {
    const start = t * hop;
    for (let i = 0; i < nFft; i += 1) {
      const s = start + i;
      re[i] = (s >= pad && s - pad < len ? clip[s - pad] : at(s)) * window[i];
      im[i] = 0;
    }
    fft(re, im, xr, xi);
    for (let k = 0; k < bins; k += 1) power[k] = xr[k] * xr[k] + xi[k] * xi[k];
    for (let m = 0; m < nMels; m += 1) {
      const { first, weights } = whisperBank[m];
      let v = 0;
      for (let j = 0; j < weights.length; j += 1) v += weights[j] * power[first + j];
      const l = Math.log10(v > 1e-10 ? v : 1e-10);
      out[m * frames + t] = l;
      if (l > peak) peak = l;
    }
  }
  const floor = peak - 8;
  for (let i = 0; i < out.length; i += 1) out[i] = ((out[i] > floor ? out[i] : floor) + 4) / 4;
  return { mel: out, frames };
}
