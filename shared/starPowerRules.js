// Rule-based Star Power / Overdrive placement for Guitar, Bass, Drums and
// Vocals. Pure ESM, no Node APIs: shared with the browser engine.
//
// Every instrument is placed independently, so generating Drums, Bass or
// Vocals never moves a Guitar part that is already placed. The rules are a
// scoring search over a candidate phrase's start and end: it prefers starts on
// bar lines, lengths near the style's target, notes near its target count, and
// (Guitar and Bass) an end on a sustain a player can whammy.
//
// Styles:
//   "hybrid" (default): 2-bar Guitar, 1.5-bar Bass, 1-bar Drums, 40-beat cadence
//   "community":        a longer phrasing feel (2-bar G/B, 1.5-bar D, 40 beats)
//   "rb":               the console games' feel (1-bar G/B/D, 36 beats, late margin)

/**
 * @typedef {Object} InstrumentSPConfig
 * @property {number} cadenceBeats target start-to-start spacing in beats
 * @property {number} minGapBeats hard minimum end-to-start gap in beats
 * @property {number} firstOffsetBeats target offset from the first note to the first phrase
 * @property {number} endMarginBeats no phrase starts closer than this to the last note
 * @property {number} slackBeats search window +/- around the target start
 * @property {number} targetBars preferred length in bars (1.0 or 2.0)
 * @property {number} minLenBeats minimum phrase length in beats
 * @property {number} maxLenBeats maximum phrase length in beats
 * @property {number} targetNotes preferred note count on the reference difficulty
 * @property {number} minNotes minimum notes in a phrase
 * @property {number} maxNotes maximum notes in a phrase
 * @property {number} maxInternalGapBeats max silence allowed inside a phrase
 * @property {number} barStartBonus reward for starting on a bar line
 * @property {number} sustainWeight reward for ending on a whammyable sustain (0 for drums)
 * @property {number} [preAvoidBeats] buffer before an avoid range (e.g. a drum fill)
 * @property {number} [postAvoidBeats] buffer after an avoid range (an activation crash)
 * @property {number} [penalizeWeight] penalty for overlapping a penalize range (e.g. a roll)
 */

function instrumentConfig(config) {
  const { preAvoidBeats = 0, postAvoidBeats = 0, penalizeWeight = 3 } = config;
  return Object.freeze({ ...config, preAvoidBeats, postAvoidBeats, penalizeWeight });
}

