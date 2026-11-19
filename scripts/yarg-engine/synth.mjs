#!/usr/bin/env node
// Original synthetic songs for the parity fuzzer: notes.chart + song.ini (+ an empty song.ogg) with the features the
// corpus charts rarely hit together: long gaps (wait countdowns), drum tremolo / trill / kick lanes, fills, star power
// phrases with sustains, extended and disjoint sustains, open notes, taps and forced hopos, accents and ghosts, solos,
// tempo and time signature changes. Everything comes from the seed, nothing from any real song.
//
//   node scripts/yarg-engine/synth.mjs <outDir> [--count N] [--seed S]
//
// Each song goes in <outDir>/synth-<seed>-<i>/.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Rng } from "./fuzz.mjs";

export function synthSong(dir, seed, index) {
  const rng = new Rng("autochart-synth", seed, index);
  const res = rng.pick([192, 192, 480, 170, 100, 960, 384]);
  const beat = res;

  // ---- sync track
  const tempos = [[0, Math.round(rng.range(70, 190) * 1000)]];
  const sigs = [[0, 4]];
  const measure = () => beat * 4;
  const totalMeasures = rng.int(34, 60);
  for (let m = 6; m < totalMeasures; m += rng.int(5, 14)) {
    if (rng.chance(0.55)) tempos.push([m * measure(), Math.round(rng.range(60, 210) * 1000)]);
  }
  // time signatures change only on a measure boundary of a 4/4 stretch; keep to 4/4 except a short 3/4 or 6/4 bar run
  // that is placed first so measure arithmetic stays simple
  const timeAt = (tick) => {
    let t = 0;
    for (let i = 0; i < tempos.length; i++) {
      const [s, bpm] = tempos[i];
      const next = i + 1 < tempos.length ? tempos[i + 1][0] : Infinity;
      if (tick <= s) break;
      t += (Math.min(tick, next) - s) / res * (60 / (bpm / 1000));
    }
    return t;
  };

  // ---- plan: segments of play and gaps (a gap lasts more than 9 seconds so a wait countdown starts)
  const segments = [];
  let m = 0;
  if (rng.chance(0.5)) { const g = gapMeasures(m, tempos, res, timeAt, rng); segments.push({ kind: "gap", from: m, to: m + g }); m += g; }
  while (m < totalMeasures) {
    const len = rng.int(4, 10);
    segments.push({ kind: "play", from: m, to: Math.min(m + len, totalMeasures) });
    m += len;
    if (m < totalMeasures - 4 && rng.chance(0.35)) {
      const g = gapMeasures(m, tempos, res, timeAt, rng);
      segments.push({ kind: "gap", from: m, to: m + g });
      m += g;
    }
  }
  const lastTick = m * measure();

  const lines = [];
  lines.push("[Song]", "{", `  Name = "Synthetic ${index}"`, `  Artist = "Autochart Fixtures"`, `  Resolution = ${res}`, "  Offset = 0", "}");
  lines.push("[SyncTrack]", "{", ...sigs.map(([t, n]) => `  ${t} = TS ${n}`), ...tempos.map(([t, b]) => `  ${t} = B ${b}`), "}");
  const events = [];
  let sec = 0;
  for (const s of segments) if (s.kind === "play") events.push([s.from * measure(), `E "section Part ${++sec}"`]);
  lines.push("[Events]", "{", ...events.map(([t, e]) => `  ${t} = ${e}`), "}");

  const ctx = { rng, res, beat, measure: measure(), segments, lastTick };
  for (const diff of ["Expert", "Hard", "Medium", "Easy"]) {
    lines.push(`[${diff}Single]`, "{", ...fmt(guitarTrack(ctx, diff)), "}");
  }
  lines.push("[ExpertDoubleBass]", "{", ...fmt(guitarTrack(ctx, "Expert", true)), "}");
  for (const diff of ["Expert", "Hard", "Medium", "Easy"]) {
    lines.push(`[${diff}Drums]`, "{", ...fmt(drumTrack(ctx, diff)), "}");
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "notes.chart"), lines.join("\n") + "\n");
  fs.writeFileSync(path.join(dir, "song.ini"), "[song]\nname = Synthetic " + index + "\nartist = Autochart Fixtures\ncharter = Autochart Fixtures\npro_drums = True\nsong_length = " + Math.round(timeAt(lastTick) * 1000 + 5000) + "\n");
  fs.writeFileSync(path.join(dir, "song.ogg"), "");
}

