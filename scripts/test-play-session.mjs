#!/usr/bin/env node
// Play-session tests: parity of createPlaySession against the YARG engine harness references (the JS port runner
// always, the C# runner when dotnet is available), render-note mapping, input mapping (keyboard, gamepad, MIDI,
// bindings, hub) with synthetic events, and the play clock with a fake AudioContext.
//
//   node scripts/test-play-session.mjs            fixture cases + fuzz cases
//   node scripts/test-play-session.mjs --no-cs    skip the C# reference
//   FUZZ_COUNT=20 node scripts/test-play-session.mjs   more fuzz cases per song/part

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = path.join(ROOT, "scripts", "yarg-engine");
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

const { createPlaySession, PlayError } = await imp("src/lib/play/session.js");
const { createPlayClock } = await imp("src/lib/play/clock.js");
const { GameEngine } = await imp("src/highway/GameEngine.js");
const { GameInput } = await imp("src/lib/play/yarg/input/gameInput.js");
const { parseChart } = await imp("src/lib/chart/parseChart.js");
const { buildPlayablePartTrack } = await imp("src/lib/chart/tempoMap.js");
const { generateCases } = await imp("scripts/yarg-engine/fuzz.mjs");
const kb = await imp("src/lib/play/input/keyboard.js");
const gp = await imp("src/lib/play/input/gamepad.js");
const md = await imp("src/lib/play/input/midi.js");
const { createBindings, sanitizeBindings, BINDINGS_KEY } = await imp("src/lib/play/input/bindings.js");
const { createInputHub } = await imp("src/lib/play/input/inputHub.js");
const { eventTime } = await imp("src/lib/play/input/timestamp.js");

const args = new Set(process.argv.slice(2));
const FUZZ_COUNT = Number(process.env.FUZZ_COUNT || 10);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "play-session-"));
const counts = { sections: 0, assertions: 0, cases: 0, notes: 0, statCompares: 0, noteCompares: 0, eventCompares: 0 };
let failed = 0;

function section(name, fn) {
  counts.sections++;
  try {
    const r = fn();
    if (r && typeof r.then === "function") return r.then(() => console.log(`ok   ${name}`), (e) => bad(name, e));
    console.log(`ok   ${name}`);
  } catch (e) { bad(name, e); }
  return null;
}
function bad(name, e) { failed++; console.log(`FAIL ${name}\n     ${String(e?.stack || e).split("\n").slice(0, 6).join("\n     ")}`); }
const eq = (a, b, msg) => { counts.assertions++; assert.deepStrictEqual(a, b, msg ?? "values differ"); };
const near = (a, b, tol, msg) => { counts.assertions++; assert.ok(Math.abs(a - b) <= tol, `${msg || ""} ${a} vs ${b} (tol ${tol})`); };
const truthy = (v, msg) => { counts.assertions++; assert.ok(v, msg); };

// ---------------------------------------------------------------------------------------------------------------
// 1. Parity with the harness references

const GUITAR_NAMES = { 0: "green", 1: "red", 2: "yellow", 3: "blue", 4: "orange", 6: "strumUp", 7: "strumDown", 8: "whammy", 9: "starPower" };
const DRUM_NAMES = { 0: "red", 1: "yellowTom", 2: "blueTom", 3: "greenTom", 4: "yellowCymbal", 5: "blueCymbal", 6: "greenCymbal", 7: "kick" };
const PART = { FiveFretGuitar: "guitar", FiveFretBass: "bass", ProDrums: "drums", FourLaneDrums: "drums" };
const DIFF = { Easy: "easy", Medium: "medium", Hard: "hard", Expert: "expert", ExpertPlus: "expertPlus" };

const songCache = new Map();
function readSong(dir) {
  if (!songCache.has(dir)) {
    const ini = path.join(dir, "song.ini");
    songCache.set(dir, {
      chartText: fs.readFileSync(path.join(dir, "notes.chart"), "utf8"),
      iniText: fs.existsSync(ini) ? fs.readFileSync(ini, "utf8") : null,
    });
  }
  return songCache.get(dir);
}

const STATE_OF = (n) => (n.wasHit ? "hit" : n.wasMissed ? "missed" : "pending");

