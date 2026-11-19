#!/usr/bin/env node
"use strict";

// Regenerates cases/*.json: scripted play-throughs of the three fixture songs.
// The case files are the source of truth for the parity test; this script is only
// a convenience for rewriting them (input times come from each chart's tempo map).
//
//   node scripts/yarg-engine/fixtures/make-cases.cjs

const fs = require("node:fs");
const path = require("node:path");

const OUT = path.join(__dirname, "cases");
fs.mkdirSync(OUT, { recursive: true });

// Tempo maps of the fixture charts: [tick, bpm]; times are seconds from the chart start.
const SYNC = {
  "guitar-basic": { res: 192, tempos: [[0, 120], [3840, 150]] },
  "drums-basic": { res: 192, tempos: [[0, 120], [3840, 140]] },
  "bass-short": { res: 480, tempos: [[0, 100]] },
};

function timeOf(song, tick) {
  const { res, tempos } = SYNC[song];
  let t = 0;
  for (let i = 0; i < tempos.length; i++) {
    const [start, bpm] = tempos[i];
    const next = i + 1 < tempos.length ? tempos[i + 1][0] : Infinity;
    if (tick <= start) break;
    t += (Math.min(tick, next) - start) / res * (60 / bpm);
  }
  return Number(t.toFixed(6));
}
const r6 = x => Number(x.toFixed(6));

// ---- five fret ----
// A step is {tick|t, frets:[0-4], strum:bool, release:[ticks|t...]}; the frets are held until the next
// step changes them. Frets go down 25 ms before the strum.
class Guitar {
  constructor(song) { this.song = song; this.inputs = []; this.held = new Set(); }
  at(step) { return step.t !== undefined ? step.t : timeOf(this.song, step.tick); }
  push(t, a, v, extra) { this.inputs.push({ t: r6(t), a, v, ...extra }); }
  // Change the held frets at time t (releases first).
  setFrets(t, frets, extra) {
    const want = new Set(frets);
    for (const f of [...this.held].sort()) if (!want.has(f)) { this.push(t, f, false, extra); this.held.delete(f); }
    for (const f of [...want].sort()) if (!this.held.has(f)) { this.push(t, f, true, extra); this.held.add(f); }
  }
  hit(step) {
    const t = this.at(step);
    const off = step.offset || 0;
    const ex = step.arrive !== undefined ? { arrive: r6(t + off + step.arrive) } : undefined;
    this.setFrets(t + off - (step.strum === false ? 0 : 0.025), step.frets, ex);
    if (step.strum !== false) {
      const dir = step.up ? 6 : 7;
      this.push(t + off, dir, true, ex);
      this.push(t + off + 0.04, dir, false, ex);
    }
    return this;
  }
  release(t) { this.setFrets(t, []); return this; }
  whammy(t, v) { this.push(t, 8, v); return this; }
  sp(t) { this.push(t, 9, true); this.push(t + 0.05, 9, false); return this; }
  sorted() {
    return this.inputs.map((x, i) => [x, i]).sort((a, b) => a[0].t - b[0].t || a[1] - b[1]).map(x => x[0]);
  }
}

const G = (frets, tick, o = {}) => ({ tick, frets, ...o });

// Expert notes of guitar-basic as scripted hits: [tick, frets, options]
const gNotes = () => [
  G([0], 384), G([1], 576), G([2], 768), G([3], 960),
  G([0, 2], 1152), G([1, 3], 1344), G([0, 1, 2], 1536), G([4], 1728),
  G([0], 1920), G([1], 1968, { strum: false }), G([2], 2016, { strum: false }), G([1], 2064, { strum: false }),
  G([0], 2304), G([0], 2352),
  G([1], 2496), G([2], 2688, { strum: false }),
  G([0], 2880), G([1], 2928),
  G([0], 3072, { strum: false }), G([1], 3120, { strum: false }), G([2], 3168, { strum: false }),
  G([], 3360), G([], 3552), G([0], 3744),
  G([0], 3936), G([0, 1], 4032), G([0, 2], 4224),
  G([0, 1], 4416), G([0, 1], 4800), G([0, 1, 2], 4992), G([3], 5184),
];
// Sustain end ticks keyed by the note's tick (frets stay held until then).
const gSustain = { 768: 912, 3552: 3648, 3936: 4336, 4416: 4704, 4800: 5184 };

