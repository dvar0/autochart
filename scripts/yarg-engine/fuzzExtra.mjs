// Extra play models for the parity fuzzer, aimed at engine paths the basic models rarely reach. They get the same
// context as the basic ones (see fuzz.mjs) plus ctx.h, the helpers of fuzz.mjs (this file does not import it).
//
// Guitar and bass:  ghost (wrong-fret hammer-ons inside the note window), power (whammy and star power presses),
//                   sustain (drops, re-presses, extended and disjoint sustains), chord (open, anchors, staggered)
// Drums:            ghost (tom/cymbal mixups), power (fills and activation), sustain (identical-time pads in
//                   different orders), chord (velocity edges, accents, ghosts, wildcard), lane (tremolo, trill, kick)
// "lane" on guitar is a roll of repeated strums; guitar lanes cannot come from a .chart (see the README).
// "exact" is handled by fuzz.mjs (it needs a probe of the engine); it picks one of these as its base.

export const EXTRA_MODELS = ["ghost", "power", "sustain", "chord", "lane", "exact"];


// time inside or around a note's hit window, mostly at the edges and the ulps next to them
function windowTime(h, rng, edges, T) {
  const { nextUp, nextDown } = h;
  const base = rng.weighted([
    [T + edges.front, 18], [T + edges.back, 18], [T, 12],
    [T + rng.range(edges.front, edges.back), 40], [T + rng.range(-0.2, 0.2), 12],
  ]);
  return rng.chance(0.5) ? rng.pick([base, nextUp(base), nextDown(base)]) : base;
}

const msb = (m) => { let h = -1; for (let b = 0; b < 5; b++) if (m & (1 << b)) h = b; return h; };

function strumAt(h, ctx, t, hold) {
  h.strum(ctx.out, ctx.rng, t, ctx.round, hold);
}

// Releases whatever was queued and then goes on at time t.
function relNow(st, frets, t) {
  if (st.release !== null && st.release < t) { frets.set(st.release, 0); st.release = null; }
}

// One clean attempt at a note: frets then strum (or just the frets for a hopo/tap that follows a hit).
function cleanHit(h, ctx, frets, st, note, k, opts = {}) {
  const { rng, round } = ctx;
  const fm = note.mask & 31;
  const T = note.time;
  const t = opts.t ?? T + Math.max(-0.03, Math.min(0.03, rng.normal(0, 0.012)));
  const lead = rng.range(0.012, 0.035);
  relNow(st, frets, t - lead);
  const first = k === 0;
  if (note.type === 0 || first || opts.strum) {
    frets.set(t - lead, fm);
    strumAt(h, ctx, t);
  } else {
    frets.set(t, fm);
  }
  const lenEnd = note.timeLength > 0 ? note.time + note.timeLength : null;
  if (lenEnd !== null) st.release = lenEnd - rng.range(0.01, 0.05);
  return t;
}

