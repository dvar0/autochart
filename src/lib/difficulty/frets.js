// The fretting hand and the strumming hand of guitar and bass.
import { gaps, pressure, ramp, runs } from "./core.js";
import { rhythmLoad } from "./reading.js";

const FRETS = 31;
const OPEN = 64;
const FIVE = [0, 1, 2, 3, 4];
const FINGER_RATE = [4.8, 4.8, 4.2, 4.2]; // presses a second, index to pinky
const TAP = 2;

const has = (mask, fret) => ((mask >> fret) & 1) === 1;
const countOf = (mask) => FIVE.reduce((count, fret) => count + ((mask >> fret) & 1), 0);
const lowest = (mask) => 31 - Math.clz32(mask & -mask);
const effortOf = (note) => (note.kind === TAP ? 0.85 : 1);

// How much each fret is still held down by a sustain the notes play over.
function heldThrough(notes) {
  const until = FIVE.map(() => -Infinity);
  return notes.map((note) => {
    const held = [0, 0, 0, 0, 0];
    if (note.mask & FRETS) {
      for (const fret of FIVE) {
        if (has(note.mask, fret)) until[fret] = -Infinity;
        held[fret] = Math.min(1, Math.max(0, (until[fret] - note.time) / 0.06));
      }
    }
    for (const hold of note.holds) for (const fret of FIVE) if (has(hold.mask, fret)) until[fret] = Math.max(until[fret], hold.end);
    return held;
  });
}

// What each note asks of the fingers and of the hand's shape, with the hand
// low (index on green) or high (index on red).
function posture(times, notes, high, linked, through) {
  const n = notes.length;
  const finger = high ? [0, 0, 1, 2, 3] : [0, 1, 2, 3, 3];
  // The fret that needs a finger another one already has.
  const extra = high ? 0 : 4;
  const beside = high ? 1 : 3;
  const needs = (i, fret) => has(notes[i].mask, fret);

  // Fingers left down behind a higher note, when the notes come back to them.
  const can = notes.map(({ mask, kind }, i) => {
    const frets = mask & FRETS;
    const lifts = !frets || Boolean(mask & OPEN) || (countOf(frets) > 1 && kind === 0);
    const link = Math.min(linked[i], linked[i + 1] ?? 0);
    return FIVE.map((fret) => {
      const taken = fret === (high ? 0 : 3) && needs(i, high ? 1 : 4);
      return lifts || frets % (2 << fret) !== 0 || taken ? 0 : link;
    });
  });
  const held = notes.map((_, i) => FIVE.map((fret) => (needs(i, fret) ? 1 : 0)));
  for (let lag = 1; lag < 4; lag += 1) {
    for (let i = lag; i < n - 1; i += 1) {
      for (const fret of FIVE) {
        if (!(can[i][fret] > 0) || !needs(i - lag, fret) || !needs(i + 1, fret)) continue;
        for (let back = 0; back < lag; back += 1) held[i - back][fret] = Math.max(held[i - back][fret], can[i][fret]);
      }
    }
    for (let i = n - 1; i >= 0; i -= 1) for (const fret of FIVE) can[i][fret] = Math.min(can[i][fret], i ? can[i - 1][fret] : 0);
  }

  const presses = [];
  const moves = new Float64Array(n);
  const shapes = new Float64Array(n);
  notes.forEach((note, i) => {
    const frets = note.mask & FRETS;
    const down = [0, 0, 0, 0];
    const up = [0, 0, 0, 0];
    for (const fret of FIVE) {
      const was = i ? held[i - 1][fret] * linked[i] : 0;
      const at = finger[fret];
      if (needs(i, fret)) down[at] = Math.max(down[at], 1 - was);
      up[at] = Math.max(up[at], was * (1 - held[i][fret]));
    }
    presses.push(down);
    const count = down.reduce((a, b) => a + b, 0);
    const push = Math.max(...down);
    const pull = Math.max(...up);
    moves[i] = (0.085 * push + 0.035 * (1 - push) * pull) * effortOf(note);
    const chord = countOf(frets) > 1 ? push : 0;
    let cost = 0.02 * Math.max(chord, count - push) + 0.025 * chord;
    [0.02, 0.03, 0.03].forEach((each, a) => { cost += each * Math.max(down[a] * up[a + 1], up[a] * down[a + 1]); });
    const reaches = needs(i, extra);
    const stretch = reaches && needs(i, beside) ? 0.06 : reaches ? (high ? 0.02 : 0.04) : 0;
    cost += Math.max(push, pull) * ((frets ? 0 : 0.02) + stretch);
    // A fret held through these notes: harmless below them, in the way above
    // them, worst when they want the same finger.
    if (frets) {
      const used = new Set(FIVE.filter((fret) => needs(i, fret)).map((fret) => finger[fret]));
      for (const fret of FIVE) cost += through[i][fret] * (used.has(finger[fret]) ? 0.06 : fret > lowest(frets) ? 0.04 : 0.01);
    }
    shapes[i] = cost * effortOf(note);
  });

  const speed = runs(times, moves);
  FINGER_RATE.forEach((rate, f) => {
    const own = [];
    for (let i = 0; i < n; i += 1) if (FIVE.some((fret) => finger[fret] === f && needs(i, fret))) own.push(i);
    own.forEach((i, a) => {
      let sum = 0;
      for (let back = 1; back <= 8 && back <= a; back += 1) {
        const last = own[a - back + 1];
        const from = own[a - back];
        sum += (presses[last][f] * effortOf(notes[last])) / rate;
        const long = times[i] - times[from];
        speed[i] = Math.max(speed[i], (sum / (long + 0.03)) * ramp(long, 6, 4) * presses[from][f] * presses[i][f]);
      }
    });
  });
  return { speed, chords: runs(times, shapes).map((x) => 1.25 * x) };
}

