// Matching an LRC's words to the actual singing, for a take from timed
// lyrics: the syllable aligner the vocals models ship (a CTC character
// aligner) hears the song's vocal, and the lyrics' lines force-aligned to it
// give each syllable its real time. Lines are grouped into sections (a line
// an empty stamp follows, or a gap over 8 s, starts one), and each section's
// clip is aligned in one pass: STAR, line 1's letters, STAR, line 2's
// letters, ... where STAR is a catch-all class that soaks up the singing the
// lines don't cover. A syllable's time is its first letter's first frame.
// Free of Node APIs: shared with the browser engine.

import { letters } from "./vocalAlign.mjs";
import { tensor, runSession } from "./runtime.mjs";
import { LM_SAMPLE_RATE } from "./vocalLmAudio.mjs";

// The catch-all token's log-probability floor per frame (vocalAlign.mjs).
const STAR_PENALTY = 2.0;
// A line the aligner hasn't heard for this long starts a new section.
const SECTION_GAP_S = 8;
// Each section's clip reaches this far past its first and last lines.
const CLIP_BEFORE_S = 2.5;
const CLIP_AFTER_S = 1.5;
// Clips longer than this split at the largest gap between their lines.
const MAX_CLIP_S = 90;
// Times within a line stay this far apart, in order.
const SYL_MIN_GAP_S = 0.03;
// A syllable with no letters sits this far after the one before.
const LETTERLESS_STEP_S = 0.05;
// A line ends where the vocal has gone quiet: this much under the loudness
// peak just after its last syllable starts, held this long.
const END_PEAK_WINDOW_S = 0.25;
const END_QUIET_DB = 18;
const END_QUIET_MS = 120;
const END_MAX_S = 2.5;
// Never into the next line's first syllable, less this gap.
const END_GAP_S = 0.12;
// The silence guard: a syllable landing more than this far under the loudest
// frame around it moves to the first loud-enough frame (the aligner puts a
// line's first word early when the singer starts late).
const GUARD_DB = 25;
const GUARD_WINDOW_S = 2;

// The aligner's characters (blank 0), with the catch-all class after them.
const ALIGN_CHARS = "-aienoutsrmkldghybpwcvjzf'qx";
const CHAR_ID = new Map(Array.from(ALIGN_CHARS, (c, i) => [c, i]));
const STAR_ID = ALIGN_CHARS.length;

// CTC Viterbi over targets (class ids, blanks between and inside repeats):
// each target's FIRST frame, or null when the frames are too few.
export function align(logp, frames, classes, targets) {
  const L = targets.length;
  const S = 2 * L + 1;
  const cls = (i) => (i % 2 === 0 ? 0 : targets[(i - 1) >> 1]);
  let prev = new Float64Array(S).fill(-Infinity);
  let next = new Float64Array(S);
  const back = new Uint8Array(frames * S);
  prev[0] = logp[0];
  prev[1] = logp[cls(1)];
  for (let t = 1; t < frames; t += 1) {
    next.fill(-Infinity);
    for (let i = 0; i < S; i += 1) {
      let best = prev[i];
      let b = 0;
      if (i >= 1 && prev[i - 1] > best) { best = prev[i - 1]; b = 1; }
      if (i >= 2 && i % 2 === 1 && cls(i) !== cls(i - 2) && prev[i - 2] > best) { best = prev[i - 2]; b = 2; }
      if (best === -Infinity) continue;
      next[i] = best + logp[t * classes + cls(i)];
      back[t * S + i] = b;
    }
    [prev, next] = [next, prev];
  }
  let state = prev[S - 1] > prev[S - 2] ? S - 1 : S - 2;
  if (prev[state] === -Infinity) return null;
  const first = new Array(L).fill(-1);
  for (let t = frames - 1; t >= 0; t -= 1) {
    if (state % 2 === 1) first[(state - 1) >> 1] = t;
    state -= back[t * S + state];
  }
  return first;
}

// The log-probabilities of one clip: [frames x (classes + 1)], the extra
// class the catch-all: max(blank, -STAR_PENALTY) each frame.
async function clipLogp(session, y16, a, b) {
  const a0 = Math.max(0, Math.trunc(a * LM_SAMPLE_RATE));
  const b0 = Math.max(a0 + 1, Math.trunc(Math.min(y16.length, b * LM_SAMPLE_RATE)));
  const clip = y16.subarray(a0, b0);
  const out = await runSession(session, { wav: tensor("float32", clip, [1, clip.length]) });
  const logp = await out.logp.getData();
  const [, frames, classes] = out.logp.dims;
  const src = logp;
  const wide = classes + 1;
  const lp = new Float32Array(frames * wide);
  for (let f = 0; f < frames; f += 1) {
    lp.set(src.subarray(f * classes, (f + 1) * classes), f * wide);
    lp[f * wide + classes] = Math.max(src[f * classes], -STAR_PENALTY);
  }
  return {
    lp, frames, wide, frameSeconds: clip.length / LM_SAMPLE_RATE / frames,
    start: a0 / LM_SAMPLE_RATE,
  };
}

