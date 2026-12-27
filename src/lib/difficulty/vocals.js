// One singer, as the games score them: time on pitch counts, any octave of a
// note will do, a talky takes any voiced sound, and nothing checks when a
// syllable starts. Rated on Expert's rules; every difficulty has the same notes.
import { gaps, lowerBound, ramp, runs } from "./core.js";
import { rhythmLoad } from "./reading.js";

export const SUNG = 0;
export const SLIDE = 1;
export const TALKY = 2;

const WINDOW = 0.8; // semitones off that still score
const SHARE = 0.575; // of a phrase to fill
const SLICE = 0.25; // s between points inside a held note
const SYLLABLE = 0.1; // s to say one
const STRIKE = 0.08; // s a tambourine or clap hit takes
const BREATH = 8; // s: the most air debt nonstop singing builds up to
const RECOVER = 0.5; // s of rest that leaves a third of it

const mod = (x, by) => ((x % by) + by) % by;

// Semitones the voice has to move, at most 6: any octave of a note counts.
// Through the gap of a slide the target passes every pitch on the way.
function distance(interval, sweep) {
  const wide = Math.abs(interval);
  const fold = Math.abs(mod(wide + 6, 12) - 6);
  return fold + sweep * (wide - fold);
}

// What is left to move once standing still already gets credit.
function beyond(semitones) {
  const half = 0.8 * WINDOW;
  return Math.max(0, semitones - half * Math.tanh(semitones / half));
}

// How far each note is from the pitches sung around it: 0 on one steady tone,
// 1 when they're spread all round the octave, 2 opposite them.
function scatter(sung) {
  const n = sung.length;
  const zx = sung.map((note) => Math.cos((2 * Math.PI * note.pitch) / 12));
  const zy = sung.map((note) => Math.sin((2 * Math.PI * note.pitch) / 12));
  const size = sung.map((note) => note.end - note.start);
  const x = zx.map((z, i) => z * size[i] + z);
  const y = zy.map((z, i) => z * size[i] + z);
  const weight = size.map((own) => own + 1);
  for (const step of [1, -1]) {
    let [sumX, sumY, mass] = [0, 0, 0];
    for (let i = step > 0 ? 1 : n - 2; i >= 0 && i < n; i += step) {
      const j = i - step;
      const fade = Math.exp(-Math.abs(sung[i].start - sung[j].start) / 4);
      sumX = (sumX + zx[j] * size[j]) * fade;
      sumY = (sumY + zy[j] * size[j]) * fade;
      mass = (mass + size[j]) * fade;
      x[i] += sumX;
      y[i] += sumY;
      weight[i] += mass;
    }
  }
  return sung.map((_, i) => Math.max(0, 1 - (zx[i] * x[i] + zy[i] * y[i]) / weight[i]));
}

// A grace note counts for little next to longer ones; a run of short notes counts in full.
function prominence(sung) {
  const size = sung.map((note) => note.end - note.start);
  return sung.map((note, i) => {
    let total = Math.min(size[i], 0.2);
    let weight = 1;
    for (const j of [i - 2, i - 1, i + 1, i + 2]) {
      if (!sung[j]) continue;
      const near = ramp(Math.abs(note.start - sung[j].start), 2, 1);
      total += near * Math.min(size[j], 0.2);
      weight += near;
    }
    return Math.tanh(size[i] / Math.max(1e-9, (0.45 * total) / weight));
  });
}

// How much of the tune just sung came up in the last seconds, whatever its
// octave and words: the last three, four and five notes each have a say.
function familiar(sung) {
  const n = sung.length;
  const tone = sung.map((note) => mod(Math.round(note.pitch), 12));
  const joins = sung.map((note, i) => (i ? ramp(note.start - sung[i - 1].start, 4, 2) : 1));
  const memory = new Float64Array(n);
  for (const width of [3, 4, 5]) {
    const last = new Map();
    const linked = new Float64Array(n);
    for (let i = width - 1; i < n; i += 1) {
      const tune = tone.slice(i - width + 1, i + 1).join();
      linked[i] = Math.min(...joins.slice(i - width + 2, i + 1));
      const j = last.get(tune);
      if (j !== undefined) memory[i] += (linked[i] * linked[j] * ramp(sung[i].start - sung[j].start, 18, 8)) / 3;
      last.set(tune, i);
    }
  }
  return memory;
}