function strums(notes) {
  const own = [];
  notes.forEach((note, i) => { if (note.kind === 0) own.push(i); });
  const needs = own.map((i, j) => {
    const last = j ? own[j - 1] : -1;
    const gap = j ? notes[i].time - notes[last].time : notes[i].time - notes[0].time + 1;
    let same = j > 0;
    for (let k = last + 1; same && k <= i; k += 1) same = notes[k].mask === notes[k - 1].mask;
    const need = same ? 0.86 / 15 : 1 / 15 + 0.008 * ramp(gap, 0.29, 0.15);
    return need + (i && notes[i - 1].kind !== 0 ? 0.03 * ramp(notes[i].time - notes[i - 1].time, 0.35, 0.15) : 0);
  });
  const times = own.map((i) => notes[i].time);
  return [times, runs(times, needs).map((x) => 1.15 * x)];
}

function reading(times, notes, beats) {
  const { load, novelty, gap } = rhythmLoad(times, notes.map((note) => 4 * note.mask + note.kind), beats);
  // An open note adds no fret.
  const sizes = notes.map((note) => countOf(note.mask));
  const place = notes.map((note, i) => FIVE.reduce((sum, fret) => sum + (has(note.mask, fret) ? fret : 0), 0) / Math.max(1, sizes[i]));
  const none = { mask: 0, kind: 0 };
  return load.map((x, i) => {
    const now = notes[i];
    const last = i ? notes[i - 1] : none;
    const fast = pressure(gap[i], 0.13, 1.5, 0.34, 0.12);
    const chord = pressure(gap[i], 0.15, 1.5, 0.42, 0.16);
    const open = now.mask === OPEN;
    const wasOpen = last.mask === OPEN;
    let asks = 0;
    if (open !== wasOpen) asks += 0.68 * chord;
    if (now.kind !== last.kind) asks += 0.32 * fast;
    if (!open && now.mask !== last.mask) {
      const jump = Math.max(0, Math.abs(place[i] - (i ? place[i - 1] : 0)) - 1);
      if (!wasOpen) asks += (0.24 + 0.22 * jump) * fast;
      if (sizes[i] > 1) asks += (0.24 + 0.12 * Math.min(sizes[i] - 2, 2)) * chord;
    }
    return x + novelty[i] * asks;
  });
}

/**
 * @param {{ time: number, beat: number, mask: number, kind: number, holds: { mask: number, end: number }[] }[]} notes
 *   `mask` has a bit for each fret and 64 for open, `kind` is 0 strum, 1 HOPO, 2 tap, `holds` the sustains held
 *   through later notes
 */
export function fretLoads(notes) {
  const times = Float64Array.from(notes, (note) => note.time);
  const n = notes.length;
  // How much the hand is still where the last note left it.
  const linked = gaps(times, 10).map((gap) => ramp(gap, 6, 4));
  const through = heldThrough(notes);
  const [low, high] = [false, true].map((up) => posture(times, notes, up, linked, through));
  // The hand sits where the notes around ask least of it, sliding over instead of jumping.
  const gain = times.map((_, i) => low.speed[i] ** 2 - high.speed[i] ** 2 + low.chords[i] ** 2 - high.chords[i] ** 2);
  const lower = times.map((time, i) => {
    let near = 0;
    for (let j = Math.max(0, i - 2); j < n && j <= i + 2; j += 1) near += gain[j] * ramp(Math.abs(time - times[j]), 2, 1);
    return 1 / (1 + Math.exp(Math.min(40, Math.max(-40, near / 0.12))));
  });
  const mix = (skill) => lower.map((share, i) => Math.sqrt(share * low[skill][i] ** 2 + (1 - share) * high[skill][i] ** 2));
  const shifts = runs(times, notes.map((note, i) => {
    if (!i || !((note.mask | notes[i - 1].mask) & FRETS)) return 0;
    return 0.05 * Math.abs(lower[i] - lower[i - 1]) * linked[i] * effortOf(note);
  }));
  const chords = mix("chords").map((x, i) => Math.hypot(x, 1.25 * shifts[i]));
  return {
    times,
    skills: [
      { id: "speed", gain: 0.95, tires: true, loads: [[times, mix("speed")]] },
      { id: "chords", gain: 0.95, tires: true, loads: [[times, chords]] },
      { id: "strum", gain: 1, tires: true, loads: [strums(notes)] },
      { id: "tech", gain: 0.85, loads: [[times, reading(times, notes, notes.map((note) => note.beat))]] },
    ],
    scale: (x) => 5.6 * x ** 0.85,
  };
}
