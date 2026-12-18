// The vocals stage. Notes scroll right to left past a now line, the melody
// drawn as one line: thick where a note is held, a thin curve on to the
// next (a slide bends at full width), harmonies as their own lines in their
// own colors, talky words dashed, star power silver. The lead's syllables
// sit over its notes, and the phrase being sung is in big karaoke letters
// below. Words with no pitches (a .chart's lyrics) run along the middle. A
// stem picked on the stage runs along the lane behind the melody.
//
// The pitch scale is fixed for the whole song, so notes never change size;
// between phrases the lane pans, when the next phrase sits off to one side,
// to center it.
//
// It takes the highway renderer's calls (GameEngine and HighwayPreview drive
// it the same way) and ignores the ones that are only about a fret board.

import { FRET_COLORS, OPEN_NOTE_COLOR } from "../data/notePalette.js";
import { drawStemWave } from "./stemDraw.js";

// Seconds as the "ticks" drawStemWave walks: the stage is laid out in seconds.
const SECONDS = { tickToSeconds: (s) => s, secondsToTick: (s) => s };

// Seconds of song shown right of the now line.
const LOOK_AHEAD = 4.2;
// The now line, across the stage.
const NOW_AT = 0.22;
// Semitones the lane shows: the widest phrase, kept within these.
const MIN_SPAN = 13;
const MAX_SPAN = 30;
// A band shorter than this (CSS px) shows only the phrase being sung.
const SHORT_BAND = 240;
// Semitones kept clear above and below a phrase.
const MARGIN = 1.5;
// How long a pan between phrases takes, in seconds.
const PAN_SECONDS = 0.6;
const SUNG = "#ffe26f";
const OUTLINE = "rgba(6,9,18,0.9)";

const LOOKS = {
  lead: { body: FRET_COLORS[3], light: "#bfe0ff" },
  harm2: { body: FRET_COLORS[4], light: "#ffd9b8" },
  harm3: { body: OPEN_NOTE_COLOR, light: "#e7d6ff" },
};
const STAR_LOOK = { body: "#dce8f7", light: "#ffffff" };

// The app's selection purple, as on a dark stage.
const MARK_COLOR = "#b4befe";
const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));
const ease = (k) => 1 - Math.pow(1 - clamp(k, 0, 1), 3);
const smooth = (k) => {
  const t = clamp(k, 0, 1);
  return t * t * (3 - 2 * t);
};
const lerp = (a, b, k) => a + (b - a) * k;

function alpha(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

// First index whose note ends at or after `time` (notes are time sorted and
// rarely overlap, so the start time is a fine key with some slack).
function firstFrom(notes, time) {
  let lo = 0;
  let hi = notes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (notes[mid].time < time) lo = mid + 1;
    else hi = mid;
  }
  while (lo > 0 && notes[lo - 1].end >= time) lo -= 1;
  return lo;
}