function guitarGhostModel(ctx) {
  const { rng, out, round, h } = ctx;
  const frets = new h.Frets(out, round);
  const st = { release: null };
  const notes = ctx.notes.filter((n) => n.time >= ctx.t0 - 0.5 && n.time <= ctx.t1 + 0.5);
  for (let k = 0; k < notes.length; k++) {
    const note = notes[k];
    const fm = note.mask & 31;
    const attack = k > 0 && rng.chance(note.type !== 0 ? 0.7 : 0.4);
    if (!attack) { cleanHit(h, ctx, frets, st, note, k); continue; }
    // hold some frets that share no bits with the note, then press a higher wrong fret inside the window
    const wrongChoices = [0, 1, 2, 3, 4].filter((f) => !(fm & (1 << f)));
    if (wrongChoices.length === 0) { cleanHit(h, ctx, frets, st, note, k); continue; }
    const wf = rng.pick(wrongChoices);
    let pre = 0;
    for (let f = 0; f < wf; f++) if (!(fm & (1 << f)) && rng.chance(0.5)) pre |= 1 << f;
    if (rng.chance(0.25)) pre |= fm & ((1 << wf) - 1); // part of the note already held
    const ta = windowTime(h, rng, ctx.edges, note.time);
    relNow(st, frets, ta - 0.05);
    out.anchor(ta);
    frets.set(ta - rng.range(0.02, 0.08), pre);
    const mode = rng.weighted([["wrongThenRight", 40], ["wrongStrum", 20], ["wrongHold", 15], ["rightThenWrong", 25]]);
    if (mode === "wrongThenRight") {
      frets.set(ta, pre | (1 << wf));
      const d = rng.pick([0.005, 0.02, 0.04, 0.07, rng.range(0.001, 0.1)]);
      frets.set(ta + d, fm);
      if (rng.chance(0.5)) strumAt(h, ctx, ta + d + rng.range(0, 0.03));
    } else if (mode === "wrongStrum") {
      frets.set(ta, pre | (1 << wf));
      strumAt(h, ctx, ta + rng.pick([0, 1e-9, 0.01, 0.03]));
      if (rng.chance(0.5)) frets.set(ta + rng.range(0.03, 0.1), fm);
    } else if (mode === "wrongHold") {
      frets.set(ta, pre | (1 << wf));
      frets.set(ta + rng.range(0.1, 0.3), 0);
    } else {
      // correct fret first (a hammer-on), then a higher wrong fret on top of it while the next note is near
      frets.set(ta, fm);
      frets.set(ta + rng.range(0.01, 0.05), fm | (1 << wf));
      if (rng.chance(0.5)) strumAt(h, ctx, ta + rng.range(0.005, 0.06));
    }
    if (note.timeLength > 0) st.release = note.time + note.timeLength - 0.02;
  }
  if (st.release !== null) frets.set(st.release, 0);
  frets.set(Math.max(frets.last + 0.05, (notes.length ? notes[notes.length - 1].time : 0) + 1), 0);
}

function guitarPowerModel(ctx) {
  const { rng, out, round, h } = ctx;
  const frets = new h.Frets(out, round);
  const st = { release: null };
  const notes = ctx.notes.filter((n) => n.time >= ctx.t0 - 0.5 && n.time <= ctx.t1 + 0.5);
  const spOn = (n) => (n.flags & 1) !== 0;
  const style = rng.pick(["steady", "burst", "sparse", "single", "mixed"]);
  let holdSp = false;
  for (let k = 0; k < notes.length; k++) {
    const note = notes[k];
    const T = note.time;
    const t = cleanHit(h, ctx, frets, st, note, k);
    if (note.timeLength <= 0) {
      // star power button around phrase ends, short and long presses
      if ((note.flags & 4) && rng.chance(0.6)) {
        const ts = T + rng.pick([0.001, 0.05, 0.3, 1, rng.range(0.01, 2)]);
        out.push(round(ts), h.ACT.StarPower, true);
        out.push(round(ts + rng.pick([0.02, 0.1, 0.5, 3, 8])), h.ACT.StarPower, false);
      }
      continue;
    }
    const end = T + note.timeLength;
    const a = T + 0.04;
    const b = end - 0.03;
    if (b <= a) continue;
    // whammy while the sustain is held: more often when the note is in a star power phrase
    if (spOn(note) || rng.chance(0.3)) {
      if (style === "steady") {
        const rate = rng.pick([0.02, 0.05, 0.1, 0.2, 0.24, 0.25, 0.26, 0.3]);
        for (let x = a; x < b; x += rate) out.push(round(x), h.ACT.Whammy, h.r6(rng.range(0.1, 1)));
        out.push(round(b), h.ACT.Whammy, 0);
      } else if (style === "burst") {
        for (let x = a; x < b; x += rng.range(0.3, 1.2)) {
          const n = rng.int(2, 8);
          for (let i = 0; i < n; i++) out.push(round(x + i * 0.04), h.ACT.Whammy, h.r6(rng.next()));
        }
      } else if (style === "sparse") {
        const n = rng.int(1, 3);
        for (let i = 0; i < n; i++) out.push(round(rng.range(a, b)), h.ACT.Whammy, h.r6(rng.range(0.2, 1)));
      } else if (style === "single") {
        out.push(round(a), h.ACT.Whammy, 1);
        if (rng.chance(0.4)) out.push(round(b), h.ACT.Whammy, 0);
      } else {
        h.whammy(out, rng, a, b, round);
      }
    }
    // activate star power during a sustain: press at a random point (long hold so the bar flips while held)
    if (rng.chance(0.35)) {
      const ts = rng.range(a, b);
      out.push(round(ts), h.ACT.StarPower, true);
      out.push(round(ts + rng.pick([0.05, 0.5, 2, 6])), h.ACT.StarPower, false);
    }
    holdSp = holdSp || false;
  }
  if (st.release !== null) frets.set(st.release, 0);
  frets.set(Math.max(frets.last + 0.05, (notes.length ? notes[notes.length - 1].time : 0) + 1), 0);
}

