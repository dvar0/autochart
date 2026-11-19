#!/usr/bin/env node
// Mutation check for the parity harness: applies one small change at a time to a temp copy of the port and runs the
// harness against it (--port). A mutation is "caught" when the harness reports a divergence.
//
//   node scripts/yarg-engine/mutate.mjs [--only id,id] [--fuzz N] [--synth N] [--songs list] [--jobs N] [--work dir]
//
// The copy lives in a temp folder; nothing in the repo is changed.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = path.join(HERE, "..", "..", "src", "lib", "play", "yarg");
const HARNESS = path.join(HERE, "..", "test-yarg-engine.cjs");

// id, file (relative to the port), find (must occur exactly once), replace, what it targets
export const MUTATIONS = [
  ["isTimeBetween-lo", "engine/baseEngine.js", "    isTimeBetween(time, prevTime, nextTime) {\n        return time > prevTime && time < nextTime;", "    isTimeBetween(time, prevTime, nextTime) {\n        return time >= prevTime && time < nextTime;", "update scheduling: > to >= on the lower bound (equivalent: queueUpdateTime drops times equal to the current time)"],
  ["isTimeBetween-hi", "engine/baseEngine.js", "    isTimeBetween(time, prevTime, nextTime) {\n        return time > prevTime && time < nextTime;", "    isTimeBetween(time, prevTime, nextTime) {\n        return time > prevTime && time <= nextTime;", "update scheduling: < to <= on the upper bound"],
  ["window-front", "engine/baseEngineGeneric.js", "if (time < note.time + frontend) {", "if (time <= note.time + frontend) {", "note window front edge"],
  ["window-back", "engine/baseEngineGeneric.js", "} else if (time > note.time + backend) {", "} else if (time >= note.time + backend) {", "note window back edge"],
  ["timer-expired", "engine/engineTimer.js", "return currentTime >= this.endTime;", "return currentTime > this.endTime;", "leniency / whammy / hopo timer expiry"],
  ["antighost", "engine/guitar/engines/yargFiveFretGuitarEngine.js", "highestHeldFret > this.getMostSignificantBit(this.lastButtonMask)", "highestHeldFret >= this.getMostSignificantBit(this.lastButtonMask)", "anti-ghosting hammer-on test"],
  ["hopo-timer-start", "engine/guitar/engines/yargFiveFretGuitarEngine.js", "BaseEngine.startTimer(this.hopoLeniencyTimer, this.currentTime);", "BaseEngine.startTimer(this.hopoLeniencyTimer, this.currentTime, 0.001);", "hopo leniency timer starts 1 ms late"],
  ["sp-whammy-gain", "engine/baseEngineGeneric.js", "(MAX_BEATS - 2)", "(MAX_BEATS - 3)", "star power whammy gain factor"],
  ["sp-ready", "engine/baseEngine.js", "return this.baseStats.starPowerTickAmount >= this.ticksPerHalfSpBar;", "return this.baseStats.starPowerTickAmount > this.ticksPerHalfSpBar;", "star power can be activated at exactly half a bar"],
  ["sustain-drop", "engine/baseEngineGeneric.js", "if (this.currentTime >= sustain.leniencyDropTime + this.engineParameters.sustainDropLeniency * this.engineParameters.songSpeed) {", "if (this.currentTime > sustain.leniencyDropTime + this.engineParameters.sustainDropLeniency * this.engineParameters.songSpeed) {", "sustain drop leniency expiry"],
  ["sustain-burst-eq", "engine/sustainList.js", "if (sustainBurstThreshold > this.note.tickLength) {", "if (sustainBurstThreshold >= this.note.tickLength) {", "sustain burst clamp when the threshold equals the note length (equivalent: both return the note's own start time)"],
  ["sustain-burst-floor", "engine/baseEngineGeneric.js", "this.sustainBurstThreshold = Math.floor(this.syncTrack.resolution / SUSTAIN_BURST_FRACTION) >>> 0;", "this.sustainBurstThreshold = Math.round(this.syncTrack.resolution / SUSTAIN_BURST_FRACTION) >>> 0;", "sustain burst threshold rounding (resolution not divisible by 4)"],
  ["drum-velocity-lo", "engine/drums/drumsEngine.js", "awardVelocityBonus = lastInputVelocity < awardThreshold;", "awardVelocityBonus = lastInputVelocity <= awardThreshold;", "ghost note velocity threshold"],
  ["drum-velocity-hi", "engine/drums/drumsEngine.js", "awardVelocityBonus = lastInputVelocity > fround(1 - awardThreshold);", "awardVelocityBonus = lastInputVelocity >= fround(1 - awardThreshold);", "accent note velocity threshold"],
  ["kicklane-autohit", "engine/drums/engines/yargDrumsEngine.js", "if (note.time > this.kickLaneAutohitExpireTime) {", "if (note.time >= this.kickLaneAutohitExpireTime) {", "kick lane autohit expiry", { instrument: "drums", models: "lane", fuzz: 30 }],
];

