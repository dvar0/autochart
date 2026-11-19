#!/usr/bin/env node
"use strict";

// Parity test: YARG's real gameplay engine (the .NET reference harness) against the JavaScript port, on the same
// charts, the same scripted inputs and the same frame times.
//
//   node scripts/test-yarg-engine.cjs [--fixtures] [--fuzz N] [--instrument A,B] [--songs <list|dir>[,<list|dir>...]]
//        [--seed S] [--models a,b] [--difficulties Expert,Hard] [--batch K] [--keep] [--out <dir>] [--show N]
//
//   (default)      the fixture cases plus a fuzz batch (10 cases per song and instrument) over the fixture songs
//   --fixtures     only the fixture cases (plus the fuzz batch when --fuzz is also given)
//   --fuzz N       N fuzz cases per song and instrument; models and difficulties cycle through the cases
//   --songs X      fuzz over these songs instead of the fixtures. X is a list file (one song folder per line, # for
//                  comments), a song folder, or a root that is scanned recursively for folders with a notes.chart.
//                  The songs are read in place and never copied.
//   --instrument   FiveFretGuitar, FiveFretBass, ProDrums, FourLaneDrums (comma separated; also guitar, bass, drums)
//   --synth N      add N synthetic songs (original charts with long gaps, drum lanes, fills, chords, sustains, solos ...)
//   --gate         fail unless every coverage counter (ghost inputs, whammy, lanes, countdowns, drops ...) was reached
//   --port <dir>   run another copy of the port (mutation checks); --cov <dir> counts branches and prints a report
//   --jobs N       batches run in parallel
//   --keep         keep the working folder (cases and outputs of diverging cases are always kept)
//
// Cases are built in a temporary folder outside the repo. Cases run in batches (runCs once per batch, then runJs);
// outputs of cases that match are deleted right away, so big campaigns do not fill the disk.
// Exit code 0 and the last line "yarg engine parity passed" only when every case matched.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const HERE = __dirname;
const ENGINE = path.join(HERE, "yarg-engine");
const FIXTURE_CASES = path.join(ENGINE, "fixtures", "cases");
const FIXTURE_SONGS = path.join(ENGINE, "fixtures");

const ALL_INSTRUMENTS = ["FiveFretGuitar", "FiveFretBass", "ProDrums", "FourLaneDrums"];
const INSTRUMENT_ALIASES = {
  guitar: ["FiveFretGuitar"],
  bass: ["FiveFretBass"],
  drums: ["ProDrums", "FourLaneDrums"],
  fivefretguitar: ["FiveFretGuitar"],
  fivefretbass: ["FiveFretBass"],
  prodrums: ["ProDrums"],
  fourlanedrums: ["FourLaneDrums"],
};
const GUITAR_DIFFICULTIES = ["Expert", "Hard", "Medium", "Easy"];
const DRUM_DIFFICULTIES = ["Expert", "ExpertPlus", "Hard", "Medium", "Easy"];

function usage(msg) {
  if (msg) console.error(msg);
  console.error("usage: node scripts/test-yarg-engine.cjs [--fixtures] [--fuzz N] [--instrument ...] [--songs <list|dir>] [--keep]");
  process.exit(2);
}

function parseArgs(argv) {
  const o = {
    fixtures: false, fuzz: null, instruments: null, songs: null, seed: "1", models: null, difficulties: null,
    batch: 40, keep: false, out: null, show: 5, scope: "mixed", frames: "mixed", port: null, cov: null, gate: false, jobs: Math.max(1, Math.min(os.cpus().length - 4, 10)),
    synth: 0, synthSeed: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) usage(`${a} needs a value`); return argv[++i]; };
    if (a === "--fixtures") o.fixtures = true;
    else if (a === "--fuzz") o.fuzz = Number(val());
    else if (a === "--instrument" || a === "--instruments") {
      o.instruments = [];
      for (const x of val().split(",")) {
        const m = INSTRUMENT_ALIASES[x.trim().toLowerCase()];
        if (!m) usage(`unknown instrument ${x}`);
        for (const y of m) if (!o.instruments.includes(y)) o.instruments.push(y);
      }
    } else if (a === "--songs") o.songs = (o.songs ?? []).concat(val().split(",").filter(Boolean));
    else if (a === "--seed") o.seed = val();
    else if (a === "--models") o.models = val().split(",");
    else if (a === "--difficulties") o.difficulties = val().split(",");
    else if (a === "--batch") o.batch = Math.max(1, Number(val()));
    else if (a === "--keep") o.keep = true;
    else if (a === "--out") o.out = path.resolve(val());
    else if (a === "--show") o.show = Number(val());
    else if (a === "--scope") o.scope = val();
    else if (a === "--frames") o.frames = val();
    else if (a === "--port") o.port = path.resolve(val());
    else if (a === "--cov") o.cov = path.resolve(val());
    else if (a === "--gate") o.gate = true;
    else if (a === "--synth") o.synth = Number(val());
    else if (a === "--synth-seed") o.synthSeed = val();
    else if (a === "--jobs") o.jobs = Math.max(1, Number(val()));
    else usage(`unknown option ${a}`);
  }
  if (o.fuzz !== null && !(o.fuzz >= 0)) usage("--fuzz needs a number");
  return o;
}