// Plays `list` (default: every note of the chart) in time order. `extras` are extra steps merged by time.
function guitarPerfect(song, { skip = [], activateTick = 1824, whammy = true, extras = [], from = 0, to = Infinity, list = gNotes() } = {}) {
  const g = new Guitar(song);
  const notes = [...list.filter(n => n.tick >= from && n.tick < to && !skip.includes(n.tick)), ...extras]
    .map((n, i) => ({ n, i, t: g.at(n) + (n.offset || 0) }))
    .sort((a, b) => a.t - b.t || a.i - b.i)
    .map(x => x.n);
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    g.hit(n);
    // Release when the sustain (or a short hold) ends and no later note takes over before then.
    const end = n.extra ? undefined : gSustain[n.tick];
    const next = notes[i + 1];
    if (end !== undefined) {
      if (whammy && n.tick === 3936) { g.whammy(timeOf(song, 3984), 0.6); g.whammy(timeOf(song, 4032) - 0.01, 0); }
      if (!next || next.tick > end) g.release(timeOf(song, end));
    } else if (!next || g.at(next) - g.at(n) > 0.25) {
      g.release(g.at(n) + 0.12);
    }
  }
  if (activateTick) g.sp(timeOf(song, activateTick));
  return g;
}

function frames(start, end, dt = 0.016) { return { start, end, dt }; }

const cases = [];
function add(id, body) { cases.push({ id, ...body }); }

const GB = "guitar-basic";
const gEnd = r6(timeOf(GB, 5184) + 2.0);

// ---- five fret cases ----
add("guitar-perfect", {
  songDir: GB, instrument: "FiveFretGuitar", difficulty: "Expert", frames: frames(0, gEnd),
  emulateEngineManager: true, inputs: guitarPerfect(GB).sorted(),
});
add("guitar-sp-too-early", {
  songDir: GB, instrument: "FiveFretGuitar", difficulty: "Expert", frames: frames(0, gEnd),
  inputs: guitarPerfect(GB, { activateTick: 1000 }).sorted(),
});
add("guitar-hard", {
  songDir: GB, instrument: "FiveFretGuitar", difficulty: "Hard", frames: frames(0, timeOf(GB, 1152) + 2),
  inputs: (() => {
    const g = new Guitar(GB);
    g.hit(G([0], 384)).release(timeOf(GB, 384) + 0.1);
    g.hit(G([1], 576)).release(timeOf(GB, 576) + 0.1);
    g.hit(G([2], 768)).release(timeOf(GB, 912));
    g.hit(G([3], 960)).release(timeOf(GB, 960) + 0.1);
    g.hit(G([0, 2], 1152)).release(timeOf(GB, 1152) + 0.1);
    return g.sorted();
  })(),
});

// Misses: skip single notes, a whole chord, a sustain head and the tap run; hit a few late/early.
add("guitar-misses", {
  songDir: GB, instrument: "FiveFretGuitar", difficulty: "Expert", frames: frames(0, gEnd),
  inputs: guitarPerfect(GB, {
    skip: [576, 960, 1344, 1728, 2352, 3072, 3120, 3168, 3744, 4224], activateTick: null,
    // a strum on the wrong fret just after the chord, and a very early strum before 2688
    extras: [{ tick: 1548, frets: [4], extra: true }, { tick: 2650, frets: [0], extra: true }],
  }).sorted(),
});

// Overstrums: strums with nothing to hit, strums with the wrong frets, double strums on one note,
// and strums right after the last note.
add("guitar-overstrum", {
  songDir: GB, instrument: "FiveFretGuitar", difficulty: "Expert", frames: frames(0, gEnd),
  inputs: (() => {
    const g = new Guitar(GB);
    g.hit(G([0], 0, { t: 0.2 }));                    // before any note, nothing near
    g.hit(G([0], 384));
    g.hit(G([2], 576));                              // wrong fret
    g.hit(G([1], 576, { offset: 0.06 }));            // then the right one, late but inside the window
    g.hit(G([2], 768));
    g.release(timeOf(GB, 912));
    g.hit(G([3], 960));
    g.hit(G([3], 960, { offset: 0.03 }));            // second strum on the same note
    g.hit(G([0, 2], 1152, { offset: -0.05 }));       // early
    g.hit(G([4], 1250, { t: timeOf(GB, 1250) }));    // strum between notes
    g.hit(G([1, 3], 1344, { offset: 0.095 }));       // late, just outside the window
    g.hit(G([0, 1, 2], 1536));
    g.hit(G([4], 1728, { up: true }));               // up strum
    g.release(timeOf(GB, 1728) + 0.12);
    // the rest of the chart is played correctly (inputs are merged by time)
    const rest = guitarPerfect(GB, { from: 1920, activateTick: null, extras: [{ tick: 2200, frets: [0], extra: true }] });
    g.inputs.push(...rest.inputs.filter(i => i.t >= timeOf(GB, 1920) - 0.03));
    g.hit(G([0], 5500, { t: timeOf(GB, 5500) }));    // after the last note
    return g.sorted();
  })(),
});

