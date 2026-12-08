#!/usr/bin/env node
// JS counterpart of runCs.cjs: drives the JS port of YARG's engines with the same case files and writes the same
// JSON (see FORMAT.md). The output is compared with the reference by compare.mjs.
//
//   node scripts/yarg-engine/runJs.mjs <case.json | dir-of-cases> <outDir>
//
// The engine state, stats, notes and parameters are dumped through the key tables of FORMAT.md section 10 (read
// from that file), never by walking the JS objects: a key the port lacks is simply absent from the output and the
// comparator reports it as missing-in-port.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// AUTOCHART_YARG_PORT points at another copy of the port (used to check that the test notices deliberate changes).
const YARG = process.env.AUTOCHART_YARG_PORT ? path.resolve(process.env.AUTOCHART_YARG_PORT) : path.join(HERE, "..", "..", "src", "lib", "play", "yarg");
const imp = (rel) => import(pathToFileURL(path.join(YARG, rel)).href);

const { loadSongChart } = await imp("chart/loadSongChart.js");
const { Instrument, Difficulty } = await imp("instrumentEnums.js");
const { InstrumentDifficulty } = await imp("chart/tracks/instrumentDifficulty.js");
const { EnginePreset } = await imp("game/presets/enginePreset.js");
const { GameInput } = await imp("input/gameInput.js");
const { GuitarAction } = await imp("input/inputActions.js");

// ---------------------------------------------------------------------------------------------------------------
// Key tables (FORMAT.md section 10)

