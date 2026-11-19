#!/usr/bin/env node
// Case generator for the engine parity test: realistic and adversarial play-throughs of a chart, as case files
// for runCs.cjs / runJs.mjs (see FORMAT.md section 2).
//
//   node scripts/yarg-engine/fuzz.mjs --chart <songDir> --instrument FiveFretGuitar --difficulty Expert
//        --seed 1 --model sloppy --out <dir> [--count 5] [--scope mixed|whole|window|practice]
//        [--frames mixed|steady60|steady144|jitter|hitch|aligned] [--chart-all]
//
// Models: perfect, sloppy, hopo (guitar: legato/partial strums; drums: rolls), mash, edge, or "all" (cycles).
// Everything is derived from the seed with a private PRNG, so a seed always gives the same cases. The chart is read
// with the JS loader (note times only); the cases themselves run through both engines.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { playExtra, EXTRA_MODELS } from "./fuzzExtra.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const YARG = path.join(HERE, "..", "..", "src", "lib", "play", "yarg");
const imp = (rel) => import(pathToFileURL(path.join(YARG, rel)).href);

const { loadSongChart } = await imp("chart/loadSongChart.js");
const { Instrument, Difficulty } = await imp("instrumentEnums.js");
const { EnginePreset } = await imp("game/presets/enginePreset.js");

export const BASIC_MODELS = ["perfect", "sloppy", "hopo", "mash", "edge"];
export const MODELS = [...BASIC_MODELS, ...EXTRA_MODELS];

// ---------------------------------------------------------------------------------------------------------------
// PRNG (splitmix32 seeding, xoshiro128**)

function hashSeed(...parts) {
  const h = crypto.createHash("sha256").update(parts.join("\u0000")).digest();
  return [h.readUInt32LE(0), h.readUInt32LE(4), h.readUInt32LE(8), h.readUInt32LE(12)];
}