// (a practice section starting at the solo, so the notes before it are not part of the run)
// HOPO chain played with legato presses, with a sliding anchor and a ghost press.
add("guitar-hopo-legato", {
  songDir: GB, instrument: "FiveFretGuitar", difficulty: "Expert", practice: { startTick: 1920, endTick: 3360 },
  frames: frames(timeOf(GB, 1920) - 1.0, timeOf(GB, 3264) + 1),
  inputs: (() => {
    const g = new Guitar(GB);
    g.hit(G([0], 1920));
    g.hit(G([1], 1968, { strum: false, offset: 0.012 }));
    g.hit(G([0, 2], 2016, { strum: false, offset: -0.01 })); // anchored lower fret still held
    g.hit(G([2], 2064, { strum: false, offset: 0.03 }));     // wrong fret for the last HOPO
    g.hit(G([1], 2100, { strum: false, t: timeOf(GB, 2100) })); // late correction, outside it
    g.hit(G([0], 2304));
    g.hit(G([0], 2352, { offset: 0.02 }));                    // same fret needs a strum
    g.hit(G([3], 2400, { strum: false, t: timeOf(GB, 2400) })); // ghost press, no note near
    g.hit(G([1], 2496));
    g.hit(G([2], 2688, { strum: false, offset: 0.045 }));    // forced HOPO, late
    g.hit(G([0], 2880));
    g.hit(G([1], 2928, { strum: false }));                   // forced strum note hit without a strum
    g.hit(G([1], 2928, { offset: 0.03 }));                   // then strummed
    g.hit(G([0], 3072, { strum: false }));
    g.hit(G([1], 3120, { strum: false, offset: 0.02 }));
    g.hit(G([2], 3168, { strum: false }));
    g.release(timeOf(GB, 3200));
    return g.sorted();
  })(),
});

// Sustains: dropped early, whammy, extended sustain dropped, chord sustain with one fret released.
add("guitar-sustain-drop", {
  songDir: GB, instrument: "FiveFretGuitar", difficulty: "Expert", practice: { startTick: 3360, endTick: 6000 },
  frames: frames(timeOf(GB, 3360) - 1.0, timeOf(GB, 5184) + 2),
  inputs: (() => {
    const g = new Guitar(GB);
    g.hit(G([], 3360)); g.release(timeOf(GB, 3360) + 0.1);
    g.hit(G([], 3552)); g.release(timeOf(GB, 3552) + 0.1);       // open sustain dropped almost at once
    g.hit(G([0], 3744)); g.release(timeOf(GB, 3744) + 0.1);
    g.hit(G([0], 3936));
    g.whammy(timeOf(GB, 3960), 0.4); g.whammy(timeOf(GB, 4000), 1.0);
    g.release(timeOf(GB, 4040));                                  // extended sustain dropped mid-way
    g.hit(G([1], 4032, { offset: 0.1 }));                          // hit the next note late, outside window
    g.hit(G([2], 4224));
    g.hit(G([0, 1], 4416));
    g.setFrets(timeOf(GB, 4512), [0]);                            // the short child ends on time
    g.setFrets(timeOf(GB, 4600), []);                             // long child dropped early (disjoint)
    g.hit(G([0, 1], 4800));
    g.setFrets(timeOf(GB, 4900), [0]);                            // chord sustain loses one fret
    g.hit(G([0, 2], 4992));
    g.hit(G([3], 5184));
    g.release(timeOf(GB, 5184) + 0.2);
    return g.sorted();
  })(),
});