// Runs one case through a session exactly like runJs/runCs drive the engine; returns the session and skip count.
function driveCase(c) {
  const song = readSong(c.songDir);
  const drums = c.instrument === "ProDrums" || c.instrument === "FourLaneDrums";
  const session = createPlaySession({
    chartText: song.chartText,
    iniText: song.iniText,
    part: PART[c.instrument],
    difficulty: DIFF[c.difficulty],
    proDrums: c.instrument !== "FourLaneDrums",
    songSpeed: c.songSpeed ?? 1,
  });
  const frames = Array.isArray(c.frames) ? c.frames : (() => {
    const out = [];
    for (let i = 0; ; i++) { const t = c.frames.start + i * c.frames.dt; if (!(t <= c.frames.end)) break; out.push(t); }
    return out;
  })();
  const names = drums ? DRUM_NAMES : GUITAR_NAMES;
  const opts = {
    practice: Boolean(c.practice),
    bandMultiplier: Boolean(c.emulateEngineManager),
    starPowerActivation: drums ? ({ Freestyle: 0, RightmostLane: 1, RightmostNote: 2, AllNotes: 3 })[c.starPowerActivation ?? "RightmostNote"] : undefined,
  };
  let startTime = frames[0] ?? 0;
  if (c.practice) {
    const first = session.notes.find((n) => n.tick >= c.practice.startTick && n.tick < c.practice.endTick);
    if (!first) return null;
    startTime = first.time;
    opts.endTick = c.practice.endTick;
  }
  session.start(startTime, opts);
  const counters = { hit: 0, miss: 0, overstrum: 0, overhit: 0 };
  session.on("hit", () => counters.hit++);
  session.on("miss", () => counters.miss++);
  session.on("overstrum", () => counters.overstrum++);
  session.on("overhit", () => counters.overhit++);

  let skipped = 0;
  let pending = c.inputs.map((_, i) => i);
  for (const ft of frames) {
    const still = [];
    for (const idx of pending) {
      const i = c.inputs[idx];
      if ((i.arrive ?? i.t) <= ft) {
        const action = names[i.a];
        if (!action) {
          // an action the session does not expose (the fuzzer sends a few): the engine still sees it, as in the game
          skipped++;
          const v = i.v === true ? 1 : i.v === false ? 0 : i.v;
          session.engine.queueInput(drums || i.a === 8 ? GameInput.createAxis(i.t, i.a, Number(v)) : GameInput.createButton(i.t, i.a, Boolean(v)));
          continue;
        }
        const v = action === "whammy" ? (i.v === true ? 1 : i.v === false ? 0 : i.v) : i.v;
        session.queueInput(action, v, i.t);
      } else still.push(idx);
    }
    pending = still;
    session.update(ft);
  }
  return { session, counters, skipped, drums };
}

// Reference stats the session must reproduce, by key, from engine.engineStats (all of them) plus its own derived ones.
function compareToReference(c, ref, run) {
  const { session, counters, drums } = run;
  const engineStats = session.engine.engineStats ?? session.engine.baseStats;
  for (const [key, expected] of Object.entries(ref.final.stats)) {
    const actual = engineStats[key];
    counts.statCompares++;
    if (typeof expected === "number") assert.ok(Object.is(actual, expected) || actual === expected, `${c.id}: stats.${key} ${actual} != ${expected}`);
    else {
      const plain = actual instanceof Map ? [...actual.entries()].sort((a, b) => a[0] - b[0]) : actual;
      assert.deepStrictEqual(JSON.parse(JSON.stringify(plain ?? null)), expected, `${c.id}: stats.${key}`);
    }
  }
  // derived stats
  const s = session.stats;
  const r = ref.final.stats;
  const same = (a, b, what) => { counts.statCompares++; assert.ok(a === b, `${c.id}: session.stats.${what} ${a} != ${b}`); };
  same(s.combo, r.combo, "combo");
  same(s.maxCombo, r.maxCombo, "maxCombo");
  same(s.notesHit, r.notesHit, "notesHit");
  same(s.totalNotes, r.totalNotes, "totalNotes");
  same(s.score, r.totalScore, "score");
  if (r.stars !== undefined) same(s.stars, r.stars, "stars");
  if (drums) same(s.overhits, r.overhits, "overhits"); else same(s.overstrums, r.overstrums, "overstrums");
  // per note
  const offset = ref.case.engineNoteOffset;
  ref.final.notes.forEach((refNote, j) => {
    const rn = session.notes[offset + j];
    assert.ok(rn, `${c.id}: no render note for reference note ${j}`);
    counts.noteCompares++;
    if (drums) {
      const states = [STATE_OF(refNote), ...(refNote.childNotes || []).map(STATE_OF)];
      assert.equal(rn.play.pads.length, states.length, `${c.id}: pad count of note ${j}`);
      for (const pad of rn.pads) assert.equal(rn.play.pads[pad.child + 1].state, states[pad.child + 1], `${c.id}: note ${j} pad ${pad.child}`);
    } else {
      assert.equal(rn.play.state, STATE_OF(refNote), `${c.id}: note ${j} state`);
    }
  });
  for (let i = 0; i < Math.min(offset, session.notes.length); i++) assert.equal(session.notes[i].play.state, "skipped", `${c.id}: note ${i} skipped`);
  // events: the session reports every engine hit / miss / overstrum / overhit once
  if (ref.events) {
    const n = (name) => ref.events.filter((e) => e.name === name).length;
    const checks = [["hit", counters.hit, n("OnNoteHit")], ["miss", counters.miss, n("OnNoteMissed")],
      [drums ? "overhit" : "overstrum", drums ? counters.overhit : counters.overstrum, n(drums ? "OnOverhit" : "OnOverstrum")]];
    for (const [what, a, b] of checks) { counts.eventCompares++; assert.equal(a, b, `${c.id}: ${what} events`); }
  }
}

// The C# reference needs .NET and the YARG.Core checkout runCs.cjs builds against.
const CS_CORE = process.env.AUTOCHART_YARG_CORE_PATH || path.join(os.homedir(), ".local", "share", "autochart-tools", "YARG.Core-nightly");
const CS_AVAILABLE = !args.has("--no-cs") && fs.existsSync(path.join(CS_CORE, "YARG.Core", "YARG.Core.csproj")) &&
  spawnSync("dotnet", ["--version"], { stdio: "ignore" }).status === 0;

