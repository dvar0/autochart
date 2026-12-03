// A stem heard live from the song, a little at a time: the same soft mask as
// engine/lib/onnx/stemRender.mjs renderStem (the stem's share of the mix per
// mel band and table frame, as an amplitude gain on the song's STFT), but
// overlap-added from any sample on, so playback can start or switch stems
// anywhere without rendering the whole song first. Output matches renderStem
// up to float rounding.
//
// Both channels go through one complex FFT (left as the real part, right as
// the imaginary part): the gain is real and the same on mirrored bins, so the
// channels come back apart.
import { melFrequencies } from "../../../engine/lib/onnx/stemRender.mjs";

export const STREAM_RATE = 44100;
// The tables' frames: hop 512 and a 2048-point window at 22,050 Hz. At
// another rate both scale with it (1024 and 4096 at the song's 44.1 kHz).
const TABLE_RATE = 22050;
const TABLE_TOP_HZ = TABLE_RATE / 2;

// Window, bit reversal and twiddles for an n-point FFT.
const setups = new Map();
function fftSetup(n) {
  if (!setups.has(n)) {
    const window = new Float64Array(n);
    for (let i = 0; i < n; i += 1) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    const bits = Math.log2(n);
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i += 1) {
      let r = 0;
      for (let b = 0; b < bits; b += 1) r |= ((i >> b) & 1) << (bits - 1 - b);
      rev[i] = r;
    }
    const cos = new Float64Array(n / 2);
    const sin = new Float64Array(n / 2);
    for (let k = 0; k < n / 2; k += 1) {
      cos[k] = Math.cos((2 * Math.PI * k) / n);
      sin[k] = Math.sin((2 * Math.PI * k) / n);
    }
    setups.set(n, { n, window, rev, cos, sin });
  }
  return setups.get(n);
}