// Vocal loudness in 10 ms frames (dB), to find where singing starts and stops.
export function loudness(y16) {
  const hop = LM_SAMPLE_RATE / 100;
  const n = Math.floor(y16.length / hop);
  const env = new Float32Array(n);
  for (let f = 0; f < n; f += 1) {
    let e = 0;
    for (let i = f * hop; i < (f + 1) * hop && i < y16.length; i += 1) e += y16[i] * y16[i];
    env[f] = 10 * Math.log10(e / hop + 1e-10);
  }
  return env;
}

// Where the singing after t stops: the first place the vocal stays
// END_QUIET_DB under the peak of the window right after t, for END_QUIET_MS.
export function quietAfter(env, t, limit) {
  const f0 = Math.max(0, Math.floor(t * 100));
  let peak = -Infinity;
  for (let f = f0; f < Math.min(env.length, f0 + Math.round(END_PEAK_WINDOW_S * 100)); f += 1) {
    peak = Math.max(peak, env[f]);
  }
  let run = 0;
  for (let f = f0 + Math.round(END_QUIET_MS / 10); f < Math.min(env.length, Math.ceil(limit * 100)); f += 1) {
    run = env[f] < peak - END_QUIET_DB ? run + 1 : 0;
    if (run >= Math.round(END_QUIET_MS / 10)) return (f - run + 1) / 100;
  }
  return limit;
}

// The silence guard: a time where the vocal is far quieter than its
// surroundings moves forward to the first loud-enough frame, never past cap.
export function guardTime(env, t, cap) {
  const half = Math.round((GUARD_WINDOW_S / 2) * 100);
  const f0 = Math.max(0, Math.floor(t * 100));
  let peak = -Infinity;
  for (let f = Math.max(0, f0 - half); f < Math.min(env.length, f0 + half); f += 1) peak = Math.max(peak, env[f]);
  const floor = peak - GUARD_DB;
  for (let f = f0; f < Math.min(env.length, Math.ceil(cap * 100)); f += 1) {
    if (env[f] >= floor) return f / 100;
  }
  return t;
}

// The sections the lines fall into: a line an empty stamp follows (its `end`
// is set and past it), or a gap over SECTION_GAP_S to the next line, starts
// one. [{ first, last }] as indexes into lines.
export function sectionsOf(lines) {
  const sections = [];
  let cur = null;
  lines.forEach((line, k) => {
    const prev = lines[k - 1];
    const newSection = !cur
      || (prev.end != null && prev.end <= line.start)
      || line.start - prev.start > SECTION_GAP_S;
    if (newSection) {
      cur = { first: k, last: k };
      sections.push(cur);
    }
    cur.last = k;
  });
  return sections;
}

// A section's clip over the song, as [a, b] seconds.
function clipOf(lines, section, nextStart, duration) {
  const first = lines[section.first];
  const last = lines[section.last];
  const a = Math.max(0, first.start - CLIP_BEFORE_S);
  const end = Math.min(nextStart ?? Infinity, last.end ?? last.start + SECTION_GAP_S) + CLIP_AFTER_S;
  return [a, Math.min(end, duration)];
}

// Split a clip longer than MAX_CLIP_S at the largest gap between its lines,
// until every part fits (or is a single line).
export function splitClip(lines, section, clip) {
  let parts = [{ ...section, clip }];
  for (let guard = 0; guard < 64; guard += 1) {
    const big = parts.findIndex((part) => part.clip[1] - part.clip[0] > MAX_CLIP_S && part.last > part.first);
    if (big < 0) break;
    const part = parts[big];
    let gapAt = part.first;
    let gap = -1;
    for (let k = part.first; k < part.last; k += 1) {
      const d = lines[k + 1].start - lines[k].start;
      if (d > gap) { gap = d; gapAt = k; }
    }
    const at = (lines[gapAt].start + lines[gapAt + 1].start) / 2;
    parts.splice(big, 1,
      { ...part, last: gapAt, clip: [part.clip[0], Math.min(at, part.clip[1])] },
      { ...part, first: gapAt + 1, clip: [Math.max(at, part.clip[0]), part.clip[1]] },
    );
  }
  return parts;
}

/**
 * Match an LRC's lines to the singing. lines: [{ start, end, syllables }]
 * in seconds (end = a following empty stamp's time, else null); returns the
 * same lines with `times` (one per syllable) and `end` (where the line's
 * last syllable stops). y16: the vocal at 16 kHz; session: the aligner
 * graph session (vocalAlign.mjs loadAligner).
 *
 * @param {object} input
 * @param {object} input.session the aligner session
 * @param {Float32Array} input.y16 the vocal, 16 kHz
 * @param {Array} input.lines timed lyric lines
 * @param {Function|null} [input.onProgress] (done, total, { clip, lines }) per clip:
 *   before it with done = its index and no lines, after it with each of its
 *   lines' syllable times as found ({ index, times }, null where none was)
 * @param {Function|null} [input.fallbackSession] a CPU aligner, made when a clip fails on the GPU
 * @param {Function|null} [input.onFallback] called when a clip falls back to that CPU aligner
 * @param {Function|null} [input.log]
 * @returns {Promise<Array>} the lines, each with times and end
 */