function caseDirs() {
  const fixtures = path.join(HARNESS, "fixtures");
  const dir = path.join(tmp, "cases");
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(path.join(fixtures, "cases"))) {
    const c = JSON.parse(fs.readFileSync(path.join(fixtures, "cases", f), "utf8"));
    c.songDir = path.resolve(path.join(fixtures, "cases"), c.songDir);
    fs.writeFileSync(path.join(dir, f), JSON.stringify(c));
  }
  const combos = [
    ["guitar-basic", "FiveFretGuitar", "Expert"], ["guitar-basic", "FiveFretGuitar", "Hard"],
    ["bass-short", "FiveFretBass", "Expert"],
    ["drums-basic", "ProDrums", "Expert"], ["drums-basic", "ProDrums", "ExpertPlus"], ["drums-basic", "FourLaneDrums", "Expert"],
  ];
  let fuzz = 0;
  for (const [song, instrument, difficulty] of combos) {
    let list = [];
    try {
      list = generateCases({ songDir: path.join(fixtures, song), instrument, difficulty, seed: "play-session", model: "all", scope: "mixed", frames: "mixed", count: FUZZ_COUNT, chartAll: false });
    } catch (e) { console.log(`note: no fuzz for ${song} ${instrument} ${difficulty}: ${e.message}`); }
    for (const c of list) {
      const { meta, ...rest } = c;
      fs.writeFileSync(path.join(dir, c.id + ".json"), JSON.stringify(rest));
      fuzz++;
    }
  }
  return { dir, fuzz };
}

const { dir: casesDir, fuzz: fuzzCount } = caseDirs();
const caseFiles = fs.readdirSync(casesDir).filter((f) => f.endsWith(".json")).sort();
console.log(`${caseFiles.length} cases (${caseFiles.length - fuzzCount} fixture, ${fuzzCount} fuzz); C# reference ${CS_AVAILABLE ? "on" : "off (no dotnet or YARG.Core)"}`);

function runReference(kind) {
  const out = path.join(tmp, kind);
  const script = kind === "js" ? "runJs.mjs" : "runCs.cjs";
  const r = spawnSync("node", [path.join(HARNESS, script), casesDir, out], { encoding: "utf8", maxBuffer: 1 << 28, timeout: 600000 });
  if (r.status !== 0 && !fs.existsSync(out)) throw new Error(`${script} failed: ${(r.stderr || r.stdout || "").slice(-600)}`);
  return out;
}

function parityAgainst(kind) {
  const out = runReference(kind);
  let compared = 0;
  let skippedCases = 0;
  let skippedInputs = 0;
  for (const f of caseFiles) {
    const c = JSON.parse(fs.readFileSync(path.join(casesDir, f), "utf8"));
    const refFile = path.join(out, f);
    if (!fs.existsSync(refFile)) throw new Error(`${kind}: no output for ${f}`);
    const ref = JSON.parse(fs.readFileSync(refFile, "utf8"));
    if (ref.error) { skippedCases++; continue; }
    const run = driveCase(c);
    if (!run) { skippedCases++; continue; }
    skippedInputs += run.skipped;
    compareToReference(c, ref, run);
    counts.cases++;
    counts.notes += ref.final.notes.length;
    compared++;
  }
  console.log(`     ${kind}: ${compared} cases compared, ${skippedCases} skipped (empty practice / reference error), ${skippedInputs} inputs the session does not expose (fed to the engine raw)`);
  truthy(compared > 0, `${kind}: nothing compared`);
}

await section("parity with the JS port runner (runJs)", () => parityAgainst("js"));
if (CS_AVAILABLE) await section("parity with the C# reference (runCs)", () => parityAgainst("cs"));
else console.log("skip parity with the C# reference (no dotnet, no YARG.Core checkout, or --no-cs)");

// ---------------------------------------------------------------------------------------------------------------
// 2. Render-note mapping (against the app's own .chart reader)

await section("render notes match the app's chart reader (guitar, bass, pro drums)", () => {
  const fx = path.join(HARNESS, "fixtures");
  const cases = [["guitar-basic", "guitar", "expert"], ["guitar-basic", "guitar", "hard"], ["bass-short", "bass", "expert"], ["drums-basic", "drums", "expert"], ["drums-basic", "drums", "expertPlus"]];
  for (const [song, part, difficulty] of cases) {
    const { chartText, iniText } = readSong(path.join(fx, song));
    const parsed = parseChart(chartText);
    let app;
    try { app = buildPlayablePartTrack(parsed, part, difficulty === "expertPlus" ? "expertPlus" : difficulty); } catch { continue; }
    const session = createPlaySession({ chartText, iniText, part, difficulty });
    session.start(0, { practice: false });
    const mine = session.notes;
    const byTick = new Map(mine.map((n) => [n.tick, n]));
    let checked = 0;
    // the app's reader keeps 2x kicks below Expert+; YARG drops them there
    const appNotes = part === "drums" && difficulty !== "expertPlus" ? app.notes.filter((a) => !(a.doubleKick && a.frets.length === 0)) : app.notes;
    for (const a of appNotes) {
      const m = byTick.get(a.tick);
      if (!m) {
        // the app's reader keeps a lone kick-only 2x etc.; every app note must map to a chord
        assert.fail(`${song}/${part}/${difficulty}: no render note at tick ${a.tick}`);
      }
      near(m.time, a.time, 1e-9, "time");
      eq(m.frets, [...a.frets].sort((x, y) => x - y), `${song} tick ${a.tick} frets`);
      eq(m.open, Boolean(a.open), `${song} tick ${a.tick} open`);
      if (part !== "drums") {
        eq(m.sustain, a.sustain, `${song} tick ${a.tick} sustain`);
        if (a.sustain > 0) near(m.endTime, a.endTime, 1e-9, "endTime");
        if (a.tap) eq(m.kind, "tap", `${song} tick ${a.tick} tap`);
      } else {
        eq(m.cymbals, [...(a.cymbals || [])].sort((x, y) => x - y), `${song} tick ${a.tick} cymbals`);
        eq(Boolean(m.kick), Boolean(a.kick), `${song} tick ${a.tick} kick`);
        eq(m.pads.length, a.frets.length + (a.kick ? 1 : 0), `${song} tick ${a.tick} pad count`);
      }
      checked++;
    }
    eq(mine.length, appNotes.length, `${song}/${part}/${difficulty}: note count`);
    for (let i = 1; i < mine.length; i++) truthy(mine[i].time >= mine[i - 1].time, "sorted by time");
    mine.forEach((n, i) => { eq(n.index, i, "index"); eq(session.yargNote(n).time, n.time, "yargNote time"); });
    truthy(checked > 0);
    counts.notes += checked;
  }
});

