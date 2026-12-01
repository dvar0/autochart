#!/usr/bin/env node
// End-to-end inpaint test for the beat-diffusion note models (guitar, bass,
// drums): a normal generate (job A) writes its tokens, then the same audio
// and settings with a new seed run again with `inpaint` (job B), refilling
// only the beats in a few holes. Asserts that everything outside the holes
// came through token for token (notes, and the structure lanes for guitar),
// checks the stream split round trip on A's tokens without touching a model,
// and runs the app's Inpaint request (job C: chart text + tick regions) over
// A's chart, asserting the spliced chart keeps everything outside the picked
// regions line for line.
//
// PASS = exit 0 + a final "beat-diffusion inpaint passed" line; FAIL = exit 1.
//
// Usage:
//   node engine/test/beat-diffusion-inpaint.cjs --audio <path>
//        [--generator autochart.fretformer.v3-guitar-onnx]
//        [--part guitar|bass|drums]   (default: the generator's instrument)
//        [--seed <int>] [--holes bar:40-44,bar:90-91 | beat:100-120,...]
//        [--device cpu|webgpu] [--out <dir>] [--difficulty <hard>]
//
// Default holes: 4 bars starting about a third into the song and 1 bar about
// two thirds in, taken from the run's own bar starts.

"use strict";

const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");
const demucsWorkspace = require("../../electron/demucsWorkspace.cjs");
const { joinStream, mergeLanes, splitBeatStream } = require("../lib/onnx/beatLanes.mjs");
const { readBeatDiffusionStream } = require("../lib/onnx/chartTokens.mjs");
const { readDrumBeatDiffusionStream, splitDrumStream, DRUM_BASE, DRUM_VOCAB_SIZE } = require("../lib/onnx/drumTokens.mjs");
const { chartFromTokens } = require("../lib/onnx/pipeline.mjs");
const { parseChartSections, chartResolution } = require("../lib/chartTiming.mjs");

const APP_ROOT = path.resolve(__dirname, "..", "..");
const ENGINE_ROOT = path.join(APP_ROOT, "engine");
const ENGINE_BIN = path.join(ENGINE_ROOT, "bin", "autochart-engine.cjs");
const DEFAULT_GENERATOR_ID = "autochart.fretformer.v3-guitar-onnx";

const TRACK_NAMES = {
  guitar: { expert: "ExpertSingle", hard: "HardSingle", medium: "MediumSingle", easy: "EasySingle" },
  bass: { expert: "ExpertDoubleBass", hard: "HardDoubleBass", medium: "MediumDoubleBass", easy: "EasyDoubleBass" },
  drums: { expert: "ExpertDrums", hard: "HardDrums", medium: "MediumDrums", easy: "EasyDrums" },
};

// --part without --generator picks the part's Fretformer 3 model.
const PART_GENERATORS = {
  guitar: "autochart.fretformer.v3-guitar-onnx",
  bass: "autochart.fretformer.v3-bass-onnx",
  drums: "autochart.fretformer.v3-drums-onnx",
};