// How much slack a phrase leaves: talkies fill it whatever the pitch, so they
// buy some for the notes around them.
function strictness(voice, phrases) {
  if (!phrases.length) return voice.map(() => 1);
  const ends = phrases.map((phrase) => phrase.end);
  const row = voice.map((note) => {
    let at = lowerBound(ends, note.start + 1e-9);
    if (ends[at] === note.start + 1e-9) at += 1;
    return Math.min(at, ends.length - 1);
  });
  const total = ends.map(() => 0);
  const talked = ends.map(() => 0);
  voice.forEach((note, i) => {
    total[row[i]] += note.beats;
    if (note.pitch == null) talked[row[i]] += note.beats;
  });
  return row.map((at) => {
    const free = talked[at] / Math.max(total[at], 1e-9);
    const left = Math.max(0, SHARE - free) / Math.max(1 - free, 1e-9);
    return Math.sqrt(Math.max(left / SHARE, 0.35)); // a player still aims for the notes
  });
}

// Finding each note, and moving the voice to it.
function pitchLoads(sung) {
  const times = sung.map((note) => note.start);
  const gap = gaps(times, 10);
  const step = sung.map((note, i) => (i ? note.pitch - sung[i - 1].pitch : 0));
  const away = step.map((by, i) => beyond(distance(by, sung[i].sweep)));
  const { novelty } = rhythmLoad(times, step.map((by, i) => 100 * mod(Math.round(mod(by, 12) * 100) / 100, 12) + sung[i].kind), null);
  const size = prominence(sung);
  const recall = familiar(sung);
  const near = gap.map((x) => ramp(x, 5, 1)); // after a rest the last pitch is gone
  const cold = beyond(3);
  const counts = size.map((own, i) => Math.min(own, 1 - near[i] * (1 - (i ? size[i - 1] : 1))));
  const find = sung.map((note, i) => {
    const aim = near[i] * away[i] + (1 - near[i]) * cold;
    const hurry = Math.sqrt(0.36 + 0.2 / (Math.min(gap[i], 10) + 0.03));
    return note.strict * (0.06 + 0.14 * aim ** 0.8) * hurry * (1.2 - 0.5 * recall[i]) * counts[i];
  });
  const move = runs(times, sung.map((note, i) => (
    (away[i] / (9.85 + 5.9 * away[i])) * ramp(gap[i], 5, 3) * note.strict * (sung.length > 1 ? 0.8 + 0.2 * novelty[i] : 1) * counts[i])));
  return { times, find, move, away, near };
}

// Keeping the pitch and the air, every SLICE of every note.
function holding(voice, from) {
  const points = [];
  const steady = [];
  const air = [];
  let debt = 0;
  let held = 0;
  let last = from;
  for (const note of voice) {
    const rest = Math.max(0, note.start - last);
    debt *= Math.exp((-rest * rest) / (rest + 0.2) / RECOVER); // a gap between syllables is no breath
    points.push(note.start); // the rest before a note isn't singing
    steady.push(0);
    air.push(0);
    held *= Math.exp(-rest / 0.1 - note.moved); // the same pitch again goes on being held
    const pitched = note.pitch != null;
    const full = BREATH * (pitched ? 1 : 0.5);
    const count = Math.max(1, Math.ceil((note.end - note.start) / SLICE - 1e-9));
    for (let j = 1; j <= count; j += 1) {
      const end = j < count ? Math.min(note.start + j * SLICE, note.end) : note.end;
      const long = end - points[points.length - 1];
      const before = debt;
      debt = full + (debt - full) * Math.exp(-long / BREATH);
      held += long;
      const tone = pitched ? 0.25 * ramp(held - 0.5 * long, 0.5, 3.5) : 0;
      points.push(end);
      steady.push(pitched ? note.strict * (0.08 + note.scatter) : 0);
      air.push(note.strict ** 2 * Math.hypot((before + debt) / 2 / BREATH, tone));
    }
    last = note.end;
  }
  return { points, steady, air };
}