await section("pro/non-pro drums: same chart, cymbal and tom are different inputs only in pro", () => {
  const { chartText, iniText } = readSong(path.join(HARNESS, "fixtures", "drums-basic"));
  const mk = (proDrums) => createPlaySession({ chartText, iniText, part: "drums", difficulty: "expert", proDrums });
  const pro = mk(true);
  const four = mk(false);
  truthy(pro.notes.some((n) => n.cymbals.length > 0), "pro has cymbals");
  // find the first cymbal chord, hit it with the tom action of its lane: overhit in pro, hit in 4-lane
  const cym = pro.notes.find((n) => n.cymbals.length === 1 && n.frets.length === 1 && !n.kick);
  truthy(cym, "a single cymbal chord");
  const wrong = ["yellowTom", "yellowTom", "blueTom", "greenTom"][cym.cymbals[0]] ?? "yellowTom";
  const lane = cym.cymbals[0];
  const tom = [null, "yellowTom", "blueTom", "greenTom"][lane] ?? "red";
  for (const [s, expectHit] of [[pro, false], [four, true]]) {
    s.start(cym.time - 1, { practice: false });
    s.update(cym.time - 0.5);
    let over = 0;
    s.on("overhit", () => over++);
    s.queueInput(tom, 1, cym.time);
    s.update(cym.time + 0.01);
    const p = s.notes[cym.index].play.pads.find((x) => x.state === "hit");
    eq(Boolean(p), expectHit, `${s.proDrums ? "pro" : "4-lane"}: tom on a cymbal note (${wrong})`);
    if (!expectHit) eq(over, 1, "pro overhit");
  }
});

await section("start past the end, before the first note, and restart", () => {
  const { chartText, iniText } = readSong(path.join(HARNESS, "fixtures", "guitar-basic"));
  const s = createPlaySession({ chartText, iniText, part: "guitar", difficulty: "expert" });
  const last = s.notes[s.notes.length - 1];
  s.start(last.time + 100);
  eq(s.practice, true);
  eq(s.notes.filter((n) => n.play.state === "pending").length, 1, "only the last chord is played");
  s.start(0);
  eq(s.practice, false);
  eq(s.notes.every((n) => n.play.state === "pending"), true, "restart clears");
  s.start(s.notes[2].time - 0.001);
  eq(s.practice, true);
  eq(s.notes.slice(0, 2).every((n) => n.play.state === "skipped"), true);
  eq(s.queueInput("green", true, 1), true);
  eq(s.queueInput("bogus", true, 1), false);
  s.pause();
  eq(s.queueInput("green", true, 1), false, "paused ignores");
  s.dispose();
  assert.throws(() => s.start(0), (e) => e instanceof PlayError && e.code === "disposed");
});

await section("lead-in: frets light and a held fret counts for the first note; nothing is judged before the start", () => {
  const { chartText, iniText } = readSong(path.join(HARNESS, "fixtures", "guitar-basic"));
  const s = createPlaySession({ chartText, iniText, part: "guitar", difficulty: "expert" });
  const first = s.notes[0];
  truthy(first.frets.length >= 1, "a fret note first");
  const names = ["green", "red", "yellow", "blue", "orange"];
  s.start(first.time);
  let over = 0;
  s.on("overstrum", () => over++);
  // during the lead-in: the strike line follows the held frets, the engine hears nothing
  const held = first.frets.map((f) => names[f]);
  for (const a of held) s.previewInput(a, true, first.time - 1);
  s.previewInput("strumDown", true, first.time - 1);
  s.previewFrame(first.time - 1);
  for (const f of first.frets) eq(s.heldLanes.lanes[f], true, "fret lit in the lead-in");
  eq(s.stats.notesHit, 0);
  eq(over, 0, "no overstrum in the lead-in");
  eq(first.play.state, "pending");
  // the run starts with those frets still down, then the first strum hits
  s.holdFrets((a) => held.includes(a), first.time);
  s.update(first.time);
  eq(s.queueInput("strumDown", true, first.time + 0.01), true);
  s.update(first.time + 0.05);
  eq(first.play.state, "hit", "the held fret counted for the first note");
  eq(over, 0);
  s.dispose();
});

await section("armed (paused before Play): frets light and go out, nothing is judged", () => {
  const { chartText, iniText } = readSong(path.join(HARNESS, "fixtures", "guitar-basic"));
  const s = createPlaySession({ chartText, iniText, part: "guitar", difficulty: "expert" });
  s.start(0);
  s.pause();
  let over = 0;
  s.on("overstrum", () => over++);
  s.previewInput("red", 1, 0);
  s.previewInput("strumDown", 1, 0);
  s.previewFrame(0);
  eq(s.heldLanes.lanes[1], true, "red lit while armed");
  eq(s.heldLanes.open, false);
  s.previewInput("red", 0, 0);
  s.previewFrame(0);
  eq(s.heldLanes.lanes[1], false, "red out on release");
  eq(s.heldLanes.open, true);
  eq(over, 0);
  eq(s.stats.notesHit, 0);
  s.dispose();
});

