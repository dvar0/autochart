// Draws the guitar highway to a 2D canvas. Pure rendering: it owns no timing
// or audio — call draw(songTime) each frame from the game loop. Decoupled from
// React so the per-frame work never touches the reconciler.

import {
  LANE_COUNT,
  LANE_COLORS,
  createProjection,
} from "./projection.js";
import { DRUM_COLORS, KICK_COLOR, OPEN_NOTE_COLOR } from "../data/notePalette.js";
import { barSecondsFor, stemBars } from "./stemGraph.js";
import { DRUM_MARK_CSS, GHOST_ALPHA, ON_LINE, drumMarks, isDrumMarked, pickDrumGem } from "./drumPick.js";
import { MISS_COLOR, MISS_ALPHA, GEM_HIDDEN, GEM_MISSED, judgedDepth, padState, PLAY_PAST_LINE, TAIL_NONE, TAIL_BURN, TAIL_DIM, chordLook, padLook, tailLook, playVisible, missFade } from "./playLook.js";

// Play mode: the star-power wash while the player's star power is on.
const PLAY_STAR_ON = { start: -1e6, end: 1e9 };
const OVERSTRUM_LIFE = 0.28;

// Blend a #rrggbb color toward white (amt > 0) or black (amt < 0), 0..1.
function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  const target = amt < 0 ? 0 : 255;
  const t = Math.abs(amt);
  const mix = (c) => Math.round(c + (target - c) * t);
  return `rgb(${mix((n >> 16) & 255)},${mix((n >> 8) & 255)},${mix(n & 255)})`;
}

// Accept both palette hex colors and the rgb() values returned by shade().
function rgba(hex, a) {
  const [r, g, b] = colorToRgb(hex);
  return `rgba(${r},${g},${b},${a})`;
}