function log(message, detail) {
  const text = `[bd-inpaint] ${message}`;
  if (detail == null) console.log(text);
  else console.log(`${text}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
}

function parseArgs(argv) {
  const args = {
    audio: "", seed: 1, holes: "", device: "cpu", out: "", difficulty: "hard", modelsFolder: "",
    generator: DEFAULT_GENERATOR_ID, part: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i];
    };
    if (arg === "--audio") args.audio = path.resolve(next());
    else if (arg === "--seed") args.seed = Number.parseInt(next(), 10);
    else if (arg === "--holes") args.holes = String(next());
    else if (arg === "--device") args.device = String(next());
    else if (arg === "--out") args.out = path.resolve(next());
    else if (arg === "--difficulty") args.difficulty = String(next());
    else if (arg === "--models-folder") args.modelsFolder = path.resolve(next());
    else if (arg === "--generator") { args.generator = String(next()); args.generatorGiven = true; }
    else if (arg === "--part") args.part = String(next());
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (args.help) return args;
  if (!args.audio) throw new Error("--audio <path> is required");
  if (!["cpu", "webgpu"].includes(args.device)) throw new Error(`--device must be cpu|webgpu (got ${args.device})`);
  if (!["easy", "medium", "hard", "expert"].includes(args.difficulty)) {
    throw new Error(`--difficulty must be easy|medium|hard|expert (got ${args.difficulty})`);
  }
  if (args.part && !["guitar", "bass", "drums"].includes(args.part)) {
    throw new Error(`--part must be guitar|bass|drums (got ${args.part})`);
  }
  if (!Number.isInteger(args.seed) || args.seed < 0) {
    throw new Error(`--seed must be a non-negative integer (got ${args.seed})`);
  }
  return args;
}

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function sha256File(p) {
  const h = crypto.createHash("sha256");
  const handle = await fs.open(p, "r");
  try {
    for await (const chunk of handle.createReadStream()) h.update(chunk);
  } finally {
    await handle.close();
  }
  return h.digest("hex");
}

async function loadGenerator(id) {
  const manifest = JSON.parse(await fs.readFile(path.join(ENGINE_ROOT, "manifest.json"), "utf8"));
  const gen = (manifest.generators || []).find((g) => g.id === id);
  if (!gen) throw new Error(`ONNX generator ${id} missing from ${ENGINE_ROOT}/manifest.json`);
  return gen;
}

// The same job shape the smoke test writes, plus the two dev-only fields this
// test drives: writeTokens (chart/tokens.json next to notes.chart) and inpaint
// (the tokens file plus the hole spans to refill, or the app's Inpaint request:
// chartText, regions in ticks, knobs, tries, seed).
function buildJob({
  jobId, audioPath, audioSha256, outputDir, cacheDir, demucsWorkspacePath, timingWorkspacePath,
  difficulty, seed, generator, modelsFolder, device, writeTokens, inpaint,
}) {
  const knobNames = Array.isArray(generator.capabilities?.descriptorKnobs)
    ? generator.capabilities.descriptorKnobs
    : ["speed", "chords", "technique", "movement", "repetition"];
  const knobs = Object.fromEntries(knobNames.map((name) => [name, name === "chords" ? 3 : null]));
  return {
    schemaVersion: 1,
    jobId,
    generatorId: generator.id,
    generatorLabel: generator.label,
    generator,
    engineVersion: "bd-inpaint",
    hardwareMode: device,
    audioPath,
    audioSha256,
    originalAudioSha256: audioSha256,
    sourceTransform: { kind: "original", leadInSilenceSeconds: 0, leadInSilenceMs: 0, key: "lead-in:0", label: "No lead-in" },
    outputDir,
    cacheDir,
    demucsWorkspace: demucsWorkspacePath,
    ...(timingWorkspacePath ? { timingWorkspace: timingWorkspacePath } : {}),
    title: "Inpaint test",
    metadata: { title: "Inpaint test", artist: "Inpaint test" },
    difficulty,
    keepStems: false,
    writeTokens,
    ...(inpaint ? { inpaint } : {}),
    generation: {
      generatorId: generator.id,
      presetId: "tight",
      presetName: "Tight",
      modified: true,
      controls: {
        difficulty,
        temperature: 0.9,
        topP: 0.95,
        timingDetector: "beat_this_custom_timing",
        seedMode: "fixed",
        seed,
        knobs,
        guidanceScale: 2.5,
      },
      resolved: {
        difficulty,
        temperature: 0.9,
        topP: 0.95,
        timingDetector: "beat_this_custom_timing",
        detector: "beat_this_custom_timing",
        timingRaw: true,
        seed,
        knobs,
        guidanceScale: 2.5,
      },
    },
    engine: {
      platform: process.platform,
      runtime: generator.runtime || null,
      modelsFolder: modelsFolder || "",
      modelRoots: modelsFolder ? [modelsFolder] : [],
    },
    createdAt: Date.now(),
  };
}

function runEngine(jobPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENGINE_BIN, "generate", "--job", jobPath], {
      cwd: ENGINE_ROOT,
      env: { ...process.env, AUTOCHART_ENGINE_ROOT: ENGINE_ROOT },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const events = [];
    let stdoutBuf = "";
    let stderrBuf = "";
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString();
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        let evt = null;
        try {
          evt = JSON.parse(line);
        } catch {
          evt = { type: "log", stream: "stdout", message: line };
        }
        events.push(evt);
        if (evt.type === "stage") log(`stage ${evt.stage}`, `${evt.status}${evt.cache === "hit" ? " (cache hit)" : ""}`);
        else if (evt.type === "error") log("engine error event", evt.message);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, events, stderrTail: stderrBuf }));
  });
}

async function assertRunOk(label, run, outputDir) {
  if (run.code !== 0) {
    if (run.stderrTail) console.log(`[bd-inpaint] ${label} stderr tail:\n${run.stderrTail.slice(-4000)}`);
    throw new Error(`${label}: engine exited with code ${run.code}`);
  }
  const resultPath = path.join(outputDir, "result.json");
  const result = JSON.parse(await fs.readFile(resultPath, "utf8"));
  if (result.status !== "completed") {
    throw new Error(`${label}: result.json status ${result.status} (${result.error || "no error"})`);
  }
  if (!(await fileExists(result.chartPath))) throw new Error(`${label}: no chart at ${result.chartPath}`);
  return result;
}

// --holes bar:40-44,beat:100-120 -> [{unit, from, to}]
function parseHoles(spec) {
  const requests = [];
  for (const part of String(spec).split(",")) {
    if (!part.trim()) continue;
    const m = /^\s*(bar|beat)\s*:\s*(\d+)\s*-\s*(\d+)\s*$/.exec(part);
    if (!m) throw new Error(`--holes: can't read "${part}" (expected bar:40-44 or beat:100-120)`);
    const from = Number(m[2]);
    const to = Number(m[3]);
    if (to <= from) throw new Error(`--holes: "${part}" ends before it starts`);
    requests.push({ unit: m[1], from, to });
  }
  if (!requests.length) throw new Error("--holes: no spans given");
  return requests;
}