await section("errors are PlayError codes", () => {
  const { chartText, iniText } = readSong(path.join(HARNESS, "fixtures", "guitar-basic"));
  const code = (opts) => { try { createPlaySession(opts); } catch (e) { return e instanceof PlayError ? e.code : "other:" + e; } return null; };
  eq(code({ part: "guitar", difficulty: "expert" }), "bad-options");
  eq(code({ chartText, part: "kazoo", difficulty: "expert" }), "bad-options");
  eq(code({ chartText, part: "bass", difficulty: "expert", iniText }), "difficulty-missing");
  eq(code({ chartText, part: "drums", difficulty: "expert", iniText }), "difficulty-missing");
});

// ---------------------------------------------------------------------------------------------------------------
// 3. Input mapping (pure functions, synthetic events)

function keyEvent(type, code, extra = {}) {
  return { type, code, repeat: false, ctrlKey: false, metaKey: false, altKey: false, target: { tagName: "DIV" }, timeStamp: 100, ...extra };
}

await section("timestamp normalisation", () => {
  eq(eventTime(100, 150, 0), 100);
  eq(eventTime(0, 150, 0), 150, "zero means now");
  eq(eventTime(200, 150, 0), 150, "never ahead of now");
  eq(eventTime(1.7e12 + 100, 150, 1.7e12), 100, "epoch time base");
  eq(eventTime(1, 10000, 0), 10000, "stale");
  eq(eventTime(NaN, 150, 0), 150);
});

await section("keyboard defaults and mapping", () => {
  const g = kb.DEFAULT_KEYBOARD.guitar;
  eq([g.green, g.red, g.yellow, g.blue, g.orange], [["KeyA"], ["KeyS"], ["KeyD"], ["KeyF"], ["KeyG"]]);
  eq(g.strumUp, ["ArrowUp"]);
  eq(g.strumDown, ["ArrowDown", "Enter"]);
  eq(g.starPower, ["Space", "ShiftRight"]);
  const d = kb.DEFAULT_KEYBOARD.drums;
  eq([d.kick, d.red, d.yellowTom, d.blueTom, d.greenTom, d.yellowCymbal, d.blueCymbal, d.greenCymbal],
    [["Space"], ["KeyS"], ["KeyD"], ["KeyF"], ["KeyG"], ["KeyE"], ["KeyR"], ["KeyT"]]);
  const lookup = kb.invertBindings(g);
  const held = new Set();
  eq(kb.mapKeyEvent(keyEvent("keydown", "KeyA"), lookup, held, 500), { inputs: [{ action: "green", value: 1, time: 100 }], consume: true });
  eq(kb.mapKeyEvent(keyEvent("keydown", "KeyA", { repeat: true }), lookup, held, 500), { inputs: [], consume: true }, "repeat ignored but consumed");
  eq(kb.mapKeyEvent(keyEvent("keydown", "KeyA"), lookup, held, 500).inputs, [], "already held");
  eq(kb.mapKeyEvent(keyEvent("keyup", "KeyA", { timeStamp: 180 }), lookup, held, 500).inputs, [{ action: "green", value: 0, time: 180 }]);
  eq(kb.mapKeyEvent(keyEvent("keyup", "KeyA"), lookup, held, 500).inputs, [], "release without press");
  eq(kb.mapKeyEvent(keyEvent("keydown", "KeyZ"), lookup, held, 500), { inputs: [], consume: false }, "unbound key passes through");
  eq(kb.mapKeyEvent(keyEvent("keydown", "KeyA", { ctrlKey: true }), lookup, new Set(), 500).consume, false, "ctrl+key is the app's");
  eq(kb.mapKeyEvent(keyEvent("keydown", "KeyA", { target: { tagName: "INPUT" } }), lookup, new Set(), 500).consume, false, "typing field");
  eq(kb.mapKeyEvent(keyEvent("keydown", "Enter"), lookup, new Set(), 500).inputs[0].action, "strumDown");
  const h2 = new Set();
  kb.mapKeyEvent(keyEvent("keydown", "KeyS"), lookup, h2, 500);
  kb.mapKeyEvent(keyEvent("keydown", "ArrowUp"), lookup, h2, 500);
  eq(kb.releaseAll(lookup, h2, 777).map((i) => i.action).sort(), ["red", "strumUp"], "blur releases");
  eq(h2.size, 0);
  const dl = kb.invertBindings(d);
  eq(kb.mapKeyEvent(keyEvent("keydown", "Space"), dl, new Set(), 500).inputs[0].action, "kick");
});

