// What there is to read: a pattern that repeats gets easy, a new one stays hard.
import { gaps, pressure, ramp, smooth } from "./core.js";

// How sure each note is a repeat of what came up to 16 notes earlier: as a
// whole, and by its rhythm alone. Memory fades from 4 to 6 seconds.
function repeats(ids, times, gap, unit) {
  const n = times.length;
  const whole = new Float64Array(n);
  const rhythm = new Float64Array(n);
  const same = new Float64Array(n);
  const timed = new Float64Array(n);
  for (let lag = 1; lag < 17 && lag < n; lag += 1) {
    const size = Math.min(8, Math.max(5, lag));
    const sure = (sum, own) => ramp((sum - 1) / (size - 1), 0, 1) * (0.25 + 0.75 * own);
    for (let i = lag; i < n; i += 1) {
      const [a, b] = [unit[i], unit[i - lag]];
      timed[i] = ramp(Math.abs(a - b) / Math.max(1e-8, a, b), 0.15, 0.05) * ramp(times[i] - times[i - lag], 6, 4) * ramp(Math.max(gap[i], gap[i - lag]), 1.5, 1);
      same[i] = ids[i] === ids[i - lag] ? timed[i] : 0;
      let sumSame = same[i];
      let sumTimed = timed[i];
      for (let s = 1; s < size && s <= i - lag; s += 1) {
        const fade = ramp(times[i] - times[i - s], 6, 4);
        sumSame += same[i - s] * fade;
        sumTimed += timed[i - s] * fade;
      }
      whole[i] = Math.max(whole[i], sure(sumSame, same[i]));
      rhythm[i] = Math.max(rhythm[i], sure(sumTimed, timed[i]));
    }
  }
  return { whole, rhythm };
}

// How well the last notes sit on their beats. A chart synced by ear doesn't,
// and then rhythm is judged in seconds.
function onGrid(times, beats) {
  const best = new Float64Array(times.length);
  for (const parts of [2, 3, 4, 6, 8, 12]) {
    const turns = Float64Array.from(beats, (beat) => 2 * Math.PI * parts * beat);
    const x = turns.map(Math.cos);
    const y = turns.map(Math.sin);
    for (let i = 0; i < times.length; i += 1) {
      let [sumX, sumY] = [x[i], y[i]];
      for (let j = 1; j < 16 && j <= i; j += 1) {
        const fade = ramp(times[i] - times[i - j], 8, 6);
        sumX += x[i - j] * fade;
        sumY += y[i - j] * fade;
      }
      best[i] = Math.max(best[i], Math.hypot(sumX, sumY));
    }
  }
  return best.map((x) => ramp(x / 16, 0.35, 0.8));
}

// How far each step is from a plain multiple of the one before.
const PLAIN = [1, 2, 3, 4, 6, 8].map(Math.log2);
const surprise = (steps, first) => steps.map((step, i) => {
  const ratio = Math.abs(Math.log2(step / (i ? steps[i - 1] : first)));
  return smooth(Math.min(...PLAIN.map((plain) => Math.abs(ratio - plain))), 0.1, 0.38);
});

/**
 * The part of reading every instrument shares: rhythm changes and off-beats,
 * and how new each note is (0 to 1).
 *
 * @param {ArrayLike<number>} times
 * @param {ArrayLike<number>} ids what each note is, alike for alike shapes
 * @param {ArrayLike<number> | null} beats each note's place in beats
 */
export function rhythmLoad(times, ids, beats) {
  const gap = gaps(times, 2).map((x) => Math.max(x, 0.015));
  let { whole, rhythm } = repeats(ids, times, gap, gap);
  let odd = surprise(gap, 2);
  let grid = null;
  if (beats) {
    grid = onGrid(times, beats);
    const beatGap = gaps(beats, 4).map((x) => Math.max(x, 1e-6));
    const inBeats = repeats(ids, times, gap, beatGap);
    const blend = (seconds, counted) => seconds.map((x, i) => x + grid[i] * (counted[i] - x));
    whole = blend(whole, inBeats.whole);
    rhythm = blend(rhythm, inBeats.rhythm);
    odd = blend(odd, surprise(beatGap, 4));
  }
  const novelty = whole.map((x) => 1 - x);
  const load = gap.map((now, i) => {
    const effort = Math.max(1 - rhythm[i], 0.25 * novelty[i]);
    const fast = pressure(now, 0.15, 1.3, 0.48, 0.2);
    const change = i < 2 ? 0 : 0.65 * effort * fast * odd[i] * smooth(gap[i - 1], 0.75, 0.38);
    return change + (grid ? 0.16 * fast * effort * grid[i] * Math.sin(2 * Math.PI * beats[i]) ** 2 : 0);
  });
  return { load, novelty, gap };
}