function firstAt(times, time) {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const lookOf = (line, note) => (note.star ? STAR_LOOK : LOOKS[line.id] || LOOKS.lead);

export class VocalsRenderer {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.kind = "vocals";
    this.instrument = "vocals";
    this.zMax = options.zMax ?? 1;
    // A band: one of several vocals stacked across the top of a compare.
    this.band = Boolean(options.band);
    this.reduceMotion = false;
    this.playMode = false;
    this._fixedSize = options.fixedSize
      ? {
          width: Math.max(1, Math.round(options.fixedSize.width)),
          height: Math.max(1, Math.round(options.fixedSize.height)),
          dpr: Math.max(0.05, Number(options.fixedSize.dpr) || 1),
        }
      : null;
    this.notes = [];
    this._beatTimes = [];
    this._beatStrength = null;
    this.vocals = null;
    this._phrases = [];
    this._lines = [];
    this._pans = [];
    this._span = MIN_SPAN;
    this._noteTube = 16;
    this.cssWidth = 0;
    this.cssHeight = 0;
    this._dpr = 1;
    this._lastTime = null;
    this._sparks = [];
    this._textWidths = new Map();
    this._lineLayouts = new Map();
    this.resize();
    // Words are measured in the app's fonts; once they load, measure again.
    if (typeof document !== "undefined") {
      document.fonts?.ready?.then(() => {
        if (!this.ctx) return;
        this._clearTextCaches();
        if (this._lastTime != null) this.draw(this._lastTime);
      });
    }
  }

  // ── The highway renderer's calls ──────────────────────────────────────
  setReduceMotion(on) {
    this.reduceMotion = Boolean(on);
    if (this.reduceMotion) this.clearEffects();
  }
  clearEffects() {
    this._sparks.length = 0;
  }
  setInstrument() {}
  // Band mode is a compact stage: no room reserved for a stage label, karaoke
  // scaled to the band's height.
  setBand(on) {
    const next = Boolean(on);
    if (next === this.band) return;
    this.band = next;
    this._layout();
    this._clearTextCaches();
    if (this._lastTime != null) this.draw(this._lastTime);
  }
  // The lyrics editor's picked note, by its start time; drawn with a ring.
  setMarkedNote(time) {
    this._marked = Number.isFinite(time) ? time : null;
  }
  // The lead note (its start time) under a point on the canvas, in CSS px,
  // counting the word drawn over it; null where there's none.
  hitTest(x, y, time = this._lastTime ?? 0) {
    const lead = this.vocals?.lines?.find((line) => line.id === "lead");
    if (!lead || !this.box) return null;
    const b = this.box;
    const reach = Math.max(10, this._noteTube || b.tube);
    let best = null;
    let bestScore = Infinity;
    for (let i = firstFrom(lead.notes, time - b.nowX / b.pps - 1); i < lead.notes.length; i += 1) {
      const note = lead.notes[i];
      const x1 = this._x(note.time, time);
      if (x1 > b.W) break;
      const x2 = Math.max(x1 + 6, this._x(note.end, time));
      if (x < x1 - 6 || x > x2 + 6) continue;
      const ny = this._y(note.pitch);
      // The word sits above its note.
      const dy = y < ny ? Math.max(0, ny - y - reach * 1.8) : y - ny;
      if (dy > reach) continue;
      const score = dy + (x < x1 ? x1 - x : x > x2 ? x - x2 : 0);
      if (score < bestScore) {
        bestScore = score;
        best = note.time;
      }
    }
    return best;
  }
  setNotes(notes) {
    this.notes = notes || [];
  }
  setBeatTimes(times, strengths = null) {
    this._beatTimes = times || [];
    this._beatStrength = strengths;
  }
  setStarPhrases() {}
  setSoloPhrases() {}
  setDrumRolls() {}
  setDrumFills() {}
  // The stem picked on the stage (stemGraph.js), drawn flat along the lane.
  setStemGraph(graph, offsetSeconds = 0, style = "ribbon", wave = null) {
    this._stem = graph ? { graph, offset: Number(offsetSeconds) || 0, wave: wave || null } : null;
    this._stemStyle = style;
  }
  stemFading() {
    return false;
  }
  setPerspective(zMax) {
    this.zMax = zMax;
  }
  setPlayMode(on) {
    this.playMode = Boolean(on);
  }
  setPlayStar() {}
  flashOverstrum() {}
  flashLane() {}
  dispose() {
    this.ctx = null;
  }

  setVocals(vocals) {
    if (vocals === this.vocals) return;
    this.vocals = vocals || null;
    this._phrases = (vocals?.lead?.phrases || []).filter((phrase) => phrase.syllables.length);
    // Harmonies under the lead.
    this._lines = [...(vocals?.lines || [])].sort((a, c) => (a.id === "lead" ? 1 : 0) - (c.id === "lead" ? 1 : 0));
    this._sparks.length = 0;
    this._planPans();
    this._clearTextCaches();
  }

  _clearTextCaches() {
    this._textWidths.clear();
    this._lineLayouts.clear();
  }

  // The lane's view for each phrase. The scale fits the widest phrase; a
  // phrase that fits in the view already there keeps it, one that doesn't
  // gets the view centered on it.
  _planPans() {
    this._pans = [];
    const vocals = this.vocals;
    if (!vocals?.pitched) return;
    const spans = [];
    for (const phrase of vocals.lead.phrases) {
      let lo = Infinity;
      let hi = -Infinity;
      for (const line of vocals.lines) {
        const notes = line.notes;
        for (let i = firstFrom(notes, phrase.start - 0.01); i < notes.length; i += 1) {
          const note = notes[i];
          if (note.time > phrase.end + 0.01) break;
          if (note.pitch == null) continue;
          lo = Math.min(lo, note.pitch);
          hi = Math.max(hi, note.pitch);
        }
      }
      if (lo !== Infinity) spans.push({ phrase, lo, hi });
    }
    if (!spans.length) {
      const pitches = vocals.lead.notes.filter((note) => note.pitch != null).map((note) => note.pitch);
      if (!pitches.length) return;
      const lo = Math.min(...pitches);
      const hi = Math.max(...pitches);
      this._span = clamp(hi - lo + MARGIN * 2, MIN_SPAN, MAX_SPAN);
      this._pans = [{ at: -Infinity, from: (lo + hi) / 2, to: (lo + hi) / 2 }];
      return;
    }
    const widest = Math.max(...spans.map(({ lo, hi }) => hi - lo));
    const span = clamp(widest + MARGIN * 2, MIN_SPAN, MAX_SPAN);
    this._span = span;
    const half = span / 2 - MARGIN;
    let center = (spans[0].lo + spans[0].hi) / 2;
    this._pans.push({ at: -Infinity, from: center, to: center });
    let previous = spans[0].phrase;
    for (const { phrase, lo, hi } of spans.slice(1)) {
      const next = (lo + hi) / 2;
      // Small drifts stay put; a phrase that's off to one side or doesn't
      // fit gets the view centered on it.
      if (lo < center - half || hi > center + half || Math.abs(next - center) > span * 0.18) {
        // In the rest between the phrases; with no rest, across the join.
        const gap = phrase.start - previous.end;
        const at = gap >= PAN_SECONDS ? previous.end + Math.min(0.15, gap - PAN_SECONDS) : previous.end - (PAN_SECONDS - Math.max(0, gap)) / 2;
        this._pans.push({ at, from: center, to: next });
        center = next;
      }
      previous = phrase;
    }
  }

  // The pitch at the lane's middle at `time`.
  _centerAt(time) {
    const pans = this._pans;
    if (!pans.length) return 60;
    let lo = 0;
    let hi = pans.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (pans[mid].at <= time) lo = mid;
      else hi = mid - 1;
    }
    const pan = pans[lo];
    if (pan.at === -Infinity || this.reduceMotion) return pan.to;
    return lerp(pan.from, pan.to, smooth((time - pan.at) / PAN_SECONDS));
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
    if (w === this.cssWidth && h === this.cssHeight && dpr === this._dpr) return;
    this.cssWidth = w;
    this.cssHeight = h;
    this._dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._layout();
    this._clearTextCaches();
  }

  _layout() {
    const W = this.cssWidth;
    const H = this.cssHeight;
    const band = this.band;
    // A short band shows only the line being sung: no room for the next one.
    const short = band && H < SHORT_BAND;
    // The stage's label and stem chips sit over the top edge; a band has just
    // its small corner chip.
    const top = band ? Math.min(30, H * 0.2) : Math.max(56, H * 0.12);
    const lyricSize = band ? clamp(H * 0.085, 15, 32) : clamp(H * 0.064, 18, 46);
    const nextY = H - Math.max(lyricSize * 0.95, band ? 18 : 24);
    const mainY = short ? H - lyricSize * 0.95 - 8 : nextY - lyricSize * 1.28;
    const laneBottom = Math.max(top + (band ? 56 : 80), mainY - lyricSize * (band ? 1.1 : 1.3));
    const laneH = laneBottom - top;
    const tube = clamp(laneH / 16, band ? 8 : 10, 28);
    const nowX = W * NOW_AT;
    this.box = {
      W,
      H,
      top,
      laneH,
      laneBottom,
      tube,
      nowX,
      pad: tube * 0.9,
      pps: (W - nowX) / LOOK_AHEAD,
      lyricSize,
      mainY,
      nextY,
      short,
    };
    this._grads = this.ctx ? this._makeGradients() : null;
  }

  // Star power's wash, `star` (0-1) strong. Only its fades need a new one.
  _wash(star) {
    const b = this.box;
    const wash = this.ctx.createLinearGradient(0, b.top, 0, b.laneBottom);
    wash.addColorStop(0, "rgba(150,225,255,0)");
    wash.addColorStop(0.5, `rgba(150,225,255,${0.1 * star})`);
    wash.addColorStop(1, "rgba(150,225,255,0)");
    return wash;
  }

  // The stage's fixed gradients, made once for each size.
  _makeGradients() {
    const ctx = this.ctx;
    const b = this.box;
    const past = ctx.createLinearGradient(0, 0, b.nowX, 0);
    past.addColorStop(0, "rgba(0,0,0,0.95)");
    past.addColorStop(0.35, "rgba(0,0,0,0.75)");
    past.addColorStop(1, "rgba(0,0,0,0)");
    const edge = Math.min(80, b.W * 0.08);
    const future = ctx.createLinearGradient(b.W - edge, 0, b.W, 0);
    future.addColorStop(0, "rgba(0,0,0,0)");
    future.addColorStop(1, "rgba(0,0,0,1)");
    const soft = b.pad * 1.2;
    const above = ctx.createLinearGradient(0, b.top - b.pad * 0.5, 0, b.top - b.pad * 0.5 + soft);
    above.addColorStop(0, "rgba(0,0,0,1)");
    above.addColorStop(1, "rgba(0,0,0,0)");
    const below = ctx.createLinearGradient(0, b.laneBottom + b.pad * 0.5 - soft, 0, b.laneBottom + b.pad * 0.5);
    below.addColorStop(0, "rgba(0,0,0,0)");
    below.addColorStop(1, "rgba(0,0,0,1)");
    const wash = this._wash(1);
    const now = ctx.createLinearGradient(0, b.top - b.pad * 0.5, 0, b.laneBottom + b.pad * 0.5);
    now.addColorStop(0, "rgba(255,255,255,0)");
    now.addColorStop(0.5, "rgba(255,255,255,0.45)");
    now.addColorStop(1, "rgba(255,255,255,0)");
    return { past, future, edge, above, below, soft, wash, now };
  }

  // ── Drawing ───────────────────────────────────────────────────────────
  draw(time) {
    const ctx = this.ctx;
    if (!ctx || !this.box) return;
    const b = this.box;
    ctx.clearRect(0, 0, b.W, b.H);
    const vocals = this.vocals;
    if (!vocals) return;
    const jumped = this._lastTime == null || Math.abs(time - this._lastTime) > 0.75;
    if (jumped || time < this._lastTime) this._sparks.length = 0;
    this._center = this._centerAt(time);
    // Notes are as tall as the lane allows, but never much taller than a
    // semitone step, so a wide song's neighbors stay apart.
    this._noteTube = clamp(this._semitone() * 1.5, this.band ? 8 : 10, b.tube);
    const star = this._starAmount(time);

    const lines = this._lines;
    this._drawBack(time, star);
    for (const line of lines) this._drawRibbon(line, time);
    this._drawMarked(time);
    this._drawWords(time);
    this._drawPercussion(time);
    this._fadeEdges();
    this._drawNowMark(time, lines);
    if (!jumped && time > this._lastTime) this._spawnSparks(this._lastTime, time, lines);
    this._drawSparks(time);
    this._drawKaraoke(time);
    this._lastTime = time;
  }

  // A ring around the editor's picked note.
  _drawMarked(time) {
    if (this._marked == null) return;
    const lead = this.vocals.lines.find((line) => line.id === "lead");
    const note = lead?.notes.find((n) => Math.abs(n.time - this._marked) < 1e-3);
    if (!note) return;
    const ctx = this.ctx;
    const x1 = this._x(note.time, time);
    const x2 = Math.max(x1 + 0.5, this._x(note.end, time));
    if (x2 < 0 || x1 > this.box.W) return;
    const y = this._y(note.pitch);
    const r = this._noteTube * 0.6 + 5;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x1 - r, y - r, x2 - x1 + r * 2, r * 2, r);
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = MARK_COLOR;
    ctx.shadowColor = MARK_COLOR;
    ctx.shadowBlur = 8;
    ctx.stroke();
    ctx.restore();
  }

  _x(seconds, time) {
    return this.box.nowX + (seconds - time) * this.box.pps;
  }

  _semitone() {
    const b = this.box;
    return (b.laneH - b.pad * 2) / this._span;
  }

  _y(pitch) {
    const b = this.box;
    const mid = b.top + b.laneH / 2;
    if (pitch == null) return mid;
    return mid - (pitch - this._center) * this._semitone();
  }

  // How much a star phrase is lighting the lane (0-1), fading at its ends.
  _starAmount(time) {
    for (const phrase of this.vocals.lead.phrases) {
      if (!phrase.star) continue;
      if (time < phrase.start - 0.3) break;
      if (time <= phrase.end + 0.3) {
        return Math.min(clamp((time - phrase.start + 0.3) / 0.3, 0, 1), clamp((phrase.end + 0.3 - time) / 0.3, 0, 1));
      }
    }
    return 0;
  }

  _stroke(path, width, style, dy = 0) {
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.moveTo(path[0][0], path[0][1] + dy);
    for (let i = 1; i < path.length; i += 1) ctx.lineTo(path[i][0], path[i][1] + dy);
    ctx.lineWidth = width;
    ctx.strokeStyle = style;
    ctx.stroke();
  }

  _drawPercussion(time) {
    const line = this.vocals.lines.find((entry) => entry.percussion?.length);
    if (!line) return;
    const ctx = this.ctx;
    const b = this.box;
    const r = b.tube * 0.45;
    const y = b.laneBottom - r - 4;
    const from = time - b.nowX / b.pps;
    for (const hit of line.percussion) {
      if (hit.time < from) continue;
      if (hit.time > time + LOOK_AHEAD) break;
      const x = this._x(hit.time, time);
      ctx.beginPath();
      ctx.arc(x, y, r + 2, 0, Math.PI * 2);
      ctx.fillStyle = OUTLINE;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = hit.time <= time ? "#fff3b8" : FRET_COLORS[2];
      ctx.fill();
    }
  }

  // The lane fades out to the left of the now line and in at the right edge.
  _fadeEdges() {
    const ctx = this.ctx;
    const b = this.box;
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    const { past, future, edge, above, below, soft } = this._grads;
    ctx.fillStyle = past;
    ctx.fillRect(0, b.top - b.tube, b.nowX, b.laneH + b.tube * 2);
    ctx.fillStyle = future;
    ctx.fillRect(b.W - edge, b.top - b.tube, edge, b.laneH + b.tube * 2);
    // The bands soften at the lane's top and bottom (notes stay clear of
    // them).
    ctx.fillStyle = above;
    ctx.fillRect(0, b.top - b.pad * 0.5, b.W, soft);
    ctx.fillStyle = below;
    ctx.fillRect(0, b.laneBottom + b.pad * 0.5 - soft, b.W, soft);
    ctx.restore();
  }

  // Where a line is singing now: on a note, its pitch; along a slide,
  // partway. With `glide`, between notes it drifts from the last pitch to
  // the next one.
  _pitchNow(line, time, glide) {
    const notes = line.notes;
    const i = firstFrom(notes, time);
    for (let j = Math.max(0, i - 1); j < Math.min(notes.length, i + 2); j += 1) {
      const note = notes[j];
      if (time >= note.time && time <= note.end) return { y: this._y(note.pitch), note, on: true };
      const prev = note.from;
      if (prev && time > prev.end && time < note.time) {
        const k = (time - prev.end) / Math.max(0.001, note.time - prev.end);
        return { y: lerp(this._y(prev.pitch), this._y(note.pitch), k), note, on: true };
      }
    }
    if (!glide) return null;
    let before = null;
    let after = null;
    for (let j = Math.max(0, i - 2); j < notes.length; j += 1) {
      const note = notes[j];
      if (note.end < time) before = note;
      else if (note.time > time) {
        after = note;
        break;
      }
    }
    if (!before && !after) return null;
    if (!before) return { y: this._y(after.pitch), note: after, on: false };
    if (!after) return { y: this._y(before.pitch), note: before, on: false };
    const k = smooth((time - before.end) / Math.max(0.001, after.time - before.end));
    return { y: lerp(this._y(before.pitch), this._y(after.pitch), k), note: k < 0.5 ? before : after, on: false };
  }

  // A small burst where a note starts on the now line.
  _spawnSparks(from, to, lines) {
    if (this.reduceMotion || to - from > 0.25) return;
    const b = this.box;
    for (const line of lines) {
      const notes = line.notes;
      for (let i = firstFrom(notes, from); i < notes.length; i += 1) {
        const note = notes[i];
        if (note.time > to) break;
        if (note.time <= from || note.slide || note.talky) continue;
        const look = lookOf(line, note);
        const y = this._y(note.pitch);
        for (let k = 0; k < 6; k += 1) {
          const angle = Math.PI * (0.6 + (k / 5) * 0.8) + Math.sin(note.time * 37 + k) * 0.15;
          const speed = b.tube * (4.5 + ((k * 7 + Math.floor(note.time * 13)) % 4));
          this._sparks.push({ born: note.time, x: b.nowX, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, color: k % 2 ? look.light : look.body });
        }
      }
    }
    if (this._sparks.length > 160) this._sparks.splice(0, this._sparks.length - 160);
  }

  _drawSparks(time) {
    const ctx = this.ctx;
    const life = 0.38;
    let keep = 0;
    for (const spark of this._sparks) {
      const age = time - spark.born;
      if (age < 0 || age > life) continue;
      this._sparks[keep++] = spark;
      const k = age / life;
      const x = spark.x + spark.vx * age;
      const y = spark.y + spark.vy * age + 140 * age * age;
      const r = Math.max(1.5, 4 * (1 - k));
      ctx.globalAlpha = 1 - k * k;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = spark.color;
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    this._sparks.length = keep;
  }

  // No board: the stage shows through, with bars as dotted lines and beats
  // as dots along the bottom; a cool wash in star power.
  _drawBack(time, star) {
    const ctx = this.ctx;
    const b = this.box;
    if (star > 0) {
      ctx.fillStyle = star === 1 ? this._grads.wash : this._wash(star);
      ctx.fillRect(0, b.top, b.W, b.laneH);
    }
    const times = this._beatTimes;
    const from = time - b.nowX / b.pps;
    const to = time + LOOK_AHEAD;
    if (this._stem) {
      ctx.save();
      ctx.globalAlpha = this.band ? 0.6 : 0.85;
      drawStemWave(ctx, this._stem, this._stemStyle, SECONDS, (s) => this._x(s, time), from, to, b.top + b.pad * 0.5, b.laneH - b.pad, true);
      ctx.restore();
    }
    for (let i = firstAt(times, from); i < times.length && times[i] <= to; i += 1) {
      const strong = (this._beatStrength?.[i] || 1) > 1;
      const x = Math.round(this._x(times[i], time));
      ctx.fillStyle = strong ? "rgba(255,255,255,0.12)" : "rgba(255,255,255,0.08)";
      if (strong) for (let y = b.top; y < b.laneBottom; y += 7) ctx.fillRect(x - 1, y, 2, 2);
      else ctx.fillRect(x - 1, b.laneBottom - 2, 2, 2);
    }
  }

  // The melody as one line: each note a thick stretch, joined to the next
  // within a phrase by a thin curve.
  _drawRibbon(line, time) {
    const ctx = this.ctx;
    const b = this.box;
    const notes = line.notes;
    const harmony = line.id !== "lead";
    const w = this._noteTube * (harmony ? 0.42 : 0.6);
    const from = time - b.nowX / b.pps - 1;
    const to = time + LOOK_AHEAD + 1;
    const paint = (lit) => {
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      let prev = null;
      for (let i = firstFrom(notes, from); i < notes.length; i += 1) {
        const note = notes[i];
        if (note.time > to) break;
        const look = lookOf(line, note);
        const color = lit ? look.light : look.body;
        const x1 = this._x(note.time, time);
        const x2 = Math.max(x1 + 0.5, this._x(note.end, time));
        const y = this._y(note.pitch);
        if (prev && note.time - prev.end < 0.8) {
          const px = this._x(prev.end, time);
          const py = this._y(prev.pitch);
          const mx = (px + x1) / 2;
          const slide = Boolean(note.from);
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.bezierCurveTo(mx, py, mx, y, x1, y);
          ctx.lineWidth = slide ? w : Math.max(1.5, w * 0.28);
          ctx.strokeStyle = slide ? color : alpha(look.body, lit ? 0.9 : 0.65);
          ctx.stroke();
        }
        if (note.talky) {
          ctx.setLineDash([w * 0.5, w * 1.1]);
          this._stroke([[x1, y], [x2, y]], w, color);
          ctx.setLineDash([]);
        } else {
          this._stroke([[x1, y], [x2, y]], w * 2.4, alpha(look.body, lit ? 0.22 : 0.14));
          this._stroke([[x1, y], [x2, y]], w, color);
        }
        prev = note;
      }
    };
    ctx.save();
    ctx.beginPath();
    ctx.rect(b.nowX, 0, b.W - b.nowX, b.H);
    ctx.clip();
    paint(false);
    ctx.restore();
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, b.nowX, b.H);
    ctx.clip();
    paint(true);
    ctx.restore();
  }

  // The lead's syllables, written just over their notes.
  _drawWords(time) {
    const ctx = this.ctx;
    const b = this.box;
    const notes = this.vocals.lead.notes;
    const size = Math.round(clamp(b.laneH * 0.05, this.band ? 10 : 11, 17));
    const font = `600 ${size}px Inter, system-ui, sans-serif`;
    ctx.font = font;
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    const lift = this._noteTube * 0.6 + 6;
    let right = -Infinity;
    for (let i = firstFrom(notes, time - b.nowX / b.pps - 1); i < notes.length; i += 1) {
      const note = notes[i];
      if (note.time > time + LOOK_AHEAD + 0.5) break;
      if (note.slide || note.hidden || !note.text) continue;
      const text = note.text + (note.joinNext && !note.hyphen ? "-" : "");
      const x = Math.max(this._x(note.time, time), right + 4);
      const width = this._width(text, font);
      right = x + width;
      if (x > b.W) break;
      const active = time >= note.time && time < note.end;
      const sung = time >= note.end;
      ctx.fillStyle = active ? SUNG : sung ? alpha(SUNG, 0.7) : "rgba(235,242,255,0.88)";
      ctx.fillText(text, x - 2, this._y(note.pitch) - lift);
    }
  }

  // The now line: thin, fading at its ends, with a bead at each pitch being
  // sung (the lead's stays out between notes, drifting to the next pitch).
  _drawNowMark(time, lines) {
    const ctx = this.ctx;
    const b = this.box;
    ctx.fillStyle = this._grads.now;
    ctx.fillRect(b.nowX - 1, b.top - b.pad * 0.5, 2, b.laneH + b.pad);
    for (const line of lines) {
      const lead = line.id === "lead";
      const at = this._pitchNow(line, time, lead);
      if (!at) continue;
      const look = lookOf(line, at.note);
      const r = this._noteTube * (lead ? 0.42 : 0.32);
      const y = at.y;
      ctx.beginPath();
      ctx.arc(b.nowX, y, r + 2.5, 0, Math.PI * 2);
      ctx.fillStyle = at.on ? look.light : "rgba(255,255,255,0.25)";
      ctx.fill();
      ctx.beginPath();
      ctx.arc(b.nowX, y, r, 0, Math.PI * 2);
      ctx.fillStyle = at.on ? "#ffffff" : OUTLINE;
      ctx.fill();
    }
  }

  _width(text, font) {
    const key = font + "\u0000" + text;
    let width = this._textWidths.get(key);
    if (width == null) {
      this.ctx.font = font;
      width = this.ctx.measureText(text).width;
      this._textWidths.set(key, width);
    }
    return width;
  }

  // A phrase set in one line at `size`: each syllable's left and right edge.
  _lineLayout(phrase, size) {
    let byPhrase = this._lineLayouts.get(phrase);
    if (!byPhrase) {
      byPhrase = new Map();
      this._lineLayouts.set(phrase, byPhrase);
    }
    let layout = byPhrase.get(size);
    if (layout) return layout;
    const font = `800 ${size}px "Baloo 2", Fredoka, system-ui, sans-serif`;
    let text = "";
    const items = [];
    phrase.syllables.forEach((syllable, index) => {
      const left = this._width(text, font);
      text += syllable.text;
      const right = this._width(text, font);
      items.push({ ...syllable, left, right });
      if (!syllable.joinNext && index < phrase.syllables.length - 1) text += " ";
    });
    layout = { font, text, items, width: this._width(text, font) };
    byPhrase.set(size, layout);
    return layout;
  }

  // The phrase in big letters, filling with color as it's sung, and the next
  // one under it. When a phrase ends the next one slides up into its place.
  _drawKaraoke(time) {
    const b = this.box;
    const phrases = this._phrases;
    if (!phrases.length) return;
    // The phrase in the main slot: the one being sung, else the next one.
    let index = phrases.findIndex((phrase) => time < phrase.end + 0.15);
    if (index < 0) {
      // Past the last phrase: it fades out where it was.
      const last = phrases[phrases.length - 1];
      const fade = 1 - clamp((time - last.end - 0.15) / 0.6, 0, 1);
      if (fade > 0) this._karaokeLine(last, time, b.mainY, b.lyricSize, fade, true);
      return;
    }
    const main = phrases[index];
    const previous = phrases[index - 1];
    const promoted = previous ? previous.end + 0.15 : -Infinity;
    const k = this.reduceMotion ? 1 : ease((time - promoted) / 0.32);
    const nextSize = b.lyricSize * 0.64;
    const singing = time >= main.start - 0.1;
    if (b.short) {
      // One line in the one slot: the old phrase fades out as the new one in.
      if (previous && k < 1) this._karaokeLine(previous, time, b.mainY, b.lyricSize, 1 - k, true);
      this._karaokeLine(main, time, b.mainY, b.lyricSize, k * (singing ? 1 : 0.75), singing);
    } else {
      if (previous && k < 1) {
        this._karaokeLine(previous, time, b.mainY - b.lyricSize * 0.7 * k, b.lyricSize, 1 - k, true);
      }
      this._karaokeLine(main, time, lerp(b.nextY, b.mainY, k), lerp(nextSize, b.lyricSize, k), lerp(0.5, singing ? 1 : 0.75, k), singing);
      const next = phrases[index + 1];
      if (next) this._karaokeLine(next, time, b.nextY, nextSize, 0.45 * k, false);
    }
    // Before a phrase that follows a long rest, three dots count it in.
    const rest = main.start - (previous ? previous.end : 0);
    const left = main.start - time;
    if (!singing && rest > 2.5 && left < 1.6 && left > 0) {
      this._countIn(left, b.mainY - b.lyricSize * 0.95);
    }
  }

  _karaokeLine(phrase, time, y, size, opacity, live) {
    if (opacity <= 0.01) return;
    const ctx = this.ctx;
    const b = this.box;
    const maxWidth = b.W * 0.9;
    let fontSize = Math.round(size);
    let layout = this._lineLayout(phrase, fontSize);
    if (layout.width > maxWidth) {
      fontSize = Math.max(12, Math.floor(fontSize * (maxWidth / layout.width)));
      layout = this._lineLayout(phrase, fontSize);
    }
    const left = (b.W - layout.width) / 2;
    ctx.save();
    ctx.globalAlpha = opacity;
    ctx.font = layout.font;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(3, fontSize * 0.18);
    ctx.strokeStyle = OUTLINE;
    ctx.strokeText(layout.text, left, y);
    ctx.fillStyle = live ? "#ffffff" : "rgba(255,255,255,0.9)";
    ctx.fillText(layout.text, left, y);
    // How far the singing has got through the line.
    let wipe = 0;
    if (live) {
      for (const item of layout.items) {
        if (time >= item.end) wipe = item.right;
        else if (time >= item.time) {
          wipe = item.left + (item.right - item.left) * clamp((time - item.time) / Math.max(0.05, item.end - item.time), 0, 1);
          break;
        } else break;
      }
    }
    if (wipe > 0) {
      ctx.beginPath();
      ctx.rect(left - 4, y - fontSize, wipe + 4, fontSize * 2);
      ctx.clip();
      ctx.fillStyle = phrase.star ? "#bff0ff" : SUNG;
      ctx.fillText(layout.text, left, y);
    }
    ctx.restore();
  }

  _countIn(left, y) {
    const ctx = this.ctx;
    const b = this.box;
    const r = clamp(b.lyricSize * 0.13, 3, 7);
    for (let i = 0; i < 3; i += 1) {
      // The dots go out one by one as the phrase gets close.
      const on = left > (2 - i) * 0.5;
      const x = b.W / 2 + (i - 1) * r * 4;
      ctx.beginPath();
      ctx.arc(x, y, r + 2, 0, Math.PI * 2);
      ctx.fillStyle = OUTLINE;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = on ? SUNG : "rgba(255,255,255,0.18)";
      ctx.fill();
    }
  }
}