await section("gamepad mapping", () => {
  const b = gp.DEFAULT_GAMEPAD.guitar;
  const pad = (down = [], axes = [0, 0, 0, 0], timestamp = 90) => ({ buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: down.includes(i), value: down.includes(i) ? 1 : 0 })), axes, timestamp });
  const st = {};
  eq(gp.mapGamepadPoll(pad([]), st, b, 100), [], "nothing down");
  eq(gp.mapGamepadPoll(pad([0, 13]), st, b, 100), [{ action: "green", value: 1, time: 90 }, { action: "strumDown", value: 1, time: 90 }], "frets before strums");
  eq(gp.mapGamepadPoll(pad([0, 13]), st, b, 100), [], "no change, no events");
  eq(gp.mapGamepadPoll(pad([13, 8], [0, 0, 0, 0], 95), st, b, 100), [{ action: "green", value: 0, time: 95 }, { action: "starPower", value: 1, time: 95 }], "release and press in one poll, fixed order");
  // whammy: rest -1 (many pads rest at the low end), pushed to 1
  const w = {};
  eq(gp.mapGamepadPoll(pad([], [0, 0, -1, 0]), w, b, 100), [], "rest reading is zero");
  const up = gp.mapGamepadPoll(pad([], [0, 0, 1, 0]), w, b, 100);
  eq(up.length, 1);
  near(up[0].value, 1, 1e-9, "whammy full");
  const half = gp.mapGamepadPoll(pad([], [0, 0, 0, 0]), w, b, 100);
  near(half[0].value, 0.5, 1e-9, "whammy half");
  eq(gp.mapGamepadPoll(pad([], [0, 0, 0.001, 0]), w, b, 100), [], "tiny wiggle below the step is dropped");
  // axis as a digital input
  const axisB = { green: [{ type: "axis", index: 1, dir: -1 }] };
  const a = {};
  eq(gp.mapGamepadPoll(pad([], [0, -0.9, 0, 0]), a, axisB, 100)[0], { action: "green", value: 1, time: 90 });
  eq(gp.mapGamepadPoll(pad([], [0, 0, 0, 0]), a, axisB, 100)[0].value, 0);
  eq(gp.firstPress(pad([3]), { buttons: [], axes: [] }), { type: "button", index: 3 });
  eq(gp.firstPress(pad([], [0, 0, 0.95, 0]), { buttons: [], axes: [0, 0, 0, 0] }), { type: "axis", index: 2, dir: 1 });
});

await section("midi mapping", () => {
  const lookup = md.invertNotes(md.DEFAULT_MIDI.drums);
  eq(md.parseNoteOn(new Uint8Array([0x99, 38, 100])), { note: 38, velocity: 100 });
  eq(md.parseNoteOn(new Uint8Array([0x99, 38, 0])), null, "velocity 0 is note-off");
  eq(md.parseNoteOn(new Uint8Array([0x89, 38, 64])), null, "note-off");
  eq(md.parseNoteOn(new Uint8Array([0xb0, 7, 64])), null, "control change");
  const at = (note, vel = 127, ch = 9) => md.mapMidiMessage(new Uint8Array([0x90 | ch, note, vel]), 100, lookup, 150);
  eq(at(36)[0], { action: "kick", value: 1, time: 100 });
  eq(at(38, 64)[0].action, "red");
  near(at(38, 64)[0].value, 64 / 127, 1e-12);
  eq(at(38, 100, 0)[0].action, "red", "any channel");
  eq([48, 45, 41, 42, 51, 49].map((n) => at(n)[0].action), ["yellowTom", "blueTom", "greenTom", "yellowCymbal", "blueCymbal", "greenCymbal"]);
  eq(at(44), [], "hi-hat pedal unbound");
  eq(at(99), [], "unbound note");
});

await section("midi source: permission denied and success paths", async () => {
  const emitted = [];
  const denied = md.createMidiSource({ nav: { requestMIDIAccess: async () => { const e = new Error("no"); e.name = "SecurityError"; throw e; } }, getLookup: () => new Map(), emit: () => {} });
  eq(await denied.start(), { ok: false, error: "SecurityError" });
  eq(await md.createMidiSource({ nav: {}, getLookup: () => new Map(), emit: () => {} }).start(), { ok: false, error: "unsupported" });
  const input = new EventTarget();
  input.name = "kit";
  const access = { inputs: new Map([["a", input]]), onstatechange: null };
  const src = md.createMidiSource({ nav: { requestMIDIAccess: async (o) => { eq(o, { sysex: false }); return access; } }, getLookup: () => md.invertNotes(md.DEFAULT_MIDI.drums), emit: (e) => emitted.push(e), now: () => 200 });
  eq(await src.start(), { ok: true, inputs: ["kit"] });
  const msg = new Event("midimessage");
  Object.defineProperty(msg, "data", { value: new Uint8Array([0x99, 36, 90]) });
  Object.defineProperty(msg, "timeStamp", { value: 150 });
  input.dispatchEvent(msg);
  eq(emitted.length, 1);
  eq(emitted[0].action, "kick");
  eq(emitted[0].time, 150);
  eq(emitted[0].device, "midi");
  src.stop();
  input.dispatchEvent(msg);
  eq(emitted.length, 1, "stopped");
});