function gapMeasures(m, tempos, res, timeAt, rng) {
  // at least 9.5 s and at most about 20 s
  const need = rng.range(9.6, 20);
  let g = 1;
  while (timeAt((m + g) * res * 4) - timeAt(m * res * 4) < need) g++;
  return g;
}

function fmt(entries) {
  // entries: [tick, order, text]; ordered by tick then by order so the file reads like a real chart
  entries.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  // ticks are whole numbers whatever the resolution (grid steps are fractions of a beat)
  const whole = (text) => text.replace(/^([NS] \d+) (-?[\d.]+)$/, (_, a, n) => `${a} ${Math.max(0, Math.round(Number(n)))}`);
  return entries.map(([t, , text]) => `  ${Math.round(t)} = ${whole(text)}`);
}

const SP = 2;

// A note position list shared by the phrase builders.
function guitarTrack(ctx, diff, bass = false) {
  const { rng, res, beat, segments } = ctx;
  const entries = [];
  const maxFret = { Expert: 4, Hard: 4, Medium: 3, Easy: 2 }[diff];
  const grid = { Expert: beat / 4, Hard: beat / 2, Medium: beat / 2, Easy: beat }[diff];
  const notes = []; // { tick, frets:[], len:[], forced, tap }
  for (const seg of segments) {
    if (seg.kind !== "play") continue;
    const density = rng.range(0.25, 0.8);
    for (let tick = seg.from * ctx.measure; tick < seg.to * ctx.measure; tick += grid) {
      if (!rng.chance(density)) continue;
      const kind = rng.weighted([["single", 66], ["chord2", 16], ["chord3", 5], ["open", 6], ["openChord", 3], ["rep", 4]]);
      let frets;
      if (kind === "single" || kind === "rep") frets = [rng.int(0, maxFret)];
      else if (kind === "chord2") { const a = rng.int(0, maxFret - 1); frets = [a, rng.int(a + 1, maxFret)]; }
      else if (kind === "chord3" && maxFret >= 2) { const a = rng.int(0, maxFret - 2); frets = [a, a + 1, Math.min(maxFret, a + rng.int(2, 3))]; frets = [...new Set(frets)]; }
      else if (kind === "open") frets = [7];
      else frets = [7, rng.int(0, maxFret)];
      const entry = { tick, frets, len: frets.map(() => 0), forced: rng.chance(0.12), tap: rng.chance(0.07) };
      if (rng.chance(0.2)) {
        const L = Math.round(rng.pick([0.25, 0.5, 1, 1.5, 2, 3, 4]) * beat);
        entry.len = frets.map(() => (rng.chance(0.25) && frets.length > 1 ? Math.max(0, Math.round(L * rng.pick([0.5, 1, 1.5]))) : L));
      }
      notes.push(entry);
    }
  }
  // star power phrases: some groups of notes, always with a sustain inside
  let i = rng.int(2, 6);
  const phrases = [];
  const dense = rng.chance(0.6); // phrases back to back so the bar fills and star power can be active in later sustains
  while (i < notes.length - 6) {
    const cnt = rng.int(3, 7);
    const a = notes[i];
    const b = notes[Math.min(i + cnt, notes.length - 1)];
    const mid = notes[i + 1];
    if (mid.len.every((l) => l === 0) || rng.chance(0.3)) mid.len = mid.frets.map(() => Math.round(beat * rng.pick([1, 2, 3, 6, 10, 16])));
    phrases.push([a.tick, Math.max(1, b.tick - a.tick + 1)]);
    i += cnt + (dense ? rng.int(0, 3) : rng.int(4, 14));
  }
  for (const [t, l] of phrases) entries.push([t, 0, `S ${SP} ${l}`]);
  // solos
  if (notes.length > 30 && !bass) {
    let s = rng.int(10, 20);
    for (let k = 0; k < 2 && s < notes.length - 10; k++) {
      const a = notes[s].tick;
      const b = notes[s + rng.int(4, 9)].tick;
      entries.push([a, 1, "E solo"], [b, 1, "E soloend"]);
      s += rng.int(16, 30);
    }
  }
  for (const n of notes) {
    n.frets.forEach((f, k) => entries.push([n.tick, 2, `N ${f} ${n.len[k]}`]));
    if (n.forced && !n.frets.includes(7)) entries.push([n.tick, 3, "N 5 0"]);
    if (n.tap && !n.frets.includes(7)) entries.push([n.tick, 3, "N 6 0"]);
  }
  return entries;
}