export async function matchLyrics({ session, y16, lines, onProgress = null, fallbackSession = null, onFallback = null, log = null }) {
  const duration = y16.length / LM_SAMPLE_RATE;
  const env = loudness(y16);
  const sections = sectionsOf(lines);
  const parts = [];
  sections.forEach((section, i) => {
    const next = sections[i + 1] ? lines[sections[i + 1].first].start : null;
    parts.push(...splitClip(lines, section, clipOf(lines, section, next, duration)));
  });

  // Working times per syllable, filled per clip.
  lines.forEach((line) => {
    line._sylTimes = line.syllables.map(() => NaN);
  });

  let done = 0;
  for (const part of parts) {
    if (onProgress) onProgress(done, parts.length, { clip: part.clip, lines: null });
    const ls = [];
    for (let k = part.first; k <= part.last; k += 1) ls.push(k);
    const [a, b] = part.clip;
    let run = null;
    // Lines stamped past the end of the song have nothing to hear.
    if (a < duration - 0.2) try {
      run = await clipLogp(session, y16, a, Math.max(b, a + 0.2));
    } catch (err) {
      // A GPU short on memory fails a long clip: the rest go on the CPU.
      if (log) log(`align: clip ${a.toFixed(1)}-${b.toFixed(1)} s failed (${String(err?.message || err).split("\n")[0]})`);
      const cpu = fallbackSession ? await fallbackSession().catch(() => null) : null;
      // made once: a clip that fails on the CPU too doesn't make another
      fallbackSession = null;
      if (cpu && cpu !== session) {
        session = cpu;
        if (log) log("align: continuing on the CPU");
        if (onFallback) onFallback();
        run = await clipLogp(session, y16, a, Math.max(b, a + 0.2)).catch(() => null);
      }
    }
    if (run) {
      const { lp, frames, wide, frameSeconds, start } = run;
      const targets = [STAR_ID];
      const owner = [[-1, -1]];
      for (const k of ls) {
        const line = lines[k];
        line.syllables.forEach((syl, s) => {
          for (const c of letters(syl)) { targets.push(CHAR_ID.get(c)); owner.push([k, s]); }
        });
        targets.push(STAR_ID);
        owner.push([-1, -1]);
      }
      if (targets.length <= frames) {
        const first = align(lp, frames, wide, targets);
        if (first) {
          first.forEach((f, j) => {
            const [k, s] = owner[j];
            if (k >= 0 && Number.isNaN(lines[k]._sylTimes[s])) lines[k]._sylTimes[s] = start + f * frameSeconds;
          });
        }
      }
    }
    done += 1;
    if (onProgress) {
      const found = ls.map((k) => ({ index: k, times: lines[k]._sylTimes.map((time) => (Number.isFinite(time) ? time : null)) }));
      onProgress(done, parts.length, { clip: part.clip, lines: found });
    }
  }

  // Misses and letterless syllables sit after the syllable before.
  for (const line of lines) {
    for (let s = 1; s < line._sylTimes.length; s += 1) {
      if (Number.isNaN(line._sylTimes[s])) line._sylTimes[s] = line._sylTimes[s - 1] + LETTERLESS_STEP_S;
    }
    if (Number.isNaN(line._sylTimes[0])) line._sylTimes[0] = Math.max(0, line.start);
    for (let s = 1; s < line._sylTimes.length; s += 1) {
      if (Number.isNaN(line._sylTimes[s])) line._sylTimes[s] = line._sylTimes[s - 1] + LETTERLESS_STEP_S;
    }
  }

  // The silence guard, then strictly increasing times inside each line.
  for (const line of lines) {
    const times = line._sylTimes;
    for (let s = 0; s < times.length; s += 1) {
      const cap = s + 1 < times.length ? times[s + 1] : times[s] + 1;
      times[s] = guardTime(env, times[s], Math.max(cap, times[s]));
    }
    for (let s = 1; s < times.length; s += 1) {
      if (times[s] < times[s - 1] + SYL_MIN_GAP_S) times[s] = times[s - 1] + SYL_MIN_GAP_S;
    }
    line.times = times.slice();
  }

  // Each line ends where the vocal goes quiet after its last syllable.
  lines.forEach((line, k) => {
    if (!line.times.length) {
      line.end = line.start;
      return;
    }
    const start = line.times[line.times.length - 1];
    const next = lines[k + 1]?.times?.[0];
    let limit = start + END_MAX_S;
    if (Number.isFinite(next)) limit = Math.min(limit, next - END_GAP_S);
    line.end = Math.max(start, quietAfter(env, start, Math.max(limit, start)));
    delete line._sylTimes;
  });
  return lines;
}
