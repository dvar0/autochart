// A diffusion run's notes on the live board (LiveScore.jsx), from the engine's
// `beat_diffusion` events (engine/lib/onnx/pipeline.mjs, diffusionEvents):
//   plan    the beat grid (beat times, bar starts) and the section types
//   layout  the structure lane as it is written: per beat [section label,
//           section start, solo, star power], plus the star power phrases
//   step    one draft or redraw pass: the beats it committed, and every
//           still-hidden beat's proposal with its confidence
//   check   a revision scoring every beat
//   redraw  the bars a revision hands back to the model (the weakest, plus
//           their exact repeats)
//   done    the decode finished
// Notes are [position in 48ths of the beat, fret bitmap (0 = open), sustain
// in 48ths, flags (1 HOPO, 2 tap)]; a drum run's are pad hits [position, pads
// (red, yellow, blue, green, kick), 0, flags (cymbals, 2x kick)]. Times are
// performance.now() so the board
// can animate what just changed.
//
// Between steps the board shows what the next step will likely set: the
// engine commits the surest proposals first, as many as its cosine schedule
// allows (beatDiffusion.mjs fill), never two neighbouring beats in one step.
// `next` is that guess, from the confidences the engine sent (it adds a
// little noise to its own ranking, so it's a guess). `pace` is the recent
// time between steps, so the board can build up to the next one.
import { msg } from "../../i18n/index.js";

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

const sameNotes = (a, b) => {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x[0] !== y[0] || x[1] !== y[1] || x[2] !== y[2] || x[3] !== y[3]) return false;
  }
  return true;
};

// How many beats the step after `step` (1-based) commits, out of `hidden` still
// hidden, for a round that started with `total` hidden over `steps` steps.
export function nextCommitCount(total, steps, step, hidden) {
  if (hidden <= 0) return 0;
  if (step >= steps) return hidden;
  const keep = Math.floor(total * Math.cos((Math.PI / 2) * (step + 1) / steps));
  return Math.max(1, hidden - keep);
}

// The surest `count` hidden beats, no two neighbours: what the next step will likely set.
function likelyNext(ghosts, count) {
  const order = [];
  ghosts.forEach((ghost, beat) => { if (ghost) order.push(beat); });
  order.sort((a, b) => ghosts[b][1] - ghosts[a][1] || a - b);
  const taken = new Set();
  const out = [];
  for (const beat of order) {
    if (out.length >= count) break;
    if (taken.has(beat - 1) || taken.has(beat + 1)) continue;
    taken.add(beat);
    out.push(beat);
  }
  return out;
}

function barSpans(barStarts, nBeats) {
  const set = new Set([0]);
  for (const s of barStarts || []) if (s >= 0 && s < nBeats) set.add(s);
  const starts = [...set].sort((a, b) => a - b);
  return starts.map((s, i) => [s, i + 1 < starts.length ? starts[i + 1] : nBeats]);
}

function planScore(event, at) {
  const n = Math.max(0, Number(event.nBeats) || 0);
  return {
    nBeats: n,
    beatTimes: Array.isArray(event.beatTimes) ? event.beatTimes.map(Number) : [],
    bars: barSpans(event.bars, n),
    sectionTypes: Array.isArray(event.sectionTypes) ? event.sectionTypes : [],
    // "drums": notes are pad hits (drumBoardNotes in engine/lib/onnx/drumTokens.mjs)
    instrument: event.instrument === "drums" ? "drums" : "guitar",
    phase: "loading",
    phaseAt: at,
    written: 0,
    writtenAt: at,
    layoutRate: 0,
    marks: [],
    stars: [],
    notes: new Array(n).fill(null),
    setAt: new Array(n).fill(-1),
    ghosts: new Array(n).fill(null),
    // when each beat's proposal last changed, and how sure the model was of
    // the proposal a beat was set from
    ghostChangedAt: new Array(n).fill(-1),
    sureness: new Array(n).fill(0),
    // per redrawn beat: true when the rewrite differs from what it replaced
    rewritten: new Array(n).fill(null),
    next: [],
    stepAt: at,
    pace: 0,
    roundTotal: 0,
    roundSteps: 0,
    prev: new Array(n).fill(null),
    redraw: null,
    round: 0,
    step: 0,
    total: 0,
    setCount: 0,
    updatedAt: at,
  };
}

