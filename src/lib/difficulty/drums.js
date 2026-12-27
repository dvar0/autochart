// The two sticks and the kick pedal of a drums part.
import { gaps, lowerBound, pressure, ramp, runs } from "./core.js";
import { rhythmLoad } from "./reading.js";

// Where each pad and cymbal sits on a kit: snare, yellow tom, hi-hat, blue tom, ride, floor tom, crash.
const PADS = [[0.35, 0], [1.05, 0.25], [0, 0.9], [2, 0.25], [2.25, 0.95], [3, 0], [3.2, 0.95]];
const RUN = 6;
const STICKS_RATE = 12; // hits a second, both hands
const KICK_RATE = 6.4;

// Seconds a stick needs from one pad to another; a tom and the cymbal over it take longer.
const REACH = PADS.map((a, from) => PADS.map((b, to) => {
  const over = from > 0 && to > 0 && from !== to && (from + 1) >> 1 === (to + 1) >> 1;
  return 0.03 * Math.hypot(a[0] - b[0], a[1] - b[1]) + (over ? 0.018 : 0);
}));

const padsOf = (lanes) => lanes.flatMap((hit, lane) => (hit ? [lane && hit !== 2 ? lane * 2 - 1 : lane * 2] : []));

function sticks(times, pads) {
  return runs(times, times.map(() => 1 / STICKS_RATE), RUN).map((run, i) => {
    let load = run;
    let hits = pads[i].length;
    for (let j = 1; j <= RUN && j <= i; j += 1) {
      hits += pads[i - j].length;
      const long = times[i] - times[i - j];
      load = Math.max(load, (((hits - 1) >> 1) / (7 * (long + 0.03))) * ramp(long, 6, 4));
    }
    // Three pads at once is more than two sticks can do.
    if (pads[i].length > 2) load = Math.max(load, 1 + 0.5 * ramp(i ? times[i] - times[i - 1] : 0.5, 0.8, 0.2));
    return load;
  });
}

// Getting the sticks from pad to pad, by whichever hand has it easiest.
function travel(times, pads) {
  const least = (from, to) => Math.min(...from.map((pad) => REACH[pad][to]));
  return times.map((time, i) => {
    if (!i) return 0;
    const from = pads[i - 1];
    const to = pads[i];
    const gap = time - times[i - 1];
    const soon = gap + 0.03;
    // The hand that didn't play last has been free since the note before.
    const free = i > 1 ? pads[i - 2] : null;
    const long = i > 1 ? time - times[i - 2] : 0;
    const share = ramp(long, 4, 2) / (long + 0.03);
    let cost = 0;
    if (from.length > 1 && to.length > 1) {
      const pair = (x, y) => Math.max(REACH[from[0]][x], REACH[from[1]][y]);
      cost = Math.min(pair(to[0], to[1]), pair(to[1], to[0])) / soon;
    } else if (to.length > 1) {
      const way = (near, far) => Math.max(REACH[from[0]][near] / soon, least(free, far) * share);
      cost = free ? Math.min(way(to[0], to[1]), way(to[1], to[0])) : Math.min(...to.map((pad) => REACH[from[0]][pad])) / soon;
    } else if (from.length > 1) {
      cost = least(from, to[0]) / soon;
    } else if (free) {
      const swap = least(free, to[0]) * share;
      const mustSwap = ramp(gap, 0.18, 0.1);
      cost = (1 - mustSwap) * Math.min(REACH[from[0]][to[0]] / soon, swap) + mustSwap * swap;
    }
    return 1.25 * cost * ramp(gap, 3, 1);
  });
}

function pedal(times, gap) {
  const slow = (i) => (i < 0 || i >= gap.length ? 1 : ramp(gap[i], 0.2, 0.38));
  // A lone quick double can slide; a run of them can't.
  return runs(times, gap.map((x, i) => (1 - 0.2 * Math.min(slow(i - 1), slow(i + 1)) * ramp(x, 0.2, 0.12)) / KICK_RATE), RUN);
}

/**
 * @param {{ time: number, beat: number, kick: number, lanes: number[] }[]} notes `kick` 1 for a kick, `lanes` red,
 *   yellow, blue and green: 1 for a drum, 2 for a cymbal
 */
export function drumLoads(notes) {
  const times = Float64Array.from(notes, (note) => note.time);
  const ids = notes.map((note) => note.kick + note.lanes.reduce((sum, hit, lane) => sum + hit * 3 ** (lane + 1), 0));
  const { load: tech, novelty, gap } = rhythmLoad(times, ids, notes.map((note) => note.beat));
  const pads = notes.map((note) => padsOf(note.lanes));
  const hit = [];
  const kicked = [];
  notes.forEach((note, i) => {
    if (pads[i].length) hit.push(i);
    if (note.kick) kicked.push(i);
  });
  const handTimes = Float64Array.from(hit, (i) => times[i]);
  const kickTimes = Float64Array.from(kicked, (i) => times[i]);
  const handPads = hit.map((i) => pads[i]);

  const moved = travel(handTimes, handPads);
  const travels = new Float64Array(times.length);
  hit.forEach((i, j) => { travels[i] = moved[j]; });
  tech.forEach((x, i) => {
    const read = x + (ids[i] === (i ? ids[i - 1] : 0) ? 0 : 0.24 * pressure(gap[i], 0.13, 1.5, 0.34, 0.12) * novelty[i]);
    tech[i] = Math.hypot(travels[i], read);
  });

  const coord = times.map((_, i) => (pads[i].length > 1 ? 0.12 + 0.08 * novelty[i] : 0));
  // The foot against the hands: worst between two quick hits.
  if (hit.length) {
    kicked.forEach((i) => {
      const next = lowerBound(handTimes, times[i]);
      const before = next ? handTimes[next - 1] : -Infinity;
      const after = next < handTimes.length ? handTimes[next] : Infinity;
      const near = ramp(Math.min(times[i] - before, after - times[i]), 0.5, 0.15);
      coord[i] += 0.08 * near;
      if (!pads[i].length) coord[i] += (0.12 + 0.16 * novelty[i]) * ramp(Math.min(after - before, 1), 0.85, 0.2) * near;
    });
  }
  return {
    times,
    skills: [
      { id: "hands", gain: 0.98, tires: true, loads: [[handTimes, sticks(handTimes, handPads)]] },
      { id: "kick", gain: 0.92, tires: true, loads: [[kickTimes, pedal(kickTimes, gaps(kickTimes, kickTimes[0] - times[0] + 1))]] },
      { id: "coord", gain: 0.98, loads: [[times, coord]] },
      { id: "tech", gain: 1, loads: [[times, tech]] },
    ],
    scale: (x) => 5.2 * x ** 1.18,
  };
}