function drumTrack(ctx, diff) {
  const { rng, res, beat, segments } = ctx;
  const entries = [];
  const grid = { Expert: beat / 4, Hard: beat / 2, Medium: beat / 2, Easy: beat }[diff];
  const plus = diff === "Expert";
  const ex = [];
  const add = (tick, text, order = 2) => entries.push([tick, order, text]);
  for (const seg of segments) {
    if (seg.kind !== "play") continue;
    const a = seg.from * ctx.measure;
    const b = seg.to * ctx.measure;
    const density = rng.range(0.3, 0.8);
    let tick = a;
    // body of the segment: grooves with kicks, snares, hats and some toms, accents and ghosts
    for (; tick < b - ctx.measure * 2; tick += grid) {
      if (!rng.chance(density)) continue;
      const roll = rng.next();
      const pads = [];
      if (roll < 0.3) pads.push(0);
      else if (roll < 0.55) pads.push(1);
      else if (roll < 0.8) pads.push(2);
      else pads.push(rng.int(1, 4));
      if (rng.chance(0.15)) pads.push(rng.int(0, 4));
      for (const p of [...new Set(pads)]) {
        add(tick, `N ${p} 0`);
        if (p >= 2 && rng.chance(0.4)) add(tick, `N ${64 + p} 0`, 3); // cymbal markers 66 67 68
        if (p === 0 && plus && rng.chance(0.15)) add(tick, "N 32 0", 3); // double kick marker
        const dyn = rng.next();
        if (dyn < 0.1) add(tick, `N ${33 + p} 0`, 3); // accent
        else if (dyn < 0.2) add(tick, `N ${39 + p} 0`, 3); // ghost
      }
    }
    // lanes in the last two measures of the segment, one of each kind in turn
    const laneStart = Math.max(tick, b - ctx.measure * 2);
    const kind = rng.pick(["tremolo", "trill", "kick", "kick", "none"]);
    if (kind === "tremolo") {
      const step = beat / rng.pick([2, 4]);
      const n = rng.int(6, 14);
      const pad = rng.int(1, 4);
      add(laneStart, `S 65 ${step * n}`, 0);
      for (let k = 0; k < n; k++) add(laneStart + k * step, `N ${pad} 0`);
    } else if (kind === "trill") {
      const step = beat / rng.pick([2, 4]);
      const n = rng.int(6, 14);
      const p1 = rng.int(1, 3);
      const p2 = p1 + 1 + rng.int(0, 4 - p1 - 1);
      add(laneStart, `S 66 ${step * n}`, 0);
      for (let k = 0; k < n; k++) add(laneStart + k * step, `N ${k % 2 ? p2 : p1} 0`);
    } else if (kind === "kick") {
      const step = beat / 4;
      const n = rng.int(8, 20);
      add(laneStart, `S 67 ${step * n}`, 0);
      for (let k = 0; k < n; k++) { add(laneStart + k * step, "N 0 0"); if (plus && k % 2) add(laneStart + k * step, "N 32 0", 3); }
    }
    // fill before the next segment (activation notes follow it)
    if (rng.chance(0.7)) {
      const f0 = b - ctx.measure;
      add(f0 + 0, `S 64 ${ctx.measure - beat / 2}`, 0);
      for (let k = 0; k < 6; k++) add(f0 + k * (beat / 2), `N ${rng.int(1, 4)} 0`);
      add(b, `N ${rng.int(1, 4)} 0`);
    }
    // star power phrases over the body of the segment (back to back, so the bar fills before the fill), and a solo
    if (rng.chance(0.85)) {
      const body = Math.max(ctx.measure, laneStart - a);
      const k = Math.max(1, Math.min(4, Math.floor(body / ctx.measure)));
      const each = Math.floor(body / k);
      for (let q = 0; q < k; q++) add(a + q * each, `S ${SP} ${Math.max(1, each - beat / 2)}`, 0);
    }
    if (rng.chance(0.4)) { add(a + ctx.measure, "E solo", 1); add(Math.max(a + ctx.measure * 2, laneStart), "E soloend", 1); }
  }
  return entries;
}

function main() {
  const a = process.argv.slice(2);
  const out = a[0];
  let count = 1;
  let seed = "1";
  for (let i = 1; i < a.length; i++) { if (a[i] === "--count") count = Number(a[++i]); else if (a[i] === "--seed") seed = a[++i]; }
  if (!out) { console.error("usage: synth.mjs <outDir> [--count N] [--seed S]"); process.exit(2); }
  for (let i = 0; i < count; i++) synthSong(path.join(out, `synth-${seed}-${i}`), seed, i);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