// Inputs that reach the engine after their own time (polling latency): up to 100 ms, more than one frame.
add("guitar-late-arrival", {
  songDir: GB, instrument: "FiveFretGuitar", difficulty: "Expert", frames: frames(0, gEnd),
  emulateEngineManager: true,
  inputs: (() => {
    const g = new Guitar(GB);
    const notes = gNotes();
    notes.forEach((n, i) => {
      const lag = [0.004, 0.035, 0.1, 0.017, 0.06][i % 5];
      g.hit({ ...n, arrive: lag });
      const end = gSustain[n.tick];
      const next = notes[i + 1];
      if (end !== undefined) { if (!next || next.tick > end) g.release(timeOf(GB, end)); }
      else if (!next || next.tick - n.tick > 96) g.release(g.at(n) + 0.12);
    });
    g.sp(timeOf(GB, 1824));
    return g.sorted();
  })(),
});

// Practice section: only the solo part, song speed 1.5.
add("guitar-practice", {
  songDir: GB, instrument: "FiveFretGuitar", difficulty: "Expert", songSpeed: 1.5,
  practice: { startTick: 1920, endTick: 3360 }, frames: frames(timeOf(GB, 1920) - 1.0, timeOf(GB, 3360) + 1.0),
  inputs: (() => {
    const g = new Guitar(GB);
    gNotes().filter(n => n.tick >= 1920 && n.tick < 3360).forEach((n, i, a) => {
      g.hit(n);
      if (!a[i + 1] || a[i + 1].tick - n.tick > 96) g.release(g.at(n) + 0.12);
    });
    return g.sorted();
  })(),
});
// The same practice section started at a slower song speed (the game clamps practice speed to at least 1).
add("guitar-practice-slow", {
  songDir: GB, instrument: "FiveFretGuitar", difficulty: "Expert", songSpeed: 0.7,
  practice: { startTick: 1152, endTick: 1920 }, frames: frames(timeOf(GB, 1152) - 1.0, timeOf(GB, 1920) + 1.0),
  inputs: (() => {
    const g = new Guitar(GB);
    gNotes().filter(n => n.tick >= 1152 && n.tick < 1920).forEach((n, i, a) => {
      g.hit(n);
      if (!a[i + 1] || a[i + 1].tick - n.tick > 96) g.release(g.at(n) + 0.12);
    });
    return g.sorted();
  })(),
});

// ---- bass ----
const BS = "bass-short";
const bNotes = [
  G([0], 1920), G([1], 2400), G([2], 2880), G([3], 3360), G([0, 3], 3840), G([], 4320),
  G([1], 4800), G([2], 4872, { strum: false }), G([1], 4944, { strum: false }), G([4], 5760), G([0], 6720), G([2], 7200),
];
function bass(id, skip, extra = {}) {
  const g = new Guitar(BS);
  bNotes.forEach((n, i) => {
    if (skip.includes(n.tick)) return;
    g.hit(n);
    if (n.tick === 2400) g.release(timeOf(BS, 2640));
    else if (n.tick === 5760) { g.whammy(timeOf(BS, 6000), 0.8); g.release(timeOf(BS, 6720 - 100)); }
    else if (!bNotes[i + 1] || bNotes[i + 1].tick - n.tick > 240) g.release(g.at(n) + 0.12);
  });
  add(id, { songDir: BS, instrument: "FiveFretBass", difficulty: "Expert", frames: frames(0, timeOf(BS, 7200) + 2), ...extra, inputs: g.sorted() });
}
bass("bass-perfect", []);
bass("bass-misses", [2880, 4872, 6720]);