export class Rng {
  constructor(...parts) { this.s = hashSeed(...parts); }
  u32() {
    const s = this.s;
    const rotl = (x, k) => ((x << k) | (x >>> (32 - k))) >>> 0;
    const result = Math.imul(rotl(Math.imul(s[1], 5) >>> 0, 7), 9) >>> 0;
    const t = (s[1] << 9) >>> 0;
    s[2] ^= s[0]; s[3] ^= s[1]; s[1] ^= s[2]; s[0] ^= s[3];
    s[2] ^= t; s[3] = rotl(s[3], 11);
    for (let i = 0; i < 4; i++) s[i] >>>= 0;
    return result;
  }
  next() { return this.u32() / 4294967296; }
  range(a, b) { return a + (b - a) * this.next(); }
  int(a, b) { return a + Math.floor(this.next() * (b - a + 1)); }
  chance(p) { return this.next() < p; }
  pick(arr) { return arr[Math.floor(this.next() * arr.length)]; }
  normal(mean = 0, sd = 1) {
    const u = Math.max(this.next(), 1e-12);
    return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * this.next());
  }
  weighted(items) {
    const total = items.reduce((a, [, w]) => a + w, 0);
    let x = this.next() * total;
    for (const [v, w] of items) { x -= w; if (x < 0) return v; }
    return items[items.length - 1][0];
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Floating point helpers

const f64 = new Float64Array(1);
const i64 = new BigInt64Array(f64.buffer);
export function nextUp(x) {
  if (Number.isNaN(x) || x === Infinity) return x;
  if (x === 0) return Number.MIN_VALUE;
  f64[0] = x;
  i64[0] += x > 0 ? 1n : -1n;
  return f64[0];
}
export function nextDown(x) { return -nextUp(-x); }
const r6 = (x) => Math.round(x * 1e6) / 1e6;

// ---------------------------------------------------------------------------------------------------------------
// Song reading

const songCache = new Map();

export function readSong(songDir, instrumentName, difficultyName) {
  const key = `${songDir}|${instrumentName}|${difficultyName}`;
  if (songCache.has(key)) return songCache.get(key);
  const chartBytes = new Uint8Array(fs.readFileSync(path.join(songDir, "notes.chart")));
  const iniFile = path.join(songDir, "song.ini");
  const iniBytes = fs.existsSync(iniFile) ? new Uint8Array(fs.readFileSync(iniFile)) : null;
  const { songChart } = loadSongChart({ chartBytes, iniText: iniBytes });
  const drums = instrumentName === "ProDrums" || instrumentName === "FourLaneDrums";
  const inst = Instrument[instrumentName];
  const track = drums ? songChart.getDrumsTrack(inst) : songChart.getFiveFretTrack(inst);
  const diff = track.getDifficulty(Difficulty[difficultyName]);
  const notes = diff.notes.map((n) => {
    const o = { time: n.time, tick: n.tick, timeLength: n.timeLength, tickLength: n.tickLength, type: n.type, flags: n.flags };
    if (drums) {
      o.pad = n.pad;
      o.kickLane = !!n.isKickLane;
      o.activator = !!n.isStarPowerActivator;
      o.pads = [n.pad, ...n.childNotes.map((c) => c.pad)];
      o.padTypes = [n.type, ...n.childNotes.map((c) => c.type)];
    } else {
      o.mask = n.noteMask;
      o.fret = n.fret;
      o.disjoint = !!n.isDisjoint;
      o.extended = !!n.isExtendedSustain;
      o.childLens = n.childNotes.map((c) => c.timeLength);
      o.chord = n.childNotes.length > 0;
    }
    return o;
  });
  const sections = (songChart.sections ?? []).map((s) => s.tick).filter((t) => typeof t === "number");
  const rec = {
    notes,
    drums,
    syncTrack: songChart.syncTrack,
    sections,
    phrases: diff.phrases.map((p) => ({ type: p.type, time: p.time, end: p.time + p.timeLength, tick: p.tick, tickEnd: p.tick + p.tickLength })),
    resolution: songChart.syncTrack.resolution,
    endTime: notes.length ? Math.max(...notes.map((n) => n.time + n.timeLength)) : 0,
  };
  songCache.set(key, rec);
  return rec;
}

// ---------------------------------------------------------------------------------------------------------------
// Input building

const ACT = { Fret1: 0, StrumUp: 6, StrumDown: 7, Whammy: 8, StarPower: 9 };
// DrumsAction: Drum1..4 = red, yellow tom, blue tom, green tom; Cymbal1..3 = yellow, blue, green cymbal; Kick; Wildcard.
const PAD_TO_ACTION = { 0: 7, 1: 0, 2: 1, 3: 2, 4: 3, 5: 4, 6: 5, 7: 6, 9: 13 };
const TOM_TO_CYMBAL = { 1: 4, 2: 5, 3: 6, 4: 1, 5: 2, 6: 3 };

class Out {
  constructor() { this.events = []; this.anchors = []; this.seq = 0; }
  push(t, a, v, arrive) {
    const e = { t, a, v };
    if (arrive !== undefined && arrive !== null) e.arrive = arrive;
    e.__s = this.seq++;
    this.events.push(e);
  }
  anchor(t) { this.anchors.push(t); }
}

// Tracks which frets are held so presses and releases come out as the controller would send them.
class Frets {
  constructor(out, round) { this.out = out; this.held = 0; this.last = -Infinity; this.round = round; }
  set(t, mask, arrive) {
    t = Math.max(t, this.last);
    for (let b = 0; b < 5; b++) {
      const bit = 1 << b;
      if ((this.held & bit) && !(mask & bit)) this.out.push(this.round(t), b, false, arrive);
    }
    for (let b = 0; b < 5; b++) {
      const bit = 1 << b;
      if (!(this.held & bit) && (mask & bit)) this.out.push(this.round(t), b, true, arrive);
    }
    this.held = mask & 31;
    this.last = t;
  }
}

function hitWindowEdges(instrumentName, speed) {
  const drums = instrumentName === "ProDrums" || instrumentName === "FourLaneDrums";
  const preset = drums ? EnginePreset.Default.drums : EnginePreset.Default.fiveFretGuitar;
  const hw = preset.hitWindow.create();
  hw.scale = speed;
  const full = hw.calculateHitWindow(0);
  return { front: hw.getFrontEnd(full), back: hw.getBackEnd(full), lane: hw.laneAutohitWindow };
}

function strum(out, rng, t, round, hold, arrive) {
  const a = rng.chance(0.85) ? ACT.StrumDown : ACT.StrumUp;
  out.push(round(t), a, true, arrive);
  out.push(round(t + (hold ?? rng.range(0.02, 0.07))), a, false, arrive);
}

function whammy(out, rng, t0, t1, round) {
  const rate = rng.range(0.02, 0.06);
  const f = rng.range(2, 8);
  for (let t = t0; t < t1; t += rate) out.push(round(t), ACT.Whammy, r6(0.5 + 0.5 * Math.sin(t * f)));
  out.push(round(t1), ACT.Whammy, 0);
}

const lowerBits = (mask) => {
  let hi = -1;
  for (let b = 0; b < 5; b++) if (mask & (1 << b)) hi = b;
  return hi <= 0 ? 0 : (1 << hi) - 1;
};

function guitarNotes(ctx) { return ctx.notes.filter((n) => n.time >= ctx.t0 - 0.5 && n.time <= ctx.t1 + 0.5); }

function guitarPlay(ctx, model) {
  const { rng, out, round } = ctx;
  const frets = new Frets(out, round);
  const notes = guitarNotes(ctx);
  const edges = ctx.edges;
  let pendingRelease = null;
  let prevHitT = -10;
  let prevIdx = -1;

  const flushRelease = (beforeT) => {
    if (pendingRelease !== null && pendingRelease < beforeT) { frets.set(pendingRelease, 0); pendingRelease = null; }
  };

  for (let k = 0; k < notes.length; k++) {
    const note = notes[k];
    const first = prevIdx < 0;
    const T = note.time;
    const fm = note.mask & 31;
    const lead = rng.range(0.015, 0.035);
    const lenEnd = note.timeLength > 0 ? note.time + note.timeLength : null;

    if (model === "perfect") {
      const t = T + Math.max(-0.03, Math.min(0.03, rng.normal(0, 0.012)));
      flushRelease(t - lead);
      frets.set(t - lead, fm);
      const needStrum = note.type === 0 || first;
      if (needStrum) strum(out, rng, t, round);
      if (lenEnd !== null) pendingRelease = lenEnd - rng.range(0.01, 0.05);
      prevHitT = t;
    } else if (model === "sloppy") {
      if (rng.chance(0.06)) { prevIdx = k; continue; }
      let err = rng.weighted([[() => rng.normal(0, 0.035), 70], [() => rng.range(-0.2, 0.2), 15], [() => rng.normal(0, 0.08), 15]])();
      const t = T + err;
      let mask = fm;
      if (rng.chance(0.08)) mask = rng.int(1, 31);
      else if (rng.chance(0.08)) mask ^= 1 << rng.int(0, 4);
      else if (rng.chance(0.1)) mask |= lowerBits(fm);
      if (ctx.extendedMask && ctx.extendedUntil > T) mask |= ctx.extendedMask;
      mask &= 31;
      flushRelease(t - lead);
      const mode = rng.weighted([["normal", 55], ["strumFirst", 15], ["fretAfter", 15], ["fretDuring", 15]]);
      const strummed = note.type === 0 || first || rng.chance(0.5);
      if (!strummed) {
        frets.set(t, mask);
      } else if (mode === "normal") {
        frets.set(t - lead, mask);
        strum(out, rng, t, round);
      } else if (mode === "strumFirst") {
        strum(out, rng, t - rng.range(0.01, 0.05), round);
        frets.set(t, mask);
      } else if (mode === "fretAfter") {
        strum(out, rng, t, round);
        frets.set(t + rng.range(0.005, 0.06), mask);
      } else {
        frets.set(t - lead, fm);
        strum(out, rng, t, round);
        frets.set(t + rng.range(0.005, 0.045), mask);
      }
      if (strummed && rng.chance(0.1)) strum(out, rng, t + rng.range(0.02, 0.15), round);
      if (lenEnd !== null) {
        if (rng.chance(0.2)) {
          // early release, maybe re-pressed
          const rt = T + note.timeLength * rng.range(0.1, 0.9);
          frets.set(rt, 0);
          if (rng.chance(0.5)) frets.set(rt + rng.range(0.02, 0.15), mask);
          pendingRelease = lenEnd - 0.02;
        } else if (rng.chance(0.15)) {
          // extended sustain play: keep the sustain fret held while the next notes are played
          const sustainMask = mask;
          ctx.extendedMask = sustainMask;
          ctx.extendedUntil = lenEnd;
          pendingRelease = lenEnd - 0.02;
        } else pendingRelease = lenEnd - rng.range(0.01, 0.05);
        if (rng.chance(0.3)) whammy(out, rng, T + 0.05, lenEnd - 0.05, round);
      }
      if (ctx.extendedMask && ctx.extendedUntil < T) { ctx.extendedMask = 0; }
      prevHitT = t;
    } else if (model === "hopo") {
      const chain = !first && note.type !== 0;
      const e = rng.normal(0, 0.02);
      const t = T + e;
      flushRelease(t - lead);
      if (chain) {
        const slide = rng.chance(0.1) ? rng.pick([-1, 1]) * rng.range(0.08, 0.12) : 0;
        frets.set(t + slide, fm);
        if (rng.chance(0.1)) strum(out, rng, t + slide + rng.range(0.005, 0.03), round);
      } else {
        const m = rng.weighted([["before", 60], ["after", 20], ["during", 20]]);
        if (m === "before") { frets.set(t - lead, fm); strum(out, rng, t, round); }
        else if (m === "after") { strum(out, rng, t, round); frets.set(t + rng.range(0.005, 0.045), fm); }
        else { frets.set(t - lead, fm ^ (rng.chance(0.5) ? 1 << rng.int(0, 4) : 0)); strum(out, rng, t, round); frets.set(t + rng.range(0.005, 0.04), fm); }
      }
      if (lenEnd !== null) pendingRelease = lenEnd - rng.range(0.01, 0.05);
      prevHitT = t;
    } else if (model === "edge") {
      const picks = [T + edges.front, T + edges.back, T];
      const base = rng.pick(picks);
      const variants = [base, nextUp(base), nextDown(base), base + 1e-9, base - 1e-9];
      const t = rng.pick(variants);
      const arrive = rng.chance(0.25) ? t + rng.range(0.005, 0.4) : rng.chance(0.4) ? t : undefined;
      out.anchor(t);
      flushRelease(t - 0.05);
      const sub = rng.weighted([["simul", 25], ["lenStrum", 20], ["lenStrumSmall", 15], ["hopoLen", 15], ["plain", 25]]);
      if (sub === "simul") {
        frets.set(t, fm, arrive);
        out.push(t, rng.chance(0.5) ? ACT.StrumDown : ACT.StrumUp, true, arrive);
        out.push(round(t + 0.04), ACT.StrumDown, false, arrive);
        out.push(round(t + 0.04), ACT.StrumUp, false, arrive);
      } else if (sub === "lenStrum" || sub === "lenStrumSmall") {
        const len = sub === "lenStrum" ? 0.05 : 0.025;
        const d = rng.pick([len, nextUp(len), nextDown(len), len + 1e-9, len - 1e-9]);
        const strumFirst = rng.chance(0.5);
        if (strumFirst) {
          out.push(t, ACT.StrumDown, true, arrive);
          out.push(round(t + 0.04), ACT.StrumDown, false, arrive);
          frets.set(t + d, fm, arrive);
          out.anchor(t + d);
        } else {
          frets.set(t - d, fm, arrive);
          out.anchor(t - d);
          out.push(t, ACT.StrumDown, true, arrive);
          out.push(round(t + 0.04), ACT.StrumDown, false, arrive);
        }
      } else if (sub === "hopoLen") {
        const len = 0.08;
        const d = rng.pick([len, nextUp(len), nextDown(len), len + 1e-9, len - 1e-9]);
        frets.set(t - 0.03, fm, arrive);
        out.push(t, ACT.StrumDown, true, arrive);
        out.push(round(t + 0.03), ACT.StrumDown, false, arrive);
        const nxt = notes[k + 1];
        if (nxt) { frets.set(t + d, nxt.mask & 31, arrive); out.anchor(t + d); }
      } else {
        frets.set(t - 0.03, fm, arrive);
        out.push(t, ACT.StrumDown, true, arrive);
        out.push(round(t + 0.03), ACT.StrumDown, false, arrive);
      }
      if (lenEnd !== null) pendingRelease = rng.pick([lenEnd, nextUp(lenEnd), nextDown(lenEnd), lenEnd - 0.025, lenEnd - 0.025 + 1e-9, lenEnd - 0.025 - 1e-9]);
      out.anchor(T + edges.front);
      out.anchor(T + edges.back);
      prevHitT = t;
    }
    prevIdx = k;
  }
  if (pendingRelease !== null) frets.set(pendingRelease, 0);
  frets.set(Math.max(frets.last + 0.05, (notes.length ? notes[notes.length - 1].time : 0) + 1), 0);
}

function guitarGhosts(ctx, rate) {
  const { rng, out, round } = ctx;
  const n = Math.round((ctx.t1 - ctx.t0) * rate);
  for (let i = 0; i < n; i++) {
    const t = rng.range(ctx.t0, ctx.t1);
    const f = rng.int(0, 4);
    if (rng.chance(0.4)) { out.push(round(t), f, true); out.push(round(t + rng.range(0.03, 0.3)), f, false); }
    else strum(out, rng, t, round);
  }
}

function guitarSp(ctx, rate) {
  const { rng, out, round } = ctx;
  const n = Math.round((ctx.t1 - ctx.t0) * rate);
  const times = [];
  for (let i = 0; i < n; i++) times.push(rng.range(ctx.t0, ctx.t1));
  // also right after star power phrase ends
  const ends = ctx.notes.filter((x) => (x.flags & 4) !== 0 && x.time >= ctx.t0 && x.time <= ctx.t1);
  for (const e of ends) if (rng.chance(0.5)) times.push(e.time + rng.range(0.05, 1.5));
  for (const t of times) { out.push(round(t), ACT.StarPower, true); out.push(round(t + rng.range(0.02, 0.1)), ACT.StarPower, false); }
}

function guitarMash(ctx) {
  const { rng, out, round } = ctx;
  const rate = rng.range(6, 25);
  const n = Math.round((ctx.t1 - ctx.t0) * rate);
  const held = new Set();
  for (let i = 0; i < n; i++) {
    const t = rng.range(ctx.t0, ctx.t1);
    const r = rng.next();
    if (r < 0.5) {
      const f = rng.int(0, 4);
      const v = !held.has(f);
      out.push(round(t), f, rng.chance(0.5) ? v : rng.chance(0.5));
      if (v) held.add(f); else held.delete(f);
    } else if (r < 0.8) strum(out, rng, t, round);
    else if (r < 0.9) out.push(round(t), ACT.Whammy, r6(rng.next()));
    else if (r < 0.95) out.push(round(t), ACT.StarPower, rng.chance(0.5));
    else out.push(round(t), rng.pick([ACT.StrumDown, ACT.StrumUp]), rng.chance(0.5));
  }
}

// ---- drums

const padAction = (pad) => PAD_TO_ACTION[pad];

function velocityFor(rng, padType) {
  if (padType === 1) return r6(rng.range(0.05, 0.3));
  if (padType === 2) return r6(rng.range(0.7, 1));
  return r6(rng.range(0.4, 0.62));
}

function drumsPlay(ctx, model) {
  const { rng, out, round } = ctx;
  const notes = ctx.notes.filter((n) => n.time >= ctx.t0 - 0.5 && n.time <= ctx.t1 + 0.5);
  const edges = ctx.edges;
  const hit = (t, action, v, arrive) => {
    out.push(round(t), action, v, arrive);
    if (rng.chance(0.3)) out.push(round(t + rng.range(0.01, 0.05)), action, 0, arrive);
  };
  for (const note of notes) {
    const T = note.time;
    for (let p = 0; p < note.pads.length; p++) {
      const pad = note.pads[p];
      const ptype = note.padTypes[p];
      let action = padAction(pad);
      if (action === undefined) action = 0;
      if (model === "perfect") {
        const t = T + Math.max(-0.03, Math.min(0.03, rng.normal(0, 0.012)));
        hit(t, action, velocityFor(rng, ptype));
      } else if (model === "sloppy") {
        if (pad === 0 && rng.chance(0.1)) continue; // missing kick
        if (rng.chance(0.06)) continue;
        const t = T + rng.weighted([[() => rng.normal(0, 0.035), 70], [() => rng.range(-0.2, 0.2), 15], [() => rng.normal(0, 0.08), 15]])();
        let a = action;
        if (rng.chance(0.08)) a = rng.pick([0, 1, 2, 3, 4, 5, 6, 7]);
        else if (rng.chance(0.08) && TOM_TO_CYMBAL[pad] !== undefined) a = padAction(TOM_TO_CYMBAL[pad]);
        let v = velocityFor(rng, ptype);
        if (rng.chance(0.08)) v = r6(rng.range(0.02, 0.34));
        else if (rng.chance(0.04)) v = rng.pick([0.35, nextUp(Math.fround(0.35)), nextDown(Math.fround(0.35)), 0.65, 1, 0.01]);
        hit(t, a, v);
        if (rng.chance(0.06)) hit(t + rng.range(0.001, 0.008), padAction(rng.pick([1, 2, 3, 4, 5, 6])), r6(rng.range(0.4, 0.9))); // flam
        if (pad === 0 && rng.chance(0.07)) hit(t + rng.range(0.03, 0.1), 7, r6(rng.range(0.4, 0.9))); // double kick
        if (rng.chance(0.03)) hit(t + rng.range(-0.05, 0.05), 13, 1); // wildcard
      } else if (model === "hopo") {
        // rolls: quick repeats of the same pad around the note
        const t = T + rng.normal(0, 0.015);
        const reps = rng.int(1, 4);
        for (let r = 0; r < reps; r++) hit(t + r * rng.range(0.02, 0.06), action, velocityFor(rng, ptype));
      } else if (model === "edge") {
        const base = rng.pick([T + edges.front, T + edges.back, T]);
        const t = rng.pick([base, nextUp(base), nextDown(base), base + 1e-9, base - 1e-9]);
        const arrive = rng.chance(0.25) ? t + rng.range(0.005, 0.4) : rng.chance(0.4) ? t : undefined;
        const v = rng.pick([0.5, 0.35, nextUp(Math.fround(0.35)), nextDown(Math.fround(0.35)), 0.65, nextUp(Math.fround(0.65)), 1]);
        out.anchor(t);
        out.anchor(T + edges.front);
        out.anchor(T + edges.back);
        hit(t, action, v, arrive);
        if (rng.chance(0.2)) hit(t, action, v, arrive); // identical time and action
      }
    }
  }
}

function drumsExtras(ctx, rate) {
  const { rng, out, round } = ctx;
  const n = Math.round((ctx.t1 - ctx.t0) * rate);
  for (let i = 0; i < n; i++) {
    out.push(round(rng.range(ctx.t0, ctx.t1)), rng.pick([0, 1, 2, 3, 4, 5, 6, 7, 13]), r6(rng.range(0.05, 1)));
  }
}

function drumsMash(ctx) {
  const { rng, out, round } = ctx;
  const n = Math.round((ctx.t1 - ctx.t0) * rng.range(8, 30));
  for (let i = 0; i < n; i++) {
    out.push(round(rng.range(ctx.t0, ctx.t1)), rng.pick([0, 1, 2, 3, 4, 5, 6, 7, 13]), rng.chance(0.2) ? 0 : r6(rng.range(0.02, 1)));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Frames

function makeFrames(kind, rng, t0, t1, anchors) {
  switch (kind) {
    case "steady60": return { start: t0, end: t1, dt: 1 / 60 };
    case "steady144": return { start: t0, end: t1, dt: 1 / 144 };
    case "jitter": {
      const times = [];
      for (let t = t0; t <= t1; t += rng.range(1 / 240, 1 / 30)) times.push(r6(t));
      return times;
    }
    case "hitch": {
      const times = [];
      for (let t = t0; t <= t1; ) {
        times.push(r6(t));
        t += rng.chance(0.004) ? rng.range(0.1, 0.5) : 1 / 60;
      }
      return times;
    }
    case "aligned": {
      const all = [];
      for (let t = t0; t <= t1; t += 1 / 30) all.push(t);
      for (const a of anchors) if (a >= t0 && a <= t1) all.push(a);
      all.sort((x, y) => x - y);
      return all;
    }
    default: throw new Error("unknown frame model " + kind);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Exact-time pass: probe the draft case on the port to learn when the engine schedules updates, then put inputs and
// frames exactly on those times (and the floats next to them), at the previous and current frame times, and in groups
// of identical-time inputs in shuffled order.

const { probeCase, frameList } = await import("./probe.mjs");

function augmentExact(c, rng, drums, edges, [t0, t1]) {
  let probe;
  try { probe = probeCase(c); } catch { return; }
  const times = [];
  for (const u of probe.updates) times.push(u.t);
  for (const x of probe.ready) times.push(x);
  for (const x of probe.sustainEnds) times.push(x);
  const inRange = [...new Set(times)].filter((x) => Number.isFinite(x) && x >= t0 && x <= t1);
  const frames = new Set(frameList(c.frames));
  const base = [...frames].sort((a, b) => a - b);
  const added = [];
  const act = () => (drums ? rng.pick([0, 1, 2, 3, 4, 5, 6, 7, 13]) : rng.pick([0, 1, 2, 3, 4, 6, 7, 8, 9]));
  const mk = (t, arrive) => {
    // one or a few actions with identical time, in random order
    const n = rng.chance(0.35) ? rng.int(2, 4) : 1;
    const list = [];
    for (let i = 0; i < n; i++) {
      const a = act();
      if (drums) list.push({ t, a, v: rng.pick([0.35, nextUp(Math.fround(0.35)), nextDown(Math.fround(0.35)), 0.8, 1]) });
      else if (a === 8) list.push({ t, a, v: r6(rng.next()) });
      else if (a === 6 || a === 7) { list.push({ t, a, v: true }); }
      else list.push({ t, a, v: rng.chance(0.7) });
    }
    for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(rng.next() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
    for (const e of list) {
      if (arrive !== undefined) e.arrive = arrive;
      added.push(e);
      if (!drums && (e.a === 6 || e.a === 7)) added.push({ t: t + 0.04, a: e.a, v: false });
      else if (!drums && e.a <= 4 && e.v === true) added.push({ t: t + rng.pick([0.02, 0.1]), a: e.a, v: false });
      else if (!drums && e.a === 9 && e.v === true) added.push({ t: t + rng.pick([0.05, 1, 4]), a: 9, v: false });
    }
  };
  const pickN = (arr, n) => { const o = []; for (let i = 0; i < n && arr.length; i++) o.push(arr[Math.floor(rng.next() * arr.length)]); return o; };
  for (const X of pickN(inRange, 28)) {
    for (const t of rng.chance(0.5) ? [X] : [nextDown(X), X, nextUp(X)]) {
      mk(t, rng.chance(0.2) ? t + rng.range(0.001, 0.05) : undefined);
      frames.add(t);
      if (rng.chance(0.5)) frames.add(nextUp(t));
      if (rng.chance(0.3)) frames.add(nextDown(t));
    }
  }
  // collisions with frame times: queued at the frame of the same time, or held back to the next frame
  for (const f of pickN(base, 14)) {
    const i = base.indexOf(f);
    mk(f);
    if (i + 1 < base.length) { mk(f, base[i + 1]); mk(base[i + 1]); }
  }
  const all = c.inputs.concat(added.filter((e) => e.t >= t0 - 0.2 && e.t <= t1 + 0.2));
  const keyed = all.map((e, i) => [e, i]);
  keyed.sort((x, y) => ((x[0].arrive ?? x[0].t) - (y[0].arrive ?? y[0].t)) || (x[0].t - y[0].t) || (x[1] - y[1]));
  c.inputs = keyed.map(([e]) => e);
  c.frames = [...frames].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------------------------------------------
// Case generation

export function generateCase({ songDir, instrument, difficulty, seed, model, index = 0, scope = "mixed", frames = "mixed", chartDump = false, tag }) {
  const song = readSong(songDir, instrument, difficulty);
  const rng = new Rng("autochart-fuzz", seed, path.basename(songDir), instrument, difficulty, model, index);
  const drums = song.drums;
  const notes = song.notes;
  const st = song.syncTrack;

  const songSpeed = rng.weighted([[1, 55], [0.75, 6], [0.5, 12], [1.25, 12], [1.5, 5], [2, 10]]);
  const edges = hitWindowEdges(instrument, songSpeed);

  // scope
  const kind = scope === "mixed" ? rng.weighted([["whole", 35], ["window", 40], ["practice", 25]]) : scope;
  let t0 = 0;
  let t1 = song.endTime + 1.5;
  let practice = null;
  if (kind === "window" && song.endTime > 12) {
    const len = rng.range(10, 30);
    t0 = rng.range(0, Math.max(0, song.endTime - len));
    t1 = Math.min(t0 + len, song.endTime + 1.5);
  } else if (kind === "practice" && notes.length > 4) {
    let startTick;
    let endTick;
    if (song.sections.length > 1 && rng.chance(0.6)) {
      const i = rng.int(0, song.sections.length - 2);
      startTick = song.sections[i];
      endTick = rng.chance(0.85) ? song.sections[i + 1] : 4294967295;
    } else if (rng.chance(0.45) && (song.phrases.some((p) => p.type === 0) || notes.some((n) => n.tickLength > 2))) {
      // start in the middle of a sustain or of a star power phrase
      const sus = notes.filter((n) => n.tickLength > 2);
      const sp = song.phrases.filter((p) => p.type === 0 && p.tickEnd - p.tick > 2);
      if (sus.length && (!sp.length || rng.chance(0.5))) {
        const n = rng.pick(sus);
        startTick = n.tick + rng.int(1, n.tickLength - 1);
      } else {
        const ph = rng.pick(sp);
        startTick = ph.tick + rng.int(1, ph.tickEnd - ph.tick - 1);
      }
      endTick = rng.chance(0.2) ? 4294967295 : startTick + rng.int(1, 12) * song.resolution * 4;
    } else {
      startTick = notes[rng.int(0, Math.floor(notes.length * 0.8))].tick;
      endTick = rng.chance(0.2) ? 4294967295 : startTick + rng.int(1, 12) * song.resolution * 4;
    }
    practice = { startTick, endTick };
    t0 = Math.max(0, st.tickToTime(startTick) - rng.range(0.5, 3));
    t1 = endTick === 4294967295 ? Math.min(t0 + 40, song.endTime + 1.5) : Math.min(st.tickToTime(endTick) + 1.5, song.endTime + 1.5);
    if (t1 - t0 > 45) t1 = t0 + 45;
  }
  if (kind !== "whole" && t1 - t0 > 60) t1 = t0 + 60;

  const out = new Out();
  const round = model === "edge" || model === "exact" ? (x) => x : r6;
  const h = { Frets, strum, whammy, nextUp, nextDown, r6, ACT, padAction, velocityFor };
  const ctx = { rng, out, round, notes, t0, t1, edges, extendedMask: 0, song, speed: songSpeed, h, instrument, difficulty };
  const base = model === "exact" ? rng.pick([...BASIC_MODELS.filter((m) => m !== "mash"), "ghost", "power", "sustain", "chord", "lane"]) : model;
  const extra = EXTRA_MODELS.includes(base) && base !== "exact";

  if (extra) {
    playExtra(ctx, base, drums);
    if (!drums && base !== "power") guitarSp(ctx, 0.02);
    if (rng.chance(0.3)) (drums ? drumsExtras : guitarGhosts)(ctx, 0.1);
  } else if (drums) {
    if (base === "mash") drumsMash(ctx);
    else {
      drumsPlay(ctx, base);
      if (base === "sloppy") drumsExtras(ctx, 0.4);
      if (base === "edge") drumsExtras(ctx, 0.05);
    }
  } else if (base === "mash") {
    guitarMash(ctx);
  } else {
    guitarPlay(ctx, base);
    if (base === "sloppy") { guitarGhosts(ctx, 0.35); guitarSp(ctx, 0.04); }
    if (base === "hopo") { guitarGhosts(ctx, 0.1); guitarSp(ctx, 0.03); }
    if (base === "perfect") guitarSp(ctx, 0.03);
    if (base === "edge") guitarSp(ctx, 0.03);
  }
  if (model === "mash") { /* sp is part of the spam */ }

  // inputs: only those inside the frame range, ordered by arrival (the order the game receives them)
  let events = out.events.filter((e) => e.t >= t0 - 0.2 && e.t <= t1 + 0.2);
  events.sort((a, b) => ((a.arrive ?? a.t) - (b.arrive ?? b.t)) || (a.t - b.t) || (a.__s - b.__s));
  events = events.map(({ __s, ...e }) => e);

  const frameKind = frames === "mixed"
    ? (model === "edge" || model === "exact" ? rng.weighted([["aligned", 70], ["steady60", 10], ["jitter", 10], ["hitch", 10]])
      : rng.weighted([["steady60", 40], ["steady144", 15], ["jitter", 25], ["hitch", 10], ["aligned", 10]]))
    : frames;
  let anchors = out.anchors;
  if (frameKind === "aligned" && anchors.length === 0) anchors = notes.flatMap((n) => [n.time, n.time + edges.front, n.time + edges.back]);
  const frameSpec = makeFrames(frameKind, rng, t0, t1, anchors);

  const tagName = tag ?? (path.basename(songDir).replace(/[^A-Za-z0-9]+/g, "_").slice(0, 32) + "_" + crypto.createHash("sha1").update(path.basename(songDir)).digest("hex").slice(0, 6));
  const id = `${tagName}__${instrument}_${difficulty}__${model}__s${seed}_${index}`;
  const c = {
    id,
    songDir: path.resolve(songDir),
    instrument,
    difficulty,
    songSpeed,
    practice,
    frames: frameSpec,
    inputs: events,
    output: { chart: chartDump, events: true, frames: true },
    emulateEngineManager: rng.chance(0.5),
  };
  if (drums && rng.chance(0.5)) c.starPowerActivation = rng.pick(["AllNotes", "RightmostNote", "RightmostLane", "Freestyle"]);
  if (model === "exact") augmentExact(c, rng, drums, edges, [t0, t1]);
  c.meta = { model: model === "exact" ? "exact:" + base : model, scope: kind, frames: frameKind, window: [r6(t0), r6(t1)] };
  return c;
}

export function generateCases(opts) {
  const { count = 1, model = "all" } = opts;
  const cases = [];
  for (let i = 0; i < count; i++) {
    const m = model === "all" ? MODELS[i % MODELS.length] : model;
    cases.push(generateCase({ ...opts, model: m, index: i, chartDump: opts.chartAll ? true : i === 0 && opts.chartFirst !== false }));
  }
  return cases;
}

// ---------------------------------------------------------------------------------------------------------------
// CLI

function main() {
  const o = { count: 1, seed: "1", model: "all", scope: "mixed", frames: "mixed", chartAll: false };
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    const k = a[i];
    if (k === "--chart") o.songDir = a[++i];
    else if (k === "--instrument") o.instrument = a[++i];
    else if (k === "--difficulty") o.difficulty = a[++i];
    else if (k === "--seed") o.seed = a[++i];
    else if (k === "--model") o.model = a[++i];
    else if (k === "--out") o.out = a[++i];
    else if (k === "--count") o.count = Number(a[++i]);
    else if (k === "--scope") o.scope = a[++i];
    else if (k === "--frames") o.frames = a[++i];
    else if (k === "--chart-all") o.chartAll = true;
    else { console.error("unknown option " + k); process.exit(2); }
  }
  if (!o.songDir || !o.instrument || !o.difficulty || !o.out) {
    console.error("usage: fuzz.mjs --chart <songDir> --instrument <FiveFretGuitar|FiveFretBass|ProDrums|FourLaneDrums> --difficulty <Easy..ExpertPlus> --seed N --model <perfect|sloppy|hopo|mash|edge|all> --out <dir> [--count K]");
    process.exit(2);
  }
  fs.mkdirSync(o.out, { recursive: true });
  const cases = generateCases(o);
  for (const c of cases) {
    const { meta, ...rest } = c;
    fs.writeFileSync(path.join(o.out, c.id + ".json"), JSON.stringify(rest));
    console.log(`${c.id}  ${meta.model} ${meta.scope} ${meta.frames} inputs=${c.inputs.length}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
