// Shared state, projection/resize, visibility, stem crossfade, play-mode
// dispatch, and hit-effect state for both highway renderers (2D and WebGL).

import { LANE_COUNT, LANE_COLORS, createProjection } from "./projection.js";
import { DRUM_COLORS } from "../data/notePalette.js";
import { barSecondsFor, stemBars } from "./stemGraph.js";
import { ON_LINE, drumMarks, drumDynamic, isDrumMarked, pickDrumGem, GHOST_NOTE, ACCENT_NOTE, FILL_RGB } from "./drumPick.js";
import {
  MISS_COLOR,
  MISS_ALPHA,
  GEM_HIDDEN,
  GEM_MISSED,
  judgedDepth,
  padState,
  PLAY_PAST_LINE,
  chordLook,
  padLook,
  playVisible,
  missFade,
} from "./playLook.js";

// A newly picked stem (or style) crossfades over the last one this long.
export const STEM_FADE_MS = 160;
export const OVERSTRUM_LIFE = 0.28;
export const HIT_FLASH_LIFE = 0.12;
// Star power fades out over this many seconds when a phrase ends.
export const STAR_FADE_OUT = 0.3;
// Fivefold star gems repeat every 72 deg.
export const STAR_PERIOD = (Math.PI * 2) / 5;

const PLAY_STAR_ON = [{ start: -1e6, end: 1e9 }];
const NO_PHRASES = [];
const PARTICLE_GRAVITY = 700;
// Notes fade out through this depth, from 0 at the strike line toward 1 at
// the horizon; their sustain tails and lane bands fade with them.
export const NOTE_FADE_FROM = 0.78;
export const NOTE_FADE_TO = 0.98;
// How strongly a roll's or a swell's band shows, in its lanes' colors.
export const ROLL_ALPHA = 0.18;

export const EFFECT_PROFILES = {
  lite: {
    particleCap: 120,
    particleCount: 3,
    particleLife: 0.24,
    particleLifeJitter: 0.12,
    particleSpeed: 70,
    particleSpeedJitter: 110,
    flameCap: 18,
    flameLife: 0.18,
    flameHeight: 3.5,
    flameGlow: 1.35,
  },
  rich: {
    particleCap: 340,
    particleCount: 8,
    particleLife: 0.3,
    particleLifeJitter: 0.16,
    particleSpeed: 90,
    particleSpeedJitter: 160,
    flameCap: 48,
    flameLife: 0.24,
    flameHeight: 4.4,
    flameGlow: 1.65,
  },
};