function guitarSustainModel(ctx) {
  const { rng, out, round, h } = ctx;
  const { nextUp, nextDown } = h;
  const frets = new h.Frets(out, round);
  const st = { release: null };
  const notes = ctx.notes.filter((n) => n.time >= ctx.t0 - 0.5 && n.time <= ctx.t1 + 0.5);
  let ext = null; // { mask, until }
  for (let k = 0; k < notes.length; k++) {
    const note = notes[k];
    const T = note.time;
    let fm = note.mask & 31;
    if (ext && ext.until > T) fm |= ext.mask; // keep the extended sustain finger down
    else ext = null;
    if (note.timeLength <= 0) {
      const t = T + Math.max(-0.03, Math.min(0.03, rng.normal(0, 0.012)));
      const lead = rng.range(0.012, 0.035);
      relNow(st, frets, t - lead);
      const sloppyMask = ext ? fm : note.mask & 31;
      if (note.type === 0 || k === 0 || rng.chance(0.3)) { frets.set(t - lead, sloppyMask); strumAt(h, ctx, t); } else frets.set(t, sloppyMask);
      continue;
    }
    const len = note.timeLength;
    const end = T + len;
    const t = T + Math.max(-0.03, Math.min(0.03, rng.normal(0, 0.012)));
    const lead = rng.range(0.012, 0.035);
    relNow(st, frets, t - lead);
    frets.set(t - lead, fm);
    if (note.type === 0 || k === 0 || rng.chance(0.3)) strumAt(h, ctx, t);
    const mode = rng.weighted([["hold", 18], ["drop", 22], ["dropOne", 14], ["extended", 16], ["strumDuring", 14], ["endExact", 16]]);
    if (mode === "hold") st.release = end - rng.range(0.01, 0.05);
    else if (mode === "drop") {
      // early drop and maybe a re-press after k * 0.025 * speed (and its ulps), as the sustain drop window allows
      const rt = T + len * rng.range(0.05, 0.9);
      frets.set(rt, 0);
      out.anchor(rt);
      if (rng.chance(0.7)) {
        const base = 0.025 * ctx.speed * rng.int(1, 6);
        const d = rng.pick([base, nextUp(base), nextDown(base), base * 0.5, rng.range(0.005, 0.3)]);
        frets.set(rt + d, fm);
        out.anchor(rt + d);
        st.release = end - 0.02;
      }
    } else if (mode === "dropOne" && note.chord) {
      const bits = [0, 1, 2, 3, 4].filter((f) => fm & (1 << f));
      const drop = rng.pick(bits);
      const rt = T + len * rng.range(0.1, 0.8);
      frets.set(rt, fm & ~(1 << drop));
      if (rng.chance(0.5)) frets.set(rt + rng.range(0.02, 0.2), fm);
      st.release = end - 0.02;
    } else if (mode === "extended") {
      ext = { mask: note.mask & 31, until: end };
      st.release = end + rng.range(-0.02, 0.05);
    } else if (mode === "strumDuring") {
      // strum something else while the sustain is held (the next note, or a random fret above)
      const nxt = notes[k + 1];
      const ts = nxt && nxt.time < end ? nxt.time : rng.range(T + 0.1, Math.max(T + 0.11, end - 0.05));
      const mm = nxt && nxt.time < end ? (nxt.mask & 31) | fm : fm | (1 << rng.int(0, 4));
      frets.set(ts - 0.02, mm);
      strumAt(h, ctx, ts);
      if (rng.chance(0.5)) frets.set(ts + rng.range(0.05, 0.2), fm);
      st.release = end - 0.02;
    } else {
      const e = rng.pick([end, nextUp(end), nextDown(end), end - 0.025, end - 0.025 + 1e-9, end - 0.025 - 1e-9, end + 0.02]);
      out.anchor(e);
      st.release = null;
      frets.set(e, 0);
    }
    if (rng.chance(0.25)) h.whammy(out, rng, T + 0.05, Math.max(T + 0.06, end - 0.05), round);
  }
  if (st.release !== null) frets.set(st.release, 0);
  frets.set(Math.max(frets.last + 0.05, (notes.length ? notes[notes.length - 1].time : 0) + 1), 0);
}