function parse() {
  const o = { only: null, fuzz: 16, synth: 10, songs: [], jobs: null, work: null, seed: "m", models: null, instrument: "guitar,bass,drums" };
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--only") o.only = a[++i].split(",");
    else if (a[i] === "--fuzz") o.fuzz = Number(a[++i]);
    else if (a[i] === "--synth") o.synth = Number(a[++i]);
    else if (a[i] === "--songs") o.songs.push(a[++i]);
    else if (a[i] === "--jobs") o.jobs = a[++i];
    else if (a[i] === "--work") o.work = a[++i];
    else if (a[i] === "--seed") o.seed = a[++i];
    else if (a[i] === "--models") o.models = a[++i];
    else if (a[i] === "--instrument") o.instrument = a[++i];
    else { console.error("unknown option " + a[i]); process.exit(2); }
  }
  return o;
}

const o = parse();
const work = o.work ?? fs.mkdtempSync(path.join(os.tmpdir(), "autochart-yarg-mutate-"));
fs.mkdirSync(work, { recursive: true });
const rows = [];
for (const [id, file, find, replace, what, opt = {}] of MUTATIONS) {
  if (o.only && !o.only.includes(id)) continue;
  const copy = path.join(work, "port-" + id);
  fs.rmSync(copy, { recursive: true, force: true });
  fs.cpSync(PORT, copy, { recursive: true });
  const f = path.join(copy, file);
  const src = fs.readFileSync(f, "utf8");
  const n = src.split(find).length - 1;
  if (n !== 1) { console.log(`${id}: expected one match in ${file}, found ${n}`); rows.push([id, "BAD MUTATION", what]); continue; }
  fs.writeFileSync(f, src.replace(find, () => replace));
  const args = [HARNESS, "--port", copy, "--synth", String(o.synth), "--seed", o.seed, "--fuzz", String(opt.fuzz ?? o.fuzz), "--instrument", opt.instrument ?? o.instrument, "--out", path.join(work, "run-" + id), "--show", "1"];
  for (const s of o.songs) args.push("--songs", s);
  if (o.jobs) args.push("--jobs", o.jobs);
  if (opt.models ?? o.models) args.push("--models", opt.models ?? o.models);
  const r = spawnSync(process.execPath, args, { encoding: "utf8", maxBuffer: 1 << 28 });
  const out = r.stdout + r.stderr;
  const m = /total: (\d+) match, (\d+) diverge/.exec(out);
  const verdict = m ? (Number(m[2]) > 0 ? `CAUGHT (${m[2]} of ${Number(m[1]) + Number(m[2])} cases)` : `not caught (${m[1]} cases)`) : "run failed";
  console.log(`${id}: ${verdict}   [${what}]`);
  rows.push([id, verdict, what]);
  fs.rmSync(copy, { recursive: true, force: true });
  if (verdict.startsWith("CAUGHT")) fs.rmSync(path.join(work, "run-" + id), { recursive: true, force: true });
}
console.log("\n| mutation | result | targets |\n|---|---|---|");
for (const [id, v, w] of rows) console.log(`| ${id} | ${v} | ${w} |`);
