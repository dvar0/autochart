// A light run of the JS port (no state dumping) used by the case generator to learn the exact times the engine
// schedules updates for (note front/back ends, sustain ends, timer expiries, star power, lanes ...), so a second pass
// can put inputs and frames exactly on them. It only picks times; the comparison with the reference is done as usual.

import {
  loadChartCached, Instrument, Difficulty, EnginePreset, InstrumentDifficulty, GameInput, YargFiveFretGuitarEngine,
  YargDrumsEngine, DrumMode, setDrumActivationFlags, GUITAR_STARS, BASS_STARS, DRUM_STARS, SOLO_STARS, SP_ACTIVATION,
  GuitarAction,
} from "./common.mjs";

export function makeInput(drums, s) {
  const v = s.v;
  if (drums || s.a === GuitarAction.Whammy) {
    const f = v === true ? 1 : v === false ? 0 : Number(v);
    return GameInput.createAxis(s.t, s.a, f);
  }
  return GameInput.createButton(s.t, s.a, typeof v === "boolean" ? v : Number(v) !== 0);
}

export function frameList(spec) {
  if (Array.isArray(spec)) return spec;
  const out = [];
  for (let i = 0; ; i++) { const t = spec.start + i * spec.dt; if (!(t <= spec.end)) break; out.push(t); }
  return out;
}

// Runs a case spec through the port. Returns { updates: [{ t, reason, now }], ready: [t], sustainEnds: [t], hits: [t] }.
export function probeCase(c) {
  const drums = c.instrument === "ProDrums" || c.instrument === "FourLaneDrums";
  const chart = loadChartCached(c.songDir);
  const inst = Instrument[c.instrument];
  const track = (drums ? chart.getDrumsTrack(inst) : chart.getFiveFretTrack(inst)).clone();
  const full = track.getDifficulty(Difficulty[c.difficulty]);
  if (drums) setDrumActivationFlags(full, SP_ACTIVATION[c.starPowerActivation ?? "RightmostNote"]);
  let notes = full;
  if (c.practice) {
    const list = full.notes.filter((n) => n.tick >= c.practice.startTick && n.tick < c.practice.endTick);
    notes = new InstrumentDifficulty(full.instrument, full.difficulty, list, full.phrases, full.textEvents, full.rangeShiftEvents);
  }
  let engine;
  if (drums) {
    const mode = c.instrument === "ProDrums" ? DrumMode.ProFourLane : DrumMode.NonProFourLane;
    engine = new YargDrumsEngine(notes, chart.syncTrack, EnginePreset.Default.drums.create(DRUM_STARS, SOLO_STARS, mode), false, false);
  } else {
    const isBass = c.instrument === "FiveFretBass";
    engine = new YargFiveFretGuitarEngine(notes, chart.syncTrack, EnginePreset.Default.fiveFretGuitar.create(isBass ? BASS_STARS : GUITAR_STARS, SOLO_STARS, isBass), false);
  }
  const res = { updates: [], ready: [], sustainEnds: [], hits: [] };
  const orig = engine.queueUpdateTime.bind(engine);
  engine.queueUpdateTime = (t, reason) => { res.updates.push({ t, reason, now: engine.currentTime }); orig(t, reason); };
  engine.onStarPowerReady = () => res.ready.push(engine.currentTime);
  engine.onSustainEnd = () => res.sustainEnds.push(engine.currentTime);
  engine.onNoteHit = () => res.hits.push(engine.currentTime);
  let starCount = 0;
  engine.onStarPowerStatus = (a) => {
    if (c.emulateEngineManager) { starCount += a ? 1 : -1; if (starCount < 0) starCount = 0; engine.updateBandMultiplier(Math.max(starCount * 2, 1)); }
  };
  const speed = c.practice ? (c.songSpeed >= 1 ? c.songSpeed : 1) : c.songSpeed;
  engine.setSpeed(speed);
  if (c.practice) {
    engine.reset(true);
    if (notes.notes.length > 0) { notes.notes[0].overridePreviousNote(); notes.notes[notes.notes.length - 1].overrideNextNote(); }
  }
  const inputs = c.inputs.map((i) => makeInput(drums, i));
  let pending = inputs.map((_, i) => i);
  for (const ft of frameList(c.frames)) {
    const still = [];
    for (const idx of pending) {
      const arrive = c.inputs[idx].arrive ?? c.inputs[idx].t;
      if (arrive <= ft) engine.queueInput(inputs[idx]); else still.push(idx);
    }
    pending = still;
    engine.update(ft);
  }
  return res;
}