function guitarChordModel(ctx) {
  const { rng, out, round, h } = ctx;
  const { nextUp, nextDown } = h;
  const frets = new h.Frets(out, round);
  const st = { release: null };
  const notes = ctx.notes.filter((n) => n.time >= ctx.t0 - 0.5 && n.time <= ctx.t1 + 0.5);
  for (let k = 0; k < notes.length; k++) {
    const note = notes[k];
    const T = note.time;
    const open = (note.mask & 64) !== 0;
    const fm = note.mask & 31;
    const t = T + Math.max(-0.03, Math.min(0.03, rng.normal(0, 0.014)));
    const lead = rng.range(0.01, 0.035);
    relNow(st, frets, t - lead);
    const bits = [0, 1, 2, 3, 4].filter((f) => fm & (1 << f));
    const mode = rng.weighted([["exact", 22], ["anchor", 18], ["above", 10], ["subset", 10], ["staggerLow", 12], ["staggerHigh", 12], ["openWith", 8], ["wrong", 8]]);
    let mask = fm;
    if (mode === "anchor") mask = fm | (bits.length ? (1 << rng.int(0, Math.max(0, bits[0] - 1))) & ((1 << bits[bits.length - 1]) - 1) : 0);
    else if (mode === "above") mask = fm | (1 << rng.int(0, 4));
    else if (mode === "subset" && bits.length > 1) mask = fm & ~(1 << rng.pick(bits));
    else if (mode === "openWith") mask = open ? rng.pick([0, 1 << rng.int(0, 4), fm]) : fm | 0;
    else if (mode === "wrong") mask = rng.int(0, 31);
    const strummed = note.type === 0 || k === 0 || rng.chance(0.4) || open;
    if (mode === "staggerLow" || mode === "staggerHigh") {
      // chord frets pressed one after the other, then strummed (or hopo'd when no strum is needed)
      const order = mode === "staggerLow" ? bits : [...bits].reverse();
      let cur = 0;
      let x = t - lead - rng.range(0, 0.05);
      for (const f of order) { cur |= 1 << f; frets.set(x, cur); x += rng.pick([0.004, 0.012, 0.025, 0.04]); }
      if (strummed) strumAt(h, ctx, Math.max(t, x));
    } else {
      frets.set(t - lead, mask & 31);
      if (strummed) strumAt(h, ctx, t, rng.pick([undefined, 0.001, 0.12]));
      else if (rng.chance(0.3)) frets.set(t + rng.range(0.005, 0.05), fm); // chord completed after the press
    }
    if (rng.chance(0.15)) { const e = windowTime(h, rng, ctx.edges, T); out.anchor(e); strumAt(h, ctx, e); } // extra strum
    if (note.timeLength > 0) {
      const end = T + Math.max(...[note.timeLength, ...(note.childLens ?? [])]);
      st.release = end - rng.range(0.01, 0.05);
    }
  }
  if (st.release !== null) frets.set(st.release, 0);
  frets.set(Math.max(frets.last + 0.05, (notes.length ? notes[notes.length - 1].time : 0) + 1), 0);
}