const rhythmOf = (times, kinds, beats) => (times.length > 1 ? rhythmLoad(times, kinds, beats).load : new Float64Array(times.length));

/**
 * @param {{ start: number, end: number, beat: number, endBeat: number, pitch: number | null, kind: number }[]} notes
 *   one at a time, in order; `pitch` is null on a talky
 * @param {{ start: number, end: number }[]} phrases
 * @param {{ time: number, beat: number }[]} hits tambourine and clap hits
 */
export function vocalsLoads(notes, phrases = [], hits = []) {
  const voice = notes.map((note) => ({ ...note, beats: note.endBeat - note.beat, sweep: 0, moved: 9, scatter: 0, near: 0 }));
  // A slide's target keeps moving through the gap before it, so the voice doesn't stop there.
  for (let i = 1; i < voice.length; i += 1) {
    if (voice[i].kind !== SLIDE) continue;
    const before = voice[i - 1];
    voice[i].sweep = ramp(voice[i].start - before.end, 0.02, 0.1);
    before.end = voice[i].start;
    before.beats = voice[i].beat - before.beat;
  }
  const strict = strictness(voice, phrases);
  voice.forEach((note, i) => { note.strict = strict[i]; });

  const sung = voice.filter((note) => note.pitch != null);
  const pitch = pitchLoads(sung);
  const around = scatter(sung);
  sung.forEach((note, i) => {
    note.moved = pitch.away[i];
    note.scatter = 0.08 * around[i];
    note.near = pitch.near[i];
  });
  const starts = voice.map((note) => note.start);
  const hitTimes = hits.map((hit) => hit.time);
  const { points, steady, air } = holding(voice, Math.min(starts[0] ?? Infinity, hitTimes[0] ?? Infinity));

  // Syllables: one on an unchanged pitch asks less, as nothing checks when it starts.
  const said = voice.filter((note) => note.kind !== SLIDE);
  const words = runs(said.map((note) => note.start), said.map((note) => {
    const change = note.pitch == null ? 0 : -Math.expm1(-note.moved / 0.7) * note.near + 1 - note.near;
    return SYLLABLE * (note.kind === TALKY ? 0.35 : 0.6 + 0.4 * change) * note.strict;
  }));
  const wordAt = new Map(said.map((note, i) => [note, words[i]]));
  const rhythm = rhythmOf(starts, voice.map((note) => note.kind), voice.map((note) => note.beat));
  const pace = voice.map((note, i) => Math.hypot(wordAt.get(note) || 0, (note.pitch == null ? 0.15 : 0.35) * note.strict * rhythm[i]));
  const hitRhythm = rhythmOf(hitTimes, hits.map(() => 0), hits.map((hit) => hit.beat));
  const strikes = runs(hitTimes, hits.map(() => STRIKE)).map((x, i) => Math.hypot(x, hitRhythm[i]));

  return {
    times: [...new Set([...starts, ...hitTimes, ...points])].sort((a, b) => a - b),
    skills: [
      { id: "pitch", gain: 1, loads: [[pitch.times, pitch.find], [points, steady]] },
      { id: "agility", gain: 1, loads: [[pitch.times, pitch.move]] },
      { id: "pace", gain: 0.95, loads: [[starts, pace], [hitTimes, strikes]] },
      { id: "breath", gain: 0.8, loads: [[points, air]] },
    ],
    scale: (x) => 7.5 * x ** 1.18,
  };
}