function colorToRgb(color) {
  if (color.startsWith("#")) {
    const n = parseInt(color.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const parts = color.match(/\d+/g)?.map(Number) || [255, 255, 255];
  return [parts[0] ?? 255, parts[1] ?? 255, parts[2] ?? 255];
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function lowerBoundNumber(values, target) {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lowerBoundNoteTime(notes, target) {
  let lo = 0;
  let hi = notes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (notes[mid].time < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// A newly picked stem (or style) crossfades over the last one this long.
export const STEM_FADE_MS = 160;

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

// Prerendered flame texture variants (see _flameSprites).
const FLAME_SPRITE_VARIANTS = 4;

// One symmetric silhouette shared by every layer of a star-power gem.
const STAR_POINTS = Array.from({ length: 10 }, (_, i) => {
  const angle = -Math.PI / 2 + Math.PI / 5 + i * Math.PI / 5;
  const radius = i % 2 === 0 ? 1 : 0.52;
  return [Math.cos(angle) * radius, Math.sin(angle) * radius];
});

export class HighwayRenderer {
  constructor(
    canvas,
    { lookAhead = 1.4, zMax = 1.75, hitEffects = true, effectProfile = "lite" } = {}
  ) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    // Guitar: five fret lanes. Drums: four pads plus a kick bar across them.
    this.instrument = "guitar";
    this.laneCount = LANE_COUNT;
    this.laneColors = LANE_COLORS;
    this.lookAhead = lookAhead;
    this.effectProfile = EFFECT_PROFILES[effectProfile] || EFFECT_PROFILES.lite;
    // Perspective aggressiveness (depth at the horizon). See projection.js.
    this.zMax = zMax;
    this.notes = [];
    // The Edit tabs' pointer preview: a note drawn faint where a click adds it.
    this._ghost = null;
    this._ghostAlpha = 1;
    // Lanes with a sustain visually ringing this frame.
    this._sustainLanes = new Set();
    this.hitFlash = new Map();
    // Live hit-burst particles, animated against songTime.
    this._particles = [];
    // Live flame jets shooting up from a strike button on a hit, keyed nowhere
    // — just a flat list animated against songTime, like the particles.
    this._flames = [];
    // Star-power phrase ranges (seconds), for the highway glow.
    this._starPhrases = [];
    // Play mode (setPlayMode): notes carry live judgement in `note.play`.
    this.playMode = false;
    this._playHeld = null;
    this._playStar = null;
    this._overAt = -1e9;
    // Solo phrase ranges (seconds), drawn as a violet runway with glowing rails.
    this._soloPhrases = [];
    // A stem laid under the notes (see stemGraph.js): the look shown, and the
    // one it's taking over from while they crossfade (setStemGraph).
    this._stemLook = null;
    this._stemLeaving = null;
    // The layer being drawn: its graph, offset, style, waveform and opacity.
    this._stemGraph = null;
    this._stemOffset = 0;
    this._stemStyle = "ribbon";
    this._stemWave = null;
    this._stemAlpha = 1;
    this._gemSprites = new Map();
    // Static-geometry caches, rebuilt on resize: the board + lane lines layer,
    // the strike-line layer, and the pre-rendered fret-button sprites. Blitting
    // these each frame replaces dozens of per-frame gradient/stroke ops, which
    // is what keeps the hot loop from stuttering.
    this._backLayer = null;
    this._strikeLayer = null;
    this._buttonSprites = null;
    // Beat-rung gradient strips, keyed by quantized perspective scale.
    this._rungCache = new Map();
    // Reusable scratch for the per-frame visible-note pass (no allocations).
    this._visNotes = [];
    this._visDepths = [];
    this._dpr = 1;
    // Reduced motion only quiets decorative glows and bursts; notes and sustain
    // ribbons continue to scroll so the visual preview remains understandable.
    this.reduceMotion = false;
    this.hitEffects = hitEffects;
    this.resize();
  }

  // Honor the user's prefers-reduced-motion preference. Toggled live from React.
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

  // Seconds of chart visible from the strike line to the horizon. Higher = more
  // reaction time / slower scroll. Rebuilds the projection.
  setLookAhead(seconds) {
    this.lookAhead = Math.max(0.4, seconds);
    this.resize();
  }

  // Perspective aggressiveness. Higher = notes accelerate harder into the strike
  // zone; lower = flatter, more even approach. Rebuilds the projection.
  setPerspective(zMax) {
    this.zMax = Math.max(0.5, zMax);
    this.resize();
  }

  // Switches between the guitar board and the drum board. What was drawn for
  // the old lane layout is rebuilt; gem sprites stay cached (their keys name
  // the kind of gem), so switching back and forth repaints nothing.
  setInstrument(instrument) {
    const next = instrument === "drums" ? "drums" : "guitar";
    if (next === this.instrument) return;
    this.instrument = next;
    this.laneCount = next === "drums" ? DRUM_COLORS.length : LANE_COUNT;
    this.laneColors = next === "drums" ? DRUM_COLORS : LANE_COLORS;
    this.clearEffects();
    this.cssWidth = 0;
    this.resize();
  }

  // Play mode: the notes are judged by a play session, so nothing is struck on
  // its own. `held` is the session's live heldLanes (fret lights follow it).
  setPlayMode(on, held = null) {
    this.playMode = !!on;
    this._playHeld = on ? held : null;
    this._playStar = null;
    this._overAt = -1e9;
    this.clearEffects();
  }

  // Star power on/off in play mode (the highway's wash follows it).
  setPlayStar(on) {
    this._playStar = on ? PLAY_STAR_ON : null;
  }

  // A wrong strum or pad: the strike line flashes red for a moment.
  flashOverstrum(songTime) {
    this._overAt = songTime;
  }

  // Visual strike feedback for notes crossing the near plane. Drums also
  // flash "kick", which lights the kick line instead of a pad.
  flashLane(lane, songTime) {
    this.hitFlash.set(lane, songTime);
    if (lane === "kick") return;
    if (this.hitEffects && !this.reduceMotion) {
      this._spawnHitBurst(lane, songTime);
      this._spawnFlame(lane, songTime);
    }
  }

  // Edit tabs: the note under a point, and the notes to ring.
  hitTestNotes(x, y) {
    return pickDrumGem(this, x, y);
  }

  setMarkedNotes(list) {
    this._drumMarks = drumMarks(list);
  }

  setGhost(note) {
    this._ghost = note || null;
  }

  setNotes(notes) {
    this.notes = notes;
    this.maxSustainSeconds = notes.reduce(
      (max, n) => Math.max(max, Math.max(0, (n.endTime || n.time) - n.time)),
      0
    );
  }


  // Recompute backing-store size for the current element size + DPR.
  resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (w === this.cssWidth && h === this.cssHeight && dpr === this._dpr &&
        this.proj?.lookAhead === this.lookAhead && this._projectionZ === this.zMax) return;
    this.cssWidth = w;
    this.cssHeight = h;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._dpr = dpr;
    this.proj = createProjection(w, h, this.lookAhead, this.zMax, this.laneCount);
    this._projectionZ = this.zMax;
    // Geometry changed: rebuild the prerendered static layers and sprites.
    this._backLayer = null;
    this._strikeLayer = null;
    this._buttonSprites = null;
    this._fogGrad = null;
  }

  draw(songTime) {
    const ctx = this.ctx;
    const p = this.proj;
    ctx.clearRect(0, 0, p.width, p.height);

    this._ensureStaticLayers();
    ctx.drawImage(this._backLayer, 0, 0, p.width, p.height); // board + lane lines
    this._drawStarGlow(songTime);
    this._drawSoloBands(songTime);
    this._drawStemGraph(songTime);
    this._drawBeatLines(songTime);
    ctx.drawImage(this._strikeLayer, 0, 0, p.width, p.height);
    const visibleCount = this._collectVisibleNotes(songTime);
    this._drawNotes(songTime, "sustains", visibleCount);
    this._drawStrikeZone(songTime);
    this._drawFlames(songTime);
    this._drawNotes(songTime, "heads", visibleCount);
    if (this._ghost) {
      this._ghostAlpha = GHOST_ALPHA;
      this._drawNote(this._ghost, this.proj.depthForTime(this._ghost.time, songTime), songTime, "heads");
      this._ghostAlpha = 1;
    }
    this._drawHorizonFog();
    this._drawParticles(songTime);
  }

  // Prerender the projection-static geometry into offscreen layers so the hot
  // loop blits two images instead of re-running gradients and strokes. The
  // strike plate stays separate so it sits beneath the ribbons and frets.
  _ensureStaticLayers() {
    if (this._backLayer) return;
    const prev = this.ctx;
    try {
      this._backLayer = this._makeLayer((ctx) => {
        this.ctx = ctx;
        this._drawBoard();
        this._drawLaneLines();
      });
      this._strikeLayer = this._makeLayer((ctx) => {
        this.ctx = ctx;
        this._paintStrikePlate();
      });
    } finally {
      this.ctx = prev;
    }
  }

  _makeLayer(paint) {
    const p = this.proj;
    const dpr = this._dpr || 1;
    const layer = document.createElement("canvas");
    layer.width = Math.max(1, Math.round(p.width * dpr));
    layer.height = Math.max(1, Math.round(p.height * dpr));
    const ctx = layer.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    paint(ctx);
    return layer;
  }

  // Board trapezoid converging to the horizon vanishing point, as a path. The
  // near edge extends past the strike line all the way to the bottom of the
  // canvas so the highway runs off-screen rather than ending in a visible cut.
  _traceBoardPath() {
    const ctx = this.ctx;
    const p = this.proj;
    const far = p.project(1);
    const bottomScale = p.scaleForY(p.height);
    const bottomHalf = p.halfWidthNear * bottomScale;
    const farHalf = p.halfWidthNear * far.scale;
    ctx.beginPath();
    ctx.moveTo(p.centerX - bottomHalf, p.height);
    ctx.lineTo(p.centerX + bottomHalf, p.height);
    ctx.lineTo(p.centerX + farHalf, far.y);
    ctx.lineTo(p.centerX - farHalf, far.y);
    ctx.closePath();
  }

  _drawBoard() {
    const ctx = this.ctx;
    const p = this.proj;
    const far = p.project(1);
    const bottomScale = p.scaleForY(p.height);

    this._traceBoardPath();
    const grad = ctx.createLinearGradient(0, far.y, 0, p.height);
    grad.addColorStop(0, "#090e19");
    grad.addColorStop(0.6, "#131d2c");
    grad.addColorStop(1, "#080d16");
    ctx.fillStyle = grad;
    ctx.fill();

    // A restrained lane tint gives the dark runway depth without competing
    // with the saturated gems. This entire surface is cached on resize.
    ctx.save();
    this._traceBoardPath();
    ctx.clip();
    for (let lane = 0; lane < this.laneCount; lane++) {
      const tint = ctx.createLinearGradient(0, far.y, 0, p.height);
      tint.addColorStop(0, rgba(this.laneColors[lane], 0));
      tint.addColorStop(0.8, rgba(this.laneColors[lane], 0.035));
      tint.addColorStop(1, rgba(this.laneColors[lane], 0.015));
      ctx.fillStyle = tint;
      const x0Near = (lane - this.laneCount / 2) * p.laneSpacingNear;
      const x1Near = x0Near + p.laneSpacingNear;
      ctx.beginPath();
      ctx.moveTo(p.centerX + x0Near * bottomScale, p.height);
      ctx.lineTo(p.centerX + x1Near * bottomScale, p.height);
      ctx.lineTo(p.centerX + x1Near * far.scale, far.y);
      ctx.lineTo(p.centerX + x0Near * far.scale, far.y);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  _drawLaneLines() {
    const ctx = this.ctx;
    const p = this.proj;
    // this.laneCount lanes => this.laneCount + 1 dividers (including outer edges).
    // Dividers run from the horizon down to the bottom edge of the canvas, in
    // step with the board's extended near edge.
    const far = p.project(1);
    const bottomScale = p.scaleForY(p.height);
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(186,205,231,0.09)";
    for (let i = 1; i < this.laneCount; i++) {
      const offsetNear = (i - this.laneCount / 2) * p.laneSpacingNear;
      ctx.beginPath();
      ctx.moveTo(p.centerX + offsetNear * bottomScale, p.height);
      ctx.lineTo(p.centerX + offsetNear * far.scale, far.y);
      ctx.stroke();
    }
    // Edge rails: the silhouette of the highway, brighter than the inner
    // dividers and brightening toward the viewer so the board reads as a
    // solid object rather than a flat wedge.
    const rail = ctx.createLinearGradient(0, far.y, 0, p.height);
    rail.addColorStop(0, "rgba(140,180,225,0.03)");
    rail.addColorStop(0.65, "rgba(140,180,225,0.42)");
    rail.addColorStop(1, "rgba(140,180,225,0.15)");
    ctx.strokeStyle = rail;
    ctx.lineWidth = 1.5;
    for (const i of [0, this.laneCount]) {
      const offsetNear = (i - this.laneCount / 2) * p.laneSpacingNear;
      ctx.beginPath();
      ctx.moveTo(p.centerX + offsetNear * bottomScale, p.height);
      ctx.lineTo(p.centerX + offsetNear * far.scale, far.y);
      ctx.lineWidth = 7;
      ctx.strokeStyle = "rgba(4,8,15,0.85)";
      ctx.stroke();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = rail;
      ctx.stroke();
    }
  }

  // Depth haze over the far end of the board. A light touch — the per-note
  // depth fade does the heavy lifting for pop-in; this just settles the far
  // rungs/sustains into the backdrop. Clipped to the board so a background
  // image/video behind the highway is untouched.
  _drawHorizonFog() {
    const ctx = this.ctx;
    const p = this.proj;
    if (!this._fogGrad) {
      const y0 = p.horizonY;
      const y1 = p.horizonY + (p.strikeY - p.horizonY) * 0.3;
      const grad = ctx.createLinearGradient(0, y0, 0, y1);
      grad.addColorStop(0, "rgba(7,9,15,0.31)");
      grad.addColorStop(0.5, "rgba(7,9,15,0.13)");
      grad.addColorStop(1, "rgba(7,9,15,0)");
      this._fogGrad = { grad, y0, y1 };
    }
    const { grad, y0, y1 } = this._fogGrad;
    ctx.save();
    this._traceBoardPath();
    ctx.clip();
    ctx.fillStyle = grad;
    ctx.fillRect(0, y0, p.width, y1 - y0);
    ctx.restore();
  }

  // Fine perspective-scaled beat lines provide timing without looking like
  // additional notes in dense passages.
  _drawBeatLines(songTime) {
    const beats = this._beatTimes;
    if (!beats) return;
    const ctx = this.ctx;
    const p = this.proj;
    const start = lowerBoundNumber(beats, songTime - p.lookAhead * 0.25);
    const end = lowerBoundNumber(beats, songTime + p.lookAhead);
    const strikeR = p.gemRadiusNear * p.project(0).scale;
    for (let i = start; i < end; i++) {
      const t = beats[i];
      const d = p.depthForTime(t, songTime);
      if (d > 1) continue;
      const { scale, y } = p.project(d);
      // scale <= 0 is past the projection singularity (far behind the
      // viewer); y > height is already below the canvas.
      if (scale <= 0 || y > p.height) continue;
      // Rungs dissolve just above the strike plate: a grey line crossing the
      // button row reads as an artifact, and the notes themselves carry the
      // timing there. Full strength for the rest of the board.
      const fade = Math.max(
        0,
        Math.min(1, (p.strikeY - strikeR * 0.6 - y) / (strikeR * 0.75))
      );
      if (fade <= 0) continue;
      const half = p.halfWidthNear * scale;
      const h = Math.max(1, 2.2 * scale);
      const x = p.centerX - half;
      const w = half * 2;

      ctx.globalAlpha = fade * 0.65;
      // Rounded vertical shading: bright in the middle, falling off top/bottom.
      // The gradient strip is cached per quantized scale — building a fresh
      // gradient per rung per frame shows up in profiles.
      ctx.drawImage(this._rungSprite(scale), x, y - h / 2, w, h);

      // Crisp highlight along the leading (top) edge for a beveled look.
      ctx.fillStyle = `rgba(190,211,238,${0.22 * scale + 0.06})`;
      ctx.fillRect(x, y - h / 2, w, Math.max(1, h * 0.22));
      ctx.globalAlpha = 1;
    }
  }

  // A rung's vertical gradient as a 1px-wide strip, cached by quantized scale
  // (the middle stop's alpha varies with scale; 1/32 steps are invisible).
  // Stretching the strip to the rung's width/height is exact for a vertical
  // gradient and far cheaper than a per-rung createLinearGradient each frame.
  _rungSprite(scale) {
    const q = Math.max(0, Math.min(32, Math.round(scale * 32)));
    let strip = this._rungCache.get(q);
    if (!strip) {
      strip = document.createElement("canvas");
      strip.width = 1;
      strip.height = 32;
      const c = strip.getContext("2d");
      const grad = c.createLinearGradient(0, 0, 0, 32);
      grad.addColorStop(0, "rgba(255,255,255,0.04)");
      grad.addColorStop(0.5, `rgba(255,255,255,${0.26 * (q / 32) + 0.06})`);
      grad.addColorStop(1, "rgba(0,0,0,0.28)");
      c.fillStyle = grad;
      c.fillRect(0, 0, 1, 32);
      this._rungCache.set(q, strip);
    }
    return strip;
  }

  // A stem to lay under the notes (stemGraph.js buildStemGraph), or null.
  // offsetSeconds: the stem's time at chart time 0 (its frame f sits at
  // f * frameSeconds - offsetSeconds). wave: the stem's own samples as peaks,
  // { peaks, rate, offset }, for the "wave" style. style (STEM_STYLES):
  //   ribbon  how loud it is, as a soft ribbon, with a glow at each hit
  //   bars    how loud it is, as a stack of rounded bars
  //   pulses  only its hits, as glowing pills
  //   wave    its waveform, from the audio itself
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
    const now = performance.now();
    const fade = this.reduceMotion ? 0 : STEM_FADE_MS;
    // What's leaving fades from how far it had come in.
    this._stemLeaving = current && fade ? { ...current, from: this._stemFadeIn(current, now), at: now } : null;
    if (next) next.at = now;
    this._stemLook = next;
    this._stemFade = fade;
  }

  // True while a stem crossfade is still running (a paused board redraws
  // until it's done).
  stemFading(now = performance.now()) {
    const fade = this._stemFade || 0;
    return Boolean(
      (this._stemLeaving && now - this._stemLeaving.at < fade) ||
      (this._stemLook && now - this._stemLook.at < fade)
    );
  }

  _stemFadeIn(look, now) {
    const fade = this._stemFade || 0;
    return fade ? Math.max(0, Math.min(1, (now - look.at) / fade)) : 1;
  }

  _drawStemGraph(songTime) {
    const now = performance.now();
    const leaving = this._stemLeaving;
    if (leaving) {
      const alpha = leaving.from * (1 - this._stemFadeIn(leaving, now));
      if (alpha > 0) this._drawStemLayer(leaving, alpha, songTime);
      else this._stemLeaving = null;
    }
    if (this._stemLook) this._drawStemLayer(this._stemLook, this._stemFadeIn(this._stemLook, now), songTime);
  }

  _drawStemLayer(look, alpha, songTime) {
    if (alpha <= 0) return;
    this._stemGraph = look.graph;
    this._stemOffset = look.offset;
    this._stemStyle = look.style;
    this._stemWave = look.wave;
    this._stemAlpha = alpha;
    const g = look.graph;
    const ctx = this.ctx;
    const p = this.proj;
    const fs = g.frameSeconds;
    const first = Math.max(0, Math.floor((songTime - p.lookAhead * 0.2 + this._stemOffset) / fs));
    const last = Math.min(g.nFrames - 1, Math.ceil((songTime + p.lookAhead + this._stemOffset) / fs));
    if (last < first) return;
    ctx.save();
    this._traceBoardPath();
    ctx.clip();
    ctx.globalAlpha = alpha;
    const style = this._stemStyle;
    if (style === "bars" || style === "finebars") this._drawStemBars(g, songTime, first, last, barSecondsFor(style));
    else if (style === "pulses") this._drawStemPulses(g, songTime, first, last);
    else if (style === "wave" && this._stemWave) this._drawStemWave(g, songTime);
    else this._drawStemRibbon(g, songTime, first, last);
    ctx.restore();
  }

  // Screen row of a moment `seconds` of chart time: { y, half (the board's
  // half width there), d (depth) }, or null behind the viewer.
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

  // A mirrored shape down the middle of the board: w(i) is its half width at
  // row i. Filled soft, edged brighter toward the strike line.
  _fillStemShape(color, rows, { fill = 0.3, edge = 0.85, edgeWidth = 1.5 } = {}) {
    if (rows.length < 4) return;
    const ctx = this.ctx;
    const p = this.proj;
    const [r, g, b] = colorToRgb(color);
    const far = p.project(1).y;
    const grad = ctx.createLinearGradient(0, far, 0, p.strikeY);
    grad.addColorStop(0, `rgba(${r},${g},${b},${fill * 0.15})`);
    grad.addColorStop(0.6, `rgba(${r},${g},${b},${fill * 0.65})`);
    grad.addColorStop(1, `rgba(${r},${g},${b},${fill})`);
    ctx.beginPath();
    ctx.moveTo(p.centerX - rows[1], rows[0]);
    for (let i = 2; i < rows.length; i += 2) ctx.lineTo(p.centerX - rows[i + 1], rows[i]);
    for (let i = rows.length - 2; i >= 0; i -= 2) ctx.lineTo(p.centerX + rows[i + 1], rows[i]);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    if (!edge) return;
    const line = ctx.createLinearGradient(0, far, 0, p.strikeY);
    line.addColorStop(0, `rgba(${r},${g},${b},${edge * 0.18})`);
    line.addColorStop(1, `rgba(${r},${g},${b},${edge})`);
    ctx.strokeStyle = line;
    ctx.lineWidth = edgeWidth;
    ctx.lineJoin = "round";
    for (const sign of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(p.centerX + sign * rows[1], rows[0]);
      for (let i = 2; i < rows.length; i += 2) ctx.lineTo(p.centerX + sign * rows[i + 1], rows[i]);
      ctx.stroke();
    }
  }

  // Hits as glowing pills across the middle, wider and brighter the sharper
  // the hit, fading at their ends so they never read as beat lines.
  _drawStemHits(g, songTime, first, last, { min = 0.15, width = 1, height = 1, core = false } = {}) {
    const ctx = this.ctx;
    const p = this.proj;
    ctx.globalCompositeOperation = "lighter";
    const [hr, hg, hb] = colorToRgb(shade(g.color, 0.35));
    for (let f = first; f <= last; f += 1) {
      const k = g.onset[f];
      if (k < min) continue;
      const row = this._stemRow(g, f, songTime);
      if (!row) continue;
      const near = Math.max(0, Math.min(1, 1 - row.d));
      const w = row.half * (0.3 + 0.55 * k) * width;
      const h = Math.max(2, 7 * (row.half / p.halfWidthNear) * (0.45 + 0.55 * k) * height);
      const glow = ctx.createLinearGradient(p.centerX - w, 0, p.centerX + w, 0);
      glow.addColorStop(0, `rgba(${hr},${hg},${hb},0)`);
      glow.addColorStop(0.5, `rgba(${hr},${hg},${hb},1)`);
      glow.addColorStop(1, `rgba(${hr},${hg},${hb},0)`);
      ctx.globalAlpha = (0.3 + 0.6 * k) * (0.3 + 0.7 * near) * this._stemAlpha;
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.ellipse(p.centerX, row.y, w, h / 2, 0, 0, Math.PI * 2);
      ctx.fill();
      if (core) {
        // A solid rounded core, so the hit has a crisp edge to line up with.
        const cw = w * 0.42;
        const ch = Math.max(1.5, h * 0.42);
        ctx.globalAlpha = (0.45 + 0.55 * k) * (0.35 + 0.65 * near) * this._stemAlpha;
        ctx.fillStyle = `rgba(${Math.min(255, hr + 40)},${Math.min(255, hg + 40)},${Math.min(255, hb + 40)},1)`;
        ctx.beginPath();
        ctx.roundRect(p.centerX - cw, row.y - ch / 2, cw * 2, ch, ch / 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = this._stemAlpha;
    ctx.globalCompositeOperation = "source-over";
  }

  _drawStemRibbon(g, songTime, first, last) {
    const rows = [];
    for (let f = first; f <= last; f += 1) {
      const row = this._stemRow(g, f, songTime);
      if (row) rows.push(row.y, row.half * (0.02 + 0.62 * Math.pow(g.level[f], 1.5)));
    }
    this._fillStemShape(g.color, rows);
    this._drawStemHits(g, songTime, first, last);
  }

  // Loudness as a stack of rounded bars, two frames each; a bar at a hit
  // lights up toward white.
  _drawStemBars(g, songTime, first, last, barSeconds) {
    const wave = this._stemWave;
    if (!wave) return this._drawStemFrameBars(g, songTime, first, last);
    const ctx = this.ctx;
    const p = this.proj;
    const [r, gr, b] = colorToRgb(g.color);
    const bars = stemBars(wave, songTime - p.lookAhead * 0.2, songTime + p.lookAhead, barSeconds);
    for (const bar of bars) {
      const a = this._stemRowAt(bar.start, songTime);
      const z = this._stemRowAt(bar.end, songTime);
      if (!a || !z) continue;
      const span = a.y - z.y;
      if (span < 0.3) continue;
      // Far off the bars run together; near, each keeps a gap.
      const h = span < 3 ? span : span * 0.66;
      const half = (a.half + z.half) / 2;
      const w = half * (0.015 + 0.64 * bar.value);
      const f = Math.round((bar.start + this._stemOffset) / g.frameSeconds);
      const hit = f >= 0 && f < g.nFrames ? Math.max(g.onset[f], g.onset[f - 1] || 0) : 0;
      const near = Math.max(0, Math.min(1, 1 - a.d));
      const lift = Math.min(1, hit * 1.2) * 0.5;
      const mix = (c) => Math.round(c + (255 - c) * lift);
      ctx.globalAlpha = (0.28 + 0.45 * bar.value + 0.2 * hit) * (0.4 + 0.6 * near) * this._stemAlpha;
      ctx.fillStyle = `rgb(${mix(r)},${mix(gr)},${mix(b)})`;
      ctx.beginPath();
      if (h >= 3) ctx.roundRect(p.centerX - w, z.y + (span - h) / 2, w * 2, h, Math.min(h / 2, w, 3));
      else ctx.rect(p.centerX - w, z.y, w * 2, h);
      ctx.fill();
    }
    ctx.globalAlpha = this._stemAlpha;
  }

  // Bars from the mel frames, while the stem's audio isn't ready.
  _drawStemFrameBars(g, songTime, first, last) {
    const ctx = this.ctx;
    const p = this.proj;
    const STEP = 2;
    const [r, gr, b] = colorToRgb(g.color);
    const start = first - (first % STEP);
    for (let f = start; f <= last; f += STEP) {
      const a = this._stemRow(g, f, songTime);
      const z = this._stemRow(g, f + STEP, songTime);
      if (!a || !z) continue;
      let level = 0;
      for (let i = f; i < f + STEP && i < g.nFrames; i += 1) level = Math.max(level, g.level[i]);
      if (level < 0.04) continue;
      const span = a.y - z.y;
      const h = span * 0.62;
      if (h < 0.4) continue;
      const half = (a.half + z.half) / 2;
      const w = half * (0.04 + 0.6 * Math.pow(level, 1.4));
      const near = Math.max(0, Math.min(1, 1 - a.d));
      ctx.globalAlpha = (0.22 + 0.5 * level) * (0.35 + 0.65 * near) * this._stemAlpha;
      ctx.fillStyle = `rgb(${r},${gr},${b})`;
      ctx.beginPath();
      ctx.roundRect(p.centerX - w, z.y + (span - h) / 2, w * 2, h, Math.min(h / 2, w));
      ctx.fill();
    }
    ctx.globalAlpha = this._stemAlpha;
  }

  // Only the hits: a pill with a crisp core per hit, over a faint spine that
  // swells with the stem's level.
  _drawStemPulses(g, songTime, first, last) {
    const rows = [];
    for (let f = first; f <= last; f += 1) {
      const row = this._stemRow(g, f, songTime);
      if (row) rows.push(row.y, row.half * (0.008 + 0.06 * Math.pow(g.level[f], 1.2)));
    }
    this._fillStemShape(g.color, rows, { fill: 0.55, edge: 0 });
    this._drawStemHits(g, songTime, first, last, { min: 0.12, width: 0.85, height: 1.2, core: true });
  }

  // The waveform from the audio itself: peaks every few milliseconds, so
  // attacks are sharp, the way an audio editor draws it.
  _drawStemWave(g, songTime) {
    const w = this._stemWave;
    const p = this.proj;
    const i0 = Math.max(0, Math.floor((songTime - p.lookAhead * 0.2 + w.offset) * w.rate));
    const i1 = Math.min(w.peaks.length - 1, Math.ceil((songTime + p.lookAhead + w.offset) * w.rate));
    const rows = [];
    for (let i = i0; i <= i1; i += 1) {
      const row = this._stemRowAt(i / w.rate - w.offset, songTime);
      if (row) rows.push(row.y, row.half * (0.01 + 0.66 * w.peaks[i]));
    }
    this._fillStemShape(g.color, rows, { fill: 0.42, edge: 0.7, edgeWidth: 1 });
  }

  // Optional: precomputed beat timestamps (seconds) for the beat grid.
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
      .map((phrase) => ({
        start: Number(phrase.start),
        end: Number(phrase.end),
      }))
      .filter((phrase) => Number.isFinite(phrase.start) && Number.isFinite(phrase.end) && phrase.end > phrase.start)
      .sort((a, b) => a.start - b.start);
  }

  // The phrase containing songTime, or null.
  _starActive(songTime) {
    if (this.playMode) return this._playStar;
    for (const ph of this._starPhrases) {
      if (ph.start > songTime) break; // sorted by start
      if (songTime < ph.end) return ph;
    }
    return null;
  }

  // While a star-power phrase is active, wash the highway in a pulsing cyan
  // glow that brightens toward the strike line, with an extra glow band at
  // the strike zone so the active phrase is readable at a glance.
  _drawStarGlow(songTime) {
    if (!this._starActive(songTime)) return;
    const ctx = this.ctx;
    const p = this.proj;
    const far = p.project(1);

    ctx.save();
    this._traceBoardPath();
    ctx.clip();

    // Steady wash under reduced motion; gently pulsing otherwise.
    const pulse = this.reduceMotion ? 0.2 : 0.16 + 0.07 * Math.sin(songTime * 9);
    const grad = ctx.createLinearGradient(0, far.y, 0, p.height);
    grad.addColorStop(0, "rgba(90,200,255,0)");
    grad.addColorStop(0.55, `rgba(105,210,255,${pulse * 0.45})`);
    grad.addColorStop(1, `rgba(125,220,255,${pulse})`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, far.y, p.width, p.height - far.y);

    // Cyan shimmer hugging the strike line, fading with the same pulse.
    const { y: strikeY, scale } = p.project(0);
    const bandH = Math.max(8, p.gemRadiusNear * scale * 1.6);
    const band = ctx.createLinearGradient(0, strikeY - bandH, 0, strikeY + bandH);
    band.addColorStop(0, "rgba(140,225,255,0)");
    band.addColorStop(0.5, `rgba(150,230,255,${pulse * 0.85})`);
    band.addColorStop(1, "rgba(140,225,255,0)");
    ctx.fillStyle = band;
    const half = p.halfWidthNear * scale;
    ctx.fillRect(p.centerX - half, strikeY - bandH, half * 2, bandH * 2);
    ctx.restore();
  }

  // Solo sections read as a violet runway: a tinted lane wash, chunky glowing
  // rails along both board edges, and solid gates where the solo starts and
  // ends. The rails pulse while the playhead is inside the solo.
  _drawSoloBands(songTime) {
    const phrases = this._soloPhrases;
    if (!phrases.length) return;
    const ctx = this.ctx;
    const p = this.proj;
    const visibleStart = songTime - p.lookAhead * 0.2;
    const visibleEnd = songTime + p.lookAhead;

    ctx.save();
    ctx.lineCap = "round";
    for (const phrase of phrases) {
      if (phrase.end < visibleStart) continue;
      if (phrase.start > visibleEnd) break;
      const start = Math.max(phrase.start, visibleStart);
      const end = Math.min(phrase.end, visibleEnd);
      const yStart = p.project(p.depthForTime(start, songTime)).y;
      const yEnd = p.project(p.depthForTime(end, songTime)).y;
      const topY = Math.max(p.horizonY, Math.min(yStart, yEnd));
      const bottomY = Math.min(p.height, Math.max(yStart, yEnd));
      if (bottomY <= topY) continue;

      const topScale = Math.max(0, p.scaleForY(topY));
      const bottomScale = Math.max(0, p.scaleForY(bottomY));
      const topHalf = p.halfWidthNear * topScale;
      const bottomHalf = p.halfWidthNear * bottomScale;
      const active = songTime >= phrase.start && songTime < phrase.end;
      const pulse = active && !this.reduceMotion ? 0.5 + 0.5 * Math.sin(songTime * 7) : 0.5;

      const grad = ctx.createLinearGradient(0, topY, 0, bottomY);
      grad.addColorStop(0, "rgba(168,110,255,0.06)");
      grad.addColorStop(0.5, `rgba(168,110,255,${active ? 0.2 + pulse * 0.06 : 0.17})`);
      grad.addColorStop(1, `rgba(168,110,255,${active ? 0.24 : 0.1})`);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(p.centerX - topHalf, topY);
      ctx.lineTo(p.centerX + topHalf, topY);
      ctx.lineTo(p.centerX + bottomHalf, bottomY);
      ctx.lineTo(p.centerX - bottomHalf, bottomY);
      ctx.closePath();
      ctx.fill();

      // Rails: a wide translucent stroke under a solid core reads as glow
      // without per-frame shadow blur.
      const railWidth = Math.max(2, 5 * bottomScale);
      const rail = (x0, x1) => {
        ctx.beginPath();
        ctx.moveTo(x0, topY);
        ctx.lineTo(x1, bottomY);
        ctx.stroke();
      };
      ctx.strokeStyle = `rgba(178,120,255,${0.22 + pulse * 0.16})`;
      ctx.lineWidth = railWidth * 2.6;
      rail(p.centerX - topHalf, p.centerX - bottomHalf);
      rail(p.centerX + topHalf, p.centerX + bottomHalf);
      ctx.strokeStyle = active ? "#d6b8ff" : "#b98cff";
      ctx.lineWidth = railWidth;
      rail(p.centerX - topHalf, p.centerX - bottomHalf);
      rail(p.centerX + topHalf, p.centerX + bottomHalf);

      // Gates only where the real phrase edge is on screen, not at clip edges.
      const gate = (y) => {
        if (y < p.horizonY || y > p.height) return;
        const scale = Math.max(0, p.scaleForY(y));
        const half = p.halfWidthNear * scale;
        ctx.lineWidth = Math.max(2, 4 * scale);
        ctx.strokeStyle = "#c9a3ff";
        ctx.beginPath();
        ctx.moveTo(p.centerX - half, y);
        ctx.lineTo(p.centerX + half, y);
        ctx.stroke();
      };
      if (start === phrase.start) gate(yStart);
      if (end === phrase.end) gate(yEnd);
    }
    ctx.restore();
  }

  // One visibility pass per frame, shared by the sustain and head draw passes.
  // Fills the reusable scratch arrays and returns the visible count.
  _collectVisibleNotes(songTime) {
    const p = this.proj;
    const visNotes = this._visNotes;
    const visDepths = this._visDepths;
    const sustainLanes = this._sustainLanes;
    sustainLanes.clear();
    let count = 0;
    const maxTail = this.maxSustainSeconds || 0;
    // Play mode keeps a little more past the line: a missed gem drops from the line, behind its own time.
    const past = this.playMode ? PLAY_PAST_LINE : 0.15;
    const firstVisibleTime = songTime - p.lookAhead * past - maxTail;
    const lastVisibleTime = songTime + p.lookAhead * 1.05;
    const start = lowerBoundNoteTime(this.notes, firstVisibleTime);
    const end = lowerBoundNoteTime(this.notes, lastVisibleTime);
    for (let i = start; i < end; i++) {
      const note = this.notes[i];
      if (this.playMode && note.play) {
        // Play mode: the session says what was hit, missed or is still held.
        if (!playVisible(note, songTime, sustainLanes)) continue;
      } else {
      // Visual playback has no missed notes. Derive consumption from the same
      // clock as geometry, including freshly streamed notes and paused seeks.
      const hit = note.time < songTime - ON_LINE;
      const sustaining = note.sustain > 0 && note.endTime > songTime;
      // Consumed heads disappear while the remaining sustain stays visible.
      if (hit && !sustaining) continue;
      // A ringing, still-held sustain keeps its button lit for the hold. The
      // visible window always contains a ringing note (see firstVisibleTime),
      // so no sustain is missed here. Open notes press no frets, so they
      // light nothing.
      if (hit && sustaining && !note.open) {
        for (const l of note.frets) sustainLanes.add(l);
      }
      }
      const d = p.depthForTime(note.time, songTime);
      const dTail = note.sustain > 0 ? p.depthForTime(note.endTime, songTime) : d;
      if (d > 1.05) continue; // head still beyond the horizon
      if (dTail < -past) continue; // whole note past the viewer
      visNotes[count] = note;
      visDepths[count] = d;
      count++;
    }
    visNotes.length = count;
    visDepths.length = count;
    return count;
  }

  _drawNotes(songTime, pass, count) {
    // Draw far-to-near so nearer (larger) notes overlap correctly.
    for (let i = count - 1; i >= 0; i--) {
      this._drawNote(this._visNotes[i], this._visDepths[i], songTime, pass);
    }
  }

  _drawNote(note, d, songTime, pass = "all") {
    const ctx = this.ctx;
    const p = this.proj;

    if (pass !== "heads" && note.sustain > 0 && note.endTime > note.time) {
      this._drawSustain(note, d, songTime);
    }
    if (pass === "sustains") return;

    // Once struck, only the sustain tail remains — the gem is already gone.
    // In play mode the session decides: hit gems vanish, missed ones fall on.
    const play = this.playMode && note.play;
    if (!play && note.time < songTime - ON_LINE) return;

    // Notes materialize out of the horizon haze: ramp opacity over the far
    // stretch so they fade in smoothly instead of popping in fully formed.
    // Full opacity by d=0.78, gone by d=0.98 (just inside the 1.05 cull).
    const fade = (1 - smoothstep(0.78, 0.98, d)) * this._ghostAlpha;
    if (fade <= 0) return;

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
      for (const lane of note.frets) {
        const look = play ? padLook(note, lane) : 1;
        if (look === GEM_HIDDEN) continue;
        const dl = play ? judgedDepth(padState(note, lane), d, songTime, p) : d;
        const { x, y, scale } = p.place(lane, dl);
        if (scale <= 0) continue;
        const r = p.gemRadiusNear * scale;
        const missed = look === GEM_MISSED;
        if (isDrumMarked(this._drumMarks, note, lane)) {
          // A glowing ring around the gem (as the vocals stage rings its
          // picked note), so the gem stays in view.
          ctx.save();
          ctx.globalAlpha = fade;
          ctx.beginPath();
          ctx.ellipse(x, y, r * 1.36, r * 1.28, 0, 0, Math.PI * 2);
          this._strokeMark(Math.max(2, r * 0.13), r);
          ctx.restore();
        }
        ctx.globalAlpha = missed ? fade * MISS_ALPHA * missFade(dl) : fade;
        const kind = note.cymbals?.includes(lane) ? "cymbal" : "tom";
        this._drawGem(x, y, r, missed ? MISS_COLOR : this.laneColors[lane], kind, missed ? false : note.star, songTime);
        ctx.globalAlpha = 1;
      }
      return;
    }

    const look = play ? chordLook(note) : 1;
    if (look === GEM_HIDDEN) return;
    if (play) d = judgedDepth(play, d, songTime, p);
    const missed = look === GEM_MISSED;
    const alpha = missed ? fade * MISS_ALPHA * missFade(d) : fade;
    const star = note.star && !missed;
    const openColor = missed ? MISS_COLOR : OPEN_NOTE_COLOR;

    if (note.open) {
      // Open note: a full-width bar across the board, beveled like the beat
      // rungs so it reads as part of the same world rather than a flat stripe.
      const { scale, y } = p.project(d);
      if (scale <= 0) return;
      const half = p.halfWidthNear * scale;
      const h = Math.max(3, 14 * scale);
      const x = p.centerX - half;
      const w = half * 2;
      const top = y - h / 2;

      if (isDrumMarked(this._drumMarks, note, "open")) this._markKickBar(d, alpha);
      ctx.globalAlpha = alpha;
      // Dark contour so the bar separates from the board.
      this._roundedBar(x, top + Math.max(1, h * 0.1), w, h, h / 2);
      ctx.fillStyle = "rgba(0,0,0,0.55)";
      ctx.fill();

      const grad = ctx.createLinearGradient(0, top, 0, top + h);
      if (star) {
        grad.addColorStop(0, "rgba(250,253,255,0.98)");
        grad.addColorStop(0.45, "rgba(205,228,255,0.92)");
        grad.addColorStop(1, "rgba(140,170,235,0.85)");
      } else {
        grad.addColorStop(0, rgba(shade(openColor, 0.42), 0.96));
        grad.addColorStop(0.45, rgba(shade(openColor, 0.05), 0.9));
        grad.addColorStop(1, rgba(shade(openColor, -0.28), 0.85));
      }
      this._roundedBar(x, top, w, h, h / 2);
      ctx.fillStyle = grad;
      ctx.fill();

      // Bright leading edge, matching the rung bevel.
      ctx.fillStyle = star ? "rgba(255,255,255,0.85)" : "rgba(244,224,255,0.6)";
      ctx.fillRect(x, top, w, Math.max(1, h * 0.2));
      ctx.globalAlpha = 1;
      return;
    }

    for (const lane of note.frets) {
      const { x, y, scale } = p.place(lane, d);
      // A note far enough past the strike line projects to a non-positive
      // scale (behind the viewpoint). Skip it — a negative radius would throw.
      if (scale <= 0) continue;
      const r = p.gemRadiusNear * scale;
      if (isDrumMarked(this._drumMarks, note, lane)) {
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.beginPath();
        ctx.ellipse(x, y, r * 1.36, r * 1.28, 0, 0, Math.PI * 2);
        this._strokeMark(Math.max(2, r * 0.13), r);
        ctx.restore();
      }
      ctx.globalAlpha = alpha;
      this._drawGem(x, y, r, missed ? MISS_COLOR : this.laneColors[lane], note.kind, star, songTime);
      ctx.globalAlpha = 1;
    }
  }

  _drawSustain(note, dHead, songTime = 0) {
    const ctx = this.ctx;
    const p = this.proj;
    // Clip both endpoints to the playable runway. Timing, never cached hit
    // flags, determines where a streamed/seeked sustain is consumed.
    if (note.endTime <= songTime || dHead >= 1) return;
    // Play mode: a hit, held tail burns from the strike line; a dropped or
    // missed one dims; one not hit yet stays plain.
    const look = this.playMode && note.play ? tailLook(note) : -1;
    if (look === TAIL_NONE) return;
    const active = look >= 0 ? look === TAIL_BURN : note.time <= songTime;
    const dim = look === TAIL_DIM;
    const openColor = dim ? MISS_COLOR : OPEN_NOTE_COLOR;
    const head = p.project(look === TAIL_BURN ? 0 : Math.max(0, dHead));
    const tail = p.project(Math.min(1, p.depthForTime(note.endTime, songTime)));
    if (tail.y >= head.y) return;
    const fade = (1 - smoothstep(0.78, 0.98, Math.max(0, dHead))) * (dim ? MISS_ALPHA * 0.7 : 1);
    const ribbon = (xHead, xTail, wHead, wTail) => {
      ctx.beginPath();
      ctx.moveTo(xHead - wHead, head.y);
      ctx.lineTo(xHead + wHead, head.y);
      ctx.lineTo(xTail + wTail, tail.y);
      ctx.lineTo(xTail - wTail, tail.y);
      ctx.closePath();
    };
    ctx.save();
    // Also clips the active contact highlight, so nothing leaks below frets.
    ctx.beginPath();
    ctx.rect(0, p.horizonY, p.width, p.strikeY - p.horizonY);
    ctx.clip();
    ctx.globalAlpha = fade;
    if (note.open) {
      const halfHead = p.halfWidthNear * head.scale;
      const halfTail = p.halfWidthNear * tail.scale;
      ribbon(p.centerX, p.centerX, halfHead, halfTail);
      const grad = ctx.createLinearGradient(0, tail.y, 0, head.y);
      grad.addColorStop(0, rgba(openColor, 0.08));
      grad.addColorStop(1, rgba(OPEN_NOTE_COLOR, active ? 0.46 : 0.26));
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.strokeStyle = rgba(OPEN_NOTE_COLOR, active ? 0.85 : 0.5);
      ctx.lineWidth = 1.5;
      ctx.stroke();
      if (active) {
        ctx.fillStyle = shade(openColor, 0.6);
        ctx.fillRect(p.centerX - halfHead, head.y - 3, halfHead * 2, 3);
        if (!this.reduceMotion) this._drawSustainFlow(note, songTime, null);
      }
    } else {
      for (const lane of note.frets) {
        const xHead = p.centerX + (p.laneCenterNear(lane) - p.centerX) * head.scale;
        const xTail = p.centerX + (p.laneCenterNear(lane) - p.centerX) * tail.scale;
        const wHead = p.gemRadiusNear * 0.25 * head.scale;
        const wTail = p.gemRadiusNear * 0.25 * tail.scale;
        const color = dim ? MISS_COLOR : this.laneColors[lane];
        ribbon(xHead, xTail, wHead * 1.5, wTail * 1.5);
        ctx.fillStyle = rgba(color, active ? 0.18 : 0.08);
        ctx.fill();
        ribbon(xHead, xTail, wHead, wTail);
        ctx.fillStyle = rgba(color, active ? 0.95 : 0.64);
        ctx.fill();
        ribbon(xHead, xTail, wHead * 0.24, wTail * 0.24);
        ctx.fillStyle = rgba('#ffffff', active ? (this.reduceMotion ? 0.65 : 0.32) : 0.28);
        ctx.fill();
        if (active && !this.reduceMotion) this._drawSustainFlow(note, songTime, lane);
      }
    }
    ctx.restore();
  }

  // Continuous light strands ripple inside held sustains. Song time drives
  // their phase, so pause and seek need no independent animation state.
  _drawSustainFlow(note, songTime, lane) {
    const ctx = this.ctx;
    const p = this.proj;
    const depthEnd = Math.min(1, p.depthForTime(note.endTime, songTime));
    const open = lane === null;
    const nearX = open ? 0 : p.laneCenterNear(lane) - p.centerX;
    const width = open ? p.halfWidthNear : p.gemRadiusNear * 0.25;
    const phase = (songTime - note.time) * 7;
    const segments = 32;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let strand = 0; strand < 2; strand++) {
      ctx.beginPath();
      for (let i = 0; i <= segments; i++) {
        const depth = depthEnd * i / segments;
        const { scale, y } = p.project(depth);
        // A wavelength measured along the board, independent of tail length.
        const wave = Math.sin(depth * 19 + phase + strand * Math.PI);
        const envelope = Math.sin(Math.PI * i / segments);
        const offset = open
          ? width * (strand ? 0.93 : -0.93) + wave * width * 0.018 * envelope
          : wave * width * 0.48 * envelope;
        const x = p.centerX + (nearX + offset) * scale;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = strand ? 'rgba(255,255,255,0.6)' : 'rgba(255,255,255,0.18)';
      ctx.lineWidth = open ? 1.3 : Math.max(1, p.gemRadiusNear * (strand ? 0.035 : 0.12));
      ctx.stroke();
    }
    ctx.restore();
  }

  // Regular gems stay cached. Rotating stars reuse one canvas per style,
  // repainted once per song-time frame, regardless of how many notes use it.
  _drawGem(x, y, r, color, kind = "strum", star = false, songTime = 0) {
    if (!(r > 0)) return;
    const key = `${color}|${kind}|${star}`;
    let sprite = this._gemSprites.get(key);
    const radius = star ? 64 : 96;
    const half = radius * 2;
    // Sixteen seconds per revolution. Fivefold symmetry repeats every 72°.
    const period = Math.PI * 2 / 5;
    const angle = this.reduceMotion ? 0 : ((songTime * Math.PI / 8) % period + period) % period;
    const drum = kind === "tom" || kind === "cymbal";
    const repaint = !sprite || (star && !drum && sprite.starAngle !== angle);
    if (!sprite) {
      sprite = document.createElement("canvas");
      sprite.width = sprite.height = half * 2;
      this._gemSprites.set(key, sprite);
    }
    if (repaint) {
      const previous = this.ctx;
      this.ctx = sprite.getContext("2d");
      try {
        this.ctx.clearRect(0, 0, sprite.width, sprite.height);
        if (drum) this._paintDrumGem(half, half, radius, color, kind, star);
        else if (star) this._drawStarGem(half, half, radius, color, kind, angle);
        else this._paintGem(half, half, radius, color, kind);
        sprite.starAngle = angle;
      } finally {
        this.ctx = previous;
      }
    }
    this.ctx.drawImage(sprite, x - r * 2, y - r * 2, r * 4, r * 4);
  }

  // Classic raised fret gems: a small cap above a sloping colored body,
  // seated on a silver base. The vertical separation is what gives the note
  // its height instead of making the cap look recessed into an oval dish.
  _paintGem(x, y, r, color, kind) {
    const ctx = this.ctx;
    const hopo = kind === 'hopo';
    const tap = kind === 'tap';
    const ellipse = (cy, rx, ry) => {
      ctx.beginPath();
      ctx.ellipse(x, cy, rx, ry, 0, 0, Math.PI * 2);
    };
    if (tap) {
      // The board and sustain must remain visible through the whole tap gem,
      // including its base. Opaque backing layers would defeat the glass body.
      ellipse(y + r * 0.06, r, r * 0.28);
      ctx.fillStyle = rgba(color, 0.06);
      ctx.fill();
      ctx.lineWidth = r * 0.045;
      ctx.strokeStyle = rgba(color, 0.78);
      ctx.stroke();
    } else {
      // A soft contact shadow, darkest under the middle.
      ctx.save();
      ctx.translate(x, y + r * 0.22);
      ctx.scale(r * 1.08, r * 0.32);
      const shadow = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      shadow.addColorStop(0, 'rgba(0,0,0,0.5)');
      shadow.addColorStop(0.7, 'rgba(0,0,0,0.32)');
      shadow.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = shadow;
      ctx.beginPath();
      ctx.arc(0, 0, 1, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      const silver = ctx.createLinearGradient(x - r, 0, x + r, 0);
      silver.addColorStop(0, '#65717c');
      silver.addColorStop(0.23, '#e6ecf0');
      silver.addColorStop(0.5, '#bfc9d1');
      silver.addColorStop(0.78, '#f5f8fa');
      silver.addColorStop(1, '#687884');
      ctx.save();
      if (hopo) {
        // Keep the base bloom weaker and much tighter than the cap halo so
        // it hugs the silver rim without washing into neighboring notes.
        ctx.shadowColor = 'rgba(255,255,255,0.42)';
        ctx.shadowBlur = r * 0.18;
      }
      ellipse(y + r * 0.12, r, r * 0.28);
      ctx.fillStyle = silver;
      ctx.fill();
      ctx.restore();
      ellipse(y, r, r * 0.26);
      ctx.fillStyle = '#e2e7eb';
      ctx.fill();
      // The groove the body sits in: a dark shade of the note, kept inside
      // the body's foot so no black line shows along the silver.
      ellipse(y - r * 0.03, r * 0.915, r * 0.215);
      ctx.fillStyle = shade(color, -0.6);
      ctx.fill();
    }

    // The cone rises from the wide base toward the smaller elevated cap.
    ctx.beginPath();
    ctx.moveTo(x - r * 0.92, y - r * 0.02);
    ctx.bezierCurveTo(x - r * 0.87, y - r * 0.16, x - r * 0.55, y - r * 0.29, x - r * 0.4, y - r * 0.39);
    ctx.bezierCurveTo(x - r * 0.22, y - r * 0.47, x + r * 0.22, y - r * 0.47, x + r * 0.4, y - r * 0.39);
    ctx.bezierCurveTo(x + r * 0.55, y - r * 0.29, x + r * 0.87, y - r * 0.16, x + r * 0.92, y - r * 0.02);
    ctx.bezierCurveTo(x + r * 0.84, y + r * 0.25, x - r * 0.84, y + r * 0.25, x - r * 0.92, y - r * 0.02);
    ctx.closePath();
    const body = ctx.createLinearGradient(x - r, 0, x + r, 0);
    body.addColorStop(0, tap ? rgba(color, 0.12) : shade(color, -0.56));
    body.addColorStop(0.28, tap ? rgba(shade(color, 0.5), 0.24) : shade(color, 0.18));
    body.addColorStop(0.45, tap ? rgba(shade(color, 0.7), 0.36) : shade(color, 0.4));
    body.addColorStop(0.65, tap ? rgba(color, 0.2) : color);
    body.addColorStop(1, tap ? rgba(color, 0.1) : shade(color, -0.55));
    ctx.fillStyle = body;
    ctx.fill();
    if (!tap) {
      ctx.save();
      ctx.clip();
      // The foot falls into shade where it meets the base...
      const foot = ctx.createLinearGradient(0, y - r * 0.12, 0, y + r * 0.2);
      foot.addColorStop(0, "rgba(0,0,0,0)");
      foot.addColorStop(1, "rgba(0,0,0,0.3)");
      ctx.fillStyle = foot;
      ctx.fillRect(x - r, y - r * 0.12, r * 2, r * 0.34);
      // ...and a soft sheen curves around the lit shoulder.
      ctx.translate(x - r * 0.36, y - r * 0.2);
      ctx.rotate(-0.32);
      ctx.scale(r * 0.42, r * 0.11);
      const sheen = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      sheen.addColorStop(0, "rgba(255,255,255,0.5)");
      sheen.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = sheen;
      ctx.fillRect(-1, -1, 2, 2);
      ctx.restore();
    }
    ctx.lineWidth = r * 0.025;
    ctx.strokeStyle = rgba(color, 0.8);
    ctx.stroke();

    this._paintGemCap(x, y, r, kind, color);
  }

  // Drum gems, shaped as players know them from Rock Band and YARG: a tom
  // is a wide brick seen from above, its colored top a drum pad between two
  // silver end blocks; a cymbal is a round brushed-metal disc in its pad's
  // color with a domed silver bell. Brick against disc reads at a glance,
  // even far up the highway. In star power the color goes silver-white and
  // the end blocks or rim keep the pad's color.
  _paintDrumGem(x, y, r, color, kind, star) {
    if (kind === "cymbal") this._paintCymbalGem(x, y, r, color, star);
    else this._paintTomGem(x, y, r, color, star);
  }

  _paintTomGem(x, y, r, color, star) {
    const ctx = this.ctx;
    const body = star ? "#e6eef9" : color;
    // Front corners are wider than the back ones: the brick is seen from
    // above and in front, as the highway is.
    const hw = r * 1.42;
    const hwBack = r * 1.3;
    const yTop = y - r * 0.56;
    const yMid = y + r * 0.04;
    const yBot = y + r * 0.34;
    const corner = r * 0.16;
    const capFront = r * 0.34;
    const capBack = capFront * (hwBack / hw);

    const traceTop = () => {
      ctx.beginPath();
      ctx.moveTo(x - hwBack + corner, yTop);
      ctx.lineTo(x + hwBack - corner, yTop);
      ctx.quadraticCurveTo(x + hwBack, yTop, x + hwBack + (hw - hwBack) * 0.3, yTop + corner);
      ctx.lineTo(x + hw, yMid);
      ctx.lineTo(x - hw, yMid);
      ctx.lineTo(x - hwBack - (hw - hwBack) * 0.3, yTop + corner);
      ctx.quadraticCurveTo(x - hwBack, yTop, x - hwBack + corner, yTop);
      ctx.closePath();
    };
    const traceFront = () => {
      ctx.beginPath();
      ctx.moveTo(x - hw, yMid);
      ctx.lineTo(x + hw, yMid);
      ctx.lineTo(x + hw, yBot - corner);
      ctx.quadraticCurveTo(x + hw, yBot, x + hw - corner, yBot);
      ctx.lineTo(x - hw + corner, yBot);
      ctx.quadraticCurveTo(x - hw, yBot, x - hw, yBot - corner);
      ctx.closePath();
    };
    // The end blocks' share of a face: on top they follow the brick's
    // perspective, on the front they are straight.
    const clipEnds = (top) => {
      ctx.beginPath();
      if (top) {
        for (const side of [-1, 1]) {
          ctx.moveTo(x + side * (hwBack + r), yTop - 1);
          ctx.lineTo(x + side * (hwBack - capBack), yTop - 1);
          ctx.lineTo(x + side * (hw - capFront), yMid);
          ctx.lineTo(x + side * (hw + r), yMid);
          ctx.closePath();
        }
      } else {
        ctx.rect(x - hw - 1, yMid, capFront + 1, yBot - yMid + 1);
        ctx.rect(x + hw - capFront, yMid, capFront + 1, yBot - yMid + 1);
      }
      ctx.clip();
    };

    // Soft contact shadow.
    ctx.save();
    ctx.filter = `blur(${Math.max(1, r * 0.08)}px)`;
    ctx.beginPath();
    ctx.ellipse(x, yBot + r * 0.02, hw * 0.98, r * 0.2, 0, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(0,0,0,0.55)";
    ctx.fill();
    ctx.restore();

    // Front face: the brick's side, in shadow.
    const front = ctx.createLinearGradient(0, yMid, 0, yBot);
    front.addColorStop(0, shade(body, -0.22));
    front.addColorStop(1, shade(body, -0.62));
    traceFront();
    ctx.fillStyle = front;
    ctx.fill();
    // Top face: the pad, lit from above.
    const top = ctx.createLinearGradient(0, yTop, 0, yMid);
    top.addColorStop(0, shade(body, 0.34));
    top.addColorStop(1, shade(body, 0.02));
    traceTop();
    ctx.fillStyle = top;
    ctx.fill();
    // The playing surface: a slightly darker inset with a gloss on its far
    // half, so the top reads as a pad and not a flat plate.
    const insetX = capFront + r * 0.1;
    const inset = ctx.createLinearGradient(0, yTop + r * 0.08, 0, yMid - r * 0.06);
    inset.addColorStop(0, shade(body, 0.55));
    inset.addColorStop(0.45, shade(body, 0.12));
    inset.addColorStop(1, shade(body, -0.08));
    this._roundedBar(x - hw + insetX, yTop + r * 0.09, (hw - insetX) * 2, yMid - yTop - r * 0.16, r * 0.1);
    ctx.fillStyle = inset;
    ctx.fill();
    ctx.lineWidth = Math.max(0.75, r * 0.035);
    ctx.strokeStyle = shade(body, -0.32);
    ctx.stroke();
    // A soft gloss across the far half of the head.
    ctx.save();
    ctx.clip();
    const gloss = ctx.createLinearGradient(0, yTop + r * 0.09, 0, yTop + r * 0.34);
    gloss.addColorStop(0, "rgba(255,255,255,0.42)");
    gloss.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = gloss;
    ctx.fillRect(x - hw, yTop, hw * 2, r * 0.36);
    ctx.restore();

    // Silver end blocks (in the pad's color in star power).
    const metal = star ? color : "#c5ced7";
    ctx.save();
    traceTop();
    ctx.clip();
    clipEnds(true);
    const capTop = ctx.createLinearGradient(0, yTop, 0, yMid);
    capTop.addColorStop(0, shade(metal, 0.7));
    capTop.addColorStop(1, shade(metal, 0.1));
    ctx.fillStyle = capTop;
    ctx.fillRect(x - hw - r, yTop - 1, (hw + r) * 2, yMid - yTop + 1);
    // Each block is lit across, like the rounded metal it is.
    const across = ctx.createLinearGradient(x - hw, 0, x + hw, 0);
    across.addColorStop(0, "rgba(0,0,0,0.25)");
    across.addColorStop(0.06, "rgba(255,255,255,0.25)");
    across.addColorStop(0.13, "rgba(0,0,0,0)");
    across.addColorStop(0.87, "rgba(0,0,0,0)");
    across.addColorStop(0.94, "rgba(255,255,255,0.18)");
    across.addColorStop(1, "rgba(0,0,0,0.3)");
    ctx.fillStyle = across;
    ctx.fillRect(x - hw - r, yTop - 1, (hw + r) * 2, yMid - yTop + 1);
    ctx.restore();
    ctx.save();
    traceFront();
    ctx.clip();
    clipEnds(false);
    const capSide = ctx.createLinearGradient(0, yMid, 0, yBot);
    capSide.addColorStop(0, shade(metal, -0.12));
    capSide.addColorStop(1, shade(metal, -0.55));
    ctx.fillStyle = capSide;
    ctx.fillRect(x - hw - r, yMid, (hw + r) * 2, yBot - yMid + 1);
    ctx.restore();

    // Bevel: a bright line where the top meets the front.
    ctx.beginPath();
    ctx.moveTo(x - hw + r * 0.04, yMid);
    ctx.lineTo(x + hw - r * 0.04, yMid);
    ctx.lineWidth = Math.max(1, r * 0.045);
    ctx.strokeStyle = "rgba(255,255,255,0.45)";
    ctx.stroke();
    // Outline.
    traceTop();
    ctx.lineWidth = Math.max(1, r * 0.04);
    ctx.strokeStyle = "rgba(8,12,20,0.55)";
    ctx.stroke();
    traceFront();
    ctx.stroke();
  }

  _paintCymbalGem(x, y, r, color, star) {
    const ctx = this.ctx;
    const body = star ? "#e6eef9" : color;
    const rx = r * 1.24;
    const squash = 0.4;
    const ry = rx * squash;
    const cy = y - r * 0.1;
    const thick = r * 0.08;
    // The colored part is a shallow cone on a silver ring: its rings rise
    // toward the bell, so they sit a little higher the smaller they are.
    const cone = rx * 0.86;
    const lift = r * 0.24;
    const ring = (k) => ({ cx: x, cy: cy - lift * (1 - k), rx: cone * k, ry: cone * k * squash });
    const ellipse = (e) => {
      ctx.beginPath();
      ctx.ellipse(e.cx, e.cy, e.rx, e.ry, 0, 0, Math.PI * 2);
    };

    // Soft shadow on the board, a little below: the cymbal floats.
    ctx.save();
    ctx.filter = `blur(${Math.max(1, r * 0.1)}px)`;
    ctx.beginPath();
    ctx.ellipse(x, y + r * 0.28, rx * 0.86, ry * 0.62, 0, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(0,0,0,0.42)";
    ctx.fill();
    ctx.restore();

    // The silver ring: its edge, then its top, lit like a guitar note's base.
    const rim = star ? color : null;
    ctx.beginPath();
    ctx.ellipse(x, cy + thick, rx, ry, 0, 0, Math.PI * 2);
    ctx.fillStyle = rim ? shade(rim, -0.35) : "#5d6873";
    ctx.fill();
    const silver = ctx.createLinearGradient(x - rx, 0, x + rx, 0);
    if (rim) {
      silver.addColorStop(0, shade(rim, -0.2));
      silver.addColorStop(0.3, shade(rim, 0.5));
      silver.addColorStop(0.7, shade(rim, 0.2));
      silver.addColorStop(1, shade(rim, -0.2));
    } else {
      silver.addColorStop(0, "#6c7884");
      silver.addColorStop(0.25, "#eef2f5");
      silver.addColorStop(0.5, "#c3ccd4");
      silver.addColorStop(0.78, "#f6f9fb");
      silver.addColorStop(1, "#6a7886");
    }
    ctx.beginPath();
    ctx.ellipse(x, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.fillStyle = silver;
    ctx.fill();

    // The cone: a sweep of light around the bell, brighter toward it.
    const base = ring(1);
    ellipse(base);
    ctx.save();
    ctx.clip();
    const sweep = ctx.createConicGradient(-Math.PI / 4, x, cy - lift);
    const lit = shade(body, 0.5);
    const mid = shade(body, 0.06);
    const dark = shade(body, -0.32);
    [[0, lit], [0.12, mid], [0.25, dark], [0.38, mid], [0.5, lit], [0.62, mid], [0.75, dark], [0.88, mid], [1, lit]]
      .forEach(([at, c]) => sweep.addColorStop(at, c));
    ctx.fillStyle = sweep;
    ctx.fillRect(x - rx, cy - lift - ry * 2, rx * 2, ry * 4);
    // Lathe grooves, each ring a little higher than the last.
    ctx.lineWidth = Math.max(0.6, r * 0.02);
    for (let k = 0.4; k < 0.97; k += 0.1) {
      ellipse(ring(k));
      ctx.strokeStyle = "rgba(255,255,255,0.16)";
      ctx.stroke();
    }
    // The front of the cone falls away from the light.
    const fall = ctx.createLinearGradient(0, cy - lift, 0, cy + base.ry);
    fall.addColorStop(0, "rgba(0,0,0,0)");
    fall.addColorStop(1, "rgba(0,0,0,0.32)");
    ctx.fillStyle = fall;
    ctx.fillRect(x - rx, cy - lift, rx * 2, base.ry + lift);
    ctx.restore();
    // The cone's edge where it sits in the ring.
    ellipse(base);
    ctx.lineWidth = Math.max(0.75, r * 0.04);
    ctx.strokeStyle = shade(body, -0.45);
    ctx.stroke();

    // Bell: a small silver dome at the cone's tip.
    const bx = x;
    const by = cy - lift;
    const bw = rx * 0.24;
    const bBase = bw * squash;
    const bRise = r * 0.22;
    ctx.beginPath();
    ctx.ellipse(bx, by, bw, bBase, 0, 0, Math.PI);
    ctx.ellipse(bx, by, bw, bRise, 0, Math.PI, Math.PI * 2);
    ctx.closePath();
    const bell = ctx.createRadialGradient(bx - bw * 0.35, by - bRise * 0.6, r * 0.02, bx, by - bRise * 0.2, bw * 1.1);
    bell.addColorStop(0, "#ffffff");
    bell.addColorStop(0.35, star ? "#ffffff" : "#e3e9ef");
    bell.addColorStop(1, star ? shade(color, -0.2) : "#6d7a87");
    ctx.fillStyle = bell;
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(bx, by, bw, bBase, 0, 0, Math.PI);
    ctx.lineWidth = Math.max(0.75, r * 0.03);
    ctx.strokeStyle = "rgba(20,26,36,0.55)";
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(bx - bw * 0.25, by - bRise * 0.62, bw * 0.22, bRise * 0.14, -0.3, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    ctx.fill();
  }

  // Strokes the path in hand as the picked-hit ring: a lavender line with a
  // soft glow.
  _strokeMark(width, size) {
    const ctx = this.ctx;
    ctx.lineWidth = width;
    ctx.strokeStyle = DRUM_MARK_CSS(1);
    ctx.shadowColor = DRUM_MARK_CSS(0.9);
    ctx.shadowBlur = Math.max(6, size * 0.55);
    ctx.stroke();
  }

  // The ring around a picked kick bar.
  _markKickBar(d, fade) {
    const ctx = this.ctx;
    const p = this.proj;
    const { scale, y } = p.project(d);
    if (scale <= 0) return;
    const half = p.halfWidthNear * scale * 0.97;
    const h = Math.max(3, 12 * scale);
    const pad = Math.max(2, h * 0.35);
    ctx.save();
    ctx.globalAlpha = fade;
    this._roundedBar(p.centerX - half - pad, y - h / 2 - pad, half * 2 + pad * 2, h + pad * 2, (h + pad * 2) / 2);
    this._strokeMark(Math.max(2, h * 0.22), h * 2);
    ctx.restore();
  }

  // The kick: a bar across all four pads in the kick color, beveled like the
  // beat rungs. The second kick (Expert+) has a dark seam down its middle,
  // so a double-kick run reads at a glance.
  _drawKickBar(d, note, fade) {
    const ctx = this.ctx;
    const p = this.proj;
    const { scale, y } = p.project(d);
    if (scale <= 0) return;
    const half = p.halfWidthNear * scale * 0.97;
    const h = Math.max(3, 12 * scale);
    const x = p.centerX - half;
    const w = half * 2;
    const top = y - h / 2;
    ctx.globalAlpha = fade;
    this._roundedBar(x, top + Math.max(1, h * 0.12), w, h, h / 2);
    ctx.fillStyle = "rgba(0,0,0,0.55)";
    ctx.fill();
    const grad = ctx.createLinearGradient(0, top, 0, top + h);
    if (note.star) {
      grad.addColorStop(0, "rgba(250,253,255,0.98)");
      grad.addColorStop(0.45, "rgba(214,230,252,0.94)");
      grad.addColorStop(1, "rgba(150,175,230,0.88)");
    } else {
      grad.addColorStop(0, shade(KICK_COLOR, 0.42));
      grad.addColorStop(0.45, shade(KICK_COLOR, 0.04));
      grad.addColorStop(1, shade(KICK_COLOR, -0.32));
    }
    this._roundedBar(x, top, w, h, h / 2);
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.fillStyle = note.star ? "rgba(255,255,255,0.85)" : "rgba(255,226,196,0.65)";
    ctx.fillRect(x + h / 2, top, w - h, Math.max(1, h * 0.2));
    if (note.doubleKick) {
      ctx.fillStyle = note.star ? "rgba(70,90,140,0.55)" : "rgba(60,20,0,0.55)";
      ctx.fillRect(x + h / 2, y - Math.max(0.75, h * 0.08), w - h, Math.max(1.5, h * 0.16));
    }
    ctx.globalAlpha = 1;
  }

  _paintGemCap(x, y, r, kind, color = null) {
    const ctx = this.ctx;
    const hopo = kind === 'hopo';
    const tap = kind === 'tap';
    const ellipse = (cy, rx, ry) => {
      ctx.beginPath();
      ctx.ellipse(x, cy, rx, ry, 0, 0, Math.PI * 2);
    };
    // Both solid note types have white caps; HOPOs add the bright halo.
    // Taps use a hollow, translucent cap with a bright outline.
    if (!tap) {
      ellipse(y - r * 0.365, r * 0.43, r * 0.155);
      // The cap's seat: a deep shade of the note rather than black.
      ctx.fillStyle = hopo ? '#e5f4ff' : color ? shade(color, -0.5) : '#18202a';
      ctx.fill();
    }
    if (hopo) this._paintHopoGlow(x, y - r * 0.4, r);
    const cap = ctx.createLinearGradient(0, y - r * 0.53, 0, y - r * 0.27);
    cap.addColorStop(0, tap ? 'rgba(235,250,255,0.25)' : '#ffffff');
    cap.addColorStop(0.5, tap ? 'rgba(235,250,255,0.08)' : hopo ? '#ffffff' : '#f1f4f6');
    cap.addColorStop(1, tap ? 'rgba(235,250,255,0.12)' : hopo ? '#dceeff' : '#bbc6ce');
    ctx.save();
    if (hopo) {
      ctx.shadowColor = '#ffffff';
      ctx.shadowBlur = r * 0.55;
    }
    ellipse(y - r * 0.4, r * (hopo ? 0.46 : 0.38), r * (hopo ? 0.15 : 0.12));
    ctx.fillStyle = cap;
    ctx.fill();
    if (tap) {
      ctx.strokeStyle = 'rgba(220,245,255,0.85)';
      ctx.lineWidth = r * 0.04;
      ctx.stroke();
    }
    ctx.restore();
  }

  // A broad white bloom remains legible as the cached sprite shrinks into the
  // distance. Painted once per HOPO sprite, including star-power variants.
  _paintHopoGlow(x, y, r) {
    const ctx = this.ctx;
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(r * 0.95, r * 0.52);
    const bloom = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    bloom.addColorStop(0, 'rgba(255,255,255,0.95)');
    bloom.addColorStop(0.3, 'rgba(255,255,255,0.7)');
    bloom.addColorStop(0.62, 'rgba(230,247,255,0.25)');
    bloom.addColorStop(1, 'rgba(230,247,255,0)');
    ctx.fillStyle = bloom;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
  }

  // Rounded-rect path for the open-note bar; falls back to a plain rect where
  // roundRect is unavailable.
  _roundedBar(x, y, w, h, r) {
    const ctx = this.ctx;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, Math.min(r, h / 2));
    else ctx.rect(x, y, w, h);
  }

  _traceStarPath(x, y, w, h, points = STAR_POINTS) {
    const ctx = this.ctx;
    ctx.beginPath();
    for (let i = 0; i < points.length; i++) {
      const [px, py] = points[i];
      const sx = x + px * w;
      const sy = y + py * h;
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    ctx.closePath();
  }

  // A low, hard-edged star: vertical walls under planar ramps leading into
  // the black circular cap rim. Rotate in the board plane before projection.
  _drawStarGem(x, y, r, color, kind = "strum", rotation = 0) {
    const ctx = this.ctx;
    const tap = kind === "tap";
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    const points = STAR_POINTS.map(([px, py]) => [px * cos - py * sin, px * sin + py * cos]);
    const trace = (offset, width, depth) => this._traceStarPath(x, y + r * offset, r * width, r * depth, points);
    const polygon = (vertices) => {
      ctx.beginPath();
      vertices.forEach(([px, py], i) => {
        if (i === 0) ctx.moveTo(x + px * r, y + py * r);
        else ctx.lineTo(x + px * r, y + py * r);
      });
      ctx.closePath();
    };
    const faces = points.map(([ax, ay], i) => {
      const [bx, by] = points[(i + 1) % points.length];
      return { ax, ay, bx, by, index: i, depth: ay + by };
    }).sort((a, b) => a.depth - b.depth);
    ctx.save();
    ctx.lineJoin = "miter";
    ctx.miterLimit = 3;

    if (!tap) {
      trace(0.15, 1.09, 0.47);
      ctx.fillStyle = "rgba(0,0,0,0.65)";
      ctx.fill();
      trace(0.085, 1.06, 0.46);
      ctx.fillStyle = "#899ba7";
      ctx.fill();
      for (const { ax, ay, bx, by } of faces) {
        polygon([[ax * 1.06, ay * 0.46], [bx * 1.06, by * 0.46],
          [bx * 1.06, by * 0.46 + 0.085], [ax * 1.06, ay * 0.46 + 0.085]]);
        ctx.fillStyle = ax + bx < 0 ? "#c5d7df" : "#829cae";
        ctx.fill();
      }
      trace(0, 1.06, 0.46);
      ctx.fillStyle = "#dce7ec";
      ctx.fill();
      trace(-0.012, 1.015, 0.443);
      ctx.fillStyle = "#11171c";
      ctx.fill();
    } else {
      trace(0.035, 1.06, 0.46);
      ctx.fillStyle = rgba(color, 0.05);
      ctx.fill();
      ctx.lineWidth = r * 0.025;
      ctx.strokeStyle = rgba(color, 0.78);
      ctx.stroke();
    }

    // Each arm is one continuous ramp. Its two inner corners rise toward
    // the rim together; splitting it down the middle would create a ridge.
    const rimRadius = 0.387;
    const rimDepth = 0.1953;
    const rimY = -0.1259;
    const tipY = -0.075;
    const valleyY = tipY + (rimY - tipY)
      * (1 - 0.52 * Math.cos(Math.PI / 5)) / (1 - rimRadius);
    const topY = (index) => index % 2 === 0 ? tipY : valleyY;
    for (const { ax, ay, bx, by, index } of faces) {
      polygon([[ax, ay * 0.44 + topY(index)], [bx, by * 0.44 + topY(index + 1)],
        [bx, by * 0.44 - 0.012], [ax, ay * 0.44 - 0.012]]);
      ctx.fillStyle = tap ? rgba(color, 0.12) : shade(color, ax + bx < 0 ? -0.32 : -0.55);
      ctx.fill();
    }

    const arms = [0, 2, 4, 6, 8].map((index) => ({
      tip: points[index],
      left: points[(index + points.length - 1) % points.length],
      right: points[(index + 1) % points.length],
    })).sort((a, b) => a.tip[1] - b.tip[1]);
    for (const { tip, left, right } of arms) {
      const angle = Math.atan2(tip[1], tip[0]);
      const leftAngle = angle - Math.PI / 5;
      const rightAngle = angle + Math.PI / 5;
      ctx.beginPath();
      ctx.moveTo(x + left[0] * r, y + (left[1] * 0.44 + valleyY) * r);
      ctx.lineTo(x + tip[0] * r, y + (tip[1] * 0.44 + tipY) * r);
      ctx.lineTo(x + right[0] * r, y + (right[1] * 0.44 + valleyY) * r);
      ctx.lineTo(x + Math.cos(rightAngle) * rimRadius * r, y + (Math.sin(rightAngle) * rimDepth + rimY) * r);
      // Terminate the entire ramp flush against the circular black rim.
      ctx.ellipse(x, y + rimY * r, rimRadius * r, rimDepth * r, 0, rightAngle, leftAngle, true);
      ctx.closePath();
      const light = -tip[0] * 0.2 - tip[1] * 0.08;
      ctx.fillStyle = tap ? rgba(shade(color, 0.15), 0.2) : shade(color, light);
      ctx.fill();
      if (!tap) {
        ctx.lineWidth = r * 0.009;
        ctx.strokeStyle = ctx.fillStyle;
        ctx.stroke();
      }
    }

    // Seat the cap low while keeping its round top visible above the ramps.
    ctx.translate(x, y - r * 0.17);
    ctx.scale(1, 1.4);
    this._paintGemCap(0, r * 0.36, r * 0.9, kind);
    ctx.restore();
  }

  // Throw a short-lived spark burst up from a lane's strike button on a hit.
  _spawnHitBurst(lane, songTime) {
    const fx = this.effectProfile;
    if (this._particles.length > fx.particleCap) return; // safety cap on heavy charts
    const p = this.proj;
    const { scale, y } = p.project(0);
    const x = p.centerX + (p.laneCenterNear(lane) - p.centerX) * scale;
    const color = this.laneColors[lane] || "#ffffff";
    const count = fx.particleCount;
    for (let i = 0; i < count; i++) {
      // Mostly upward (toward the horizon), with spread.
      const ang = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 0.9;
      const spd = (fx.particleSpeed + Math.random() * fx.particleSpeedJitter) * scale;
      this._particles.push({
        x,
        y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        born: songTime,
        life: fx.particleLife + Math.random() * fx.particleLifeJitter,
        r: (2 + Math.random() * 2.5) * scale,
        color,
      });
    }
  }

  // Advance + draw live particles against the audio clock. Particles outside
  // their lifetime (including after a seek backward) are dropped.
  _drawParticles(songTime) {
    if (!this._particles.length) return;
    const ctx = this.ctx;
    const g = 700; // gravity pulling sparks back down
    const alive = [];
    for (const pt of this._particles) {
      const e = songTime - pt.born;
      if (e < 0 || e > pt.life) continue;
      const x = pt.x + pt.vx * e;
      const y = pt.y + pt.vy * e + 0.5 * g * e * e;
      const a = 1 - e / pt.life;
      ctx.globalAlpha = a;
      ctx.beginPath();
      ctx.arc(x, y, pt.r * (0.5 + a * 0.5), 0, Math.PI * 2);
      ctx.fillStyle = pt.color;
      ctx.fill();
      alive.push(pt);
    }
    ctx.globalAlpha = 1;
    this._particles = alive;
  }

  // Spawn a flame jet rising from a lane's strike button on a hit. Like the
  // Guitar Hero fret flames: an obvious tongue of fire shooting up the highway
  // that makes a clean hit unmistakable. Decorative, so callers skip it under
  // reduced motion. Stacking flames on rapid hits reads as a sustained blaze.
  _spawnFlame(lane, songTime) {
    const fx = this.effectProfile;
    // Safety cap on dense charts: evict the OLDEST flame, never the new one —
    // the freshest hit is exactly the fire the player needs to see.
    if (this._flames.length >= fx.flameCap) this._flames.shift();
    this._flames.push({
      lane,
      born: songTime,
      life: fx.flameLife,
      seed: Math.random() * 1000,
      sprite: (Math.random() * FLAME_SPRITE_VARIANTS) | 0,
    });
  }

  // Prerendered flame textures, built once and scaled at draw time. Each
  // sprite has a broad root and asymmetric tongues, with amber edges around
  // a bright core. A soft bottom mask seats the root on the fret without a
  // rounded droplet hanging below it. Variants share the same root position.
  _flameSprites() {
    if (this._flameSpriteCache) return this._flameSpriteCache;
    const W = 240;
    const H = 400;
    // Deterministic per-variant RNG (LCG) so the cached sprites are stable.
    const rngFor = (seed) => () =>
      (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;

    // A twisting tongue with a flat root, a full shoulder and a fine tip.
    const lick = (c, x, baseY, h, w, lean, stops) => {
      const tipX = x + lean;
      const tipY = baseY - h;
      const grad = c.createLinearGradient(0, baseY, 0, tipY);
      for (const [o, col] of stops) grad.addColorStop(o, col);
      c.fillStyle = grad;
      c.beginPath();
      c.moveTo(x - w * 0.5, baseY);
      c.bezierCurveTo(
        x - w * 0.7, baseY - h * 0.34,
        x + lean - w * 0.32, baseY - h * 0.52,
        tipX, tipY
      );
      c.bezierCurveTo(
        x + lean + w * 0.56, baseY - h * 0.62,
        x + w * 0.26, baseY - h * 0.32,
        x + w * 0.5, baseY
      );
      c.closePath();
      c.fill();
    };

    this._flameSpriteCache = [0, 1, 2, 3].map((variant) => {
      const rng = rngFor(0x9e3779b9 + variant * 7919);
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      const c = canvas.getContext("2d");
      const cx = W / 2;
      const baseY = H * 0.94;

      // Warm light connects the individual tongues at their root.
      const mass = c.createRadialGradient(cx, baseY - H * 0.05, 0, cx, baseY - H * 0.05, W * 0.42);
      mass.addColorStop(0, "rgba(255,140,30,0.55)");
      mass.addColorStop(0.6, "rgba(255,90,12,0.28)");
      mass.addColorStop(1, "rgba(220,50,0,0)");
      c.save();
      c.translate(cx, baseY - H * 0.05);
      c.scale(1, 0.55);
      c.translate(-cx, -(baseY - H * 0.05));
      c.fillStyle = mass;
      c.beginPath();
      c.arc(cx, baseY - H * 0.05, W * 0.42, 0, Math.PI * 2);
      c.fill();
      c.restore();

      // A row of licks across the base: center tallest, edges shorter and
      // leaning outward, each jittered so the silhouette is ragged.
      const offsets = [-0.28, -0.14, 0.015, 0.15, 0.28];
      const licks = offsets.map((off) => {
        const x = cx + (off + (rng() - 0.5) * 0.05) * W;
        const center = 1 - Math.min(1, Math.abs(off) * 2.6); // 1 center → ~0.3 edge
        const h = H * (0.34 + 0.49 * center) * (0.88 + rng() * 0.18);
        const w = W * (0.24 + rng() * 0.08);
        const lean = off * W * 0.38 + (rng() - 0.5) * W * 0.2;
        return { x, h, w, lean, center };
      });

      const outerStops = [[0, "rgba(255,155,24,0.9)"], [0.45, "rgba(255,110,12,0.85)"], [0.8, "rgba(255,70,8,0.6)"], [1, "rgba(255,60,0,0)"]];
      const midStops = [[0, "rgba(255,240,150,0.98)"], [0.4, "rgba(255,195,55,0.9)"], [0.8, "rgba(255,145,20,0.65)"], [1, "rgba(255,100,10,0)"]];
      const coreStops = [[0, "rgba(255,255,240,1)"], [0.45, "rgba(255,245,190,0.95)"], [1, "rgba(255,205,80,0)"]];

      for (const l of licks) lick(c, l.x, baseY, l.h, l.w, l.lean, outerStops);
      for (const l of licks) lick(c, l.x, baseY, l.h * 0.86, l.w * 0.7, l.lean * 0.85, midStops);
      for (const l of licks) {
        if (l.center < 0.55) continue; // only the tall middle licks get a hot core
        lick(c, l.x, baseY, l.h * 0.64, l.w * 0.48, l.lean * 0.65, coreStops);
      }

      // White-hot seat where the fire erupts.
      const seat = c.createRadialGradient(cx, baseY, 0, cx, baseY, W * 0.2);
      seat.addColorStop(0, "rgba(255,255,248,0.95)");
      seat.addColorStop(0.5, "rgba(255,225,160,0.55)");
      seat.addColorStop(1, "rgba(255,190,90,0)");
      c.save();
      c.translate(cx, baseY);
      c.scale(1, 0.5);
      c.translate(-cx, -baseY);
      c.fillStyle = seat;
      c.beginPath();
      c.arc(cx, baseY, W * 0.2, 0, Math.PI * 2);
      c.fill();
      c.restore();

      const rootMask = c.createLinearGradient(0, 0, 0, H);
      rootMask.addColorStop(0, "rgba(0,0,0,1)");
      rootMask.addColorStop(0.88, "rgba(0,0,0,1)");
      rootMask.addColorStop(0.95, "rgba(0,0,0,0)");
      rootMask.addColorStop(1, "rgba(0,0,0,0)");
      c.globalCompositeOperation = "destination-in";
      c.fillStyle = rootMask;
      c.fillRect(0, 0, W, H);

      return canvas;
    });
    return this._flameSpriteCache;
  }

  // Draw + cull the live flame jets against the audio clock. Each flame is a
  // prerendered texture over a lane-tinted base glow, animated by a tight
  // fast-attack envelope: snapped to full force almost instantly, stretching
  // as it fades, with a slight sway. A seek backward leaves born > songTime,
  // which is culled like any expired flame.
  _drawFlames(songTime) {
    if (!this._flames.length) return;
    const ctx = this.ctx;
    const p = this.proj;
    const fx = this.effectProfile;
    const sprites = this._flameSprites();
    const { scale, y: strikeY } = p.project(0);
    const r = p.gemRadiusNear * scale;
    // The sprite root sits on the button's upper face; its transparent bottom
    // padding must not pull it upward as the flame stretches.
    const baseY = strikeY - r * 0.12;
    const alive = [];
    ctx.save();
    ctx.globalCompositeOperation = "lighter"; // additive: fire builds on itself
    for (const f of this._flames) {
      const e = songTime - f.born;
      if (e < 0 || e > f.life) continue;
      alive.push(f);
      const prog = e / f.life;
      // Envelope: snap up fast, ease out — the shape of a flame puff. The
      // quick attack is what keeps the hit feedback feeling tight.
      const attack = smoothstep(0, 0.07, prog);
      const env = (0.65 + 0.35 * attack) * (1 - smoothstep(0.22, 1, prog));
      const x = p.centerX + (p.laneCenterNear(f.lane) - p.centerX) * scale;
      const laneColor = this.laneColors[f.lane] || "#ffffff";

      // Lane-tinted glow seated on the button, so the fire keeps a lane identity.
      const bgRadius = r * fx.flameGlow;
      const bg = ctx.createRadialGradient(x, baseY, 0, x, baseY, bgRadius);
      bg.addColorStop(0, `rgba(255,220,140,${0.42 * env})`);
      bg.addColorStop(0.45, rgba(laneColor, 0.2 * env));
      bg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = bg;
      ctx.beginPath();
      ctx.arc(x, baseY, bgRadius, 0, Math.PI * 2);
      ctx.fill();

      const sprite = sprites[f.sprite];
      // Stretch upward through the decay instead of shrinking into a puff.
      // Width stays tied to the fret so taller flames don't spill across lanes.
      const flick = 0.5 + 0.5 * Math.sin(songTime * 33 + f.seed * 2.1);
      const h = r * fx.flameHeight * (0.64 + 0.28 * attack + 0.16 * prog) * (0.97 + 0.06 * flick);
      const w = r * (2.05 - 0.32 * prog);
      const sway = Math.sin(songTime * 23 + f.seed) * r * 0.09 * env;
      const blend = 0.18 + 0.3 * flick;
      ctx.globalAlpha = env * (1 - blend);
      ctx.drawImage(sprite, x + sway - w / 2, baseY - h * 0.94, w, h);
      const alt = sprites[(f.sprite + 2) % sprites.length];
      const h2 = h * 1.06;
      const w2 = w * 0.94;
      ctx.globalAlpha = env * blend;
      ctx.drawImage(alt, x - sway * 0.6 - w2 / 2, baseY - h2 * 0.94, w2, h2);
      ctx.globalAlpha = 1;
    }
    ctx.restore();
    this._flames = alive;
  }

  // The strike zone: fret buttons at the near plane where notes are hit.
  _drawStrikeZone(songTime) {
    const ctx = this.ctx;
    const p = this.proj;
    const { scale, y } = p.project(0);

    const FLASH = 0.12;
    if (this.instrument === "drums") {
      // The kick line under the pads lights up on each kick.
      const kickAt = this.hitFlash.get("kick");
      const kick =
        kickAt !== undefined && songTime - kickAt >= 0 && songTime - kickAt < FLASH * 1.4
          ? 1 - (songTime - kickAt) / (FLASH * 1.4)
          : 0;
      if (kick > 0) {
        const half = p.halfWidthNear * scale;
        const h = Math.max(4, p.gemRadiusNear * scale * 0.34);
        ctx.save();
        ctx.globalAlpha = kick;
        ctx.shadowColor = KICK_COLOR;
        ctx.shadowBlur = h * 3;
        this._roundedBar(p.centerX - half, y - h / 2, half * 2, h, h / 2);
        const glow = ctx.createLinearGradient(0, y - h / 2, 0, y + h / 2);
        glow.addColorStop(0, shade(KICK_COLOR, 0.3));
        glow.addColorStop(1, KICK_COLOR);
        ctx.fillStyle = glow;
        ctx.fill();
        ctx.restore();
      }
    }
    if (this.playMode) this._drawOverstrum(songTime, y, scale);
    for (let lane = 0; lane < this.laneCount; lane++) {
      const x = p.centerX + (p.laneCenterNear(lane) - p.centerX) * scale;
      const sustaining = this._sustainLanes.has(lane);
      const flashAt = this.hitFlash.get(lane);
      const flash =
        flashAt !== undefined && songTime - flashAt >= 0 && songTime - flashAt < FLASH
          ? 1 - (songTime - flashAt) / FLASH
          : 0;
      // Play mode: a fret the player holds is lit, hit or not.
      const down = this.playMode && !!this._playHeld?.lanes[lane];
      const lit = sustaining || flash > 0 || down;
      // A sustain breathes gently instead of sitting at a flat brightness.
      const sustainPulse = sustaining
        ? this.reduceMotion
          ? 0.16
          : 0.16 + 0.1 * Math.sin(songTime * 5 + lane * 1.3)
        : 0;
      this._drawFretButton(
        lane,
        x,
        y,
        lit,
        Math.max(flash, sustainPulse, down ? 0.3 : 0)
      );
    }
  }

  // Play mode: a wrong strum or pad flashes the strike line red.
  _drawOverstrum(songTime, y, scale) {
    const e = songTime - this._overAt;
    if (!(e >= 0 && e < OVERSTRUM_LIFE)) return;
    const p = this.proj;
    const k = 1 - e / OVERSTRUM_LIFE;
    const half = p.halfWidthNear * scale * 1.04;
    const h = p.gemRadiusNear * scale * 1.5;
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = k * k;
    const grad = ctx.createLinearGradient(0, y - h / 2, 0, y + h / 2);
    grad.addColorStop(0, "rgba(255,70,82,0)");
    grad.addColorStop(0.5, "rgba(255,70,82,0.8)");
    grad.addColorStop(1, "rgba(255,70,82,0)");
    ctx.fillStyle = grad;
    this._roundedBar(p.centerX - half, y - h / 2, half * 2, h, h / 2);
    ctx.fill();
    ctx.restore();
  }

  // Strike zone painted into the static layer: the fret buttons sit in a
  // recessed plate across the board, with a soft light pool behind them and a
  // faint baseline fully below the button row. No glowing bar through the
  // buttons — the plate grounds them instead. The buttons are drawn on top
  // each frame.
  _paintStrikePlate() {
    const ctx = this.ctx;
    const p = this.proj;
    const { scale, y } = p.project(0);
    const r = p.gemRadiusNear * scale;
    const half = p.halfWidthNear * scale;
    const x0 = p.centerX - half;
    const w = half * 2;
    const plateH = r * 1.3;
    const top = y - plateH / 2;
    ctx.save();

    // A soft pool of light behind the buttons, grounding the plate like a
    // stage light. Kept faint so it never competes with the notes.
    const pool = ctx.createRadialGradient(
      p.centerX, y, r * 0.5,
      p.centerX, y, half * 1.25
    );
    pool.addColorStop(0, "rgba(140,175,255,0.13)");
    pool.addColorStop(0.55, "rgba(130,165,240,0.05)");
    pool.addColorStop(1, "rgba(130,165,240,0)");
    ctx.save();
    ctx.translate(p.centerX, y);
    ctx.scale(1, (r * 2.6) / (half * 1.25));
    ctx.translate(-p.centerX, -y);
    ctx.fillStyle = pool;
    ctx.beginPath();
    ctx.arc(p.centerX, y, half * 1.25, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Plate body: a recessed strip darker than the board, soft-edged top and
    // bottom...
    const body = ctx.createLinearGradient(0, top - r * 0.12, 0, top + plateH + r * 0.12);
    body.addColorStop(0, "rgba(4,6,11,0)");
    body.addColorStop(0.18, "rgba(4,6,11,0.74)");
    body.addColorStop(0.82, "rgba(4,6,11,0.74)");
    body.addColorStop(1, "rgba(4,6,11,0)");
    ctx.fillStyle = body;
    ctx.fillRect(x0, top - r * 0.12, w, plateH + r * 0.24);

    // ...and fading out toward the board edges (alpha mask).
    ctx.globalCompositeOperation = "destination-in";
    const mask = ctx.createLinearGradient(x0, 0, x0 + w, 0);
    mask.addColorStop(0, "rgba(0,0,0,0)");
    mask.addColorStop(0.14, "rgba(0,0,0,1)");
    mask.addColorStop(0.86, "rgba(0,0,0,1)");
    mask.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = mask;
    ctx.fillRect(x0, 0, w, p.height);
    ctx.globalCompositeOperation = "source-over";

    // Drums: the kick line runs across the plate behind the pads.
    if (this.instrument === "drums") {
      const h = Math.max(3, r * 0.26);
      this._roundedBar(x0 + r * 0.2, y - h / 2, w - r * 0.4, h, h / 2);
      ctx.fillStyle = rgba(KICK_COLOR, 0.42);
      ctx.fill();
      this._roundedBar(x0 + r * 0.2, y - h / 2, w - r * 0.4, Math.max(1, h * 0.3), h / 2);
      ctx.fillStyle = rgba(shade(KICK_COLOR, 0.5), 0.35);
      ctx.fill();
    }

    // Baseline: a faint light line fully below the button row, marking the
    // near edge of the plate without touching the buttons.
    const base = ctx.createLinearGradient(x0, 0, x0 + w, 0);
    base.addColorStop(0, "rgba(190,210,255,0)");
    base.addColorStop(0.5, "rgba(190,210,255,0.2)");
    base.addColorStop(1, "rgba(190,210,255,0)");
    ctx.fillStyle = base;
    ctx.fillRect(x0, top + plateH, w, 1);
    ctx.restore();
  }

  // Blit a prerendered fret-button sprite. The hit flash cross-fades the lit
  // (glow = 0) sprite toward the glow = 1 variant so the flash still ramps
  // smoothly without re-running the gradient/shadow painter every frame.
  _drawFretButton(lane, x, y, lit, glow = 0) {
    const ctx = this.ctx;
    const base = this._buttonSprite(lane, lit ? "lit" : "unlit");
    const size = base.half * 2;
    ctx.drawImage(base.canvas, x - base.half, y - base.half, size, size);
    if (lit && glow > 0) {
      const hot = this._buttonSprite(lane, "glow");
      ctx.globalAlpha = Math.min(1, glow);
      ctx.drawImage(hot.canvas, x - hot.half, y - hot.half, hot.half * 2, hot.half * 2);
      ctx.globalAlpha = 1;
    }
  }

  _buttonSprite(lane, variant) {
    if (!this._buttonSprites) this._buttonSprites = new Map();
    const key = `${lane}|${variant}`;
    let sprite = this._buttonSprites.get(key);
    if (sprite) return sprite;
    const p = this.proj;
    const r = p.gemRadiusNear * p.project(0).scale;
    // Include the soft halo without allocating a large mostly empty texture.
    const half = Math.ceil(r * 2.75);
    const dpr = this._dpr || 1;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = Math.max(1, Math.round(half * 2 * dpr));
    const spriteCtx = canvas.getContext("2d");
    spriteCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const prev = this.ctx;
    this.ctx = spriteCtx;
    try {
      this._paintFretButton(
        half,
        half,
        r,
        this.laneColors[lane],
        variant !== "unlit",
        variant === "glow" ? 1 : 0
      );
    } finally {
      this.ctx = prev;
    }
    sprite = { canvas, half };
    this._buttonSprites.set(key, sprite);
    return sprite;
  }

  // Classic circular fret targets: a colored outer ring, metallic shoulder,
  // and a dark central button that lights up while the sustain is held.
  _paintFretButton(x, y, r, color, lit, glow = 0) {
    const ctx = this.ctx;
    const ellipse = (cy, rx, ry) => {
      ctx.beginPath();
      ctx.ellipse(x, cy, rx, ry, 0, 0, Math.PI * 2);
    };
    ctx.save();
    ellipse(y + r * 0.14, r * 1.07, r * 0.41);
    ctx.fillStyle = '#030509';
    ctx.fill();
    if (lit) {
      ctx.shadowColor = color;
      ctx.shadowBlur = r * (0.75 + glow * 0.65);
    }
    ellipse(y, r * 1.04, r * 0.4);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.shadowBlur = 0;
    const metal = ctx.createLinearGradient(0, y - r * 0.4, 0, y + r * 0.4);
    metal.addColorStop(0, '#c5d2dc');
    metal.addColorStop(0.3, '#677787');
    metal.addColorStop(0.65, '#d5e1e9');
    metal.addColorStop(1, '#46515e');
    ellipse(y - r * 0.02, r * 0.86, r * 0.32);
    ctx.fillStyle = metal;
    ctx.fill();
    ellipse(y - r * 0.035, r * 0.68, r * 0.255);
    ctx.fillStyle = '#060a10';
    ctx.fill();
    const button = ctx.createLinearGradient(0, y - r * 0.3, 0, y + r * 0.2);
    button.addColorStop(0, lit ? shade(color, 0.55) : '#3d4650');
    button.addColorStop(0.5, lit ? color : '#19212a');
    button.addColorStop(1, lit ? shade(color, -0.2) : '#0b1018');
    ellipse(y - r * 0.075, r * 0.59, r * 0.2);
    ctx.fillStyle = button;
    ctx.fill();
    ctx.lineWidth = Math.max(1, r * 0.028);
    ctx.strokeStyle = lit ? shade(color, 0.7) : '#62707b';
    ctx.stroke();
    ctx.restore();
  }
}