function guitarLaneModel(ctx) {
  // rolls of the same fret at lane-like speeds (guitar lane phrases cannot come from a .chart; this still exercises
  // strum leniency and overstrum paths with fast repeats)
  const { rng, out, round, h } = ctx;
  const notes = ctx.notes.filter((n) => n.time >= ctx.t0 - 0.5 && n.time <= ctx.t1 + 0.5);
  const frets = new h.Frets(out, round);
  for (const note of notes) {
    const fm = note.mask & 31;
    const reps = rng.int(1, 5);
    const gap = rng.pick([0.02, 0.04, 0.06, 0.1]);
    for (let i = 0; i < reps; i++) {
      const t = note.time + (i - 1) * gap + rng.normal(0, 0.004);
      frets.set(t - 0.01, i % 2 && rng.chance(0.5) ? 0 : fm);
      strumAt(h, ctx, t, 0.01);
    }
  }
  frets.set((notes.length ? notes[notes.length - 1].time : 0) + 1, 0);
}

// ---------------------------------------------------------------------------------------------------------------
// drums

const SWAP_CYMBAL = (a) => (a >= 1 && a <= 3 ? a + 3 : a >= 4 && a <= 6 ? a - 3 : a);

function drumHit(ctx, t, action, v, arrive) {
  const { out, round } = ctx;
  out.push(round(t), action, v, arrive);
  if (ctx.rng.chance(0.3)) out.push(round(t + ctx.rng.range(0.01, 0.05)), action, 0, arrive);
}

function drumNotesIn(ctx) { return ctx.notes.filter((n) => n.time >= ctx.t0 - 0.5 && n.time <= ctx.t1 + 0.5); }

function drumsGhostModel(ctx) {
  // tom/cymbal mixups: in pro mode the wrong kind of pad does not hit, in non-pro it does
  const { rng, h } = ctx;
  for (const note of drumNotesIn(ctx)) {
    const T = note.time;
    for (let p = 0; p < note.pads.length; p++) {
      let action = h.padAction(note.pads[p]);
      if (action === undefined) action = 0;
      const r = rng.next();
      let t = T + rng.normal(0, 0.012);
      let a = action;
      if (r < 0.4) a = SWAP_CYMBAL(action);
      else if (r < 0.5) { drumHit(ctx, t - 0.01, SWAP_CYMBAL(action), h.r6(rng.range(0.4, 1))); } // wrong first, right after
      else if (r < 0.58) { a = SWAP_CYMBAL(action); drumHit(ctx, t + 0.005, action, h.r6(rng.range(0.4, 1))); } // wrong, then right
      else if (r < 0.64) { t = windowTime(h, rng, ctx.edges, T); ctx.out.anchor(t); }
      drumHit(ctx, t, a, h.r6(rng.range(0.4, 1)));
    }
  }
}

function drumsPowerModel(ctx) {
  const { rng, out, h } = ctx;
  const notes = drumNotesIn(ctx);
  const fills = ctx.song.phrases.filter((p) => p.type === 3 && p.end >= ctx.t0 && p.time <= ctx.t1);
  for (const note of notes) {
    for (let p = 0; p < note.pads.length; p++) {
      const action = h.padAction(note.pads[p]) ?? 0;
      let t = note.time + rng.normal(0, 0.012);
      // activator notes (the first note after a fill) are hit at the edges of their window or skipped
      if (rng.chance(0.15)) { t = windowTime(h, rng, ctx.edges, note.time); out.anchor(t); }
      if (rng.chance(0.04)) continue;
      drumHit(ctx, t, action, h.r6(rng.range(0.45, 1)));
    }
  }
  // fill ends: hits on and around the end of every fill, and all the pads at once (the fill hit must be activated
  // exactly when it becomes possible)
  for (const f of fills) {
    for (let i = 0; i < 3; i++) {
      const base = f.end + rng.pick([0, 0, 1e-9, -1e-9, 0.005, -0.005, 0.02, -0.02]);
      const t = rng.pick([base, h.nextUp(base), h.nextDown(base)]);
      out.anchor(t);
      drumHit(ctx, t, rng.pick([0, 1, 2, 3, 4, 5, 6, 7]), h.r6(rng.range(0.4, 1)));
    }
    if (rng.chance(0.5)) {
      const t = rng.range(f.time, f.end);
      drumHit(ctx, t, rng.pick([0, 1, 2, 3, 4, 5, 6, 7]), 1);
    }
  }
}