export function mergeScoreEvent(score, event, at = now()) {
  if (!event) return score;
  if (event.kind === "plan") return planScore(event, at);
  if (!score) return score;
  const next = { ...score, updatedAt: at };
  if (event.kind === "layout") {
    const from = Number(event.from) || 0;
    const marks = score.marks.slice(0, from).concat(Array.isArray(event.marks) ? event.marks : []);
    const written = Math.min(score.nBeats, marks.length);
    const dt = at - score.writtenAt;
    next.marks = marks;
    next.stars = Array.isArray(event.stars) ? event.stars : score.stars;
    next.layoutRate = written > score.written && dt > 0 && score.written > 0 ? (written - score.written) / dt : score.layoutRate;
    next.written = written;
    next.writtenAt = at;
    if (score.phase !== "layout") {
      next.phase = "layout";
      next.phaseAt = at;
    }
    return next;
  }
  if (event.kind === "step") {
    const notes = score.notes.slice();
    const setAt = score.setAt.slice();
    const prev = score.prev.slice();
    const sureness = score.sureness.slice();
    const rewritten = score.rewritten.slice();
    const round = Number(event.round) || 0;
    const step = Number(event.step) || 0;
    const sameRound = round === score.round && step > score.step && score.step > 0;
    for (const [beat, beatNotes] of event.set || []) {
      if (beat < 0 || beat >= score.nBeats) continue;
      notes[beat] = beatNotes || [];
      setAt[beat] = at;
      if (prev[beat]) rewritten[beat] = !sameNotes(prev[beat], notes[beat]);
      prev[beat] = null;
      sureness[beat] = score.ghosts[beat] ? score.ghosts[beat][1] : 0;
    }
    const ghosts = new Array(score.nBeats).fill(null);
    const ghostChangedAt = score.ghostChangedAt.slice();
    let hidden = 0;
    for (const [beat, beatNotes, confidence] of event.ghosts || []) {
      if (beat < 0 || beat >= score.nBeats) continue;
      ghosts[beat] = [beatNotes || [], Number(confidence) || 0];
      hidden += 1;
      // a proposal the model changed since the last step (a first one isn't a change)
      const was = sameRound ? score.ghosts[beat] : null;
      if (was && !sameNotes(was[0], ghosts[beat][0])) ghostChangedAt[beat] = at;
    }
    // A round's size and length come with its first step.
    const roundTotal = sameRound ? score.roundTotal : hidden + (event.set || []).length;
    const roundSteps = sameRound ? score.roundSteps : Math.max(1, Number(event.total) || 1);
    const gap = at - score.stepAt;
    const pace = sameRound && gap > 0 ? (score.pace ? score.pace * 0.6 + gap * 0.4 : gap) : score.pace;
    const phase = round ? "redraw" : "draft";
    Object.assign(next, {
      notes,
      setAt,
      prev,
      ghosts,
      ghostChangedAt,
      sureness,
      rewritten,
      next: likelyNext(ghosts, nextCommitCount(roundTotal, roundSteps, step, hidden)),
      stepAt: at,
      pace,
      roundTotal,
      roundSteps,
      round,
      step,
      total: Number(event.total) || 0,
      setCount: notes.reduce((count, beat) => count + (beat ? 1 : 0), 0),
      noteCount: notes.reduce((count, beat) => count + (beat ? beat.length : 0), 0),
    });
    if (score.phase !== phase) {
      next.phase = phase;
      next.phaseAt = at;
    }
    return next;
  }
  if (event.kind === "check") {
    return { ...next, phase: "check", phaseAt: at, round: Number(event.round) || 0, redraw: null, ghosts: new Array(score.nBeats).fill(null), next: [] };
  }
  if (event.kind === "redraw") {
    const notes = score.notes.slice();
    const setAt = score.setAt.slice();
    const prev = score.prev.slice();
    const picked = Array.isArray(event.picked) ? event.picked : [];
    const repeats = Array.isArray(event.repeats) ? event.repeats : [];
    for (const [start, end] of [...picked, ...repeats]) {
      for (let beat = Math.max(0, start); beat < Math.min(score.nBeats, end); beat += 1) {
        prev[beat] = notes[beat];
        notes[beat] = null;
        setAt[beat] = -1;
      }
    }
    return {
      ...next,
      notes,
      setAt,
      prev,
      phase: "redraw",
      phaseAt: at,
      round: Number(event.round) || 0,
      step: 0,
      total: 0,
      redraw: { round: Number(event.round) || 0, picked, repeats, at },
      next: [],
      setCount: notes.reduce((count, beat) => count + (beat ? 1 : 0), 0),
      noteCount: notes.reduce((count, beat) => count + (beat ? beat.length : 0), 0),
    };
  }
  if (event.kind === "done") {
    return { ...next, phase: "done", phaseAt: at, redraw: null, next: [], ghosts: new Array(score.nBeats).fill(null), prev: new Array(score.nBeats).fill(null) };
  }
  return score;
}

// The bar a beat is in (index into score.bars).
export function barOfBeat(score, beat) {
  const bars = score?.bars || [];
  let lo = 0;
  let hi = bars.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (bars[mid][0] <= beat) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// The status row under the board: [English text (the key), vars]; the caller
// translates it (t(text, vars)). A run shows the beats set and the notes so far.
export function scoreStatus(score) {
  if (!score) return null;
  const nBars = score.bars.length;
  const counts = { done: score.setCount || 0, total: score.nBeats, notes: score.noteCount || 0 };
  switch (score.phase) {
    case "loading":
      return [msg("Getting the model ready"), {}];
    case "layout":
      return [msg("Planning the song · bar {bar} of {bars}"), { bar: Math.min(nBars, barOfBeat(score, Math.max(0, score.written - 1)) + 1), bars: nBars }];
    case "draft":
      return [msg("Writing notes · {done} of {total} beats · {notes} notes"), counts];
    case "check":
      return [msg("Checking every bar"), {}];
    case "redraw": {
      const count = (score.redraw?.picked.length || 0) + (score.redraw?.repeats.length || 0);
      return [count === 1 ? msg("Rewriting 1 bar · {notes} notes") : msg("Rewriting {count} bars · {notes} notes"), { count, notes: counts.notes }];
    }
    case "done":
      return [msg("Finishing the chart"), {}];
    default:
      return null;
  }
}