export function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function lowerBoundNumber(values, target) {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function lowerBoundNoteTime(notes, target) {
  let lo = 0;
  let hi = notes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (notes[mid].time < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// "#rrggbb" -> [r, g, b] in 0..1.
export function rgb01(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

// Blend [r, g, b] (0..1) toward white (amt > 0) or black (amt < 0).
export function shadeRgb(c, amt) {
  const target = amt < 0 ? 0 : 1;
  const t = Math.abs(amt);
  return [c[0] + (target - c[0]) * t, c[1] + (target - c[1]) * t, c[2] + (target - c[2]) * t];
}

export function rgba01(c, a) {
  return [c[0], c[1], c[2], a];
}

// Accepts palette "#rrggbb" strings and "rgb(r,g,b)" strings.
export function colorToRgb255(color) {
  if (color.startsWith("#")) {
    const n = parseInt(color.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const parts = color.match(/\d+/g);
  if (!parts) return [255, 255, 255];
  return [Number(parts[0]) || 0, Number(parts[1]) || 0, Number(parts[2]) || 0];
}

// Blend "#rrggbb" toward white (amt > 0) or black (amt < 0) as a CSS color.
export function shadeCss(hex, amt, a = null) {
  const c = shadeRgb(rgb01(hex), amt);
  const r = Math.round(c[0] * 255);
  const g = Math.round(c[1] * 255);
  const b = Math.round(c[2] * 255);
  return a === null ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${a})`;
}

export function rgbaCss(color, a) {
  const [r, g, b] = colorToRgb255(color);
  return `rgba(${r},${g},${b},${a})`;
}

export class HighwayCore {
  constructor(canvas, { lookAhead = 1.4, zMax = 1.75, hitEffects = true, effectProfile = "lite", fixedSize = null, now = null, random = null, maxAspect = 0, maxDesignWidth = 0 } = {}) {
    this.canvas = canvas;
    // Video export draws lanes into fixed-size canvases (no layout DOM) and
    // overrides the clock and RNG so frames are deterministic.
    this._fixedSize = fixedSize
      ? {
          width: Math.max(1, Math.round(fixedSize.width)),
          height: Math.max(1, Math.round(fixedSize.height)),
          dpr: Math.max(0.05, Number(fixedSize.dpr) || 1),
        }
      : null;
    this._projectionCaps = { maxAspect, maxDesignWidth };
    this.now = typeof now === "function" ? now : () => (typeof performance !== "undefined" ? performance.now() : Date.now());
    this.random = typeof random === "function" ? random : Math.random;
    this.instrument = "guitar";
    this.laneCount = LANE_COUNT;
    this.laneColors = LANE_COLORS;
    this.lookAhead = lookAhead;
    this.zMax = zMax;
    this.effectProfile = EFFECT_PROFILES[effectProfile] || EFFECT_PROFILES.lite;
    this.hitEffects = hitEffects;
    this.reduceMotion = false;
    this.notes = [];
    this.maxSustainSeconds = 0;
    // The Edit tabs' pointer preview: a note drawn faint where a click adds it.
    this._ghost = null;
    this._ghostAlpha = 1;
    // Lanes with a sustain visually ringing this frame.
    this._sustainLanes = new Set();
    this.hitFlash = new Map();
    this._particles = [];
    this._flames = [];
    this._starPhrases = [];
    this._soloPhrases = [];
    this._drumRolls = NO_PHRASES;
    this._drumFills = NO_PHRASES;
    this._beatTimes = null;
    this._beatStrength = null;
    this._drumMarks = null;
    // Stem laid under the notes and the one crossfading out (setStemGraph).
    this._stemLook = null;
    this._stemLeaving = null;
    this._stemFade = STEM_FADE_MS;
    this._stemOffset = 0;
    this._stemAlpha = 1;
    this._stemRows = [];
    // Reusable scratch for the per-frame visible-note pass (no allocations).
    this._visNotes = [];
    this._visDepths = [];
    // Play mode (setPlayMode): notes carry live judgement in `note.play`.
    this.playMode = false;
    this._playHeld = null;
    this._playStar = null;
    this._overAt = -1e9;
    // How hard the last kick lands, 0..1: kicks close together land softer.
    this._kickPower = 1;
    // Kick dip (highway settings): the whole highway dips with a kick. Off,
    // only the drum bar does. The WebGL highway reads both each frame.
    this._kickDip = false;
    this._barDy = 0;
    this._cymbalHit = [];
    this._archK = 0;
    this._flameLifeScale = 1;
    this._dpr = 1;
    this.cssWidth = 0;
    this.cssHeight = 0;
    this.proj = null;
    this._projectionZ = 0;
  }

  dispose() {}
  _prewarm() {}
  _onResize() {}
  _spawnKickBurst() {}
  _beginStemLayer() {}
  _endStemLayer() {}
  _beginStemHits() {}
  _endStemHits() {}
  _endParticles() {}
  _particleColor(hex) { return hex; }
  _hitBurstY(x, strikeY) { return strikeY; }

  setReduceMotion(on) {
    this.reduceMotion = !!on;
    if (this.reduceMotion) this.clearEffects();
  }

  setEffectProfile(profile) {
    this.effectProfile = EFFECT_PROFILES[profile] || EFFECT_PROFILES.lite;
  }

  clearEffects() {
    this.hitFlash.clear();
    this._particles.length = 0;
    this._flames.length = 0;
  }

  setLookAhead(seconds) {
    this.lookAhead = Math.max(0.4, seconds);
    this.resize();
  }

  setPerspective(zMax) {
    this.zMax = Math.max(0.5, zMax);
    this.resize();
  }

  // Whether a kick dips the whole highway. The drum bar dips either way.
  setKickDip(on) {
    this._kickDip = !!on;
  }

  setInstrument(instrument) {
    const next = instrument === "drums" ? "drums" : "guitar";
    if (next === this.instrument) return;
    this.instrument = next;
    this.laneCount = next === "drums" ? DRUM_COLORS.length : LANE_COUNT;
    this.laneColors = next === "drums" ? DRUM_COLORS : LANE_COLORS;
    this.clearEffects();
    this.cssWidth = 0;
    this.resize();
    this._prewarm();
  }

  // Play mode: the notes are judged by a play session, so nothing is struck on
  // its own. `held` is the session's live heldLanes (fret lights follow it).
  setPlayMode(on, held = null) {
    this.playMode = !!on;
    this._playHeld = on ? held : null;
    this._playStar = null;
    this._overAt = -1e9;
    this.clearEffects();
    this._prewarm();
  }

  // Star power on/off in play mode (the highway's wash follows it).
  setPlayStar(on, songTime = 0) {
    if (on) this._playStar = PLAY_STAR_ON;
    else if (this._playStar === PLAY_STAR_ON) this._playStar = [{ start: -1e6, end: songTime }];
  }

  // A wrong strum or pad: the strike line flashes red for a moment.
  flashOverstrum(songTime) {
    this._overAt = songTime;
  }

  // Visual strike feedback for notes crossing the near plane. Drums also
  // flash "kick", which lights the kick line instead of a pad.
  flashLane(lane, songTime, cymbal) {
    if (lane === "kick") {
      // A run of fast kicks lands softer, so it pulses instead of flickering.
      const prev = this.hitFlash.get("kick");
      const gap = prev !== undefined && songTime > prev ? songTime - prev : 1;
      this._kickPower = 0.35 + 0.65 * smoothstep(0.08, 0.3, gap);
    }
    this.hitFlash.set(lane, songTime);
    if (lane === "kick") {
      if (this.instrument === "drums" && this.hitEffects && !this.reduceMotion) this._spawnKickBurst(songTime);
      return;
    }
    if (this.instrument === "drums") {
      this._cymbalHit[lane] = cymbal === undefined ? this._hitsCymbal(lane, songTime) : !!cymbal;
    }
    if (this.hitEffects && !this.reduceMotion) {
      this._spawnHitBurst(lane, songTime);
      this._spawnFlame(lane, songTime);
    }
  }

  // Whether the drum note on `lane` at `time` is a cymbal.
  _hitsCymbal(lane, time) {
    const notes = this.notes;
    for (let i = lowerBoundNoteTime(notes, time - 0.002); i < notes.length && notes[i].time <= time + 0.002; i++) {
      const note = notes[i];
      if (note.frets && note.frets.includes(lane)) return !!(note.cymbals && note.cymbals.includes(lane));
    }
    return false;
  }

  // Edit tabs: the note under a point, and the notes to ring.
  hitTestNotes(x, y, barOnly = null, accept = null) {
    return pickDrumGem(this, x, y, barOnly, accept);
  }

  setMarkedNotes(list) {
    this._drumMarks = drumMarks(list);
  }

  setGhost(note) {
    this._ghost = note || null;
  }

  setNotes(notes) {
    this.notes = notes;
    let max = 0;
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const dur = (n.endTime || n.time) - n.time;
      if (dur > max) max = dur;
    }
    this.maxSustainSeconds = max;
    this._prewarm();
  }

  // `strengths` (optional, same length): 2 marks the first beat of a bar.
  setBeatTimes(times, strengths = null) {
    this._beatTimes = times;
    this._beatStrength = strengths;
  }

  // Star-power phrase ranges in seconds: [{ start, end }], start-sorted.
  setStarPhrases(phrases) {
    this._starPhrases = phrases || [];
  }

  // Solo phrase ranges in seconds: [{ start, end }], start-sorted.
  setSoloPhrases(phrases) {
    this._soloPhrases = (phrases || [])
      .map((phrase) => ({ start: Number(phrase.start), end: Number(phrase.end) }))
      .filter((phrase) => Number.isFinite(phrase.start) && Number.isFinite(phrase.end) && phrase.end > phrase.start)
      .sort((a, b) => a.start - b.start);
  }

  // A drum track's rolls and swells (buildPlayableDrumTrack): [{ start, end,
  // kind, lanes: [from, to] }] in seconds, over the lanes their hits are on.
  setDrumRolls(rolls) {
    this._drumRolls = (rolls || []).map((roll) => ({ ...roll, start: Number(roll.start), end: Number(roll.end) })).sort((a, b) => a.start - b.start);
  }

  // A drum track's fills (markFillNotes names each one's lane): [{ start,
  // end, lane }] in seconds.
  setDrumFills(fills) {
    this._drumFills = (fills || []).map((fill) => ({ ...fill, start: Number(fill.start), end: Number(fill.end) })).sort((a, b) => a.start - b.start);
  }

  resize() {
    let dpr;
    let w;
    let h;
    if (this._fixedSize) {
      dpr = this._fixedSize.dpr;
      w = this._fixedSize.width;
      h = this._fixedSize.height;
    } else {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      const rect = this.canvas.getBoundingClientRect();
      w = Math.max(1, Math.round(rect.width));
      h = Math.max(1, Math.round(rect.height));
    }
    if (w === this.cssWidth && h === this.cssHeight && dpr === this._dpr &&
        this.proj && this.proj.lookAhead === this.lookAhead && this._projectionZ === this.zMax) return;
    this.cssWidth = w;
    this.cssHeight = h;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this._dpr = dpr;
    this.proj = createProjection(w, h, this.lookAhead, this.zMax, this.laneCount, this._projectionCaps);
    this._projectionZ = this.zMax;
    this._onResize(dpr);
  }

  // ------------------------------------------------------------ star power

  _starList() {
    return this.playMode ? this._playStar || NO_PHRASES : this._starPhrases;
  }

  // Star power at the strike line, 0..1: on for the phrase, fading after.
  _starAtStrike(songTime) {
    let amount = 0;
    for (const ph of this._starList()) {
      if (ph.start > songTime) break;
      if (songTime < ph.end) amount = 1;
      else if (songTime < ph.end + STAR_FADE_OUT) {
        amount = Math.max(amount, 1 - (songTime - ph.end) / STAR_FADE_OUT);
      }
    }
    return amount;
  }

  _starPulse(songTime) {
    return this.reduceMotion ? 0.2 : 0.16 + 0.07 * Math.sin(songTime * 9);
  }

  _starAngle(songTime) {
    return this.reduceMotion ? 0 : (((songTime * Math.PI) / 8) % STAR_PERIOD + STAR_PERIOD) % STAR_PERIOD;
  }

  // ------------------------------------------------------------ stems

  // A stem to lay under the notes (stemGraph.js buildStemGraph), or null.
  // Another stem (or style) crossfades in over STEM_FADE_MS; the same look
  // with a new waveform or offset changes in place.
  setStemGraph(graph, offsetSeconds = 0, style = "ribbon", wave = null) {
    const next = graph ? { graph, offset: Number(offsetSeconds) || 0, style, wave: wave || null, at: 0 } : null;
    const current = this._stemLook;
    if (current && next && current.graph === next.graph && current.style === next.style) {
      current.offset = next.offset;
      current.wave = next.wave;
      return;
    }
    if (!current && !next) return;
    const now = this.now();
    const fade = this.reduceMotion ? 0 : STEM_FADE_MS;
    this._stemLeaving = current && fade ? { ...current, from: this._stemFadeIn(current, now), at: now } : null;
    if (next) next.at = now;
    this._stemLook = next;
    this._stemFade = fade;
  }

  // True while a stem crossfade is still running (a paused board redraws until done).
  stemFading(now = this.now()) {
    const look = this._stemLeaving || this._stemLook;
    return !!look && !!this._stemFade && now - look.at < this._stemFade;
  }

  _stemFadeIn(look, now) {
    if (!this._stemFade) return 1;
    return Math.max(0, Math.min(1, (now - look.at) / this._stemFade));
  }

  _drawStemGraph(songTime) {
    const now = this.now();
    const leaving = this._stemLeaving;
    if (leaving) {
      const alpha = leaving.from * (1 - this._stemFadeIn(leaving, now));
      if (alpha > 0) this._drawStemLayer(leaving, alpha, songTime);
      else this._stemLeaving = null;
    }
    if (this._stemLook) this._drawStemLayer(this._stemLook, this._stemFadeIn(this._stemLook, now), songTime);
  }

  _stemRowAt(seconds, songTime) {
    const p = this.proj;
    const d = p.depthForTime(seconds, songTime);
    const { scale, y } = p.project(Math.min(1, d));
    if (scale <= 0) return null;
    return { y, half: p.halfWidthNear * scale, d };
  }

  _stemRow(g, f, songTime) {
    return this._stemRowAt(f * g.frameSeconds - this._stemOffset, songTime);
  }

  _drawStemLayer(look, alpha, songTime) {
    if (alpha <= 0) return;
    const g = look.graph;
    const p = this.proj;
    this._stemOffset = look.offset;
    this._stemAlpha = alpha;
    const fs = g.frameSeconds;
    const first = Math.max(0, Math.floor((songTime - p.lookAhead * 0.2 + look.offset) / fs));
    const last = Math.min(g.nFrames - 1, Math.ceil((songTime + p.lookAhead + look.offset) / fs));
    if (last < first) return;
    this._beginStemLayer(alpha);
    const style = look.style;
    if (style === "bars" || style === "finebars") {
      this._drawStemBars(g, look.wave, songTime, first, last, barSecondsFor(style));
    } else if (style === "pulses") {
      const rows = this._stemRows;
      rows.length = 0;
      for (let f = first; f <= last; f++) {
        const row = this._stemRow(g, f, songTime);
        if (row) rows.push(row.y, row.half * (0.008 + 0.06 * Math.pow(g.level[f], 1.2)));
      }
      this._paintStemShape(g.color, rows, 0.55, 0, 1.5);
      this._drawStemHits(g, songTime, first, last, 0.12, 0.85, 1.2, true);
    } else if (style === "wave" && look.wave) {
      const w = look.wave;
      const i0 = Math.max(0, Math.floor((songTime - p.lookAhead * 0.2 + w.offset) * w.rate));
      const i1 = Math.min(w.peaks.length - 1, Math.ceil((songTime + p.lookAhead + w.offset) * w.rate));
      const rows = this._stemRows;
      rows.length = 0;
      for (let i = i0; i <= i1; i++) {
        const row = this._stemRowAt(i / w.rate - w.offset, songTime);
        if (row) rows.push(row.y, row.half * (0.01 + 0.66 * w.peaks[i]));
      }
      this._paintStemShape(g.color, rows, 0.42, 0.7, 1);
    } else {
      const rows = this._stemRows;
      rows.length = 0;
      for (let f = first; f <= last; f++) {
        const row = this._stemRow(g, f, songTime);
        if (row) rows.push(row.y, row.half * (0.02 + 0.62 * Math.pow(g.level[f], 1.5)));
      }
      this._paintStemShape(g.color, rows, 0.3, 0.85, 1.5);
      this._drawStemHits(g, songTime, first, last, 0.15, 1, 1, false);
    }
    this._endStemLayer();
  }

  _drawStemHits(g, songTime, first, last, min, width, height, core) {
    const p = this.proj;
    const hc = shadeRgb(rgb01(g.color), 0.35);
    const coreC = core ? [Math.min(1, hc[0] + 40 / 255), Math.min(1, hc[1] + 40 / 255), Math.min(1, hc[2] + 40 / 255)] : null;
    this._beginStemHits(hc, coreC);
    for (let f = first; f <= last; f++) {
      const k = g.onset[f];
      if (k < min) continue;
      const row = this._stemRow(g, f, songTime);
      if (!row) continue;
      const near = Math.max(0, Math.min(1, 1 - row.d));
      const w = row.half * (0.3 + 0.55 * k) * width;
      const h = Math.max(2, 7 * (row.half / p.halfWidthNear) * (0.45 + 0.55 * k) * height);
      const a = (0.3 + 0.6 * k) * (0.3 + 0.7 * near) * this._stemAlpha;
      const cw = core ? w * 0.42 : 0;
      const ch = core ? Math.max(1.5, h * 0.42) : 0;
      const ca = core ? (0.45 + 0.55 * k) * (0.35 + 0.65 * near) * this._stemAlpha : 0;
      this._paintStemHit(p.centerX, row.y, w, h, a, hc, core, cw, ch, ca, coreC);
    }
    this._endStemHits();
  }

  _drawStemBars(g, wave, songTime, first, last, barSeconds) {
    const p = this.proj;
    const c = rgb01(g.color);
    if (!wave) {
      const STEP = 2;
      const start = first - (first % STEP);
      for (let f = start; f <= last; f += STEP) {
        const a = this._stemRow(g, f, songTime);
        const z = this._stemRow(g, f + STEP, songTime);
        if (!a || !z) continue;
        let level = 0;
        for (let i = f; i < f + STEP && i < g.nFrames; i++) level = Math.max(level, g.level[i]);
        if (level < 0.04) continue;
        const span = a.y - z.y;
        const h = span * 0.62;
        if (h < 0.4) continue;
        const half = (a.half + z.half) / 2;
        const w = half * (0.04 + 0.6 * Math.pow(level, 1.4));
        const near = Math.max(0, Math.min(1, 1 - a.d));
        const alpha = (0.22 + 0.5 * level) * (0.35 + 0.65 * near) * this._stemAlpha;
        this._paintStemBar(p.centerX - w, z.y + (span - h) / 2, w * 2, h, Math.min(h / 2, w), c, 0, alpha);
      }
      return;
    }
    const bars = stemBars(wave, songTime - p.lookAhead * 0.2, songTime + p.lookAhead, barSeconds);
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      const a = this._stemRowAt(bar.start, songTime);
      const z = this._stemRowAt(bar.end, songTime);
      if (!a || !z) continue;
      const span = a.y - z.y;
      if (span < 0.3) continue;
      const h = span < 3 ? span : span * 0.66;
      const half = (a.half + z.half) / 2;
      const w = half * (0.015 + 0.64 * bar.value);
      const f = Math.round((bar.start + this._stemOffset) / g.frameSeconds);
      const hit = f >= 0 && f < g.nFrames ? Math.max(g.onset[f], g.onset[f - 1] || 0) : 0;
      const near = Math.max(0, Math.min(1, 1 - a.d));
      const lift = Math.min(1, hit * 1.2) * 0.5;
      const alpha = (0.28 + 0.45 * bar.value + 0.2 * hit) * (0.4 + 0.6 * near) * this._stemAlpha;
      this._paintStemBar(p.centerX - w, z.y + (span - h) / 2, w * 2, h, h >= 3 ? Math.min(h / 2, w, 3) : 0, c, lift, alpha);
    }
  }

  // ------------------------------------------------------------ notes

  // One visibility pass per frame, shared by the sustain and head draw passes.
  // Fills the reusable scratch arrays and returns the visible count.
  _collectVisibleNotes(songTime) {
    const p = this.proj;
    const visNotes = this._visNotes;
    const visDepths = this._visDepths;
    const sustainLanes = this._sustainLanes;
    sustainLanes.clear();
    let count = 0;
    // Play mode keeps a little more past the line: a missed gem drops from the line, behind its own time.
    const past = this.playMode ? PLAY_PAST_LINE : 0.15;
    const first = songTime - p.lookAhead * past - this.maxSustainSeconds;
    const last = songTime + p.lookAhead * 1.05;
    const start = lowerBoundNoteTime(this.notes, first);
    const end = lowerBoundNoteTime(this.notes, last);
    for (let i = start; i < end; i++) {
      const note = this.notes[i];
      if (this.playMode && note.play) {
        if (!playVisible(note, songTime, sustainLanes)) continue;
      } else {
        const hit = note.time < songTime - ON_LINE;
        const sustaining = note.sustain > 0 && note.endTime > songTime;
        if (hit && !sustaining) continue;
        if (hit && sustaining && !note.open) {
          const frets = note.frets;
          for (let j = 0; j < frets.length; j++) sustainLanes.add(frets[j]);
        }
      }
      const d = p.depthForTime(note.time, songTime);
      const dTail = note.sustain > 0 ? p.depthForTime(note.endTime, songTime) : d;
      if (d > 1.05) continue;
      if (dTail < -past) continue;
      visNotes[count] = note;
      visDepths[count] = d;
      count++;
    }
    visNotes.length = count;
    visDepths.length = count;
    return count;
  }

  _drawHead(note, d, songTime) {
    const play = this.playMode && note.play;
    if (!play && note.time < songTime - ON_LINE) return;
    const fade = (1 - smoothstep(NOTE_FADE_FROM, NOTE_FADE_TO, d)) * this._ghostAlpha;
    if (fade <= 0) return;
    const p = this.proj;
    if (this.instrument === "drums") {
      // The kick first, so pads hit with it sit on top of its bar.
      if (note.kick) {
        const look = play ? padLook(note, "kick") : 1;
        if (look !== GEM_HIDDEN) {
          const dk = play ? judgedDepth(padState(note, "kick"), d, songTime, p) : d;
          if (isDrumMarked(this._drumMarks, note, "kick")) this._markKickBar(dk, fade);
          this._drawKickBar(dk, note, look === GEM_MISSED ? fade * MISS_ALPHA * missFade(dk) : fade);
        }
      }
      const frets = note.frets;
      for (let i = 0; i < frets.length; i++) {
        const lane = frets[i];
        const look = play ? padLook(note, lane) : 1;
        if (look === GEM_HIDDEN) continue;
        const dl = play ? judgedDepth(padState(note, lane), d, songTime, p) : d;
        const { x, y, scale } = p.place(lane, dl);
        if (scale <= 0) continue;
        const r = p.gemRadiusNear * scale;
        const py = this._archK ? y + this._archAt(x) * (1 - smoothstep(0, 0.15, dl)) : y;
        if (isDrumMarked(this._drumMarks, note, lane)) this._markGem(x, py, r, fade);
        const missed = look === GEM_MISSED;
        const kind = note.cymbals && note.cymbals.includes(lane) ? "cymbal" : "tom";
        // A ghost is smaller and hushed, an accent larger and lit; the sprite carries the rest.
        const dynamic = missed ? null : drumDynamic(note, lane);
        const sized = dynamic === "ghost" ? GHOST_NOTE.scale : dynamic === "accent" ? ACCENT_NOTE.scale : 1;
        if (note.fillEnd && !missed && lane === note.fillLane) this._markFillEnd(x, py, r * sized, kind, fade);
        this._drawGem(
          x,
          py,
          r * sized,
          missed ? MISS_COLOR : this.laneColors[lane],
          kind,
          Boolean(note.star && !missed),
          songTime,
          missed ? fade * MISS_ALPHA * missFade(dl) : dynamic === "ghost" ? fade * GHOST_NOTE.alpha : fade,
          dynamic
        );
      }
      return;
    }
    const look = play ? chordLook(note) : 1;
    if (look === GEM_HIDDEN) return;
    if (play) d = judgedDepth(play, d, songTime, p);
    const missed = look === GEM_MISSED;
    const alpha = missed ? fade * MISS_ALPHA * missFade(d) : fade;
    if (note.open) {
      if (isDrumMarked(this._drumMarks, note, "open")) this._markKickBar(d, alpha);
      this._drawOpenBar(d, note, missed, alpha);
      return;
    }
    const frets = note.frets;
    const star = Boolean(note.star && !missed);
    const kind = note.kind || "strum";
    for (let i = 0; i < frets.length; i++) {
      const lane = frets[i];
      const { x, y, scale } = p.place(lane, d);
      if (scale <= 0) continue;
      const r = p.gemRadiusNear * scale;
      if (isDrumMarked(this._drumMarks, note, lane)) this._markGem(x, y, r, alpha);
      this._drawGem(x, y, r, missed ? MISS_COLOR : this.laneColors[lane], kind, star, songTime, alpha);
    }
  }

  // ------------------------------------------------------------ drum marks

  // The rolls on the board this frame, far to near: `band` gets each one's
  // near and far depths (0..1) and the lanes it runs over (a swell draws
  // itself whole in _drumMarkShapes). Like a sustain, a band stays whole
  // behind its last note until that has passed.
  _eachDrumRoll(songTime, band) {
    const p = this.proj;
    for (const roll of this._drumRolls) {
      if (!roll.lanes || roll.kind === "swell") continue;
      const far = p.depthForTime(roll.end, songTime);
      if (far < -0.15) continue;
      const near = Math.max(0, p.depthForTime(roll.start, songTime));
      if (near > 1.05) break;
      if (far <= near) continue;
      band(Math.min(near, 1), Math.min(far, 1), roll.lanes);
    }
  }

  // A band's ends at a depth: its left and right x, its y and the
  // perspective scale there, over lanes `from` to `to` and a little in from
  // their edges.
  _bandEnd(d, [from, to], insetLanes = 0.07) {
    const p = this.proj;
    const { scale, y } = p.project(d);
    const edge = this.laneCount / 2;
    const inset = p.laneSpacingNear * insetLanes;
    return {
      x0: p.centerX + ((from - edge) * p.laneSpacingNear + inset) * scale,
      x1: p.centerX + ((to + 1 - edge) * p.laneSpacingNear - inset) * scale,
      y,
      scale,
    };
  }

  // What a fill, a roll and a swell draw besides a roll's soft band, as flat
  // polygons both renderers fill the same way: emit(points, rgb, alpha) takes
  // four corners, near-left, near-right, far-right, far-left, as
  // [x, y, x, y, ...], and a color in 0..1. A fill is a faint pink wash with
  // a rail down each side, a few small chevrons running into the pad its
  // last note is on and a hard line where it ends; a roll is a band slashed
  // like a tremolo, a swell a thin hairpin that opens toward its end. All of
  // it is quiet: the notes are what shows.
  _drumMarkShapes(songTime, emit) {
    const p = this.proj;
    const look = p.lookAhead;
    const fadeAt = (d) => 1 - smoothstep(NOTE_FADE_FROM, 0.98, d);
    const lerp = (a, b, k) => a + (b - a) * k;
    const mixRgb = (a, b, k) => [lerp(a[0], b[0], k), lerp(a[1], b[1], k), lerp(a[2], b[2], k)];
    const all = [0, this.laneCount - 1];

    // A line across lanes at depth d, `w` px thick at the near plane.
    const bar = (d, lanes, inset, w, rgb, alpha) => {
      const f = fadeAt(d);
      if (!(d > -0.03 && d < 1 && f > 0)) return;
      const e = this._bandEnd(d, lanes, inset);
      const t = Math.max(0.5, (w * e.scale) / 2);
      emit([e.x0, e.y + t, e.x1, e.y + t, e.x1, e.y - t, e.x0, e.y - t], rgb, alpha * f);
    };
    // A line along the board down one side of a band, from depth d0 to d1.
    const rail = (lanes, inset, right, d0, d1, w, rgb, alpha) => {
      const n = Math.max(1, Math.ceil((d1 - d0) / 0.07));
      for (let i = 0; i < n; i++) {
        const da = lerp(d0, d1, i / n);
        const db = lerp(d0, d1, (i + 1) / n);
        const f = fadeAt((da + db) / 2);
        if (f <= 0) continue;
        const a = this._bandEnd(da, lanes, inset);
        const b = this._bandEnd(db, lanes, inset);
        const xa = right ? a.x1 : a.x0;
        const xb = right ? b.x1 : b.x0;
        const ta = Math.max(0.5, (w * a.scale) / 2);
        const tb = Math.max(0.5, (w * b.scale) / 2);
        emit([xa - ta, a.y, xa + ta, a.y, xb + tb, b.y, xb - tb, b.y], rgb, alpha * f);
      }
    };

    for (const fill of this._drumFills) {
      const farRaw = p.depthForTime(fill.end, songTime);
      const nearRaw = p.depthForTime(fill.start, songTime);
      if (farRaw < -0.05) continue;
      if (nearRaw > 1.05) break;
      const near = Math.max(0, nearRaw);
      const far = Math.min(1, farRaw);
      const span = Math.max(1e-6, fill.end - fill.start);
      if (far > near) {
        const n = Math.max(1, Math.ceil((far - near) / 0.06));
        for (let i = 0; i < n; i++) {
          const da = lerp(near, far, i / n);
          const db = lerp(near, far, (i + 1) / n);
          const f = fadeAt((da + db) / 2);
          if (f <= 0) continue;
          const a = this._bandEnd(da, all, 0.04);
          const b = this._bandEnd(db, all, 0.04);
          const u = Math.min(1, Math.max(0, (songTime + ((da + db) / 2) * look - fill.start) / span));
          emit([a.x0, a.y, a.x1, a.y, b.x1, b.y, b.x0, b.y], FILL_RGB, (0.05 + 0.08 * u) * f);
        }
        for (const right of [false, true]) rail(all, 0.04, right, near, far, 1.4, FILL_RGB, 0.5);
        // A few small chevrons run into the pad the fill ends on (the middle
        // of the board when it ends on a kick alone), fainter far from it.
        const lane = fill.lane == null ? [1, this.laneCount - 2] : [fill.lane, fill.lane];
        const inset = fill.lane == null ? 0.5 : 0.3;
        const unit = 0.2 / look;
        const step = 0.4;
        const count = Math.min(4, Math.floor(span / step));
        for (let k = 0; k < count; k++) {
          const t = fill.end - (k + 0.7) * step;
          const d = p.depthForTime(t, songTime);
          if (d < -0.02) break;
          if (d > 0.97) continue;
          const f = fadeAt(d);
          if (f <= 0) continue;
          const rise = unit * 0.28;
          const thick = unit * 0.1;
          const at = (depth) => {
            const e = this._bandEnd(depth, lane, inset);
            return { x0: e.x0, x1: e.x1, cx: (e.x0 + e.x1) / 2, y: e.y };
          };
          const apex = at(d);
          const apexIn = at(d + thick);
          const top = at(d + rise);
          const topIn = at(d + rise + thick);
          const alpha = (0.1 + 0.2 * (1 - k / Math.max(1, count))) * f;
          emit([top.x0, top.y, apex.cx, apex.y, apexIn.cx, apexIn.y, topIn.x0, topIn.y], FILL_RGB, alpha);
          emit([apex.cx, apex.y, top.x1, top.y, topIn.x1, topIn.y, apexIn.cx, apexIn.y], FILL_RGB, alpha);
        }
      }
      if (nearRaw >= 0) bar(nearRaw, all, 0.04, 1.4, FILL_RGB, 0.4);
      if (farRaw <= 1) {
        bar(farRaw, all, 0.04, 2.2, FILL_RGB, 0.9);
      }
    }

    for (const roll of this._drumRolls) {
      if (!roll.lanes) continue;
      const farRaw = p.depthForTime(roll.end, songTime);
      const nearRaw = p.depthForTime(roll.start, songTime);
      if (farRaw < -0.05) continue;
      if (nearRaw > 1.05) break;
      const near = Math.max(0, nearRaw);
      const far = Math.min(1, farRaw);
      if (far <= near) continue;
      const left = rgb01(this.laneColors[roll.lanes[0]] || "#ffffff");
      const right = rgb01(this.laneColors[roll.lanes[1]] || "#ffffff");
      const light = shadeRgb(mixRgb(left, right, 0.5), 0.55);
      const length = Math.max(1e-6, roll.end - roll.start);

      if (roll.kind === "swell") {
        // A hairpin: it opens from a narrow start to the full width at its
        // end, brighter as it opens.
        const open = (u) => lerp(0.32, 1, u);
        const n = Math.max(1, Math.ceil((far - near) / 0.05));
        const edges = [];
        for (let i = 0; i <= n; i++) {
          const d = lerp(near, far, i / n);
          const e = this._bandEnd(d, roll.lanes, 0.1);
          const u = Math.min(1, Math.max(0, (songTime + d * look - roll.start) / length));
          const half = ((e.x1 - e.x0) / 2) * open(u);
          const cx = (e.x0 + e.x1) / 2;
          edges.push({ d, u, y: e.y, scale: e.scale, x0: cx - half, x1: cx + half });
        }
        for (let i = 0; i < n; i++) {
          const a = edges[i];
          const b = edges[i + 1];
          const f = fadeAt((a.d + b.d) / 2);
          if (f <= 0) continue;
          const u = (a.u + b.u) / 2;
          // A span of two pads takes each one's color on its half.
          const ma = (a.x0 + a.x1) / 2;
          const mb = (b.x0 + b.x1) / 2;
          const alpha = (0.025 + 0.05 * u) * f;
          emit([a.x0, a.y, ma, a.y, mb, b.y, b.x0, b.y], left, alpha);
          emit([ma, a.y, a.x1, a.y, b.x1, b.y, mb, b.y], right, alpha);
          for (const side of [0, 1]) {
            const xa = side ? a.x1 : a.x0;
            const xb = side ? b.x1 : b.x0;
            const ta = Math.max(0.5, (1.3 * a.scale) / 2);
            const tb = Math.max(0.5, (1.3 * b.scale) / 2);
            emit([xa - ta, a.y, xa + ta, a.y, xb + tb, b.y, xb - tb, b.y], light, (0.4 + 0.3 * u) * f);
          }
        }
        if (farRaw <= 1) bar(farRaw, roll.lanes, 0.1, 1.4, light, 0.6);
        if (nearRaw >= 0) bar(nearRaw, roll.lanes, 0.1, 1.2, light, 0.3);
        continue;
      }

      // A roll: a rail down each side and slashes across, the way a
      // repeated note is written, drawn to the song's time so they run
      // down the board with the notes.
      for (const [side, c] of [[false, left], [true, right]]) {
        const tint = shadeRgb(c, 0.4);
        rail(roll.lanes, 0.07, side, near, far, 1.4, tint, 0.5);
      }
      const step = 0.12;
      const dd = step / look;
      for (let t = roll.start + step * 0.5 + Math.max(0, Math.floor((songTime - roll.start) / step)) * step; t < roll.end; t += step) {
        const d = p.depthForTime(t, songTime);
        if (d < -0.02) continue;
        if (d > 0.97) break;
        const f = fadeAt(d);
        if (f <= 0) continue;
        const a = this._bandEnd(d, roll.lanes);
        const b = this._bandEnd(d + dd * 0.55, roll.lanes);
        const c = this._bandEnd(d + dd * 0.55 + dd * 0.3, roll.lanes);
        const e = this._bandEnd(d + dd * 0.3, roll.lanes);
        emit([a.x0, a.y, b.x1, b.y, c.x1, c.y, e.x0, e.y], light, 0.3 * f);
      }
      if (nearRaw >= 0) bar(nearRaw, roll.lanes, 0.07, 1.4, light, 0.45);
      if (farRaw <= 1) bar(farRaw, roll.lanes, 0.07, 1.4, light, 0.45);
    }
  }

  // ------------------------------------------------------------ effects

  _spawnHitBurst(lane, songTime) {
    const fx = this.effectProfile;
    if (this._particles.length > fx.particleCap) return;
    const p = this.proj;
    const { scale, y: strikeY } = p.project(0);
    const x = p.centerX + (p.laneCenterNear(lane) - p.centerX) * scale;
    const y = this._hitBurstY(x, strikeY, scale);
    const color = this._particleColor(this.laneColors[lane] || "#ffffff");
    for (let i = 0; i < fx.particleCount; i++) {
      const ang = -Math.PI / 2 + (this.random() - 0.5) * Math.PI * 0.9;
      const spd = (fx.particleSpeed + this.random() * fx.particleSpeedJitter) * scale;
      this._particles.push({
        x, y, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd, born: songTime,
        life: fx.particleLife + this.random() * fx.particleLifeJitter,
        r: (2 + this.random() * 2.5) * scale, color,
      });
    }
  }

  _drawParticles(songTime) {
    const list = this._particles;
    if (!list.length) return;
    let w = 0;
    for (let i = 0; i < list.length; i++) {
      const pt = list[i];
      const e = songTime - pt.born;
      if (e < 0 || e > pt.life) continue;
      const x = pt.x + pt.vx * e;
      const y = pt.y + pt.vy * e + 0.5 * PARTICLE_GRAVITY * e * e;
      const a = 1 - e / pt.life;
      this._paintParticle(x, y, pt.r * (0.5 + a * 0.5), a, pt.color);
      list[w++] = pt;
    }
    list.length = w;
    this._endParticles();
  }

  _spawnFlame(lane, songTime) {
    const fx = this.effectProfile;
    if (this._flames.length >= fx.flameCap) this._flames.shift();
    this._flames.push({
      lane,
      born: songTime,
      life: fx.flameLife * this._flameLifeScale,
      seed: this.random() * 100,
      lean: (this.random() - 0.5) * 0.3,
      sprite: (this.random() * 4) | 0,
    });
  }
}