function drumsSustainModel(ctx) {
  // chords of pads: identical times in every order, and the same pads split over a few milliseconds
  const { rng, out, round, h } = ctx;
  for (const note of drumNotesIn(ctx)) {
    const T = note.time;
    const acts = note.pads.map((pad) => h.padAction(pad) ?? 0);
    const t = rng.chance(0.3) ? windowTime(h, rng, ctx.edges, T) : T + rng.normal(0, 0.01);
    if (rng.chance(0.3)) out.anchor(t);
    const mode = rng.weighted([["same", 40], ["reverse", 20], ["split", 20], ["twice", 10], ["arrive", 10]]);
    let order = acts.slice();
    if (mode === "reverse" || rng.chance(0.4)) order.reverse();
    if (mode === "same" || mode === "reverse") for (const a of order) out.push(round(t), a, h.r6(rng.range(0.4, 1)));
    else if (mode === "split") order.forEach((a, i) => out.push(round(t + i * rng.pick([0.001, 0.003, 0.008, 0.02])), a, h.r6(rng.range(0.4, 1))));
    else if (mode === "twice") for (const a of order) { out.push(round(t), a, 0.8); out.push(round(t), a, 0.8); }
    else for (const a of order) out.push(round(t), a, 0.7, round(t + rng.range(0.001, 0.05)));
    if (rng.chance(0.5)) for (const a of acts) out.push(round(t + 0.03), a, 0);
  }
}

function drumsChordModel(ctx) {
  // velocity and dynamics: hits at the 0.35 threshold and the floats next to it, accents, ghosts, wildcard, extra
  // pads that make a note look like a chord
  const { rng, out, round, h } = ctx;
  const thr = Math.fround(0.35);
  const vels = [0.35, thr, h.nextUp(thr), h.nextDown(thr), Math.fround(0.5), 0.65, Math.fround(0.65), 1, 0.01, 0.34, 0.36, 0];
  const f32 = new Float32Array(1);
  const i32 = new Int32Array(f32.buffer);
  const f32Up = (x) => { f32[0] = x; i32[0] += 1; return f32[0]; };
  const f32Down = (x) => { f32[0] = x; i32[0] -= 1; return f32[0]; };
  const allV = [...vels, f32Up(thr), f32Down(thr), f32Up(Math.fround(0.65)), f32Down(Math.fround(0.65))];
  for (const note of drumNotesIn(ctx)) {
    const T = note.time;
    for (let p = 0; p < note.pads.length; p++) {
      const action = h.padAction(note.pads[p]) ?? 0;
      const v = rng.chance(0.7) ? rng.pick(allV) : h.velocityFor(rng, note.padTypes[p]);
      const t = rng.chance(0.25) ? windowTime(h, rng, ctx.edges, T) : T + rng.normal(0, 0.012);
      if (rng.chance(0.1)) out.anchor(t);
      out.push(round(t), action, v);
      if (rng.chance(0.4)) out.push(round(t + rng.range(0.005, 0.05)), action, 0);
      if (rng.chance(0.08)) out.push(round(t + rng.range(-0.02, 0.02)), 13, rng.pick(allV)); // wildcard
      if (rng.chance(0.08)) out.push(round(t + rng.range(0.001, 0.03)), rng.pick([0, 1, 2, 3, 4, 5, 6, 7]), rng.pick(allV)); // extra pad
      if (note.pads[p] === 0 && rng.chance(0.1)) out.push(round(t + rng.range(0.03, 0.1)), 7, rng.pick(allV)); // second kick
    }
  }
}