export function loadKeyTables(formatPath = path.join(HERE, "FORMAT.md")) {
  const text = fs.readFileSync(formatPath, "utf8");
  const tables = new Map();
  let cur = null;
  // A Windows checkout has CRLF line endings.
  for (const line of text.split(/\r?\n/)) {
    const h = /^#### (.+)$/.exec(line);
    if (h) {
      const title = h[1].replace(/ \(.*$/, "");
      cur = { title, keys: [] };
      tables.set(title, cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("## ")) { cur = null; continue; }
    const cells = line.split("|").map((c) => c.trim());
    if (cells.length < 4 || !cells[1].startsWith("`")) continue;
    const key = cells[1].replace(/`/g, "");
    const type = cells[cells.length - 2].replace(/`/g, "");
    cur.keys.push({ key, type });
  }
  for (const t of tables.values()) t.keys.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return tables;
}

// ---------------------------------------------------------------------------------------------------------------
// JSON writing. Same layout as the C# writer: compact, numbers in shortest round-trip form, non-finite as strings,
// everything outside printable ASCII as \uXXXX.

export function fmtNumber(d) {
  if (Number.isNaN(d)) return '"NaN"';
  if (d === Infinity) return '"Infinity"';
  if (d === -Infinity) return '"-Infinity"';
  if (Object.is(d, -0)) return "-0";
  if (Number.isInteger(d) && Math.abs(d) < 1e15) return String(d);
  // shortest round-trip digits, laid out like C# "R": scientific when the exponent is >= 15 or < -5
  const [mant, expText] = d.toExponential().split("e");
  const exp = Number(expText);
  const neg = mant.startsWith("-");
  const digits = mant.replace("-", "").replace(".", "");
  let body;
  if (exp >= 15 || exp < -5) {
    const m = digits.length > 1 ? digits[0] + "." + digits.slice(1) : digits;
    body = m + "E" + (exp < 0 ? "-" : "+") + String(Math.abs(exp)).padStart(2, "0");
  } else if (exp < 0) {
    body = "0." + "0".repeat(-exp - 1) + digits;
  } else if (digits.length <= exp + 1) {
    body = digits + "0".repeat(exp + 1 - digits.length);
  } else {
    body = digits.slice(0, exp + 1) + "." + digits.slice(exp + 1);
  }
  return (neg ? "-" : "") + body;
}

function ser(v) {
  if (v === null || v === undefined) return "null";
  switch (typeof v) {
    case "boolean": return v ? "true" : "false";
    case "number": return fmtNumber(v);
    case "bigint": return v.toString();
    case "string": return serString(v);
    default: break;
  }
  if (v instanceof Raw) return v.text;
  if (Array.isArray(v)) {
    let s = "[";
    for (let i = 0; i < v.length; i++) { if (i) s += ","; s += ser(v[i]); }
    return s + "]";
  }
  let s = "{";
  let first = true;
  for (const k of Object.keys(v)) {
    if (!first) s += ",";
    first = false;
    s += serString(k) + ":" + ser(v[k]);
  }
  return s + "}";
}

function serString(s) {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += "\\\\";
    else if (c === 0x0a) out += "\\n";
    else if (c === 0x0d) out += "\\r";
    else if (c === 0x09) out += "\\t";
    else if (c < 0x20 || c > 0x7e) out += "\\u" + c.toString(16).padStart(4, "0");
    else out += s[i];
  }
  return out + '"';
}

class Raw { constructor(text) { this.text = text; } }

// ---------------------------------------------------------------------------------------------------------------
// Dumping by key table

class NoteRefs {
  constructor(notes) {
    this.map = new Map();
    for (let i = 0; i < notes.length; i++) {
      this.map.set(notes[i], [i, -1]);
      const kids = notes[i].childNotes ?? [];
      for (let c = 0; c < kids.length; c++) this.map.set(kids[c], [i, c]);
    }
  }
  resolve(note) {
    const r = this.map.get(note);
    if (!r) return "outside";
    return r[1] < 0 ? r[0] : { note: r[0], child: r[1] };
  }
}

const NOTE_TYPES = new Set(["GuitarNote", "DrumNote"]);

function isMap(v) { return v instanceof Map; }

export class Dumper {
  constructor(tables) { this.tables = tables; }

  table(name) {
    const t = this.tables.get(name);
    if (!t) throw new Error(`no key table "${name}" in FORMAT.md`);
    return t;
  }

  // Dump one value of C# type `type`. Returns undefined only for undefined input.
  value(v, type, refs) {
    if (v === undefined) return undefined;
    if (v === null) return null;
    type = type.replace(/\?$/, "");
    if (NOTE_TYPES.has(type)) return refs ? refs.resolve(v) : "note";
    let m;
    if ((m = /^(?:List|Queue|SustainList|IEnumerable)<(.+)>$/.exec(type)) || (m = /^(.+)\[\]$/.exec(type))) {
      let el = m[1];
      if (/^SustainList</.test(type)) el = `ActiveSustain<${el}>`;
      const out = [];
      for (const x of v) out.push(this.value(x, el, refs));
      return out;
    }
    if ((m = /^Dictionary<([^,]+),(.+)>$/.exec(type))) {
      const pairs = isMap(v) ? [...v.entries()] : Object.entries(v).map(([k, x]) => [Number(k), x]);
      pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      return pairs.map(([k, x]) => [this.value(k, m[1], refs), this.value(x, m[2], refs)]);
    }
    if (this.tables.has(type)) return this.object(v, type, refs);
    if (typeof v === "object" && !Array.isArray(v)) {
      // unknown struct: not expected
      return "unsupported:" + type;
    }
    return v;
  }

  // Dump the members of `obj` listed in table `name`; members the object lacks are left out.
  object(obj, name, refs, skip) {
    const out = {};
    for (const { key, type } of this.table(name).keys) {
      if (skip && skip.has(key)) continue;
      let v;
      try { v = obj[key]; } catch (e) { v = "error: " + e.constructor.name; }
      const d = this.value(v, type, refs);
      if (d !== undefined) out[key] = d;
    }
    return out;
  }

  note(note, refs, tableName) {
    const o = this.object(note, tableName, refs);
    const kids = [];
    for (const c of note.childNotes ?? []) kids.push(this.note(c, refs, tableName));
    o.childNotes = kids;
    const sorted = {};
    for (const k of Object.keys(o).sort()) sorted[k] = o[k];
    return sorted;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Case files

const SANITIZE = /[^A-Za-z0-9._-]/g;

function sanitizeId(id) {
  const s = id.replace(SANITIZE, "_");
  return s.length === 0 ? "case" : s;
}

function parseCase(file) {
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  const c = {
    id: typeof r.id === "string" ? r.id : path.basename(file, ".json"),
    songDir: r.songDir,
    instrument: r.instrument,
    difficulty: r.difficulty,
    songSpeed: r.songSpeed ?? 1.0,
    practice: null,
    frames: [],
    inputs: [],
    outChart: true,
    outEvents: true,
    outFrames: true,
    emulateEngineManager: !!r.emulateEngineManager,
    spActivation: r.starPowerActivation ?? "RightmostNote",
  };
  if (r.practice && typeof r.practice === "object") {
    c.practice = { startTick: r.practice.startTick ?? 0, endTick: r.practice.endTick ?? 4294967295 };
  }
  if (Array.isArray(r.frames)) c.frames = r.frames.slice();
  else {
    const { start, end, dt } = r.frames;
    if (!(dt > 0)) throw new Error("frames.dt must be > 0");
    for (let i = 0; ; i++) {
      const t = start + i * dt;
      if (!(t <= end)) break;
      c.frames.push(t);
    }
  }
  for (const i of r.inputs ?? []) {
    c.inputs.push({ t: i.t, a: i.a, v: i.v, arrive: typeof i.arrive === "number" ? i.arrive : null });
  }
  if (r.output) {
    if ("chart" in r.output) c.outChart = !!r.output.chart;
    if ("events" in r.output) c.outEvents = !!r.output.events;
    if ("frames" in r.output) c.outFrames = !!r.output.frames;
  }
  if (!path.isAbsolute(c.songDir)) c.songDir = path.resolve(path.dirname(path.resolve(file)), c.songDir);
  return c;
}

function makeInput(drums, s) {
  const v = s.v;
  if (drums || s.a === GuitarAction.Whammy) {
    const f = v === true ? 1 : v === false ? 0 : typeof v === "number" ? v : null;
    if (f === null) throw new Error("input v must be bool or number");
    return GameInput.createAxis(s.t, s.a, f);
  }
  const b = typeof v === "boolean" ? v : typeof v === "number" ? v !== 0 : null;
  if (b === null) throw new Error("input v must be bool or number");
  return GameInput.createButton(s.t, s.a, b);
}

// ---------------------------------------------------------------------------------------------------------------
// Song loading

const songCache = new Map();

function loadSong(dir) {
  if (songCache.has(dir)) return songCache.get(dir);
  let rec;
  try {
    const chartFile = path.join(dir, "notes.chart");
    if (!fs.existsSync(chartFile)) throw new Error("only notes.chart songs are supported by the JS loader (" + dir + ")");
    const chartBytes = new Uint8Array(fs.readFileSync(chartFile));
    const iniFile = path.join(dir, "song.ini");
    const iniBytes = fs.existsSync(iniFile) ? new Uint8Array(fs.readFileSync(iniFile)) : null;
    const { songChart, parseSettings } = loadSongChart({ chartBytes, iniText: iniBytes });
    rec = { songChart, parseSettings };
  } catch (e) {
    rec = { error: e };
  }
  songCache.set(dir, rec);
  return rec;
}

const DRUMS_TYPE_NAMES = { 0: "Unknown", 1: "FourLane", 2: "ProDrums", 4: "FiveLane", 3: "FourOrPro", 5: "FourOrFive", 6: "ProOrFive", 7: "Any" };

function describeSettings(ps) {
  return {
    entryType: "UnpackedIniEntry",
    loaderSettings: {
      hopoThreshold: ps.hopoThreshold,
      overdiveMidiNote: ps.starPowerNote,
      sustainCutoffThreshold: ps.sustainCutoffThreshold,
      tuningOffsetCents: ps.tuningOffsetCents,
    },
    chartFormat: "Chart",
    parseSettings: {
      hopoThreshold: ps.hopoThreshold,
      sustainCutoffThreshold: ps.sustainCutoffThreshold,
      starPowerNote: ps.starPowerNote,
      tuningOffsetCents: ps.tuningOffsetCents,
      noteSnapThreshold: 0,
      drumsType: ps.drumsType,
      drumsTypeName: DRUMS_TYPE_NAMES[ps.drumsType] ?? String(ps.drumsType),
      chordHopoCancellation: false,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Play

const GUITAR_STARS = [0.06, 0.12, 0.2, 0.47, 0.78, 1.15];
const BASS_STARS = [0.05, 0.1, 0.19, 0.47, 0.78, 1.15];
const DRUM_STARS = [0.06, 0.12, 0.2, 0.45, 0.75, 1.09];
const SOLO_STARS = [0.05, 0.1, 0.2, 0.35, 0.65, 0.95];

const SP_ACTIVATION = { Freestyle: 0, RightmostLane: 1, RightmostNote: 2, AllNotes: 3 };

async function runCase(c, dumper, api) {
  const drumsApi = api.drums;
  const instNum = Instrument[c.instrument];
  const diffNum = Difficulty[c.difficulty];
  if (instNum === undefined || diffNum === undefined) throw new Error(`unknown instrument/difficulty ${c.instrument}/${c.difficulty}`);
  const drums = c.instrument === "ProDrums" || c.instrument === "FourLaneDrums";
  if (!drums && c.instrument !== "FiveFretGuitar" && c.instrument !== "FiveFretBass") throw new Error("unsupported instrument " + c.instrument);

  const song = loadSong(c.songDir);
  if (song.error) throw song.error;
  const chart = song.songChart;

  const track = (drums ? chart.getDrumsTrack(instNum) : chart.getFiveFretTrack(instNum)).clone();
  const full = track.getDifficulty(diffNum);
  if (drums) {
    if (!drumsApi) throw new Error("drums engine not available in the port");
    drumsApi.setDrumActivationFlags(full, SP_ACTIVATION[c.spActivation]);
  }
  const noteTable = drums ? "Drum note" : "Guitar note";
  const fullRefs = new NoteRefs(full.notes);
  let chartObj = null;
  if (c.outChart) {
    const avail = [];
    for (const name of ["Beginner", "Easy", "Medium", "Hard", "Expert", "ExpertPlus"]) {
      if (track.hasDifficulty(Difficulty[name])) avail.push(name);
    }
    const st = chart.syncTrack;
    const list = (arr, table) => (arr === undefined || arr === null ? undefined : Array.from(arr, (x) => dumper.object(x, table, null)));
    const sync = {};
    sync.resolution = st.resolution;
    sync.measureResolution = st.measureResolution;
    for (const [k, t] of [["tempos", "Tempo"], ["timeSignatures", "Time signature"], ["beatlines", "Beatline"], ["strongBeatlines", "Beatline"]]) {
      const d = list(st[k], t);
      if (d !== undefined) sync[k] = d;
    }
    const tr = {
      instrument: c.instrument,
      difficulty: c.difficulty,
      notes: full.notes.map((n) => dumper.note(n, fullRefs, noteTable)),
    };
    for (const [k, t] of [["phrases", "Phrase"], ["textEvents", "Text event"], ["rangeShiftEvents", "Range shift"]]) {
      const d = list(full[k], t);
      if (d !== undefined) tr[k] = d;
    }
    chartObj = { settings: describeSettings(song.parseSettings), syncTrack: sync, availableDifficulties: avail, track: tr };
  }

  let notes = full;
  let offset = 0;
  if (c.practice) {
    const list = full.notes.filter((n) => n.tick >= c.practice.startTick && n.tick < c.practice.endTick);
    offset = list.length > 0 ? full.notes.indexOf(list[0]) : 0;
    notes = new InstrumentDifficulty(full.instrument, full.difficulty, list, full.phrases, full.textEvents, full.rangeShiftEvents);
  }

  let engine;
  if (drums) {
    const mode = c.instrument === "ProDrums" ? drumsApi.DrumMode.ProFourLane : drumsApi.DrumMode.NonProFourLane;
    const ps = EnginePreset.Default.drums.create(DRUM_STARS, SOLO_STARS, mode);
    engine = new drumsApi.YargDrumsEngine(notes, chart.syncTrack, ps, false, false);
  } else {
    const isBass = c.instrument === "FiveFretBass";
    const ps = EnginePreset.Default.fiveFretGuitar.create(isBass ? BASS_STARS : GUITAR_STARS, SOLO_STARS, isBass);
    const { YargFiveFretGuitarEngine } = api.guitar;
    engine = new YargFiveFretGuitarEngine(notes, chart.syncTrack, ps, false);
  }
  const refs = new NoteRefs(notes.notes);

  // ---- events
  const events = [];
  let frame = -1;
  const log = (name, ...args) => {
    events.push({ n: events.length, frame, name, time: engine.currentTime, args });
  };
  const N = (note) => refs.resolve(note);
  let starCount = 0;
  engine.onStarPowerStatus = (a) => {
    log("OnStarPowerStatus", a);
    if (c.emulateEngineManager) {
      starCount += a ? 1 : -1;
      if (starCount < 0) starCount = 0;
      engine.updateBandMultiplier(Math.max(starCount * 2, 1));
    }
  };
  engine.onStarPowerReady = () => log("OnStarPowerReady");
  engine.onSoloStart = (x) => log("OnSoloStart", dumper.object(x, "SoloSection", refs));
  engine.onSoloEnd = (x) => log("OnSoloEnd", dumper.object(x, "SoloSection", refs));
  engine.onCodaStart = (x) => log("OnCodaStart", dumper.object(x, "CodaSection", refs));
  engine.onCodaEnd = (x) => log("OnCodaEnd", dumper.object(x, "CodaSection", refs));
  engine.onComboReset = () => log("OnComboReset");
  engine.onComboIncrement = (a) => log("OnComboIncrement", a);
  engine.onUnisonBonusAwarded = () => log("OnUnisonBonusAwarded");
  engine.onPlayerRevived = () => log("OnPlayerRevived");
  if (Array.isArray(engine.codas)) {
    engine.codas.forEach((coda, ci) => { coda.onLaneHit = (lane) => log("OnLaneHit", ci, lane); });
  }
  engine.onNoteHit = (i, n) => log("OnNoteHit", i, N(n));
  engine.onNoteMissed = (i, n) => log("OnNoteMissed", i, N(n));
  engine.onStarPowerPhraseHit = (n) => log("OnStarPowerPhraseHit", N(n));
  engine.onStarPowerPhraseMissed = (n) => log("OnStarPowerPhraseMissed", N(n));
  engine.onSustainStart = (n) => log("OnSustainStart", N(n));
  engine.onSustainEnd = (n, t, fin) => log("OnSustainEnd", N(n), t, fin);
  engine.onCountdownChange = (len, end) => log("OnCountdownChange", len, end);
  if (drums) {
    engine.onOverhit = () => log("OnOverhit");
    engine.onPadHit = (action, hit, bonus, overhitLane, type, vel) => log("OnPadHit", action, hit, bonus, overhitLane, type, vel);
  } else {
    engine.onOverstrum = () => log("OnOverstrum");
  }

  // ---- speed and practice
  const speed = c.practice ? (c.songSpeed >= 1 ? c.songSpeed : 1) : c.songSpeed;
  engine.setSpeed(speed);
  if (c.practice) {
    engine.reset(true);
    if (notes.notes.length > 0) {
      notes.notes[0].overridePreviousNote();
      notes.notes[notes.notes.length - 1].overrideNextNote();
    }
  }

  const paramsTable = drums ? "Drums engine parameters" : "Guitar engine parameters";
  const parameters = dumper.object(engine.baseParameters, paramsTable, null);

  const inputs = c.inputs.map((i) => makeInput(drums, i));
  let pending = inputs.map((_, i) => i);

  const engineTable = dumper.table(drums ? "Drums engine state" : "Guitar engine state").keys;
  const statsTable = dumper.table(drums ? "Drums stats" : "Guitar stats").keys;
  const stats = engine.engineStats ?? engine.baseStats;

  const snap = (obj, keys) => {
    const d = new Map();
    for (const { key, type } of keys) {
      let v;
      try { v = obj[key]; } catch (e) { v = "error: " + e.constructor.name; }
      const dv = dumper.value(v, type, refs);
      if (dv !== undefined) d.set(key, ser(dv));
    }
    return d;
  };
  const delta = (cur, prev) => {
    let s = "{";
    let first = true;
    for (const [k, v] of cur) {
      if (prev.get(k) === v) continue;
      if (!first) s += ",";
      first = false;
      s += serString(k) + ":" + v;
    }
    return new Raw(s + "}");
  };

  const frames = [];
  let prevE = new Map();
  let prevS = new Map();
  let error = null;
  let frameIndex = 0;
  try {
    for (const ft of c.frames) {
      frame = frameIndex;
      const queued = [];
      const still = [];
      for (const idx of pending) {
        const arrive = c.inputs[idx].arrive ?? c.inputs[idx].t;
        if (arrive <= ft) {
          const q = engine.queueInput(inputs[idx]);
          queued.push({ i: idx, time: q.time });
        } else still.push(idx);
      }
      pending = still;

      engine.update(ft);

      if (c.outFrames) {
        const curE = snap(engine, engineTable);
        const curS = snap(stats, statsTable);
        frames.push({ i: frameIndex, time: ft, queued, eventCount: events.length, engine: delta(curE, prevE), stats: delta(curS, prevS) });
        prevE = curE;
        prevS = curS;
      }
      frameIndex++;
    }
  } catch (ex) {
    error = { frame: frameIndex, type: ex?.constructor?.name ?? "Error", message: String(ex?.message ?? ex), stack: String(ex?.stack ?? "") };
  }

  const toObj = (m) => { let s = "{"; let f = true; for (const [k, v] of m) { if (!f) s += ","; f = false; s += serString(k) + ":" + v; } return new Raw(s + "}"); };
  const finalNotes = notes.notes.map((n) => dumper.note(n, refs, noteTable));

  const caseObj = {
    id: c.id,
    instrument: c.instrument,
    difficulty: c.difficulty,
    songSpeed: c.songSpeed,
    engineSongSpeed: speed,
    practice: c.practice ? { startTick: c.practice.startTick, endTick: c.practice.endTick } : null,
    engineNoteOffset: offset,
    emulateEngineManager: c.emulateEngineManager,
    starPowerActivation: drums ? c.spActivation : null,
    frameCount: c.frames.length,
    inputCount: c.inputs.length,
  };

  const root = { format: 1, case: caseObj, parameters };
  if (chartObj) root.chart = chartObj;
  if (c.outEvents) root.events = events;
  if (c.outFrames) root.frames = frames;
  root.unqueuedInputs = pending;
  root.final = { stats: toObj(snap(stats, statsTable)), engine: toObj(snap(engine, engineTable)), notes: finalNotes };
  root.error = error;
  return { text: ser(root), failed: error !== null };
}

// ---------------------------------------------------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2) {
    console.error("usage: runJs.mjs <case.json | dir-of-cases> <outDir>");
    process.exit(2);
  }
  const [input, outDir] = args.map((p) => path.resolve(p));
  if (!fs.existsSync(input)) { console.error(`${input} does not exist`); process.exit(2); }
  const files = fs.statSync(input).isDirectory()
    ? fs.readdirSync(input).filter((f) => f.endsWith(".json")).sort().map((f) => path.join(input, f))
    : [input];
  if (!files.length) { console.error(`no case files in ${input}`); process.exit(2); }
  fs.mkdirSync(outDir, { recursive: true });

  const dumper = new Dumper(loadKeyTables());
  const api = { guitar: await imp("engine/guitar/engines/yargFiveFretGuitarEngine.js"), drums: null };
  try {
    const eng = await imp("engine/drums/engines/yargDrumsEngine.js");
    const par = await imp("engine/drums/drumsEngineParameters.js");
    const ext = await imp("chart/tracks/instrumentDifficultyExtensions.js");
    api.drums = { YargDrumsEngine: eng.YargDrumsEngine, DrumMode: par.DrumMode, setDrumActivationFlags: ext.setDrumActivationFlags };
  } catch { api.drums = null; }

  let failures = 0;
  for (const f of files) {
    let id = path.basename(f, ".json");
    let text;
    try {
      const c = parseCase(f);
      id = c.id;
      const r = await runCase(c, dumper, api);
      text = r.text;
      if (r.failed) { console.error(`${id}: engine threw (see error in output)`); failures++; }
      else console.log(`${id}: ok`);
    } catch (ex) {
      console.error(`${id}: ${ex?.constructor?.name}: ${ex?.message}`);
      text = ser({ format: 1, case: { id }, error: { type: ex?.constructor?.name ?? "Error", message: String(ex?.message ?? ex) } });
      failures++;
    }
    fs.writeFileSync(path.join(outDir, sanitizeId(id) + ".json"), text);
  }
  process.exit(failures === 0 ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