// Two holes from the song's own bar starts: 4 bars about a third in, 1 bar
// about two thirds in.
function defaultHoles(bars) {
  const nBars = bars.length;
  const a = Math.max(0, Math.min(nBars - 1, Math.floor(nBars / 3)));
  const b = Math.max(0, Math.min(nBars - 1, Math.floor((nBars * 2) / 3)));
  return [
    { unit: "bar", from: a, to: a + 4 },
    { unit: "bar", from: b, to: b + 1 },
  ];
}

// Beat spans [start, end) for the requests: bar i spans its bar line to the
// next one (the song's end past the last bar line).
function beatSpans(requests, bars, nBeats) {
  const barBeat = (i) => (i < bars.length ? bars[i] : nBeats);
  return requests.map(({ unit, from, to }) => (unit === "bar"
    ? [barBeat(from), Math.max(barBeat(from) + 1, barBeat(to))]
    : [from, to]));
}

// Guitar/bass notes are NOTE_BASE..OPEN_TOKEN (56..87); a drum beat's hits
// are DRUM_BASE..DRUM_VOCAB_SIZE.
const noteCount = (part, beats, from, to) => {
  let notes = 0;
  for (let b = from; b < to; b += 1) {
    for (const t of beats[b]) {
      if (part === "drums" ? (t >= DRUM_BASE && t < DRUM_VOCAB_SIZE) : (t >= 56 && t <= 87)) notes += 1;
    }
  }
  return notes;
};

// A stream's per-beat tokens the way this part's model lays them out: guitar
// splits the structure markers into lanes (splitBeatStream); bass and drums
// keep each beat's tokens whole (splitDrumStream — bass holds its markers
// inline, drums their fill lane after the notes).
const beatsOf = (part, tokens) => (part === "guitar" ? splitBeatStream(tokens).notes : splitDrumStream(tokens));
const lanesOf = (part, tokens) => (part === "guitar" ? splitBeatStream(tokens).lanes : null);