/** Presets per instrument and style: INSTRUMENT_CONFIGS[instrument][style]. */
export const INSTRUMENT_CONFIGS = Object.freeze({
  guitar: Object.freeze({
    hybrid: instrumentConfig({
      cadenceBeats: 40, minGapBeats: 22, firstOffsetBeats: 16, endMarginBeats: 28,
      slackBeats: 8, targetBars: 2, minLenBeats: 3, maxLenBeats: 14,
      targetNotes: 15, minNotes: 5, maxNotes: 36, maxInternalGapBeats: 4,
      barStartBonus: 1.4, sustainWeight: 1,
    }),
    community: instrumentConfig({
      cadenceBeats: 40, minGapBeats: 24, firstOffsetBeats: 16, endMarginBeats: 28,
      slackBeats: 8, targetBars: 2, minLenBeats: 3.5, maxLenBeats: 14,
      targetNotes: 16, minNotes: 5, maxNotes: 40, maxInternalGapBeats: 4,
      barStartBonus: 1.5, sustainWeight: 1,
    }),
    rb: instrumentConfig({
      cadenceBeats: 36, minGapBeats: 18, firstOffsetBeats: 20, endMarginBeats: 42,
      slackBeats: 8, targetBars: 1, minLenBeats: 2, maxLenBeats: 9,
      targetNotes: 8, minNotes: 4, maxNotes: 24, maxInternalGapBeats: 3,
      barStartBonus: 1.4, sustainWeight: 1,
    }),
  }),
  bass: Object.freeze({
    hybrid: instrumentConfig({
      cadenceBeats: 40, minGapBeats: 22, firstOffsetBeats: 18, endMarginBeats: 28,
      slackBeats: 8, targetBars: 1.5, minLenBeats: 3, maxLenBeats: 12,
      targetNotes: 11, minNotes: 4, maxNotes: 32, maxInternalGapBeats: 4,
      barStartBonus: 1.4, sustainWeight: 1,
    }),
    community: instrumentConfig({
      cadenceBeats: 40, minGapBeats: 24, firstOffsetBeats: 18, endMarginBeats: 28,
      slackBeats: 8, targetBars: 1.5, minLenBeats: 3, maxLenBeats: 12,
      targetNotes: 11, minNotes: 4, maxNotes: 32, maxInternalGapBeats: 4,
      barStartBonus: 1.5, sustainWeight: 1,
    }),
    rb: instrumentConfig({
      cadenceBeats: 36, minGapBeats: 18, firstOffsetBeats: 20, endMarginBeats: 42,
      slackBeats: 8, targetBars: 1, minLenBeats: 2, maxLenBeats: 9,
      targetNotes: 8, minNotes: 4, maxNotes: 24, maxInternalGapBeats: 3,
      barStartBonus: 1.4, sustainWeight: 1,
    }),
  }),
  drums: Object.freeze({
    hybrid: instrumentConfig({
      cadenceBeats: 40, minGapBeats: 22, firstOffsetBeats: 18, endMarginBeats: 30,
      slackBeats: 10, targetBars: 1, minLenBeats: 2.5, maxLenBeats: 9,
      targetNotes: 10, minNotes: 4, maxNotes: 28, maxInternalGapBeats: 3,
      barStartBonus: 1.6, sustainWeight: 0,
      preAvoidBeats: 0.5, postAvoidBeats: 1, penalizeWeight: 3,
    }),
    community: instrumentConfig({
      cadenceBeats: 42, minGapBeats: 24, firstOffsetBeats: 18, endMarginBeats: 30,
      slackBeats: 10, targetBars: 1.5, minLenBeats: 3, maxLenBeats: 10,
      targetNotes: 14, minNotes: 5, maxNotes: 32, maxInternalGapBeats: 3,
      barStartBonus: 1.6, sustainWeight: 0,
      preAvoidBeats: 0.5, postAvoidBeats: 1, penalizeWeight: 3,
    }),
    rb: instrumentConfig({
      cadenceBeats: 36, minGapBeats: 18, firstOffsetBeats: 20, endMarginBeats: 42,
      slackBeats: 10, targetBars: 1, minLenBeats: 2, maxLenBeats: 8.5,
      targetNotes: 9, minNotes: 4, maxNotes: 24, maxInternalGapBeats: 2.5,
      barStartBonus: 1.6, sustainWeight: 0,
      preAvoidBeats: 0.5, postAvoidBeats: 1, penalizeWeight: 4,
    }),
  }),
});

/**
 * @typedef {Object} VocalSPConfig
 * @property {number} targetSec preferred start-to-start spacing in seconds
 * @property {number} slackSec search window +/- around targetSec
 * @property {number} minPhraseStep minimum phrase index step (3 means 2 phrases between)
 * @property {number} maxPhraseStep maximum phrase index step before a pick is forced
 * @property {number} firstSkip phrases skipped at the start
 * @property {number} endSkip phrases left after the last phrase
 * @property {number} endMarginBeats also avoid starting closer than this to the last phrase's end
 * @property {number} talkyPenalty penalty for an all-talky phrase
 */

/** Vocal presets per style. */
export const VOCAL_CONFIGS = Object.freeze({
  rb: Object.freeze({ targetSec: 19, slackSec: 7, minPhraseStep: 3, maxPhraseStep: 6, firstSkip: 2, endSkip: 4, endMarginBeats: 24, talkyPenalty: 2 }),
  gh: Object.freeze({ targetSec: 26, slackSec: 9, minPhraseStep: 4, maxPhraseStep: 9, firstSkip: 3, endSkip: 5, endMarginBeats: 32, talkyPenalty: 2 }),
});