await section("bindings: defaults, sanitising, learn, persistence", () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const b = createBindings({ storage });
  eq(b.get("keyboard", "guitar").green, ["KeyA"]);
  eq(b.inputOffsetMs, 0);
  b.setInputOffsetMs(35);
  eq(JSON.parse(store.get(BINDINGS_KEY)).inputOffsetMs, 35, "persisted");
  eq(createBindings({ storage }).inputOffsetMs, 35, "reloaded");
  b.setInputOffsetMs(99999);
  eq(b.inputOffsetMs, 500, "clamped");
  // learn: next press from any device
  let learned = null;
  b.learn("guitar", "orange").then((r) => { learned = r; });
  eq(b.offerRaw({ dev: "key", code: "KeyH" }), true);
  return Promise.resolve().then(() => {
    eq(learned, { device: "keyboard", entry: "KeyH" });
    eq(b.get("keyboard", "guitar").orange, ["KeyH"]);
    // one owner per input: binding KeyA to red takes it from green
    b.learn("guitar", "red");
    b.offerRaw({ dev: "key", code: "KeyA" });
    eq(b.get("keyboard", "guitar").green, []);
    eq(b.get("keyboard", "guitar").red, ["KeyA"]);
    eq(b.offerRaw({ dev: "key", code: "KeyQ" }), false, "not learning: not consumed");
    b.learn("drums", "red");
    b.offerRaw({ dev: "midi", note: 40 });
    eq(b.get("midi", "drums").red, [40]);
    b.learn("guitar", "whammy");
    b.offerRaw({ dev: "pad", type: "axis", index: 3, dir: 1 });
    eq(b.get("gamepad", "guitar").whammy, [{ type: "axisValue", index: 3 }], "whammy takes an analog axis");
    let cancelled = "x";
    b.learn("guitar", "green").then((r) => { cancelled = r; });
    b.cancelLearn();
    return Promise.resolve().then(() => {
      eq(cancelled, null);
      b.reset("keyboard", "guitar");
      eq(b.get("keyboard", "guitar").green, ["KeyA"], "reset");
      // sanitising
      const dirty = sanitizeBindings({ keyboard: { guitar: { green: ["KeyZ", 5, null, { a: 1 }] } }, midi: { drums: { red: [38, 999, "x"] } }, gamepad: { guitar: { green: [{ type: "button", index: 2 }, { type: "nope" }, { type: "axis", index: 1, dir: -5 }] } }, inputOffsetMs: "abc" });
      eq(dirty.keyboard.guitar.green, ["KeyZ"]);
      eq(dirty.midi.drums.red, [38]);
      eq(dirty.gamepad.guitar.green, [{ type: "button", index: 2 }, { type: "axis", index: 1, dir: -1 }]);
      eq(dirty.inputOffsetMs, 0);
      eq(sanitizeBindings("garbage").keyboard.guitar.red, ["KeyS"]);
      // broken storage never throws
      const broken = createBindings({ storage: { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } } });
      broken.setInputOffsetMs(5);
      eq(broken.inputOffsetMs, 5);
      eq(createBindings({ storage: { getItem: () => "{not json", setItem() {} } }).get("keyboard", "drums").kick, ["Space"]);
    });
  });
});

await section("input hub: capture, ordering, held state, pump", async () => {
  const target = new EventTarget();
  let t = 1000;
  const store = new Map();
  const bindings = createBindings({ storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) } });
  const hub = createInputHub({ bindings, target, nav: { getGamepads: () => [] }, now: () => t });
  await hub.start({ part: "guitar" });
  const fire = (type, code, timeStamp, extra = {}) => {
    const e = new Event(type, { cancelable: true });
    Object.defineProperties(e, { code: { value: code }, timeStamp: { value: timeStamp }, repeat: { value: Boolean(extra.repeat) }, ctrlKey: { value: false }, metaKey: { value: false }, altKey: { value: false } });
    target.dispatchEvent(e);
    return e;
  };
  let leaked = 0;
  target.addEventListener("keydown", () => leaked++);
  const e = fire("keydown", "KeyD", 990);
  eq(e.defaultPrevented, true, "bound key captured");
  eq(leaked, 0, "app shortcut listeners do not see it");
  eq(hub.isDown("yellow"), true);
  fire("keydown", "KeyF", 985);
  fire("keydown", "ArrowDown", 995);
  fire("keyup", "KeyD", 999);
  eq(hub.isDown("yellow"), false);
  fire("keydown", "KeyZ", 996);
  eq(leaked, 1, "unbound key reaches the app");
  const batch = hub.drain();
  eq(batch.map((x) => [x.action, x.value, x.time]), [["blue", 1, 985], ["yellow", 1, 990], ["strumDown", 1, 995], ["yellow", 0, 999]], "time sorted");
  eq(hub.drain(), []);
  hub.capture = false;
  eq(fire("keydown", "KeyA", 1000).defaultPrevented, false, "capture off lets the key through");
  hub.capture = true;
  // pump
  const sent = [];
  const session = { queueInput: (a, v, ct) => { sent.push([a, v, ct]); return true; } };
  const clock = { inputTimeAt: (ms) => ms / 1000 - 0.5 };
  eq(hub.pump(session, clock), 1);
  eq(sent, [["green", 1, 0.5]]);
  // part switch changes the map
  await hub.setPart("drums");
  fire("keydown", "KeyE", 1001);
  eq(hub.drain().map((x) => x.action), ["yellowCymbal"]);
  // learn through the hub
  const p = hub.learn("greenCymbal");
  fire("keydown", "KeyY", 1002);
  eq(await p, { device: "keyboard", entry: "KeyY" });
  eq(hub.drain(), [], "the learn press is not played");
  fire("keydown", "KeyY", 1003);
  eq(hub.drain().map((x) => x.action), ["greenCymbal"]);
  // song controls: listeners get them, the session queue never does, and their keys are taken even uncaptured
  const menu = [];
  const offMenu = hub.subscribe((ev) => { if (ev.action === "pause" || ev.action === "restart") menu.push([ev.action, ev.value]); });
  hub.capture = false;
  eq(fire("keydown", "KeyP", 1005).defaultPrevented, true, "the Start key is taken while paused");
  fire("keyup", "KeyP", 1006);
  fire("keydown", "Backspace", 1007);
  hub.capture = true;
  eq(menu, [["pause", 1], ["pause", 0], ["restart", 1]]);
  eq(hub.drain(), [], "song controls stay out of the session queue");
  eq(hub.isDown("pause"), false, "song controls are not held inputs");
  offMenu();
  hub.stop();
  fire("keydown", "KeyD", 1004);
  eq(hub.drain(), [], "stopped");
});

