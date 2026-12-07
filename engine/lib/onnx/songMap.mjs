// The song map behind the live board: how loud the mix and each stem are over
// the song, and where the beats fall. It is only for showing the run; nothing
// here feeds back into the chart.

export const MAP_RATE = 10; // frames a second
export const MAP_FILE = "song_map.json";

const GAIN = 2.5;

// Mean power to a 0..255 level, with quiet parts lifted so they still show.
function encode(power) {
  return Math.round(255 * Math.min(1, Math.sqrt(power) * GAIN) ** 0.85);
}

// The frames that start inside [start, end) of a signal at this rate.
export function framesIn(start, end, sampleRate, rate = MAP_RATE) {
  const perFrame = sampleRate / rate;
  return { first: Math.ceil(start / perFrame), last: Math.ceil(end / perFrame) };
}

// Mean power per frame across the rows, sampled sparsely. weights, when given,
// divide each sample (the overlap-add weights while a separation is running).
export function framePower(rows, sampleRate, start, end, { rate = MAP_RATE, weights = null } = {}) {
  const perFrame = sampleRate / rate;
  const { first, last } = framesIn(start, end, sampleRate, rate);
  const out = new Float32Array(Math.max(0, last - first));
  const hop = Math.max(1, Math.floor(perFrame / 256));
  for (let f = first; f < last; f += 1) {
    const s0 = Math.max(start, Math.round(f * perFrame));
    const s1 = Math.min(end, Math.round((f + 1) * perFrame));
    let sum = 0;
    let count = 0;
    for (let t = s0; t < s1; t += hop) {
      const w = weights ? weights[t] : 1;
      if (!(w > 0)) continue;
      for (const row of rows) {
        const v = row[t] / w;
        sum += v * v;
      }
      count += rows.length;
    }
    out[f - first] = count ? sum / count : 0;
  }
  return { first, power: out };
}

// The mix's levels over the whole song.
export function mixLevels(channels, sampleRate, rate = MAP_RATE) {
  const { power } = framePower(channels, sampleRate, 0, channels[0].length, { rate });
  return Array.from(power, encode);
}

// One stretch of a separation: per-source power, folded into the stems the
// models read (other + piano) as levels.
export function stemLevels(sourcePower, orch) {
  const names = Array.isArray(orch.stems) && orch.stems.length ? orch.stems : Object.keys(sourcePower);
  return Object.fromEntries(names.map((name) => {
    const parts = ((orch.stemFold && orch.stemFold[name]) || [name]).map((part) => sourcePower[part]);
    const out = new Array(parts[0].length);
    for (let i = 0; i < out.length; i += 1) {
      let sum = 0;
      for (const part of parts) sum += part[i];
      out[i] = encode(sum);
    }
    return [name, out];
  }));
}

// A mel stem model's stems as levels: each map frame takes the mix's power there
// times the stem's share of the mix's mel power over the same moment.
//   mixPower: the mix's power per map frame (framePower over the whole song);
//   stems: { [name]: Float32Array (nMels, nFrames) dB }; fullDb the mix's mel.
// Covers the map frames whose mel frames all lie in [0, settled), from map frame `from`.
export function melStemLevels({ stems, fullDb, nMels, nFrames, melRate, mixPower, from, settled, rate = MAP_RATE }) {
  const perFrame = melRate / rate;
  let last = Math.min(mixPower.length, Math.floor(settled / perFrame));
  if (settled >= nFrames) last = mixPower.length;
  const levels = {};
  for (const [name, db] of Object.entries(stems)) {
    const out = [];
    for (let f = from; f < last; f += 1) {
      const t0 = Math.min(nFrames - 1, Math.floor(f * perFrame));
      const t1 = Math.max(t0 + 1, Math.min(nFrames, Math.floor((f + 1) * perFrame)));
      let stem = 0, mix = 0;
      for (let m = 0; m < nMels; m += 1) {
        for (let t = t0; t < t1; t += 1) {
          stem += 10 ** (db[m * nFrames + t] / 10);
          mix += 10 ** (fullDb[m * nFrames + t] / 10);
        }
      }
      out.push(encode(mix > 0 ? mixPower[f] * Math.min(1, stem / mix) : 0));
    }
    levels[name] = out;
  }
  return { from, next: Math.max(from, last), levels };
}

export const roundTimes = (times) => Array.from(times, (t) => Math.round(t * 1000) / 1000).filter((t) => t >= 0);

// A beat finder's report (detectTiming's onChunk) as the board's song_map
// event plus the timing stage's progress (0..1). The diffusion beat finder
// also reports each step inside a chunk (partial), with the stretch that
// chunk decides (window, seconds).
export function beatsMapEvent({ index, total, window = null, partial = false, step = 0, steps = 0, beats, downbeats }) {
  const event = { type: "song_map", kind: "beats", from: index, beats: roundTimes(beats), downbeats: roundTimes(downbeats) };
  if (window) event.window = roundTimes(window);
  if (partial) event.partial = true;
  const done = partial && steps ? index - 1 + Math.min(step, steps) / steps : index;
  return { event, progress: total ? done / total : 0 };
}
