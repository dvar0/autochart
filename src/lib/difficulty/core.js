// What every part's difficulty shares. Each hand, limb or voice gets a load:
// the time its moves need over the time the chart gives them. From there a
// song, a stretch of it, a skill and a point on the curve all come from one
// rule: take every two-second passage in there and average them hardest first,
// half the weight on about the hardest 20 seconds.

const CAP = 1.6; // no single impossible gap can take over a song
const TIRED = 0.22; // up to this much harder after a minute or more of hard work by the same limb
const EASY = 0.45; // work below this load doesn't tire
const HARDEST = 20; // seconds of the hardest passages that carry half the weight
const HALF = 1; // passages reach this far to both sides
const STEP = 0.125; // and there's one every STEP

/** 0 at `a`, 1 at `b`, straight in between. */
export const ramp = (x, a, b) => Math.min(1, Math.max(0, (x - a) / (b - a)));
export const smooth = (x, a, b) => {
  const u = ramp(x, a, b);
  return u * u * (3 - 2 * u);
};
/** How much the time before a note presses, from `slow` seconds (not at all) to `quick`. */
export const pressure = (gap, one, cap, slow, quick) => cap * Math.tanh(one / (gap + 0.02) / cap) * smooth(gap, slow, quick);
const capped = (x) => CAP * Math.tanh(x / CAP);

/** The time before each event, with `first` before the first. */
export const gaps = (times, first) => Float64Array.from(times, (time, i) => (i ? time - times[i - 1] : first));

/** First index whose value is at or past `target`. */
export function lowerBound(list, target) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The hardest run of up to `most` moves ending at each: time needed over time
 * there is. Runs fade out from 4 to 6 seconds long.
 */
export function runs(times, needs, most = 8) {
  return Float64Array.from(times, (time, i) => {
    let sum = 0;
    let worst = 0;
    for (let j = 1; j <= most && j <= i; j += 1) {
      sum += needs[i - j + 1];
      const long = time - times[i - j];
      worst = Math.max(worst, (sum / (long + 0.03)) * ramp(long, 6, 4));
    }
    return worst * Math.min(1, needs[i] / 0.005);
  });
}

// The running total of a load: each event owns the last half second before it, at most.
function running(times, load) {
  const owns = gaps(times, 0.5).map((gap) => Math.min(0.5, gap));
  const sums = new Float64Array(times.length + 1);
  for (let i = 0; i < times.length; i += 1) sums[i + 1] = sums[i] + load[i] * owns[i];
  return (at) => {
    const i = lowerBound(times, at);
    if (i === times.length) return sums[i];
    return sums[i] + load[i] * Math.min(owns[i], Math.max(0, owns[i] - (times[i] - at)));
  };
}

// Mean of scores, hardest first, where s seconds of the hardest carry
// s / (s + HARDEST) of the weight.
function ranked(scores) {
  let seconds = 0;
  let share = 0;
  let sum = 0;
  for (const [score, weight] of scores.sort((a, b) => b[0] - a[0])) {
    seconds += weight;
    const next = seconds / (HARDEST + seconds);
    sum += score * (next - share);
    share = next;
  }
  return share > 0 ? sum / share : 0;
}

const largest = (values) => values.reduce((best, value, i) => (value > values[best] ? i : best), 0);

/** Seconds between two points of a rating's `line`. */
export const LINE_STEP = 2;

/**
 * A part's rating from the loads on its skills.
 *
 * @param {object} part
 * @param {ArrayLike<number>} part.times when anything is played or sung, in seconds
 * @param {{ id: string, gain: number, tires?: boolean, loads: [ArrayLike<number>, ArrayLike<number>][] }[]} part.skills
 *   each skill's loads as [times, load] pairs, whose efforts add up
 * @param {(effort: number) => number} part.scale effort to score
 * @returns {{ overall: number, peak: number, peakSpan: [number, number], dominant: string, axes: Record<string, number>, step: number, line: number[], made: (string | null)[] } | null}
 */
export function rateLoads({ times, skills, scale }) {
  if (times.length < 2) return null;
  const playing = running(times, new Float64Array(times.length).fill(1));
  const totals = skills.map((skill) => {
    const own = skill.loads.filter(([at]) => at.length).map(([at, raw]) => {
      const load = Float64Array.from(raw, capped);
      if (skill.tires) {
        const work = running(at, load.map((x) => Math.max(0, x - EASY) ** 2));
        at.forEach((time, i) => {
          const [now, one, two, three] = [0, 60, 120, 180].map((back) => work(time - back));
          load[i] *= 1 + TIRED * Math.tanh((3 * (now - one) + 2 * (one - two) + (two - three)) / 75);
        });
      }
      return running(at, load.map((x) => x * x));
    });
    return (at) => own.reduce((sum, total) => sum + total(at), 0);
  });

  // On the song's own clock, so taking the first note away moves nothing else.
  const centers = [];
  for (let from = 0, i = 1; i <= times.length; i += 1) {
    if (i < times.length && times[i] - times[i - 1] <= 6) continue;
    const last = Math.ceil((times[i - 1] + HALF) / STEP);
    for (let k = Math.floor((times[from] - 0.5 - HALF) / STEP); k <= last; k += 1) centers.push(k * STEP);
    from = i;
  }

  // The passages that touch a stretch of the song; only what's inside it counts.
  const passages = (lo, hi) => {
    const found = [];
    for (let i = lowerBound(centers, lo - HALF); i < centers.length && centers[i] < hi + HALF; i += 1) {
      const at = centers[i];
      if (at === lo - HALF) continue;
      const from = Math.max(lo, at - HALF);
      const to = Math.min(hi, at + HALF);
      const mean = (total) => Math.max(0, total(to) - total(from)) / (2 * HALF);
      const efforts = skills.map((skill, k) => skill.gain ** 2 * mean(totals[k]));
      found.push({ at, efforts, score: scale(Math.sqrt(efforts.reduce((a, b) => a + b, 0))), weight: mean(playing) * STEP });
    }
    return found;
  };

  const all = passages(-Infinity, Infinity);
  const axes = skills.map((_, k) => ranked(all.map((one) => [scale(Math.sqrt(one.efforts[k])), one.weight])));
  const hardest = all[largest(all.map((one) => one.score))];
  const line = [];
  const made = [];
  for (let from = 0; from < times[times.length - 1]; from += LINE_STEP) {
    const here = passages(from, from + LINE_STEP);
    const efforts = skills.map((_, k) => here.reduce((sum, one) => sum + one.efforts[k], 0));
    line.push(ranked(here.map((one) => [one.score, one.weight])));
    made.push(efforts.some((effort) => effort > 0) ? skills[largest(efforts)].id : null);
  }
  return {
    overall: ranked(all.map((one) => [one.score, one.weight])),
    peak: hardest.score,
    peakSpan: [Math.max(0, hardest.at - HALF), hardest.at + HALF],
    dominant: skills[largest(axes)].id,
    axes: Object.fromEntries(skills.map((skill, k) => [skill.id, axes[k]])),
    step: LINE_STEP,
    line,
    made,
  };
}