function drumsLaneModel(ctx) {
  const { rng, out, round, h } = ctx;
  const notes = drumNotesIn(ctx);
  const lanes = ctx.song.phrases.filter((p) => (p.type === 1 || p.type === 2) && p.end >= ctx.t0 && p.time <= ctx.t1);
  // normal notes as in the perfect model, but skipping the ones that sit inside a lane (those are played below)
  const inLane = (n) => ctx.song.phrases.some((p) => (p.type === 1 || p.type === 2) && n.time >= p.time - 1e-6 && n.time <= p.end + 1e-6);
  const isKickLane = (n) => n.kickLane;
  const kickLaneTimes = notes.filter((n) => isKickLane(n));
  for (const note of notes) {
    if (note.kickLane || (inLane(note) && rng.chance(0.9))) continue; // kick lane notes are played below
    for (let p = 0; p < note.pads.length; p++) drumHit(ctx, note.time + rng.normal(0, 0.012), h.padAction(note.pads[p]) ?? 0, h.r6(rng.range(0.4, 1)));
  }
  for (const lane of lanes) {
    const padsInLane = [...new Set(notes.filter((n) => n.time >= lane.time - 1e-6 && n.time <= lane.end + 1e-6).flatMap((n) => n.pads))];
    const rate = rng.pick([0.02, 0.04, 0.06, 0.08, 0.12, 0.2, 0.35]);
    const mode = rng.weighted([["match", 45], ["slow", 15], ["wrong", 15], ["partial", 15], ["alt", 10]]);
    const pads = padsInLane.length ? padsInLane : [rng.int(1, 7)];
    const stop = mode === "partial" ? lane.time + (lane.end - lane.time) * rng.range(0.3, 0.8) : lane.end + 0.05;
    let i = 0;
    for (let t = lane.time - rng.range(0, 0.03); t < stop; t += mode === "slow" ? rate * 4 : rate) {
      let pad = pads[i % pads.length];
      if (mode === "wrong") pad = rng.int(1, 7);
      else if (mode === "alt") pad = pads[i % pads.length] === pads[0] && pads.length > 1 ? pads[1] : pads[0];
      drumHit(ctx, t, h.padAction(pad) ?? 0, h.r6(rng.range(0.4, 1)));
      i++;
    }
    // a hit right at the lane's start and end
    for (const b of [lane.time, lane.end]) {
      const t = rng.pick([b, h.nextUp(b), h.nextDown(b)]);
      out.anchor(t);
      drumHit(ctx, t, h.padAction(pads[0]) ?? 0, 0.8);
    }
  }
  // kick lanes: kicks at a pace, one by one or missing; and kicks timed so that the autohit window of one kick ends
  // exactly on the next kick lane note (the note then is, or is not, hit for the player)
  if (kickLaneTimes.length) {
    const laneWin = ctx.difficulty === "ExpertPlus" ? ctx.edges.lane : ctx.edges.lane * 2;
    for (let k = 0; k < kickLaneTimes.length; k++) {
      const n = kickLaneTimes[k];
      const prev = kickLaneTimes[k - 1];
      if (prev && n.time - prev.time < laneWin * 1.5 && rng.chance(0.85)) {
        // hit the previous kick at h with h + window === n.time (or a float next to it); skip this one
        let hh = n.time - laneWin;
        for (let i = 0; i < 6 && hh + laneWin !== n.time; i++) hh = i % 2 ? h.nextDown(hh) : h.nextUp(hh);
        const pick = rng.pick([hh, h.nextUp(hh), h.nextDown(hh), hh]);
        out.anchor(pick);
        out.anchor(n.time);
        out.push(pick, 7, 0.9);
        out.push(pick + 0.01, 7, 0);
        continue;
      }
      if (rng.chance(0.5)) drumHit(ctx, n.time + rng.normal(0, 0.01), 7, 0.9);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------

export function playExtra(ctx, model, drums) {
  if (drums) {
    if (model === "ghost") return drumsGhostModel(ctx);
    if (model === "power") return drumsPowerModel(ctx);
    if (model === "sustain") return drumsSustainModel(ctx);
    if (model === "chord") return drumsChordModel(ctx);
    if (model === "lane") return drumsLaneModel(ctx);
  } else {
    if (model === "ghost") return guitarGhostModel(ctx);
    if (model === "power") return guitarPowerModel(ctx);
    if (model === "sustain") return guitarSustainModel(ctx);
    if (model === "chord") return guitarChordModel(ctx);
    if (model === "lane") return guitarLaneModel(ctx);
  }
  throw new Error("unknown extra model " + model);
}