// ---------------------------------------------------------------------------------------------------------------
// 4. Clock (fake AudioContext)

function fakeEngine({ startCtxTime = 1, playOffset = 5, chartOffset = 0.1, chartTimeOffset = 0, running = true, ctx } = {}) {
  const engine = new GameEngine({ draw() {} });
  engine.audioCtx = ctx;
  engine.running = running;
  engine.startCtxTime = startCtxTime;
  engine.playOffset = playOffset;
  engine.chartOffset = chartOffset;
  engine.chartTimeOffset = chartTimeOffset;
  return engine;
}

await section("clock: output timestamp mapping", () => {
  let nowMs = 20000;
  const ctx = { currentTime: 10.1, baseLatency: 0.01, outputLatency: 0.04, getOutputTimestamp: () => ({ contextTime: 10, performanceTime: 20000 }) };
  const engine = fakeEngine({ ctx });
  const clock = createPlayClock({ engine, now: () => nowMs });
  // at perf 20000 the speakers emit ctx time 10: chart = (10 - 1) + 5 - 0.1
  near(clock.chartTimeAt(20000), 13.9, 1e-9, "at the pair");
  near(clock.chartTimeAt(20050), 13.95, 1e-9, "50 ms later");
  near(clock.chartTimeAt(19950), 13.85, 1e-9, "an input 50 ms in the past (event time)");
  nowMs = 20100;
  near(clock.frameTime(), 14.0, 1e-9, "frame time = now");
  // latency is in the pair already, so changing the reported latency must not move the result
  ctx.outputLatency = 0.2;
  near(clock.chartTimeAt(20050), 13.95, 1e-9, "reported latency is not subtracted twice");
  // chartTimeOffset (the app's calibration of the highway) shifts judging with the highway
  engine.chartTimeOffset = 0.03;
  near(clock.chartTimeAt(20050), 13.92, 1e-9, "chartTimeOffset");
  engine.chartTimeOffset = 0;
  // input offset: positive = "I hit late"
  clock.setInputOffsetMs(30);
  near(clock.inputTimeAt(20050), 13.92, 1e-9, "offset on inputs");
  near(clock.frameTime(), 13.97, 1e-9, "offset on the frame time too");
  near(clock.engineTime(10), 9.97, 1e-12);
  clock.setInputOffsetMs(NaN);
  eq(clock.inputOffsetMs, 0);
});

await section("clock: smoothing, snapping, fallbacks", () => {
  let nowMs = 1000;
  let pair = { contextTime: 10, performanceTime: 1000 };
  const ctx = { currentTime: 10, getOutputTimestamp: () => pair };
  const engine = fakeEngine({ ctx, chartOffset: 0, playOffset: 0, startCtxTime: 0 });
  const clock = createPlayClock({ engine, now: () => nowMs, maxAgeMs: 0 });
  near(clock.chartTimeAt(1000), 10, 1e-9);
  // 5 ms jitter in a new sample moves the estimate by a tenth
  nowMs = 1100; pair = { contextTime: 10.105, performanceTime: 1100 };
  near(clock.chartTimeAt(1100), 10.1 + 0.0005, 1e-9, "5 ms jitter is smoothed");
  // a 100 ms jump snaps
  nowMs = 1200; pair = { contextTime: 10.4, performanceTime: 1200 };
  near(clock.chartTimeAt(1200), 10.4, 1e-9, "big change snaps");
  // zeros (before the first render) are ignored
  nowMs = 1300; pair = { contextTime: 0, performanceTime: 0 };
  near(clock.chartTimeAt(1300), 10.5, 1e-9, "zero pair ignored, last estimate kept");
  // diagnostics
  engine._clockOffset = 0.6; // the highway's own line
  const d = clock.diagnostics();
  eq(d.source, "audio");
  truthy(Number.isFinite(d.differenceMs), "difference between sources");
  // visual source
  clock.setSource("visual");
  near(clock.chartTimeAt(2000), 2 + 0.6, 1e-9, "visual uses GameEngine's line");
  // no getOutputTimestamp: falls back
  const bare = createPlayClock({ engine: fakeEngine({ ctx: { currentTime: 1 }, chartOffset: 0, playOffset: 0, startCtxTime: 0 }), now: () => 5000 });
  bare.setSource("audio");
  eq(typeof bare.chartTimeAt(5000), "number");
  // paused: the paused chart time
  const paused = fakeEngine({ ctx, running: false });
  paused.pausedSongTime = 7;
  near(createPlayClock({ engine: paused, now: () => 0 }).chartTimeAt(123), paused.chartTime, 1e-12, "paused");
  assert.throws(() => createPlayClock({}), /engine/);
});

// ---------------------------------------------------------------------------------------------------------------

await Promise.resolve();
if (process.env.KEEP) console.log(`kept ${tmp}`); else fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${counts.sections} sections, ${counts.assertions} assertions; parity: ${counts.cases} case runs, ${counts.notes} notes, ${counts.noteCompares} note states, ${counts.statCompares} stat values, ${counts.eventCompares} event counts`);
if (failed) { console.log(`${failed} FAILED`); process.exit(1); }
console.log("play session tests passed");