// Halves go to the even neighbor, as Python's round() does (the reference
// module every margin here is rounded with).
function pyRound(x) {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

function lowerBound(xs, v) {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(xs, v) {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function numericOrNull(text) {
  return text == null || text === "" ? null : Number(text);
}

/**
 * Bar-start ticks from a .chart's `[SyncTrack]` lines: each `tick = TS num
 * [denomExp]` states the time signature from its tick on, with the denominator
 * a power of two (exponent 2 = 4/4, 3 = 6/8). A song with no signature at tick
 * 0 starts in 4/4, and bars run on up to `maxTick` plus eight beats of slack.
 *
 * @param {string[]} [syncLines] the `[SyncTrack]` body, one `TS` line per change
 * @param {number} [resolution] ticks per quarter note
 * @param {number} [maxTick] the last tick bars are needed for
 * @returns {number[]} sorted bar-start ticks, starting at 0
 */
export function barTicksFromSyncLines(syncLines = [], resolution = 192, maxTick = 0) {
  const res = Math.max(1, Math.round(Number(resolution) || 192));
  const limit = Math.max(0, Math.round(Number(maxTick) || 0)) + res * 8;
  const marks = [];
  for (const line of syncLines || []) {
    const m = String(line).match(/^\s*(\d+)\s*=\s*TS\s+(\d+)(?:\s+(\d+))?/);
    if (!m) continue;
    marks.push({ tick: Number(m[1]), numerator: Math.max(1, Number(m[2])), denomExp: numericOrNull(m[3]) });
  }
  marks.sort((a, b) => a.tick - b.tick);
  const segments = marks.some((mark) => mark.tick === 0) ? marks : [{ tick: 0, numerator: 4, denomExp: null }, ...marks];
  const bars = [];
  segments.forEach((segment, k) => {
    const denominator = segment.denomExp != null ? 2 ** segment.denomExp : 4;
    const barLen = Math.max(1, Math.round(res * segment.numerator * (4 / denominator)));
    const stop = k + 1 < segments.length ? segments[k + 1].tick : limit + 1;
    for (let tick = segment.tick; tick < stop && tick <= limit; tick += barLen) bars.push(tick);
  });
  const unique = [...new Set(bars)].sort((a, b) => a - b);
  return unique.filter((tick) => tick >= 0 && tick <= limit);
}

function barLenTicks(tick, barTicks, resolution) {
  if (barTicks.length < 2) return 4 * resolution;
  const idx = upperBound(barTicks, tick) - 1;
  if (idx >= 0 && idx < barTicks.length - 1) {
    const span = barTicks[idx + 1] - barTicks[idx];
    if (span > 0) return span;
  }
  return 4 * resolution;
}

// [abs distance to the nearest bar line, distance after the previous one].
function nearestBarDist(tick, barTicks) {
  if (!barTicks.length) return [1e9, 1e9];
  const idx = lowerBound(barTicks, tick);
  let best = 1e9;
  if (idx < barTicks.length) best = Math.min(best, Math.abs(barTicks[idx] - tick));
  if (idx > 0) best = Math.min(best, Math.abs(tick - barTicks[idx - 1]));
  let after = idx > 0 ? tick - barTicks[idx - 1] : (barTicks[0] === tick ? 0 : 1e9);
  if (idx < barTicks.length && barTicks[idx] === tick) after = 0;
  return [best, after];
}

function hasNoteIn(sortedTicks, start, end) {
  const idx = lowerBound(sortedTicks, start);
  return idx < sortedTicks.length && sortedTicks[idx] < end;
}

function overlapsAny(start, end, ranges, tol = 0) {
  for (const [rangeStart, rangeEnd] of ranges) {
    if (start < rangeEnd - tol && end > rangeStart + tol) return true;
  }
  return false;
}

function instrumentPreset(instrument, style) {
  const byStyle = INSTRUMENT_CONFIGS[instrument];
  const cfg = byStyle?.[style];
  if (!cfg) throw new Error(`no star power preset for ${instrument}/${style}`);
  return cfg;
}

/**
 * Place Star Power phrases on Guitar, Bass or Drums.
 *
 * @param {Array<[number, number]>} notes sorted [tick, longest sustain] per chord or hit
 * @param {number[]} barTicks sorted bar-start ticks
 * @param {number} resolution ticks per quarter note
 * @param {object} [options]
 * @param {"guitar"|"bass"|"drums"} [options.instrument]
 * @param {"hybrid"|"community"|"rb"} [options.style]
 * @param {Array<Array<number>>|null} [options.lowerDiffTicks] sorted tick arrays of lower
 *   difficulties (e.g. [easy, medium, hard]); every phrase then holds a note in each
 * @param {Array<[number, number]>|null} [options.avoidRanges] ranges to hard-avoid (drum fills)
 * @param {Array<[number, number]>|null} [options.penalizeRanges] ranges to avoid when possible (rolls)
 * @param {InstrumentSPConfig|null} [options.config] a preset of its own
 * @returns {Array<[number, number]>} sorted [start tick, length in ticks] phrases
 */
export function placeInstrumentStarPower(notes, barTicks = [], resolution = 192, {
  instrument = "guitar",
  style = "hybrid",
  lowerDiffTicks = null,
  avoidRanges = null,
  penalizeRanges = null,
  config = null,
} = {}) {
  const cfg = config || instrumentPreset(instrument, style);
  const res = Math.max(1, Math.round(Number(resolution) || 192));
  const n = notes.length;
  if (n < cfg.minNotes) return [];

  const ticks = notes.map((note) => note[0]);
  const susts = notes.map((note) => Math.max(0, note[1] || 0));
  const songSpanBeats = (ticks[n - 1] - ticks[0]) / res;
  if (songSpanBeats < cfg.minLenBeats * 2) return [];

  const songNotesPerBeat = n / Math.max(songSpanBeats, 1);
  const tol = Math.max(1, Math.floor(res / 16));
  const restTicks = res;

  // Compress the intro and outro margins and the cadence on a short song
  const firstOffset = Math.min(cfg.firstOffsetBeats, Math.max(4, songSpanBeats * 0.14));
  const endMargin = Math.min(cfg.endMarginBeats, Math.max(10, songSpanBeats * 0.22));
  let cadence = cfg.cadenceBeats;
  let minGap = cfg.minGapBeats;
  if (songSpanBeats < 110) {
    cadence = Math.max(20, Math.min(cfg.cadenceBeats, songSpanBeats * 0.36));
    minGap = Math.min(cfg.minGapBeats, Math.max(10, cadence * 0.5));
  }

  let stopTick = ticks[n - 1] - pyRound(endMargin * res);
  if (stopTick <= ticks[0] + pyRound(cfg.minLenBeats * res)) stopTick = ticks[n - 1] - pyRound(cfg.minLenBeats * res);

  // An avoid range grows by the preset's buffers (a drum fill and the
  // activation crash after it)
  const preBuf = pyRound(cfg.preAvoidBeats * res);
  const postBuf = pyRound(cfg.postAvoidBeats * res);
  const expandedAvoid = (avoidRanges || []).map(([start, end]) => [start - preBuf, end + postBuf]);
  const penRanges = penalizeRanges || [];
  const barsSorted = [...barTicks].sort((a, b) => a - b);
  const lowerNonempty = (lowerDiffTicks || []).filter((ld) => ld.length > 0);

  // Every note's start tier, so candidate filtering is one pass per window
  const startTier = new Array(n).fill(0);
  let prevBarUsed = -1;
  for (let i = 0; i < n; i += 1) {
    const tick = ticks[i];
    const [distBar, afterBar] = nearestBarDist(tick, barsSorted);
    if (distBar <= tol) {
      startTier[i] = cfg.barStartBonus;
      prevBarUsed = upperBound(barsSorted, tick + tol) - 1;
    } else {
      const rem = tick % res;
      if (Math.min(rem, res - rem) <= tol) {
        startTier[i] = 0.45;
      } else if (afterBar <= res) {
        const barIdx = upperBound(barsSorted, tick) - 1;
        if (barIdx !== prevBarUsed) {
          startTier[i] = 0.2;
          prevBarUsed = barIdx;
        }
      }
    }
  }

  const slackTicks = pyRound(cfg.slackBeats * res);
  const minGapTicks = pyRound(minGap * res);
  const maxIntGapTicks = pyRound(cfg.maxInternalGapBeats * res);

  const phrases = [];
  let target = ticks[0] + pyRound(firstOffset * res);
  let earliestAllowed = ticks[0];

  while (target < stopTick) {
    const winLo = Math.max(earliestAllowed, target - slackTicks);
    const winHi = Math.min(stopTick, target + slackTicks);
    if (winLo >= winHi) {
      target += slackTicks;
      continue;
    }
    const idxLo = lowerBound(ticks, winLo);
    const idxHi = upperBound(ticks, winHi);
    if (idxLo >= idxHi) {
      target += slackTicks;
      continue;
    }

    // Prefer tiered starts (bar line, beat, first note in a bar); with none in
    // the window, every note in it is a candidate
    let candStarts = [];
    for (let a = idxLo; a < idxHi; a += 1) if (startTier[a] > 0) candStarts.push(a);
    if (!candStarts.length) {
      candStarts = [];
      for (let a = idxLo; a < idxHi; a += 1) candStarts.push(a);
    }

    let best = null;
    let bestScore = -Infinity;

    for (const a of candStarts) {
      const sTick = ticks[a];
      if (expandedAvoid.length && overlapsAny(sTick, sTick + 1, expandedAvoid)) continue;

      const barLen = barLenTicks(sTick, barsSorted, res);
      const barBeats = barLen / res;
      const targetLenBeats = cfg.targetBars * barBeats;
      const restBefore = a === 0 || sTick - ticks[a - 1] >= restTicks;

      // The largest silent gap inside the phrase, grown as b moves
      let maxGapSoFar = 0;
      const bLimit = Math.min(a + cfg.maxNotes, n);
      for (let b = a + 1; b < bLimit; b += 1) {
        const prevEnd = ticks[b - 1] + susts[b - 1];
        const intGap = Math.max(0, ticks[b] - prevEnd);
        if (intGap > maxGapSoFar) maxGapSoFar = intGap;
        if (maxGapSoFar > maxIntGapTicks) break;

        const count = b - a + 1;
        if (count < cfg.minNotes) continue;

        const noteSpanBeats = (ticks[b] - sTick) / res;
        if (noteSpanBeats > cfg.maxLenBeats) break;

        // The phrase ends on the last note's sustain, before the next note
        let rawEnd = ticks[b] + Math.max(susts[b], 1);
        if (b + 1 < n && rawEnd >= ticks[b + 1]) rawEnd = Math.max(ticks[b] + 1, ticks[b + 1] - 1);
        const eTick = rawEnd;

        const lenBeats = (eTick - sTick) / res;
        if (lenBeats < cfg.minLenBeats) continue;
        if (lenBeats > cfg.maxLenBeats + 2) break;

        // A hard avoid (a drum fill plus the activation crash)
        if (expandedAvoid.length && overlapsAny(sTick, eTick, expandedAvoid)) break;

        // A phrase must hold a note on every non-empty lower difficulty
        if (lowerNonempty.length && !lowerNonempty.every((ld) => hasNoteIn(ld, sTick, eTick))) continue;

        let score = startTier[a];
        score -= Math.abs(sTick - target) / Math.max(slackTicks, 1);
        score -= (0.85 * Math.abs(lenBeats - targetLenBeats)) / Math.max(targetLenBeats, 2);
        score -= (0.45 * Math.abs(count - cfg.targetNotes)) / Math.max(cfg.targetNotes, 4);

        // Whole-bar phrasing: starts on a bar line and ends before the next
        // bar's downbeat
        if (startTier[a] >= cfg.barStartBonus && barLen > 0) {
          const nBars = Math.max(1, pyRound(lenBeats / Math.max(barBeats, 1)));
          const boxEnd = sTick + nBars * barLen;
          if (ticks[b] < boxEnd - tol && (b + 1 === n || ticks[b + 1] >= boxEnd - tol)) score += 0.35;
        }

        // Note density against the song's average (sparse dead zones lose)
        const localNpb = count / Math.max(lenBeats, 1);
        const densRatio = localNpb / Math.max(songNotesPerBeat, 0.25);
        if (densRatio >= 0.85 && densRatio <= 1.65) score += 0.25;
        else if (densRatio < 0.6) score -= 0.6;

        // An end on a whammyable sustain (Guitar and Bass)
        if (cfg.sustainWeight > 0) {
          const held = susts[b];
          if (held >= Math.floor(0.95 * res)) score += 0.95 * cfg.sustainWeight;
          else if (held >= Math.floor(0.45 * res)) score += 0.45 * cfg.sustainWeight;
        }

        // Framing by rests
        if (b + 1 === n || ticks[b + 1] - ticks[b] >= restTicks) score += 0.45;
        if (restBefore) score += 0.2;

        // A soft avoid (drum rolls)
        if (penRanges.length && overlapsAny(sTick, eTick, penRanges, tol)) score -= cfg.penalizeWeight;

        if (score > bestScore) {
          bestScore = score;
          best = [sTick, eTick];
        }
      }
    }

    if (!best) {
      target += slackTicks;
      continue;
    }
    const [sTick, eTick] = best;
    phrases.push([sTick, eTick - sTick]);
    earliestAllowed = eTick + minGapTicks;
    // The cadence runs start to start, to keep the song's hypermeter
    target = Math.max(sTick + pyRound(cadence * res), earliestAllowed);
  }

  return phrases;
}

function vocalPreset(style) {
  const cfg = VOCAL_CONFIGS[style];
  if (!cfg) throw new Error(`no vocal star power preset for ${style}`);
  return cfg;
}

/**
 * Place Vocal Star Power as whole vocal phrases: each phrase selected whole,
 * skipping filler at the start and the outro, spacing picks by seconds and by
 * phrase count, and preferring phrases with real words over talky ones.
 *
 * @param {Array<[number, number, number, boolean]>} phrases sorted
 *   [start tick, end tick, syllable count, is talky]
 * @param {number} resolution ticks per quarter note
 * @param {object} [options]
 * @param {Array<[number, number]>|null} [options.phraseTimes] [start, end] seconds
 *   per phrase, aligned with `phrases` (preferred: vocal cadence runs in seconds)
 * @param {"rb"|"gh"} [options.style]
 * @param {VocalSPConfig|null} [options.config] a preset of its own
 * @returns {Array<[number, number]>} sorted [start tick, length in ticks] phrases
 */
export function placeVocalStarPower(phrases, resolution = 192, { phraseTimes = null, style = "rb", config = null } = {}) {
  const cfg = config || vocalPreset(style);
  const res = Math.max(1, Math.round(Number(resolution) || 192));

  // Empty (percussion-only) phrase markers are skipped first, so the skip and
  // step counts run over sung or spoken phrases only
  const nonemptyIdx = [];
  phrases.forEach((phrase, i) => {
    if (phrase[2] > 0) nonemptyIdx.push(i);
  });
  const n = nonemptyIdx.length;
  if (n < 4) return [];

  const nePhrases = nonemptyIdx.map((i) => phrases[i]);
  const startsSec = phraseTimes != null && phraseTimes.length === phrases.length
    ? nonemptyIdx.map((i) => phraseTimes[i][0])
    : nePhrases.map((phrase) => 0.5 * (phrase[0] / res));

  // Short vocal tracks get smaller margins and steps
  let firstSkip;
  let endSkip;
  let minStep;
  if (n < 14) {
    firstSkip = Math.min(cfg.firstSkip, 1);
    endSkip = Math.min(cfg.endSkip, Math.max(1, Math.floor(n / 5)));
    minStep = Math.min(cfg.minPhraseStep, Math.max(2, Math.floor(n / 4)));
  } else {
    firstSkip = cfg.firstSkip;
    endSkip = cfg.endSkip;
    minStep = cfg.minPhraseStep;
  }

  const lastEndTick = nePhrases[n - 1][1];
  const stopTick = lastEndTick - pyRound(cfg.endMarginBeats * res);
  let maxIdx = n - 1 - endSkip;
  if (maxIdx < firstSkip) {
    firstSkip = 0;
    maxIdx = n - 1;
  }

  const contentScore = (idx) => {
    const [startTick, endTick, nSyl, isTalky] = nePhrases[idx];
    const durBeats = (endTick - startTick) / res;
    let score = 0;
    if (isTalky) score -= cfg.talkyPenalty;
    if (nSyl < 4) score -= 1.2;
    else if (nSyl < 6) score -= 0.4;
    else if (nSyl <= 18) score += 0.35;
    if (durBeats < 2) score -= 0.8;
    else if (durBeats > 20) score -= 0.4;
    else if (durBeats >= 4 && durBeats <= 12) score += 0.25;
    return score;
  };

  // The first phrase: the best of the next few after the intro
  const chosen = [];
  let firstBest = null;
  let firstBestScore = -Infinity;
  for (let idx = firstSkip; idx < Math.min(firstSkip + 3, maxIdx + 1); idx += 1) {
    if (nePhrases[idx][0] >= stopTick && idx > firstSkip) break;
    const score = contentScore(idx) - 0.35 * (idx - firstSkip);
    if (score > firstBestScore) {
      firstBestScore = score;
      firstBest = idx;
    }
  }
  if (firstBest == null) firstBest = firstSkip;
  chosen.push(firstBest);

  // Then walk forward by seconds and by the minimum phrase step
  let cur = firstBest;
  for (;;) {
    const lo = cur + minStep;
    if (lo > maxIdx) break;
    const targetSec = startsSec[cur] + cfg.targetSec;
    let hi = Math.min(maxIdx, cur + cfg.maxPhraseStep);
    // Fast, short phrases: reach further until the time target is in view
    while (hi < maxIdx && startsSec[hi] < targetSec + cfg.slackSec * 0.5) hi += 1;

    let bestIdx = null;
    let bestScore = -Infinity;
    for (let idx = lo; idx <= hi; idx += 1) {
      if (nePhrases[idx][0] >= stopTick) break;
      const dt = startsSec[idx] - startsSec[cur];
      let timePenalty = Math.abs(dt - cfg.targetSec) / Math.max(cfg.slackSec, 1);
      if (dt < cfg.targetSec * 0.55) timePenalty += 1.5;
      const score = contentScore(idx) - timePenalty;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    }

    if (bestIdx == null) break;
    chosen.push(bestIdx);
    cur = bestIdx;
  }

  // A short song still gets a second phrase when it has enough phrases
  if (chosen.length < 2 && n >= 5) {
    const secondLo = Math.min(n - 2, chosen[0] + 2);
    if (secondLo > chosen[0]) chosen.push(secondLo);
  }

  return chosen.map((i) => [nePhrases[i][0], Math.max(1, nePhrases[i][1] - nePhrases[i][0])]);
}

// A talky note has no pitch (or a negative one) or ends in the games' talky
// or percussion marker.
function isTalkyNote(note) {
  const pitch = note[2];
  const lyric = String(note[3] ?? "");
  return pitch == null || pitch < 0 || lyric.endsWith("#") || lyric.endsWith("^");
}

/**
 * A vocals line's Star Power: the line's phrases as placement candidates,
 * with each phrase's note count, talky share and start/end in seconds (from
 * the beat map, so vocal spacing tracks real time across tempo changes).
 *
 * @param {{ notes: Array<Array<number>>, phrases: Array<[number, number]> }} line
 *   a vocals line: notes [tick, length, pitch, lyric], phrases [tick, length]
 * @param {number} resolution ticks per quarter note
 * @param {{ bpms?: Array<{ tick: number, bpm: number }> }|null} [sync] the beat map
 * @param {object} [options]
 * @param {"rb"|"gh"} [options.style]
 * @param {VocalSPConfig|null} [options.config]
 * @returns {Array<[number, number]>} sorted [start tick, length in ticks] phrases
 */
export function vocalStarPowerForLine(line, resolution = 192, sync = null, { style = "rb", config = null } = {}) {
  const notes = line?.notes || [];
  const phrases = line?.phrases || [];
  if (!notes.length || !phrases.length) return [];
  const res = Math.max(1, Math.round(Number(resolution) || 192));
  const bpms = (sync?.bpms || [])
    .filter((mark) => Number.isFinite(mark.tick) && Number.isFinite(mark.bpm) && mark.bpm > 0)
    .sort((a, b) => a.tick - b.tick);
  const tempoMap = bpms.length ? bpms : [{ tick: 0, bpm: 120 }];

  // Seconds at a tick: each bpm change moves the clock forward from the mark
  // before it, and the tick's own tempo runs from its mark on.
  const secondsAt = (tick) => {
    let seconds = 0;
    let from = 0;
    let bpm = tempoMap[0].bpm;
    for (const mark of tempoMap) {
      if (mark.tick > tick) break;
      seconds += ((mark.tick - from) * 60) / (bpm * res);
      from = mark.tick;
      bpm = mark.bpm;
    }
    return seconds + ((tick - from) * 60) / (bpm * res);
  };

  const spans = [];
  const phraseTimes = [];
  for (const [start, length] of phrases) {
    const end = start + Math.max(length, 1);
    let count = 0;
    let talky = 0;
    for (const note of notes) {
      if (!(note[0] >= start && note[0] < end)) continue;
      count += 1;
      if (isTalkyNote(note)) talky += 1;
    }
    spans.push([start, end, count, count > 0 && talky / count >= 0.8]);
    phraseTimes.push([secondsAt(start), secondsAt(end)]);
  }
  return placeVocalStarPower(spans, res, { phraseTimes, style, config });
}