// ---- drums ----
// Pads: red 0, yellow 1, blue 2, green 3 (drum actions); cymbals yellow 4, blue 5, green 6; kick 7.
const D = "drums-basic";
class Drums {
  constructor() { this.inputs = []; }
  hit(t, a, v = 1) { this.inputs.push({ t: r6(t), a, v }); return this; }
  tick(tick, a, v = 1, off = 0, extra) { this.inputs.push({ t: r6(timeOf(D, tick) + off), a, v, ...extra }); return this; }
  sorted() { return this.inputs.map((x, i) => [x, i]).sort((a, b) => a[0].t - b[0].t || a[1] - b[1]).map(x => x[0]); }
}
// [tick, [actions], velocities?] for the Expert pro chart (cymbal notes use cymbal actions).
const dNotes = [
  [384, [7]], [576, [0]], [768, [1]], [960, [4]],
  [1152, [0, 7]], [1344, [2]], [1536, [5]], [1728, [3]], [1920, [6]],
  [2112, [0], 1.0], [2304, [0], 0.1], [2496, [1], 0.95],
  [2688, [7]], [2736, [7]], [2784, [7]],
  [2976, [0]], [3024, [1]], [3072, [2]], [3120, [3]],
  [3264, [0]], [3360, [1]], [3456, [2]], [3552, [3]],
  [3744, [0, 7]], [3936, [4]], [4128, [7]], [4320, [0]],
];
const dEasy = [[384, [7]], [768, [0]], [1152, [1]], [1536, [0, 7]]];
// Expert has no 2x kick notes (they exist from ExpertPlus on): the two kicks at 2688/2736 are only played there.
function drums(id, instrument, difficulty, { skip = [], extra = [], map = a => a, vel = {}, jitter = () => 0, caseExtra = {}, notes = dNotes } = {}) {
  const d = new Drums();
  const plus = difficulty === "ExpertPlus";
  notes.forEach(([tick, acts, v], i) => {
    if (skip.includes(tick)) return;
    if (!plus && notes === dNotes && (tick === 2688 || tick === 2736)) return;
    acts.forEach(a => d.tick(tick, map(a), vel[tick] !== undefined ? vel[tick] : (v ?? 1), jitter(i, tick)));
  });
  extra.forEach(e => d.tick(...e));
  add(id, { songDir: D, instrument, difficulty, frames: frames(0, timeOf(D, 4320) + 2), emulateEngineManager: true, ...caseExtra, inputs: d.sorted() });
}
drums("drums-pro-perfect", "ProDrums", "Expert", {});
drums("drums-pro-misses", "ProDrums", "Expert", {
  skip: [576, 1152, 1728, 3072, 3456, 3552],            // includes the fill's last note: no activation
  jitter: (i, tick) => (i % 4 === 1 ? 0.045 : i % 4 === 2 ? -0.06 : 0),
  // a tom hit where a cymbal is chart, a cymbal where a tom is, and hits with no note around
  extra: [[960, 1, 1, 0.1], [1344, 5, 1, 0.01], [1000, 3, 1], [2400, 2, 1], [4000, 0, 1]],
});
drums("drums-pro-expertplus", "ProDrums", "ExpertPlus", {});
drums("drums-fourlane-nonpro", "FourLaneDrums", "Expert", {
  map: a => (a === 7 ? 7 : a >= 4 ? a - 4 + 1 : a),      // cymbals played on drum pads (yellow cymbal -> yellow pad ...)
});
drums("drums-pro-easy", "ProDrums", "Easy", { notes: dEasy });
drums("drums-fourlane-expertplus", "FourLaneDrums", "ExpertPlus", {});
drums("drums-pro-late-arrival", "ProDrums", "Expert", {
  jitter: () => 0,
  caseExtra: { },
});
{
  const c = cases.find(x => x.id === "drums-pro-late-arrival");
  c.inputs = c.inputs.map((i, k) => ({ ...i, arrive: r6(i.t + [0.004, 0.05, 0.1, 0.02][k % 4]) }));
}
add("drums-pro-practice", {
  songDir: D, instrument: "ProDrums", difficulty: "Expert", songSpeed: 1.25,
  practice: { startTick: 2688, endTick: 3744 }, frames: frames(timeOf(D, 2688) - 1.0, timeOf(D, 3744) + 1.0),
  emulateEngineManager: true,
  inputs: dNotes.filter(([t]) => t >= 2688 && t < 3744).flatMap(([tick, acts, v]) =>
    acts.map(a => ({ t: r6(timeOf(D, tick)), a, v: v ?? 1 }))),
});

for (const c of cases) {
  // Drum case ordering by time keeps cymbal/tom pairs together; fine for hand reading.
  fs.writeFileSync(path.join(OUT, c.id + ".json"), JSON.stringify({ ...c, songDir: "../" + c.songDir }, null, 1) + "\n");
}
console.log(`${cases.length} cases written to ${OUT}`);
