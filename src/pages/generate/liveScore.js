// The live score of a beat-diffusion run: the whole song as rows of bars that
// fill in while the model works. It starts with the run (startScore): the
// separation and the beat finder both work through the song in order, so
// their `stage` progress is a position in the song. Then the engine's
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
// in 48ths, flags (1 HOPO, 2 tap)]. Times are performance.now() so the board
// can animate what just changed.

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const easeOut = (x) => 1 - (1 - x) ** 3;

// A stage's progress through the song, eased from where it was shown to the
// new value over about as long as the last step took, so it never runs ahead.
function progressTo(prev, value, at) {
  const v = Math.max(0, Math.min(1, Number(value) || 0));
  if (!prev) return { from: 0, value: v, at, dur: 300 };
  const from = progressAt(prev, at);
  return { from, value: Math.max(v, from), at, dur: Math.max(120, Math.min(2500, at - prev.at)) };
}

const finished = (at) => ({ from: 1, value: 1, at, dur: 0 });

export function progressAt(progress, t) {
  if (!progress) return 0;
  const k = progress.dur > 0 ? Math.max(0, Math.min(1, (t - progress.at) / progress.dur)) : 1;
  return progress.from + (progress.value - progress.from) * easeOut(k);
}

// A run whose model draws the live score, before the beat grid exists.
export function startScore(at = now()) {
  return { nBeats: 0, phase: "prep", phaseAt: at, prep: "read", duration: 0, split: null, beat: null, updatedAt: at };
}

function stageScore(score, event, at) {
  if (score.phase !== "prep") return score;
  const next = { ...score, updatedAt: at };
  const seconds = Number(event.audioSeconds);
  if (seconds > 0) next.duration = seconds;
  const progress = typeof event.progress === "number" && Number.isFinite(event.progress) ? event.progress : null;
  const ended = event.status === "completed" || event.status === "skipped";
  const instant = ended && (event.cache === "hit" || event.status === "skipped");
  if (event.stage === "demucs") {
    next.prep = "split";
    if (progress != null) next.split = progressTo(score.split, progress, at);
    else if (ended) next.split = instant ? finished(at) : progressTo(score.split, 1, at);
    if (ended) next.splitDone = true;
  } else if (event.stage === "timing" || event.stage === "smoothing") {
    next.prep = "beat";
    if (!score.splitDone) {
      next.split = score.split ? progressTo(score.split, 1, at) : finished(at);
      next.splitDone = true;
    }
    if (progress != null) next.beat = progressTo(score.beat, progress, at);
    else if (ended) next.beat = instant ? finished(at) : progressTo(score.beat, 1, at);
  } else if (event.stage === "transcription") {
    next.prep = "model";
    next.split = score.split || finished(at);
    next.beat = score.beat ? progressTo(score.beat, 1, at) : finished(at);
  }
  return next;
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
    ghostAt: at,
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
  if (event.type === "stage") return score ? stageScore(score, event, at) : score;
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
    for (const [beat, beatNotes] of event.set || []) {
      if (beat < 0 || beat >= score.nBeats) continue;
      notes[beat] = beatNotes || [];
      setAt[beat] = at;
      prev[beat] = null;
    }
    const ghosts = new Array(score.nBeats).fill(null);
    for (const [beat, beatNotes, confidence] of event.ghosts || []) {
      if (beat >= 0 && beat < score.nBeats) ghosts[beat] = [beatNotes || [], Number(confidence) || 0];
    }
    const phase = event.round ? "redraw" : "draft";
    Object.assign(next, {
      notes,
      setAt,
      prev,
      ghosts,
      ghostAt: at,
      round: Number(event.round) || 0,
      step: Number(event.step) || 0,
      total: Number(event.total) || 0,
      setCount: notes.reduce((count, beat) => count + (beat ? 1 : 0), 0),
    });
    if (score.phase !== phase) {
      next.phase = phase;
      next.phaseAt = at;
    }
    return next;
  }
  if (event.kind === "check") {
    return { ...next, phase: "check", phaseAt: at, round: Number(event.round) || 0, redraw: null, ghosts: new Array(score.nBeats).fill(null) };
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
      setCount: notes.reduce((count, beat) => count + (beat ? 1 : 0), 0),
    };
  }
  if (event.kind === "done") {
    return { ...next, phase: "done", phaseAt: at, redraw: null, ghosts: new Array(score.nBeats).fill(null), prev: new Array(score.nBeats).fill(null) };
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

// One line for the status row under the board.
export function scoreStatus(score) {
  if (!score) return "";
  if (score.phase === "prep") {
    const pct = (progress) => `${Math.round((progress?.value || 0) * 100)}%`;
    if (score.prep === "split") {
      if (!score.split) return "Separating stems";
      return score.split.value >= 1 && !score.splitDone ? "Preparing the stems" : `Separating stems · ${pct(score.split)}`;
    }
    if (score.prep === "beat") return score.beat ? `Finding the beat · ${pct(score.beat)}` : "Finding the beat";
    if (score.prep === "model") return "Getting the model ready";
    return "Reading the audio";
  }
  const nBars = score.bars.length;
  switch (score.phase) {
    case "loading":
      return "Getting the model ready";
    case "layout":
      return `Planning the song · bar ${Math.min(nBars, barOfBeat(score, Math.max(0, score.written - 1)) + 1)} of ${nBars}`;
    case "draft":
      return `Writing notes · pass ${score.step} of ${score.total} · ${score.setCount} of ${score.nBeats} beats`;
    case "check":
      return "Checking every bar";
    case "redraw": {
      const picked = score.redraw?.picked.length || 0;
      const repeats = score.redraw?.repeats.length || 0;
      const what = `Rewriting the ${picked} weakest ${picked === 1 ? "bar" : "bars"}${repeats ? ` and ${repeats} ${repeats === 1 ? "repeat" : "repeats"}` : ""}`;
      return score.step ? `${what} · pass ${score.step} of ${score.total}` : what;
    }
    case "done":
      return "Finishing the chart";
    default:
      return "";
  }
}