// A list file, a song folder, or a root scanned recursively.
function resolveSongs(specs) {
  const out = [];
  const seen = new Set();
  const add = (d) => { const r = path.resolve(d); if (!seen.has(r)) { seen.add(r); out.push(r); } };
  const hasChart = (d) => fs.existsSync(path.join(d, "notes.chart"));
  const walk = (d, depth) => {
    if (hasChart(d)) { add(d); return; }
    if (depth > 6) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of entries) if (e.isDirectory()) walk(path.join(d, e.name), depth + 1);
  };
  for (const s of specs) {
    const p = path.resolve(s);
    if (!fs.existsSync(p)) usage(`${s} does not exist`);
    if (fs.statSync(p).isDirectory()) walk(p, 0);
    else {
      for (const line of fs.readFileSync(p, "utf8").split("\n")) {
        const t = line.trim();
        if (!t || t.startsWith("#")) continue;
        const d = path.resolve(path.dirname(p), t);
        if (fs.existsSync(d) && fs.statSync(d).isDirectory()) walk(d, 0);
      }
    }
  }
  return out;
}


// YARG's scanner wants a song.ini with song_length and an audio file next to the chart. Songs from a corpus often
// have neither, so each one is staged in the working folder: notes.chart linked in place, song.ini copied with a
// song_length added when it is missing, and an empty song.ogg (nothing decodes it). Both sides run on the staged
// folder, so they read identical files. Returns null when the song cannot be staged.
function stageSong(songDir, stageRoot, used) {
  const base = path.basename(songDir).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40) || "song";
  let name = base;
  for (let n = 2; used.has(name); n++) name = `${base}-${n}`;
  used.add(name);
  const dir = path.join(stageRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.join(songDir, "notes.chart"), path.join(dir, "notes.chart"));
  fs.writeFileSync(path.join(dir, "song.ogg"), "");
  const iniFile = path.join(songDir, "song.ini");
  let ini = null;
  if (fs.existsSync(iniFile)) {
    const buf = fs.readFileSync(iniFile);
    if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) return null; // UTF-16
    ini = buf.toString("utf8");
  }
  if (ini === null) ini = "[song]\n";
  else if (!/^\s*song_length\s*=/im.test(ini)) {
    const m = /^(\ufeff?[ \t]*\[song\][^\n]*\n)/i.exec(ini);
    ini = m ? m[1] + "song_length = 600000\n" + ini.slice(m[1].length) : "[song]\nsong_length = 600000\n" + ini;
  }
  fs.writeFileSync(path.join(dir, "song.ini"), ini);
  return dir;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
  return r;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const fuzzN = o.fuzz !== null ? o.fuzz : (o.fixtures || o.songs ? (o.songs ? 10 : 0) : 10);
  const wantFixtureCases = o.songs ? false : true;
  const instruments = o.instruments ?? ALL_INSTRUMENTS;

  const fuzz = await import(pathToFileURL(path.join(ENGINE, "fuzz.mjs")).href);
  const cmp = await import(pathToFileURL(path.join(ENGINE, "compare.mjs")).href);

  const work = o.out ?? fs.mkdtempSync(path.join(os.tmpdir(), "autochart-yarg-parity-"));
  fs.mkdirSync(work, { recursive: true });
  for (const sub of ["cases", "cs", "js", "songs", "diverged", "batch", "synth"]) fs.rmSync(path.join(work, sub), { recursive: true, force: true });
  const dirs = { cases: path.join(work, "cases"), cs: path.join(work, "cs"), js: path.join(work, "js"), bad: path.join(work, "diverged") };
  for (const d of [dirs.cases, dirs.cs, dirs.js, path.join(dirs.bad, "cs"), path.join(dirs.bad, "js")]) fs.mkdirSync(d, { recursive: true });
  console.log(`working folder: ${work}`);

  // ---- build the case list: [{ file, id, instrument, model, kind }]
  const list = [];
  const meta = new Map();
  const note = (id, instrument, model, kind, difficulty) => meta.set(id, { instrument, model, kind, difficulty });

  if (wantFixtureCases && fs.existsSync(FIXTURE_CASES)) {
    for (const f of fs.readdirSync(FIXTURE_CASES).filter((x) => x.endsWith(".json")).sort()) {
      const c = JSON.parse(fs.readFileSync(path.join(FIXTURE_CASES, f), "utf8"));
      if (!instruments.includes(c.instrument)) continue;
      const id = c.id ?? path.basename(f, ".json");
      c.songDir = path.resolve(FIXTURE_CASES, c.songDir);
      c.id = id;
      fs.writeFileSync(path.join(dirs.cases, id.replace(/[^A-Za-z0-9._-]/g, "_") + ".json"), JSON.stringify(c));
      note(id.replace(/[^A-Za-z0-9._-]/g, "_"), c.instrument, "fixture", "fixture", c.difficulty);
      list.push(id);
    }
  }

  let skippedSongs = 0;
  if (fuzzN > 0) {
    let songs = o.songs ? resolveSongs(o.songs) : (o.synth ? [] : fs.readdirSync(FIXTURE_SONGS, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(FIXTURE_SONGS, e.name, "notes.chart")))
      .map((e) => path.join(FIXTURE_SONGS, e.name)).sort());
    if (o.synth) {
      // original synthetic songs (see synth.mjs), written outside the repo, in the working folder
      const synth = await import(pathToFileURL(path.join(ENGINE, "synth.mjs")).href);
      const root = path.join(work, "synth");
      fs.rmSync(root, { recursive: true, force: true });
      const sd = o.synthSeed ?? o.seed;
      for (let i = 0; i < o.synth; i++) { const d = path.join(root, `synth-${sd}-${i}`); synth.synthSong(d, sd, i); songs.push(d); }
    }
    if (!songs.length) usage("no songs to fuzz");
    const models = o.models ?? fuzz.MODELS;
    for (const m of models) if (!fuzz.MODELS.includes(m)) usage(`unknown model ${m}`);
    const stageRoot = path.join(work, "songs");
    const usedNames = new Set();
    for (const original of songs) {
      const songDir = o.songs ? stageSong(original, stageRoot, usedNames) : original;
      if (!songDir) { skippedSongs++; continue; }
      for (const instrument of instruments) {
        const drums = instrument.endsWith("Drums");
        const diffs = o.difficulties ?? (drums ? DRUM_DIFFICULTIES : GUITAR_DIFFICULTIES);
        // difficulties the track has (the JS loader decides; a missing track or difficulty just skips)
        const usable = [];
        for (const d of diffs) {
          try { const s = fuzz.readSong(songDir, instrument, d); if (s.notes.length >= 4) usable.push(d); } catch { /* not there */ }
        }
        if (!usable.length) { skippedSongs++; continue; }
        for (let i = 0; i < fuzzN; i++) {
          const model = models[i % models.length];
          const difficulty = usable[Math.floor(i / models.length) % usable.length];
          let c;
          try {
            c = fuzz.generateCase({
              songDir, instrument, difficulty, seed: o.seed, model, index: i, scope: o.scope, frames: o.frames,
              chartDump: i === 0,
            });
          } catch (e) { console.log(`cannot build case for ${songDir} ${instrument} ${difficulty} ${model}: ${e.message}`); continue; }
          const { meta: m, ...rest } = c;
          const safe = c.id.replace(/[^A-Za-z0-9._-]/g, "_");
          fs.writeFileSync(path.join(dirs.cases, safe + ".json"), JSON.stringify(rest));
          note(safe, instrument, model, "fuzz", difficulty);
          list.push(c.id);
        }
      }
    }
  }
  const files = fs.readdirSync(dirs.cases).filter((f) => f.endsWith(".json")).sort();
  if (!files.length) usage("nothing to run");
  console.log(`${files.length} cases${skippedSongs ? ` (${skippedSongs} song/instrument pairs skipped: no such track)` : ""}`);

  // ---- run in batches
  // The port under test: the repo's, another copy (--port, used by the mutation checks), or an instrumented copy that
  // counts branches (--cov <hitsDir>; the report is printed at the end).
  let jsEnv = { ...process.env };
  const jsNodeArgs = [];
  let covPort = null;
  if (o.cov) {
    covPort = path.join(work, "port-cov");
    const ins = run(process.execPath, [path.join(ENGINE, "branchCov.mjs"), "instrument", covPort]);
    if (ins.status !== 0) { console.error(ins.stderr); process.exit(1); }
    fs.rmSync(o.cov, { recursive: true, force: true });
    jsEnv.AUTOCHART_YARG_PORT = covPort;
    jsEnv.AUTOCHART_BRANCH_OUT = o.cov;
    jsNodeArgs.push("--import", pathToFileURL(path.join(covPort, "__bcRuntime.mjs")).href);
  } else if (o.port) jsEnv.AUTOCHART_YARG_PORT = o.port;
  const stats = new Map(); // "instrument model" -> {pass, fail, unrunnable}
  const bump = (m, key) => {
    const k = `${m.instrument}/${m.model}`;
    if (!stats.has(k)) stats.set(k, { pass: 0, fail: 0, unrunnable: 0 });
    stats.get(k)[key]++;
  };
  const failures = [];
  let hardError = false;
  // what the cases exercised (reference side): event names, and how many cases reached a few interesting states
  const coverage = { events: new Map(), cases: 0, practice: 0, slow: 0, fast: 0, sp: 0, solo: 0, coda: 0, countdown: 0, overhit: 0, whammy: 0, lanes: 0, hopo: 0, ghost: 0, accent: 0, ghostInputs: 0, spPhrase: 0, tempo: 0 };
  // --gate: counters per instrument family (reference side). Every counter must be above zero when that family ran.
  // Only what a .chart file can reach is gated (coda/BRE need MIDI, guitar lane phrases are not read from .chart, ...;
  // see docs of the harness).
  const gate = { guitar: new Map(), drums: new Map() };
  const gbump = (fam, key, cond) => { const m = gate[fam]; if (!m.has(key)) m.set(key, 0); if (cond) m.set(key, m.get(key) + 1); };
  const tally = (j) => {
    if (!j.final) return;
    coverage.cases++;
    {
      const fam = /Drums/.test(j.case.instrument) ? "drums" : "guitar";
      const st0 = j.final.stats;
      const evs = j.events ?? [];
      const has = (n) => evs.some((e) => e.name === n);
      gbump(fam, "practice", !!j.case.practice);
      gbump(fam, "countdown events", has("OnCountdownChange"));
      gbump(fam, "star power activations", st0.starPowerActivationCount > 0);
      gbump(fam, "solo bonuses", st0.soloBonuses > 0);
      gbump(fam, "star power phrases hit", has("OnStarPowerPhraseHit"));
      gbump(fam, "star power phrases missed", has("OnStarPowerPhraseMissed"));
      gbump(fam, "slow song speed", j.case.songSpeed < 1);
      gbump(fam, "fast song speed", j.case.songSpeed > 1);
      if (fam === "guitar") {
        gbump(fam, "ghost inputs", st0.ghostInputs > 0);
        gbump(fam, "star power whammy ticks", st0.starPowerWhammyTicks > 0);
        gbump(fam, "overstrums", st0.overstrums > 0);
        gbump(fam, "sustain drops", evs.some((e) => e.name === "OnSustainEnd" && e.args && e.args[2] === false));
        gbump(fam, "sustains finished", evs.some((e) => e.name === "OnSustainEnd" && e.args && e.args[2] === true));
        gbump(fam, "star power during sustain", st0.starPowerWhammyTicks > 0 && st0.starPowerActivationCount > 0);
      } else {
        gbump(fam, "laned notes", st0.lanedNotesHit > 0);
        gbump(fam, "overhits", st0.overhits > 0);
        gbump(fam, "accents hit", st0.accentsHit > 0);
        gbump(fam, "ghosts hit", st0.ghostsHit > 0);
      }
    }
    for (const e of j.events ?? []) coverage.events.set(e.name, (coverage.events.get(e.name) ?? 0) + 1);
    if (j.case.practice) coverage.practice++;
    if (j.case.songSpeed < 1) coverage.slow++;
    if (j.case.songSpeed > 1) coverage.fast++;
    const st = j.final.stats;
    if (st.starPowerActivationCount > 0) coverage.sp++;
    if (st.soloBonuses > 0) coverage.solo++;
    if (st.codaBonuses > 0) coverage.coda++;
    if (st.overhits > 0 || st.overstrums > 0) coverage.overhit++;
    if (st.starPowerWhammyTicks > 0) coverage.whammy++;
    if (st.lanedNotesHit > 0) coverage.lanes++;
    if (st.hoposStrummed > 0) coverage.hopo++;
    if (st.ghostsHit > 0) coverage.ghost++;
    if (st.accentsHit > 0) coverage.accent++;
    if (st.ghostInputs > 0) coverage.ghostInputs++;
    if ((j.events ?? []).some((e) => e.name === "OnCountdownChange")) coverage.countdown++;
  };

  const spawnAsync = (cmd, args, opts = {}) => new Promise((resolve) => {
    const p = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    // a batch that does not finish (a broken chart can make an engine loop) is killed after 20 minutes
    const timer = setTimeout(() => { p.kill("SIGKILL"); }, 20 * 60 * 1000);
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => { out += d; if (out.length > (1 << 24)) out = out.slice(-(1 << 20)); });
    p.stderr.on("data", (d) => { err += d; if (err.length > (1 << 24)) err = err.slice(-(1 << 20)); });
    p.on("close", (code) => { clearTimeout(timer); resolve({ status: code, stdout: out, stderr: err }); });
  });

  let done = 0;
  const runBatch = async (w, slice) => {
    const bdir = path.join(work, `batch-${w}`);
    const csDir = path.join(work, `cs-${w}`);
    const jsDir = path.join(work, `js-${w}`);
    for (const d of [bdir, csDir, jsDir]) fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(bdir, { recursive: true });
    for (const f of slice) fs.symlinkSync(path.join(dirs.cases, f), path.join(bdir, f));

    // the reference and the port run side by side
    const [rc, rj] = await Promise.all([
      spawnAsync(process.execPath, [path.join(ENGINE, "runCs.cjs"), bdir, csDir]),
      spawnAsync(process.execPath, [...jsNodeArgs, path.join(ENGINE, "runJs.mjs"), bdir, jsDir], { env: jsEnv }),
    ]);
    // runCs exits non-zero when some case cannot run (that is fine, such cases are reported per case)
    if (!fs.existsSync(csDir)) { console.error("reference run produced no output:\n" + rc.stderr); hardError = true; return; }
    if (!fs.existsSync(jsDir)) { console.error("port run produced no output:\n" + rj.stderr); hardError = true; return; }

    for (const f of slice) {
      const id = f.replace(/\.json$/, "");
      const m = meta.get(id) ?? { instrument: "?", model: "?", kind: "?" };
      const a = path.join(csDir, f);
      const b = path.join(jsDir, f);
      if (!fs.existsSync(a) || !fs.existsSync(b)) {
        failures.push({ id, m, lines: [`no output: reference ${fs.existsSync(a)} port ${fs.existsSync(b)}`] });
        bump(m, "fail");
        continue;
      }
      let r;
      try {
        const csJson = JSON.parse(fs.readFileSync(a, "utf8"));
        r = cmp.compareOutputs(csJson, JSON.parse(fs.readFileSync(b, "utf8")));
        tally(csJson);
      }
      catch (e) { r = { ok: false, divergences: [{ section: "compare", where: "cannot compare", lines: [String(e.message)] }] }; }
      if (r.ok && r.note) { bump(m, "unrunnable"); continue; }
      if (r.ok) { bump(m, "pass"); continue; }
      bump(m, "fail");
      failures.push({ id, m, divergences: r.divergences });
      fs.copyFileSync(a, path.join(dirs.bad, "cs", f));
      fs.copyFileSync(b, path.join(dirs.bad, "js", f));
    }
    for (const d of [bdir, csDir, jsDir]) fs.rmSync(d, { recursive: true, force: true });
    done += slice.length;
    process.stdout.write(`  ${done}/${files.length} cases run, ${failures.length} diverging\r`);
  };

  const slices = [];
  for (let start = 0; start < files.length; start += o.batch) slices.push(files.slice(start, start + o.batch));
  // the first batch runs alone so the reference harness is built once, then the rest run in parallel
  if (slices.length) await runBatch(0, slices.shift());
  let nextSlice = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.jobs, slices.length)) }, async (_, w) => {
    while (!hardError && nextSlice < slices.length) {
      const mine = slices[nextSlice++];
      await runBatch(w + 1, mine);
    }
  }));
  process.stdout.write("\n");

  // ---- report
  console.log("\nper instrument and model:");
  let pass = 0;
  let fail = 0;
  let unrunnable = 0;
  for (const k of [...stats.keys()].sort()) {
    const s = stats.get(k);
    pass += s.pass; fail += s.fail; unrunnable += s.unrunnable;
    console.log(`  ${k.padEnd(28)} ${String(s.pass).padStart(5)} match  ${String(s.fail).padStart(5)} diverge${s.unrunnable ? `  ${s.unrunnable} could not run on either side` : ""}`);
  }
  console.log(`total: ${pass} match, ${fail} diverge, ${unrunnable} could not run on either side`);

  {
    const c = coverage;
    console.log(`\ncoverage (reference side, ${c.cases} cases): practice ${c.practice}, speed<1 ${c.slow}, speed>1 ${c.fast}, star power activated ${c.sp}, solo bonus ${c.solo}, coda bonus ${c.coda}, overstrum/overhit ${c.overhit}, sp whammy ${c.whammy}, countdown ${c.countdown}, laned notes ${c.lanes}, hopos strummed ${c.hopo}, ghost inputs ${c.ghostInputs}, ghosts ${c.ghost}, accents ${c.accent}`);
    console.log("  events: " + [...c.events.entries()].sort().map(([k, v]) => `${k.replace(/^On/, "")} ${v}`).join(", "));
  }

  let gateFailed = false;
  if (o.gate) {
    console.log("\ngate (cases whose reference run reached each state):");
    for (const fam of ["guitar", "drums"]) {
      if (!gate[fam].size) continue;
      for (const [k, v] of [...gate[fam].entries()].sort()) {
        console.log(`  ${fam.padEnd(7)} ${k.padEnd(28)} ${String(v).padStart(6)}${v === 0 ? "   <-- NEVER" : ""}`);
        if (v === 0) gateFailed = true;
      }
    }
    console.log(gateFailed ? "gate FAILED" : "gate passed");
  }

  if (failures.length) {
    console.log(`\nfirst ${Math.min(o.show, failures.length)} of ${failures.length} diverging cases (all kept in ${dirs.bad}):`);
    for (const f of failures.slice(0, o.show)) {
      console.log(`\n=== ${f.id}  [${f.m.instrument} ${f.m.model} ${f.m.difficulty ?? ""}]`);
      if (f.lines) for (const l of f.lines) console.log("    " + l);
      for (const d of f.divergences ?? []) {
        console.log(`  [${d.section}] ${d.where}`);
        for (const l of d.lines) console.log("      " + l);
      }
    }
    console.log(`\ncompare one case in full with: node scripts/yarg-engine/compare.mjs ${dirs.bad}/cs ${dirs.bad}/js --case <id>`);
  }

  if (covPort) {
    const bc = await import(pathToFileURL(path.join(ENGINE, "branchCov.mjs")).href);
    console.log("\nbranch coverage of the port's engine folder:");
    bc.report(o.cov, covPort, true);
  }

  if (!o.keep && !o.out && failures.length === 0) fs.rmSync(work, { recursive: true, force: true });
  else console.log(`\nkept ${work}`);

  if (hardError || failures.length || pass === 0 || gateFailed) {
    console.log("yarg engine parity FAILED");
    process.exit(1);
  }
  console.log("yarg engine parity passed");
}

main().catch((e) => { console.error(e); process.exit(1); });
