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
//   window  a long song's sliding window: which window of the run (index of
//           total), the song beats it charts [from, to), and a finished flag
//           after the last one, so the board can show the stretch being worked
//           on (score.window; the first step after it marks it started)
//   done    the decode finished
// Notes are [position in 48ths of the beat, fret bitmap (0 = open), sustain
// in 48ths, flags (1 HOPO, 2 tap)]; a drum run's are pad hits [position, pads
// (red, yellow, blue, green, kick), 0, flags (cymbals, 2x kick)]; a vocals
// run's are [position, pitch (MIDI, 0 for talky), length in 48ths, kind (0
// sung, 1 slide, 2 talky, 3 onset), phrase start]. Times are performance.now()
// so the board can animate what just changed.
//
// The vocal language model (engine/lib/onnx/vocalLm.mjs, lmEvents) sends the
// same plan, then its own events, and its steps carry each note's syllable:
//   lm-phase    load, hear (the vocal and its beats), language (a guess),
//               align (re-placing the syllables)
//   lm-plan     the song's segments ([first beat, end beat]), whether lyrics
//               were given, and the language; sent again when a segment
//               ends early and the rest are cut anew
//   lm-segment  one segment's stage: listen, lines, retry-lines, notes,
//               retry-notes, align (the aligner hearing it)
//   lm-lines    the segment's words so far, as the model writes them
//   step        one beat written: set [[beat, notes, syllables]]
//   lm-aligned  one segment's beats again (range [from, to)), the syllables
//               where the aligner hears them
// score.lm holds the segments and words; score.words each beat's syllables;
// score.glide the latest segment's syllables, each with its old and new note,
// and the notes the aligner added there, for the board to move.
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
    if (x[0] !== y[0] || x[1] !== y[1] || x[2] !== y[2] || x[3] !== y[3] || x[4] !== y[4]) return false;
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
    // "drums": notes are pad hits (drumBoardNotes in engine/lib/onnx/drumTokens.mjs);
    // "vocals": sung notes (vocalBoardNotes in engine/lib/onnx/vocalTokens.mjs)
    instrument: event.instrument === "drums" || event.instrument === "vocals" ? event.instrument : "guitar",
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
    words: new Array(n).fill(null),
    lm: null,
    glide: null,
    redraw: null,
    window: null,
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
  if (event.kind.startsWith("lm-")) return mergeLmEvent(score, next, event, at);
  if (event.kind === "window") {
    // a long song's sliding window: which stretch of the song the model is
    // working on now (song beats [from, to)); finished after the last window.
    // The last window's revision is over, so its bars stop showing and a new
    // window reads as writing notes.
    const fresh = !event.finished && (score.phase === "redraw" || score.phase === "check");
    return {
      ...next,
      redraw: null,
      ...(fresh ? { phase: "draft", phaseAt: at } : {}),
      window: {
        index: Number(event.index) || 0,
        total: Number(event.total) || 0,
        from: Math.max(0, Number(event.from) || 0),
        to: Math.min(score.nBeats, Math.max(0, Number(event.to) || 0)),
        at,
        finished: Boolean(event.finished),
        started: false,
      },
    };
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
    const words = score.words.slice();
    for (const [beat, beatNotes, beatWords] of event.set || []) {
      if (beat < 0 || beat >= score.nBeats) continue;
      notes[beat] = beatNotes || [];
      words[beat] = Array.isArray(beatWords) ? beatWords : null;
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
    if (score.lm) next.lm = { ...score.lm, beat: Math.max(score.lm.beat, ...(event.set || []).map(([beat]) => beat + 1)) };
    Object.assign(next, {
      notes,
      words,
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
    // the first step after a window event: the window's work has started
    if (score.window && !score.window.finished && !score.window.started) next.window = { ...score.window, started: true, stepAt: at };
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
    return { ...next, phase: "done", phaseAt: at, redraw: null, window: null, next: [], ghosts: new Array(score.nBeats).fill(null), prev: new Array(score.nBeats).fill(null) };
  }
  return score;
}

const LM_PHASES = { load: "loading", hear: "hear", language: "language", align: "align" };
const LM_SEGMENT_PHASES = { listen: "listen", lines: "words", "retry-lines": "words", notes: "draft", "retry-notes": "draft", align: "align" };

// Notes on one line of slots, for the glide: [slot (48ths from the song's
// start), pitch, length, kind], with each one's beat, index and syllable.
function flatNotes(perBeat, words) {
  const out = [];
  perBeat.forEach((notes, beat) => {
    (notes || []).forEach((note, i) => out.push({ beat, i, slot: beat * 48 + note[0], pitch: note[1], length: note[2], kind: note[3], word: String(words?.[beat]?.[i] || "") }));
  });
  return out;
}

function mergeLmEvent(score, next, event, at) {
  const lm = score.lm || { segments: [], index: -1, stage: "", stageAt: at, lines: [], lyrics: false, language: "", guessed: false, beat: 0, retries: 0 };
  const setPhase = (phase) => {
    if (score.phase !== phase) {
      next.phase = phase;
      next.phaseAt = at;
    }
  };
  if (event.kind === "lm-phase") {
    if (LM_PHASES[event.phase]) setPhase(LM_PHASES[event.phase]);
    next.lm = { ...lm, stage: event.phase, stageAt: at };
    return next;
  }
  if (event.kind === "lm-plan") {
    const segments = (Array.isArray(event.segments) ? event.segments : [])
      .map(([from, to]) => [Math.max(0, Number(from) || 0), Math.min(score.nBeats, Number(to) || 0)]);
    next.lm = {
      ...lm,
      segments,
      // re-sent as segments restart: the ones written keep their lines
      lines: segments.map((_, i) => lm.lines[i] || ""),
      lyrics: Boolean(event.lyrics),
      language: String(event.language || ""),
      guessed: Boolean(event.guessed),
      guessedAt: event.guessed ? at : lm.guessedAt,
    };
    return next;
  }
  if (event.kind === "lm-segment") {
    const index = Number(event.index) || 0;
    const segment = lm.segments[index];
    const retry = event.phase === "retry-lines" || event.phase === "retry-notes";
    next.lm = { ...lm, index, stage: event.phase, stageAt: at, retries: lm.retries + (retry ? 1 : 0) };
    if (event.phase === "retry-lines") next.lm.lines = lm.lines.map((text, i) => (i === index ? "" : text));
    // Notes again: the segment's beats go back to unwritten, a trace of
    // what they were left behind.
    if (event.phase === "retry-notes" && segment) {
      const notes = score.notes.slice();
      const setAt = score.setAt.slice();
      const prev = score.prev.slice();
      const words = score.words.slice();
      for (let beat = segment[0]; beat < segment[1]; beat += 1) {
        if (notes[beat]?.length) prev[beat] = notes[beat];
        notes[beat] = null;
        setAt[beat] = -1;
        words[beat] = null;
      }
      Object.assign(next, { notes, setAt, prev, words });
      next.lm.beat = segment[0];
      next.setCount = notes.reduce((count, beat) => count + (beat ? 1 : 0), 0);
      next.noteCount = notes.reduce((count, beat) => count + (beat ? beat.length : 0), 0);
    }
    if (event.phase === "notes" && segment) next.lm.beat = segment[0];
    if (LM_SEGMENT_PHASES[event.phase]) setPhase(LM_SEGMENT_PHASES[event.phase]);
    return next;
  }
  if (event.kind === "lm-lines") {
    const index = Number(event.index) || 0;
    const lines = lm.lines.slice();
    lines[index] = String(event.text || "");
    next.lm = { ...lm, lines, linesAt: at };
    return next;
  }
  if (event.kind === "lm-aligned") {
    // One segment's beats (the whole song without a range).
    const [from, to] = Array.isArray(event.range)
      ? [Math.max(0, Number(event.range[0]) || 0), Math.min(score.nBeats, Number(event.range[1]) || 0)]
      : [0, score.nBeats];
    const notes = score.notes.slice();
    const words = score.words.slice();
    const setAt = score.setAt.slice();
    const prev = score.prev.slice();
    for (let beat = from; beat < to; beat += 1) {
      notes[beat] = [];
      words[beat] = null;
      setAt[beat] = at;
      prev[beat] = null;
    }
    for (const [beat, beatNotes, beatWords] of event.set || []) {
      if (beat < from || beat >= to) continue;
      notes[beat] = beatNotes || [];
      words[beat] = Array.isArray(beatWords) ? beatWords : null;
    }
    // The aligner keeps the notes where they are and hands the syllables
    // round (the same ones, in the same order), adding a note where a
    // syllable has none: each syllable glides from its old note to its new
    // one, and the added notes pop in.
    const inRange = (list) => list.map((beatNotes, beat) => (beat >= from && beat < to ? beatNotes : null));
    const before = flatNotes(inRange(score.notes), score.words);
    const after = flatNotes(inRange(notes), words);
    const had = new Set(before.map((note) => `${note.slot}:${note.pitch}`));
    const oldWords = before.filter((note) => note.word);
    const moves = after.filter((note) => note.word).map((note, k) => ({ text: note.word, from: oldWords[k] || null, to: note }));
    const fresh = after.filter((note) => !had.has(`${note.slot}:${note.pitch}`));
    const moved = moves.filter((move) => !move.from || move.from.slot !== move.to.slot).length;
    Object.assign(next, {
      notes,
      words,
      setAt,
      prev,
      glide: after.length ? { moves, fresh, from, to, at } : null,
      setCount: notes.reduce((count, beat) => count + (beat ? 1 : 0), 0),
      noteCount: notes.reduce((count, beat) => count + (beat ? beat.length : 0), 0),
      lm: { ...lm, beat: Math.max(lm.beat, to), moved: (lm.moved || 0) + moved },
    });
    setPhase("align");
    return next;
  }
  return score;
}

// A vocals run's pitch range on the board: the sung and slid pitches of the
// notes set so far (the proposals, which stray, only until a few are set),
// trimmed of the odd stray ones, padded a little, and never narrower than an
// octave. [low, high] in MIDI pitches, or null while nothing is sung yet. The
// bounds are the model's own (36..84).
const VOCAL_LO = 36;
const VOCAL_HI = 84;
const ENOUGH_NOTES = 10;
export function vocalPitchRange(score, { pad = 2, minSpan = 12 } = {}) {
  const histogram = (lists) => {
    const counts = new Array(VOCAL_HI - VOCAL_LO + 1).fill(0);
    let total = 0;
    for (const notes of lists) {
      for (const note of notes || []) {
        if (note[3] > 1) continue;
        counts[Math.max(VOCAL_LO, Math.min(VOCAL_HI, note[1])) - VOCAL_LO] += 1;
        total += 1;
      }
    }
    return { counts, total };
  };
  let { counts, total } = histogram(score?.notes || []);
  if (total < ENOUGH_NOTES) ({ counts, total } = histogram([...(score?.notes || []), ...(score?.ghosts || []).map((ghost) => ghost?.[0])]));
  if (!total) return null;
  // with enough notes, the lowest and highest few are strays
  const trim = total >= 40 ? Math.floor(total * 0.03) : 0;
  let seen = 0;
  let lo = 0;
  for (; lo < counts.length; lo += 1) {
    seen += counts[lo];
    if (seen > trim) break;
  }
  seen = 0;
  let hi = counts.length - 1;
  for (; hi > 0; hi -= 1) {
    seen += counts[hi];
    if (seen > trim) break;
  }
  let low = VOCAL_LO + lo - pad;
  let high = VOCAL_LO + hi + pad;
  if (high - low < minSpan) {
    const mid = (low + high) / 2;
    low = mid - minSpan / 2;
    high = mid + minSpan / 2;
  }
  return [Math.max(VOCAL_LO, low), Math.min(VOCAL_HI, high)];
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
  if (score.lm) return lmStatus(score, counts);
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

const LANGUAGE_NAMES = { en: "English", es: "Español", pt: "Português", ja: "日本語" };

// The status row for the vocal language model's run.
function lmStatus(score, counts) {
  const { lm } = score;
  const part = { part: lm.index + 1, parts: lm.segments.length };
  const stage = lm.stage;
  switch (score.phase) {
    case "loading":
      return [msg("Getting the model ready"), {}];
    case "hear":
      return [msg("Listening to the vocal"), {}];
    case "language":
      return [msg("Listening for the language"), {}];
    case "listen":
      return [msg("Listening · part {part} of {parts}"), part];
    case "words": {
      // the language as the language picker names it (its own name)
      const vars = { ...part, language: LANGUAGE_NAMES[lm.language] || "" };
      if (stage === "retry-lines") return [msg("Writing the words again · part {part} of {parts}"), part];
      if (!vars.language) return lm.lyrics ? [msg("Reading the lyrics · part {part} of {parts}"), part] : [msg("Writing the words · part {part} of {parts}"), part];
      return lm.lyrics ? [msg("Reading the lyrics · {language} · part {part} of {parts}"), vars] : [msg("Writing the words · {language} · part {part} of {parts}"), vars];
    }
    case "draft":
      if (stage === "retry-notes") return [msg("Writing the notes again · part {part} of {parts}"), part];
      return [msg("Writing notes · {done} of {total} beats · {notes} notes"), counts];
    case "align":
      return lm.moved == null
        ? [msg("Placing each syllable where it's sung"), {}]
        : [msg("Placing each syllable where it's sung · {count} moved"), { count: lm.moved }];
    case "done":
      return [msg("Finishing the chart"), {}];
    default:
      return null;
  }
}