// In-place radix-2 complex FFT of re/im (already in bit-reversed order);
// sign -1 forward, +1 inverse (unscaled).
function fft(re, im, sign, { n, cos, sin }) {
  for (let size = 2; size <= n; size <<= 1) {
    const halfSize = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let j = 0, k = 0; j < halfSize; j += 1, k += step) {
        const wr = cos[k];
        const wi = sign * sin[k];
        const a = start + j;
        const b = a + halfSize;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

// Each FFT bin's band below and the weight of the band above (renderStem's
// interpolation between the mel bands' centre frequencies).
const interpCache = new Map();
function binInterp(nMels, nFft, rate) {
  const key = `${nMels}|${nFft}|${rate}`;
  if (!interpCache.has(key)) {
    const centres = melFrequencies(nMels + 2, TABLE_TOP_HZ).subarray(1, nMels + 1);
    const bins = nFft / 2 + 1;
    const lower = new Int32Array(bins);
    const upperWeight = new Float32Array(bins);
    for (let k = 0; k < bins; k += 1) {
      const f = (k * rate) / nFft;
      let b = 0;
      while (b < nMels && centres[b] < f) b += 1;
      if (b <= 0) lower[k] = 0;
      else if (b >= nMels) lower[k] = nMels - 1;
      else {
        lower[k] = b - 1;
        upperWeight[k] = (f - centres[b - 1]) / (centres[b] - centres[b - 1]);
      }
    }
    interpCache.set(key, { lower, upperWeight });
  }
  return interpCache.get(key);
}

// song: { left, right } Float32Array at `rate` (44.1 kHz, or the tables' own
// 22,050 Hz); leadIn: samples of silence before it (the separation's lead-in,
// which its tables include). powers: stemTables.stemPowers output; heard: row
// ids summed into the stem, or null for the song itself. A streaming (long)
// song instead passes `source` (windowedSong.js: synchronous reads from
// decoded windows) with `durationSamples`, and `gains` (stemGains.js) in
// place of `powers`: the same per-(band, frame) mask, precomputed in a worker.
// Renders from sample `start` on.
export function createStemStream({ song, source, durationSamples = 0, leadIn = 0, powers, gains, heard, start = 0, rate = STREAM_RATE }) {
  const N_FFT = (2048 * rate) / TABLE_RATE;
  const HOP = (512 * rate) / TABLE_RATE;
  const HALF = N_FFT / 2;
  const RING = 2 * N_FFT; // indexes the overlap-add accumulator
  const setup = fftSetup(N_FFT);
  const { window, rev } = setup;
  const shape = gains || powers || { nMels: 0, nFrames: 0 };
  const { nMels, nFrames } = shape;
  const mix = powers ? powers.mix : null;
  const parts = heard && powers ? heard.map((id) => powers.stems[id]).filter(Boolean) : null;
  const masked = Boolean(parts || (gains && heard && heard.length));
  const total = leadIn + (song ? song.left.length : Math.max(0, Math.round(durationSamples)));
  const accL = new Float64Array(RING);
  const accR = new Float64Array(RING);
  const re = new Float64Array(N_FFT);
  const im = new Float64Array(N_FFT);
  const bandGain = new Float64Array(nMels);
  const { lower, upperWeight } = masked ? binInterp(nMels, N_FFT, rate) : {};
  let pos = Math.max(0, Math.floor(start));
  // The first frame reaching sample pos (padded index pos + HALF).
  let nextFrame = Math.max(0, Math.floor((pos + HALF - N_FFT) / HOP) + 1);
  // A new stream from a new position (a seek, a pick): the windows decoded
  // for the old one are stale — cancel them in the main process.
  // The source is on the song's own timeline: stream samples minus leadIn.
  if (source) source.retarget(Math.max(0, pos - leadIn - N_FFT), pos - leadIn + (source.aheadSamples || 0));

  const at = song
    ? (ch, s) => {
        const i = s - leadIn;
        const channel = ch === 0 ? song.left : song.right;
        return i >= 0 && i < channel.length ? channel[i] : 0;
      }
    : (ch, s) => source.at(ch, s - leadIn);

  // from: the first padded index still to be heard; a frame added on a cold
  // start reaches back before it, and those slots must stay clear.
  function addFrame(t, from) {
    const base = t * HOP - HALF; // song sample under window[0]
    for (let n = 0; n < N_FFT; n += 1) {
      const w = window[n];
      const r = rev[n];
      re[r] = at(0, base + n) * w;
      im[r] = at(1, base + n) * w;
    }
    fft(re, im, -1, setup);
    for (let m = 0; m < nMels; m += 1) {
      const cell = m * nFrames + t;
      if (gains) {
        bandGain[m] = gains.data[cell] / 65535;
        continue;
      }
      let p = 0;
      for (const part of parts) p += part[cell];
      const g = Math.sqrt((p + 1e-20) / (mix[cell] + 1e-20));
      bandGain[m] = g < 1 ? g : 1;
    }
    for (let k = 0; k <= N_FFT / 2; k += 1) {
      const b = lower[k];
      const w = upperWeight[k];
      const g = w > 0 ? bandGain[b] * (1 - w) + bandGain[b + 1] * w : bandGain[b];
      re[k] *= g;
      im[k] *= g;
      if (k > 0 && k < N_FFT / 2) {
        re[N_FFT - k] *= g;
        im[N_FFT - k] *= g;
      }
    }
    // Back to time order for the inverse.
    for (let n = 0; n < N_FFT; n += 1) {
      const r = rev[n];
      if (r > n) {
        let tmp = re[n]; re[n] = re[r]; re[r] = tmp;
        tmp = im[n]; im[n] = im[r]; im[r] = tmp;
      }
    }
    fft(re, im, 1, setup);
    const off = t * HOP;
    for (let n = Math.max(0, from - off); n < N_FFT; n += 1) {
      const w = window[n] / N_FFT;
      const slot = (off + n) % RING;
      accL[slot] += re[n] * w;
      accR[slot] += im[n] * w;
    }
  }

  // The summed squared window over the frames that exist at padded index q.
  function windowSum(q) {
    let sum = 0;
    for (let t = Math.floor(q / HOP); t >= 0 && t * HOP + N_FFT > q; t -= 1) {
      if (t < nFrames) sum += window[q - t * HOP] ** 2;
    }
    return sum;
  }

  return {
    get position() {
      return pos;
    },
    total,
    // A windowed source: the promise for the chunk at `start` (GameEngine
    // waits for it before starting the voice, so the element stays audible
    // until the stem's audio is there), and how many reads hit a missing
    // chunk (0 for a whole-array song).
    ready: source ? source.readyAt(pos - leadIn) : undefined,
    get misses() {
      return source ? source.misses : 0;
    },
    // The next `count` samples as { left, right }.
    render(count) {
      // Frames reaching the playhead look back almost a window (N_FFT), so
      // the prefetch covers a little behind it as well.
      if (source) source.ensureRange(Math.max(0, pos - leadIn - N_FFT), pos - leadIn + (source.aheadSamples || 0));
      const left = new Float32Array(count);
      const right = new Float32Array(count);
      for (let i = 0; i < count; i += 1, pos += 1) {
        if (pos >= total) break;
        if (!masked) {
          left[i] = at(0, pos);
          right[i] = at(1, pos);
          continue;
        }
        const q = pos + HALF;
        while (nextFrame < nFrames && nextFrame * HOP <= q) addFrame(nextFrame++, q);
        const slot = q % RING;
        const norm = windowSum(q) + 1e-11;
        left[i] = accL[slot] / norm;
        right[i] = accR[slot] / norm;
        accL[slot] = 0;
        accR[slot] = 0;
      }
      return { left, right };
    },
  };
}