async function readJson(p) {
  return JSON.parse(await fs.readFile(p, "utf8"));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node engine/test/beat-diffusion-inpaint.cjs --audio <path> [--generator <id>] [--part guitar|bass|drums] [--seed <int>] [--holes bar:40-44,bar:90-91] [--device cpu|webgpu] [--out <dir>] [--difficulty <hard>]");
    return;
  }
  if (args.part && !args.generatorGiven) args.generator = PART_GENERATORS[args.part] || args.generator;
  const generator = await loadGenerator(args.generator);
  const part = args.part || String(generator.capabilities?.instrument || "guitar");
  if (!["guitar", "bass", "drums"].includes(part)) throw new Error(`--part must be guitar|bass|drums (got ${part})`);
  if (!(await fileExists(args.audio))) throw new Error(`Audio not found: ${args.audio}`);
  log("audio", args.audio);
  log("generator", `${generator.id} (part ${part})`);

  const scratchRoot = args.out || path.join(os.tmpdir(), "autochart-bd-inpaint");
  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const scratch = path.join(scratchRoot, runId);
  const cacheDir = path.join(scratch, "cache");
  const outA = path.join(scratch, "a");
  const outB = path.join(scratch, "b");
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.mkdir(outA, { recursive: true });
  await fs.mkdir(outB, { recursive: true });

  const audioSha256 = await sha256File(args.audio);
  // one separation and timing grid: job B reuses the cache
  const demucsWorkspacePath = await demucsWorkspace.resolveDemucsWorkspace(cacheDir, audioSha256, "demucs_default");
  const timingWorkspacePath = await demucsWorkspace.resolveTimingWorkspace(cacheDir, audioSha256);
  const jobAPath = path.join(scratch, "job-a.json");
  await fs.writeFile(jobAPath, `${JSON.stringify(buildJob({
    jobId: crypto.randomUUID(),
    audioPath: args.audio,
    audioSha256,
    outputDir: outA,
    cacheDir,
    demucsWorkspacePath,
    timingWorkspacePath,
    difficulty: args.difficulty,
    seed: args.seed,
    generator,
    modelsFolder: args.modelsFolder,
    device: args.device,
    writeTokens: true,
  }), null, 2)}\n`, "utf8");

  // ---- job A: a plain generate, keeping its tokens -------------------------
  const t0 = Date.now();
  const runA = await runEngine(jobAPath);
  const resultA = await assertRunOk("job A", runA, outA);
  log("job A", { wallSeconds: ((Date.now() - t0) / 1000).toFixed(1), chart: resultA.chartPath });

  const tokensPathA = path.join(outA, "chart", "tokens.json");
  if (!(await fileExists(tokensPathA))) throw new Error(`job A wrote no tokens file: ${tokensPathA}`);
  const tokensFileA = await readJson(tokensPathA);

  // ---- unit check: stream split round trip, no model ------------------------
  // Guitar: splitBeatStream -> mergeLanes must reproduce the stream. Bass and
  // drums: splitDrumStream -> joinStream.
  const splitA = part === "guitar" ? splitBeatStream(tokensFileA.tokens) : null;
  const beatsA0 = beatsOf(part, tokensFileA.tokens);
  const rejoined = part === "guitar"
    ? joinStream(splitA.prefix, mergeLanes(splitA.notes, splitA.lanes))
    : joinStream(tokensFileA.prefix, beatsA0);
  if (JSON.stringify(rejoined) !== JSON.stringify(tokensFileA.tokens)) {
    let at = 0;
    while (at < Math.max(rejoined.length, tokensFileA.tokens.length) && rejoined[at] === tokensFileA.tokens[at]) at += 1;
    throw new Error(`stream split round trip broke at token ${at} of ${tokensFileA.tokens.length}`);
  }
  log("round trip", { beats: beatsA0.length, tokens: tokensFileA.tokens.length, lost: splitA ? splitA.lost : null });

  // the beat grid and bar starts the run itself used
  const plan = runA.events.find((e) => e.type === "beat_diffusion" && e.kind === "plan");
  if (!plan) throw new Error("job A streamed no beat_diffusion plan event (no bar starts)");
  const bars = plan.bars;
  const beatTimes = plan.beatTimes;
  const nBeats = plan.nBeats;
  if (beatsA0.length !== nBeats) throw new Error(`job A's tokens hold ${beatsA0.length} beats, the run charted ${nBeats}`);

  const requests = args.holes ? parseHoles(args.holes) : defaultHoles(bars);
  const holes = beatSpans(requests, bars, nBeats);
  const inHole = new Uint8Array(nBeats);
  for (const [start, end] of holes) {
    for (let b = Math.max(0, start); b < Math.min(end, nBeats); b += 1) inHole[b] = 1;
  }
  const clock = (beat) => {
    const t = beatTimes[Math.min(Math.max(beat, 0), beatTimes.length - 1)] || 0;
    return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
  };

  // ---- step-1 oracle: A's chart read back as this model's tokens -----------
  const chartTextA = await fs.readFile(resultA.chartPath, "utf8");
  const modelFolder = path.join(
    args.modelsFolder || path.join(ENGINE_ROOT, "models-onnx"),
    generator.models.onnxFolder,
  );
  const modelManifest = JSON.parse(await fs.readFile(path.join(modelFolder, "manifest.json"), "utf8"));
  const stageCfg = modelManifest.stages.transcriber || {};
  const structureLane = stageCfg.modelConfig?.structureLane !== false;
  const tokenFormat = stageCfg.modelConfig?.tokenFormat || "drum_combo_v0";
  const songSectionsA = parseChartSections(chartTextA).Song || [];
  const resolutionA = chartResolution(songSectionsA);
  const offsetA = Number((songSectionsA.find((line) => /^\s*Offset\s*=/.test(line)) || "").split("=")[1] || 0);
  const syncLinesA = parseChartSections(chartTextA).SyncTrack || [];
  const readA = part === "drums"
    ? readDrumBeatDiffusionStream(chartTextA, args.difficulty, { nBeats, prefix: tokensFileA.prefix, tokenFormat })
    : readBeatDiffusionStream(chartTextA, args.difficulty, {
        nBeats,
        prefix: tokensFileA.prefix,
        structure: stageCfg.structure || null,
        part,
        structureLane,
      });
  if (readA.notes.length !== nBeats) {
    throw new Error(`the reader made ${readA.notes.length} beats from A's chart, the run charted ${nBeats}`);
  }
  const decodeOf = (tokens) => chartFromTokens({
    tokens,
    structure: stageCfg.structure || null,
    nBeats,
    resolution: resolutionA,
    syncLines: syncLinesA,
    offset: offsetA,
    metadata: { title: "Inpaint test", artist: "Inpaint test", charter: "Autochart" },
    difficulty: args.difficulty,
    chartFormat: stageCfg.modelConfig?.chartFormat === "v2" ? "v2" : "v1",
    instrument: part,
    tokenFormat,
  });
  const decodedA = decodeOf(tokensFileA.tokens);
  const decodedRead = decodeOf(readA.tokens);
  if (JSON.stringify(decodedA.events) !== JSON.stringify(decodedRead.events)) {
    let at = 0;
    while (at < decodedA.events.length && JSON.stringify(decodedA.events[at]) === JSON.stringify(decodedRead.events[at])) at += 1;
    throw new Error(`the read-back chart's notes differ from A's at event ${at} of ${decodedA.events.length}: ${JSON.stringify(decodedA.events[at])} vs ${JSON.stringify(decodedRead.events[at])}`);
  }
  for (const marks of ["solos", "sections", "starPower"]) {
    if (JSON.stringify(decodedA.structureMarks[marks] || []) !== JSON.stringify(decodedRead.structureMarks[marks] || [])) {
      throw new Error(`the read-back chart's ${marks} differ from A's: ${JSON.stringify(decodedA.structureMarks[marks])} vs ${JSON.stringify(decodedRead.structureMarks[marks])}`);
    }
  }
  // report (not required): how many beats came back token for token, and why
  // the rest differ — beats whose tokens differ but render the same
  const beatKey = (beat) => beat.join(",");
  const beatsA = beatsOf(part, tokensFileA.tokens);
  const lanesA = lanesOf(part, tokensFileA.tokens);
  const readBeats = part === "guitar" ? readA.notes : splitDrumStream(readA.tokens);
  const readLanes = part === "guitar" ? readA.lanes : null;
  let exactNotes = 0;
  let exactLanes = 0;
  let exactBeats = 0;
  let renderSame = 0;
  let renderDifferently = 0;
  const diffSamples = [];
  for (let b = 0; b < nBeats; b += 1) {
    const notesSame = beatKey(readBeats[b]) === beatKey(beatsA[b]);
    const lanesSame = !lanesA || beatKey(readLanes[b]) === beatKey(lanesA[b]);
    if (notesSame) exactNotes += 1;
    if (lanesSame) exactLanes += 1;
    if (notesSame && lanesSame) exactBeats += 1;
    if (notesSame) continue;
    const inBeat = (events) => JSON.stringify(events.filter((e) => (Array.isArray(e) ? e[0] : e.beat) === b));
    if (inBeat(decodedA.events) === inBeat(decodedRead.events)) renderSame += 1;
    else {
      renderDifferently += 1;
      if (diffSamples.length < 4) diffSamples.push({ beat: b, a: beatsA[b], read: readBeats[b] });
    }
  }
  log("oracle", {
    beats: nBeats,
    exactBeats,
    exactNoteBeats: exactNotes,
    exactLaneBeats: exactLanes,
    differingBeatsRenderingSame: renderSame,
    differingBeatsRenderingDifferently: renderDifferently,
    starSkipsClipped: readA.lost ? readA.lost.starSkipsClipped : null,
    ...(diffSamples.length ? { diffSamples } : {}),
  });

  // ---- job B: same audio and settings, seed + 1, refilling the holes -------
  const jobBPath = path.join(scratch, "job-b.json");
  await fs.writeFile(jobBPath, `${JSON.stringify(buildJob({
    jobId: crypto.randomUUID(),
    audioPath: args.audio,
    audioSha256,
    outputDir: outB,
    cacheDir,
    demucsWorkspacePath,
    timingWorkspacePath,
    difficulty: args.difficulty,
    seed: args.seed + 1,
    generator,
    modelsFolder: args.modelsFolder,
    device: args.device,
    writeTokens: true,
    inpaint: { tokensPath: tokensPathA, holes },
  }), null, 2)}\n`, "utf8");

  const t1 = Date.now();
  const runB = await runEngine(jobBPath);
  const resultB = await assertRunOk("job B", runB, outB);
  log("job B", { wallSeconds: ((Date.now() - t1) / 1000).toFixed(1), chart: resultB.chartPath });

  const tokensPathB = path.join(outB, "chart", "tokens.json");
  if (!(await fileExists(tokensPathB))) throw new Error(`job B wrote no tokens file: ${tokensPathB}`);
  const tokensFileB = await readJson(tokensPathB);
  if (tokensFileB.nBeats !== tokensFileA.nBeats) {
    throw new Error(`job B charted ${tokensFileB.nBeats} beats against job A's ${tokensFileA.nBeats}`);
  }
  const beatsB = beatsOf(part, tokensFileB.tokens);
  const lanesB = lanesOf(part, tokensFileB.tokens);

  // ---- assertions ----------------------------------------------------------
  const key = (beat) => beat.join(",");
  let noteLeaks = 0;
  let laneLeaks = 0;
  for (let b = 0; b < nBeats; b += 1) {
    if (inHole[b]) continue;
    if (key(beatsB[b]) !== key(beatsA[b])) {
      if (noteLeaks < 5) log("note leak outside the holes", { beat: b, a: beatsA[b], b: beatsB[b] });
      noteLeaks += 1;
    }
    if (lanesB && key(lanesB[b]) !== key(lanesA[b])) {
      if (laneLeaks < 5) log("lane changed outside the holes", { beat: b, a: lanesA[b], b: lanesB[b] });
      laneLeaks += 1;
    }
  }
  if (noteLeaks) throw new Error(`${noteLeaks} beats outside the holes changed their notes`);
  if (laneLeaks) throw new Error(`${laneLeaks} beats outside the holes changed their lanes`);

  let changed = 0;
  const laneShifts = [];
  for (let b = 0; b < nBeats; b += 1) {
    if (!inHole[b]) continue;
    if (key(beatsB[b]) !== key(beatsA[b])) changed += 1;
    if (lanesB && key(lanesB[b]) !== key(lanesA[b])) laneShifts.push({ beat: b, a: lanesA[b], b: lanesB[b] });
  }

  // ---- job C: the app's Inpaint request over job A's chart ----------------
  // Exactly what the app's inpaintChart sends (chart text, tick regions,
  // knobs, tries, seed), so the beat-diffusion branch runs the app's path.
  const outC = path.join(scratch, "c");
  await fs.mkdir(outC, { recursive: true });
  const regionTicks = holes.map(([start, end]) => ({ startTick: start * resolutionA, endTick: end * resolutionA }));
  const jobCPath = path.join(scratch, "job-c.json");
  await fs.writeFile(jobCPath, `${JSON.stringify(buildJob({
    jobId: crypto.randomUUID(),
    audioPath: args.audio,
    audioSha256,
    outputDir: outC,
    cacheDir,
    demucsWorkspacePath,
    timingWorkspacePath,
    difficulty: args.difficulty,
    seed: args.seed + 2,
    generator,
    modelsFolder: args.modelsFolder,
    device: args.device,
    inpaint: {
      chartText: chartTextA,
      difficulty: args.difficulty,
      regions: regionTicks,
      knobs: { chords: 3 },
      tries: 2,
      seed: args.seed + 100,
    },
  }), null, 2)}\n`, "utf8");

  const t2 = Date.now();
  const runC = await runEngine(jobCPath);
  const resultC = await assertRunOk("job C (app inpaint)", runC, outC);
  log("job C", { wallSeconds: ((Date.now() - t2) / 1000).toFixed(1), chart: resultC.chartPath });

  const inpaintC = resultC.inpaint || {};
  if (!Array.isArray(inpaintC.regions) || inpaintC.regions.length !== regionTicks.length) {
    throw new Error(`job C returned ${Array.isArray(inpaintC.regions) ? inpaintC.regions.length : "no"} regions for ${regionTicks.length} picks`);
  }
  inpaintC.regions.forEach((region, i) => {
    const pick = regionTicks[i];
    if (region.startTick !== pick.startTick || region.endTick !== pick.endTick) {
      throw new Error(`job C region ${i} is [${region.startTick}, ${region.endTick}), expected [${pick.startTick}, ${pick.endTick})`);
    }
    if (!Array.isArray(region.tries) || region.tries.length !== 2) {
      throw new Error(`job C region ${i} has ${Array.isArray(region.tries) ? region.tries.length : "no"} tries (expected 2)`);
    }
    if (!Number.isInteger(region.chosen) || region.chosen < 0 || region.chosen >= region.tries.length) {
      throw new Error(`job C region ${i} chose ${region.chosen} of ${region.tries.length} tries`);
    }
    region.tries.forEach((one, k) => {
      if (!Number.isFinite(one.seam)) throw new Error(`job C region ${i} try ${k} has seam ${one.seam}`);
      for (const [tick] of one.noteLines || []) {
        if (tick < pick.startTick || tick >= pick.endTick) {
          throw new Error(`job C region ${i} try ${k} wrote tick ${tick} outside [${pick.startTick}, ${pick.endTick})`);
        }
      }
      for (const [tick, code, length] of one.phraseLines || []) {
        if (tick < pick.startTick || tick >= pick.endTick || tick + length > pick.endTick) {
          throw new Error(`job C region ${i} try ${k} wrote phrase S ${code} ${length} at ${tick} outside [${pick.startTick}, ${pick.endTick})`);
        }
      }
    });
  });
  const progressC = runC.events.filter((e) => e.type === "inpaint_progress");
  if (!progressC.length) throw new Error("job C streamed no inpaint_progress events");
  for (const event of progressC) {
    if (!Array.isArray(event.regions) || event.regions.length !== regionTicks.length) {
      throw new Error("job C progress carried regions in another shape than the fill-in path");
    }
  }
  // the run must chart the same beats as job A (the log line says how many)
  const beatsLogC = runC.events.find((e) => e.type === "log" && / span\(s\) over \d+ beats/.test(String(e.message || "")));
  const beatsC = beatsLogC ? Number(/ over (\d+) beats/.exec(beatsLogC.message)[1]) : null;
  if (beatsC !== nBeats) throw new Error(`job C charted ${beatsC} beats over A's ${nBeats}`);

  // the returned chart keeps everything outside the regions exactly: every
  // line of the part's track (notes, phrases, solo markers alike)
  const trackName = TRACK_NAMES[part][args.difficulty];
  const noteLinesOf = (text) => {
    const body = parseChartSections(text)[trackName] || [];
    const lines = [];
    for (const line of body) {
      const m = line.match(/^(\d+)\s*=\s*N\s+(\d+)\s+(\d+)$/);
      if (m) lines.push([Number(m[1]), Number(m[2]), Number(m[3])]);
    }
    return lines.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  };
  const allLinesOf = (text) => {
    const body = parseChartSections(text)[trackName] || [];
    const lines = [];
    for (const line of body) {
      const m = line.match(/^(\d+)\s*=\s*(\S+)\s*(.*?)\s*$/);
      if (m) lines.push([Number(m[1]), m[2], m[3]]);
    }
    return lines.sort((a, b) => a[0] - b[0] || String(a[1]).localeCompare(String(b[1])) || String(a[2]).localeCompare(String(b[2])));
  };
  const chartTextC = await fs.readFile(resultC.chartPath, "utf8");
  const inRegion = (tick) => regionTicks.some((r) => tick >= r.startTick && tick < r.endTick);
  const outsideA = noteLinesOf(chartTextA).filter(([tick]) => !inRegion(tick));
  const outsideC = noteLinesOf(chartTextC).filter(([tick]) => !inRegion(tick));
  if (JSON.stringify(outsideA) !== JSON.stringify(outsideC)) {
    let at = 0;
    while (at < outsideA.length && JSON.stringify(outsideA[at]) === JSON.stringify(outsideC[at])) at += 1;
    throw new Error(`job C changed note lines outside the picked regions at ${at}: ${JSON.stringify(outsideA[at])} vs ${JSON.stringify(outsideC[at])}`);
  }
  const outsideAllA = allLinesOf(chartTextA).filter(([tick]) => !inRegion(tick));
  const outsideAllC = allLinesOf(chartTextC).filter(([tick]) => !inRegion(tick));
  if (JSON.stringify(outsideAllA) !== JSON.stringify(outsideAllC)) {
    let at = 0;
    while (at < outsideAllA.length && JSON.stringify(outsideAllA[at]) === JSON.stringify(outsideAllC[at])) at += 1;
    throw new Error(`job C changed lines outside the picked regions at ${at}: ${JSON.stringify(outsideAllA[at])} vs ${JSON.stringify(outsideAllC[at])}`);
  }
  const insideA = (r) => noteLinesOf(chartTextA).filter(([tick]) => tick >= r.startTick && tick < r.endTick);
  const changedRegionsC = inpaintC.regions.filter((region, i) =>
    JSON.stringify(region.tries[region.chosen].noteLines) !== JSON.stringify(insideA(regionTicks[i])));
  if (!changedRegionsC.length) log("note", "no region's chosen try differs from job A's chart");
  log("job C regions", inpaintC.regions.map((region, i) => ({
    ticks: `[${regionTicks[i].startTick}, ${regionTicks[i].endTick})`,
    chosen: region.chosen,
    seams: region.tries.map((one) => Math.round(one.seam * 1000) / 1000),
    changed: JSON.stringify(region.tries[region.chosen].noteLines) !== JSON.stringify(insideA(regionTicks[i])),
  })));

  const decodeIssues = async (outDir) => {
    const reportPath = path.join(outDir, "chart", "full_song_report.json");
    return (await fileExists(reportPath)) ? (await readJson(reportPath)).decode_issues : null;
  };

  // ---- report --------------------------------------------------------------
  const holeRows = holes.map(([start, end], i) => {
    const from = Math.max(0, start);
    const to = Math.min(end, nBeats);
    return {
      spec: `${requests[i].unit}:${requests[i].from}-${requests[i].to}`,
      beats: `[${from}, ${to})`,
      at: `${clock(from)}-${clock(to)}`,
      notesA: noteCount(part, beatsA, from, to),
      notesB: noteCount(part, beatsB, from, to),
      beatsChanged: (() => {
        let n = 0;
        for (let b = from; b < to; b += 1) if (key(beatsB[b]) !== key(beatsA[b])) n += 1;
        return n;
      })(),
    };
  });
  log("holes", holeRows);
  log("changed", { holeBeats: [...inHole].filter(Boolean).length, beatsChanged: changed });
  log("lane shifts inside the holes", laneShifts.length ? laneShifts.slice(0, 8) : "none");
  log("decode issues", { a: await decodeIssues(outA), b: await decodeIssues(outB) });
  if (changed === 0) {
    log("note", "no beat inside the holes changed even though the seed differs");
  }
  if (args.out) {
    log("charts", { a: resultA.chartPath, b: resultB.chartPath, c: resultC.chartPath });
    await fs.writeFile(path.join(scratch, "summary.json"), `${JSON.stringify({
      ok: true,
      audio: args.audio,
      seed: args.seed,
      holes,
      holesReport: holeRows,
      beatsChanged: changed,
      laneShifts,
      regionsChangedByApp: changedRegionsC.length,
      charts: { a: resultA.chartPath, b: resultB.chartPath, c: resultC.chartPath },
    }, null, 2)}\n`, "utf8");
  } else {
    try {
      await fs.rm(scratch, { recursive: true, force: true });
    } catch {
      /* non-fatal */
    }
  }
  console.log("beat-diffusion inpaint passed");
}

main().catch((err) => {
  console.error(`[bd-inpaint] FAILED: ${err.stack || err.message || err}`);
  process.exit(1);
});
