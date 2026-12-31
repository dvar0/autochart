#!/usr/bin/env node
const fs = require("fs/promises");
const fsSync = require("fs");
const path = require("path");
const crypto = require("crypto");
const demucsWorkspaceSafety = require("../../electron/demucsWorkspace.cjs");
const { inspectVerifiedFile, readVerifiedFile, removeVerifiedPath, writeVerifiedAtomic } = require("../../electron/fileSafety.cjs");
const { createGenerationLifecycle, createResultPersistence } = require("../lib/generationStages.cjs");
const {
  chartBpms,
  chartKeyValue,
  chartResolution,
  parseChartSections,
  tickToSeconds,
} = require("../lib/chartTiming.mjs");
const { finishProcess } = require("../lib/finishProcess.cjs");
const { ENGINE_WINDOWS_VC_RUNTIME, WINDOWS_VC_RUNTIME_FAILURE, classifyEngineRuntimeError } = require("../../electron/runtimeDiagnostics.cjs");
const {
  DEFAULT_TRANSCRIBER_SETTINGS,
  MD_TIMING_DETECTOR,
  SOURCE_CHART_DETECTOR,
  descriptorKnobNames,
  effectiveTranscriberGeneration,
  integerValue,
  normalizeDifficulty,
  normalizeTranscriberSettings,
  plainObject,
  textValue,
} = require("../lib/transcriberSettings.mjs");

const ENGINE_ROOT = path.resolve(__dirname, "..");
// Single source of truth: read engineVersion from the manifest so the engine
// child and manifest.engineVersion can never drift. (was a hardcoded string)
const ENGINE_VERSION = (() => {
  try {
    return JSON.parse(fsSync.readFileSync(path.join(ENGINE_ROOT, "manifest.json"), "utf8")).engineVersion || "";
  } catch {
    return "";
  }
})();
const CURRENT_PLATFORM = process.platform;
const CURRENT_ARCH = process.arch;
const {
  isSupportedTarget,
  unsupportedTargetMessage: sharedUnsupportedTargetMessage,
} = require("../../config/supported-targets.cjs");
const DEFAULT_DEMUCS_ID = "demucs_default";
const DEMUCS_STEMS = ["other", "drums", "bass", "vocals"];
// v1 keeps its stems in <separation workspace>/stems. A generator with its own
// separation model (six-stem models: htdemucs_6s) names a sibling directory in
// generator.separation.cacheSubdir, so both stem sets live side by side.
const DEFAULT_STEM_CACHE_SUBDIR = "stems";
const STEM_CACHE_SUBDIR_RE = /^stems_[a-z0-9_]{1,48}$/;
// Detected timing uses 192 ticks per beat; imported charts retain their resolution.
const CHART_OUTPUT_RESOLUTION = 192;

function emit(event) {
  process.stdout.write(`${JSON.stringify({ time: Date.now(), ...event })}\n`);
}

function shortStableKey(job) {
  if (job.audioSha256) return String(job.audioSha256);
  return crypto.createHash("sha1").update(String(job.audioPath || "audio")).digest("hex");
}

function platformList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item || "").trim()).filter(Boolean);
}

function supportsCurrentPlatform(generator) {
  const platforms = platformList(generator?.platforms);
  return isSupportedTarget(CURRENT_PLATFORM, CURRENT_ARCH) &&
    (platforms.length === 0 || platforms.includes(CURRENT_PLATFORM));
}

function stemCacheSubdir(generator) {
  const subdir = String(generator?.separation?.cacheSubdir || "").trim();
  if (!subdir) return DEFAULT_STEM_CACHE_SUBDIR;
  if (!STEM_CACHE_SUBDIR_RE.test(subdir)) {
    throw new Error(`Generator ${generator?.id || "unknown"} has an invalid stem cache directory: ${subdir}`);
  }
  return subdir;
}

function safeKeyPart(value) {
  return String(value ?? "")
    .replace(/[^a-zA-Z0-9_.-]+/g, "_")
    .replace(/\./g, "p");
}

function safeDemucsSlug(value, maxLen = 96) {
  const cleaned = String(value ?? "")
    .replace(/[^a-zA-Z0-9_. -]+/g, "_")
    .trim()
    .split(/\s+/)
    .join("_")
    .slice(0, maxLen)
    .replace(/^[._-]+|[._-]+$/g, "");
  return cleaned || "song";
}

function demucsCacheSlug(job) {
  if (/^[a-f0-9]{64}$/i.test(String(job.audioSha256 || ""))) {
    return demucsWorkspaceSafety.stemFolderName(job.audioSha256, CURRENT_PLATFORM);
  }
  const maxLen = CURRENT_PLATFORM === "win32" ? 32 : 96;
  return safeDemucsSlug(`audio_${job.audioSha256 || shortStableKey(job)}`, maxLen);
}

function timingCacheKey(settings) {
  const detector = safeKeyPart(settings.timingDetector || settings.detector || DEFAULT_TRANSCRIBER_SETTINGS.timingDetector);
  const raw = settings.timingRaw ? "_rawdet" : "";
  return `${detector}${raw}_refiner_v1_bpm0`;
}

function transcriberTimingCacheKey(settings, sourceChartKey = "") {
  const scoped = sourceChartKey ? `${timingCacheKey(settings)}_src${safeKeyPart(sourceChartKey)}` : timingCacheKey(settings);
  if (!settings.smoothing?.enabled) return `${scoped}_rawgrid`;
  return [
    scoped,
    "smoothgrid3",
    `r${safeKeyPart(settings.smoothing.bpmRound)}`,
  ].join("_");
}
function unsupportedTargetMessage() {
  return sharedUnsupportedTargetMessage(CURRENT_PLATFORM, CURRENT_ARCH);
}

async function loadEngineManifest() {
  const manifestPath = path.join(ENGINE_ROOT, "manifest.json");
  return JSON.parse(await fs.readFile(manifestPath, "utf8"));
}

async function resolveGeneratorConfig(generatorId, job = null) {
  const passed = plainObject(job?.generator);
  if (passed && passed.id && (!generatorId || passed.id === generatorId)) {
    if (!supportsCurrentPlatform(passed)) {
      throw new Error(`${unsupportedTargetMessage()} Generator ${passed.id} is unavailable.`);
    }
    return passed;
  }
  const manifest = await loadEngineManifest();
  const generators = Array.isArray(manifest.generators) ? manifest.generators : [];
  const generator = generators.find((item) => item.id === generatorId);
  if (!generator) throw new Error(`Unsupported generatorId: ${generatorId}`);
  if (!supportsCurrentPlatform(generator)) {
    throw new Error(`${unsupportedTargetMessage()} Generator ${generatorId} is unavailable.`);
  }
  return generator;
}

// The shared beat finder components every model can use (engine/manifest.json
// sharedComponents): { mdBeat, beatThis }.
async function sharedBeatComponents() {
  const onnxLib = loadOnnxLibrary();
  return onnxLib.sharedComponentIds(await loadEngineManifest());
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonIfExists(filePath) {
  try {
    const read = await readVerifiedFile(filePath, { label: "Engine cache JSON", maxBytes: 64 * 1024 * 1024 });
    return JSON.parse(read.data.toString("utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

async function assertFileExists(filePath, label) {
  if (!(await exists(filePath))) {
    throw new Error(`${label} not found: ${filePath}`);
  }
}

async function demucsStemMap(cacheDir, stemDir, stemNames = DEMUCS_STEMS) {
  if (!stemDir) return {};
  const canonicalStemDir = await demucsWorkspaceSafety.ensureContainedDirectory(
    cacheDir,
    stemDir,
    { create: false }
  );
  const stems = {};
  for (const stem of stemNames) {
    for (const ext of ["flac", "wav"]) {
      const stemPath = path.join(canonicalStemDir, `${stem}.${ext}`);
      try {
        const read = await inspectVerifiedFile(stemPath, {
          label: `Demucs ${stem} stem`,
        });
        stems[stem] = {
          path: read.path,
          identity: read.identity,
          format: ext,
          mime: ext === "flac" ? "audio/flac" : "audio/wav",
        };
        break;
      } catch (err) {
        if (err?.code !== "ENOENT") {
          // Unsafe or replaced leaves are cache misses, never trusted inputs.
        }
      }
    }
  }
  return stems;
}

async function chartTimingStats(chartPath) {
  if (!(await exists(chartPath))) return null;
  const text = await fs.readFile(chartPath, "utf8");
  const sections = parseChartSections(text);
  const noteSectionName = sections.ExpertSingle
    ? "ExpertSingle"
    : Object.keys(sections).find((name) => /Single$/.test(name));
  const noteLines = noteSectionName ? sections[noteSectionName] || [] : [];
  const playableTicks = new Set();
  for (const line of noteLines) {
    const kv = chartKeyValue(line);
    if (!kv) continue;
    const parts = kv.value.split(/\s+/);
    if (parts[0] !== "N") continue;
    const fret = Number(parts[1]);
    if ((fret >= 0 && fret <= 4) || fret === 7) playableTicks.add(Number(kv.key));
  }
  const firstNoteTick = [...playableTicks]
    .filter(Number.isFinite)
    .sort((a, b) => a - b)[0];
  const resolution = chartResolution(sections.Song);
  const bpms = chartBpms(sections.SyncTrack);
  return {
    noteCount: playableTicks.size,
    firstNoteTick: firstNoteTick ?? null,
    firstNoteSeconds: firstNoteTick == null ? null : tickToSeconds(firstNoteTick, bpms, resolution),
    resolution,
    firstTempoBpm: bpms[0]?.bpm ?? null,
  };
}

function loadOnnxLibrary() {
  try {
    return require("../lib/onnx");
  } catch (error) {
    const runtimeFailure = classifyEngineRuntimeError(error);
    if (!runtimeFailure) throw error;
    const wrapped = new Error(WINDOWS_VC_RUNTIME_FAILURE);
    wrapped.code = ENGINE_WINDOWS_VC_RUNTIME;
    wrapped.cause = error;
    throw wrapped;
  }
}

function failedEngineResult(job, jobPath, error, failedStage = "audio") {
  const message = String(error && error.message || error);
  return {
    schemaVersion: 1,
    jobId: job.jobId,
    status: "failed",
    error: message,
    errorCode: error?.code === ENGINE_WINDOWS_VC_RUNTIME ? error.code : null,
    failedStage,
    generatorId: job.generatorId || null,
    generatorLabel: job.generatorLabel || null,
    engineVersion: job.engineVersion || ENGINE_VERSION,
    outputDir: path.resolve(job.outputDir),
    chartPath: null,
    reportPath: null,
    logPath: path.join(path.resolve(job.outputDir), "engine.log"),
    provenance: {
      kind: "autochart-engine-onnx",
      jobPath,
      generatorId: job.generatorId || null,
      generatorLabel: job.generatorLabel || null,
      engineVersion: job.engineVersion || ENGINE_VERSION,
      runtime: {
        platform: CURRENT_PLATFORM,
        backend: "onnxruntime-node",
        executionProvider: null,
        requestedDevice: String(job.requestedHardwareMode || job.hardwareMode || "auto"),
        notRunStages: ["audio", "demucs", "timing", "smoothing", "transcription", "chart"],
      },
      error: message,
    },
    createdAt: Date.now(),
  };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!["generate", "prepare-demucs", "align-lyrics"].includes(command)) {
    throw new Error("Usage: autochart-engine <generate|prepare-demucs|align-lyrics> --job <job.json>");
  }
  const jobIndex = args.indexOf("--job");
  if (jobIndex === -1 || !args[jobIndex + 1]) {
    throw new Error("Missing --job <job.json>");
  }
  const jobPath = path.resolve(args[jobIndex + 1]);
  const job = JSON.parse(await fs.readFile(jobPath, "utf8"));
  emit({ type: "stage", stage: "queued", status: "completed", jobId: job.jobId });

  const onnxLib = loadOnnxLibrary();
  if (typeof onnxLib.setRuntimeFallbackCallback === "function") {
    onnxLib.setRuntimeFallbackCallback(({ from, reason }) => {
      emit({ type: "runtime_fallback", from, to: "cpu", reason });
    });
  }

  const lifecycle = createGenerationLifecycle({ emit });
  let result;
  try {
    result = command === "prepare-demucs"
      ? await prepareDemucsOnnx(job, jobPath, { lifecycle })
      // matching an LRC's words to the singing (the vocals rail's Lyrics tab)
      : command === "align-lyrics"
        ? await alignLyricsOnnx(job, jobPath, { lifecycle })
        // the fill-in command carries chartText/regions; a beat-diffusion
        // inpaint carries tokensPath/holes and runs as a generate
        : job.inpaint && !job.inpaint.tokensPath
          ? await inpaintOnnx(job, jobPath, { lifecycle })
          : await generateOnnx(job, jobPath, { lifecycle });
  } catch (error) {
    const failedStage = lifecycle.stage;
    lifecycle.fail(error, failedStage);
    result = failedEngineResult(job, jobPath, error, failedStage);
  }

  const outputDir = path.resolve(job.outputDir);
  const resultPath = path.join(outputDir, "result.json");
  const persistence = createResultPersistence((value) =>
    writeVerifiedAtomic(
      resultPath,
      `${JSON.stringify(value, null, 2)}\n`,
      { rootDirectory: outputDir, label: "Generation result" }
    )
  );
  try {
    await lifecycle.finalize(result, (value) => persistence.persist(value), resultPath);
  } catch (error) {
    process.exitCode = 1;
    throw error;
  }
  return result;
}

async function onnxSeparate(job, jobPath, { command, generator = null }) {
  const onnxLib = loadOnnxLibrary();
  const separationGenerator = generator || await resolveGeneratorConfig(job.generatorId, job);
  const manifest = await onnxLib.loadModelsManifest(ENGINE_ROOT, job);
  if (!onnxLib.needsStems(manifest)) {
    if (command !== "generate") throw new Error(`${separationGenerator.label} reads the full mix and doesn't separate stems.`);
    emit({ type: "stage", stage: "demucs", status: "skipped", backend: "onnxruntime-node" });
    emit({ type: "log", stage: "demucs", stream: "stdout", message: "demucs: skipped, this model reads the full mix" });
    return { skipped: true, demucsRan: false, stems: {}, executionProvider: null, cacheHit: false, demucsModel: null };
  }
  const orch = onnxLib.demucsOrchestration(manifest);
  const requestedDevice = await onnxLib.resolveDevice(
    resolveOnnxDevice(job), onnxLib.graphPath(manifest, "transcriber-mel")
  );

  const outputDir = path.resolve(job.outputDir);
  const cacheDir = path.resolve(job.cacheDir);
  if (!job.demucsWorkspace) throw new Error("Electron did not provide a Demucs workspace.");
  const workspace = await demucsWorkspaceSafety.ensureContainedDirectory(
    cacheDir,
    path.resolve(String(job.demucsWorkspace))
  );
  const cacheSlug = demucsCacheSlug(job);
  const stemDir = await demucsWorkspaceSafety.ensureContainedDirectory(
    cacheDir,
    path.join(workspace, stemCacheSubdir(separationGenerator), cacheSlug)
  );
  const prepareResultPath = path.join(outputDir, "demucs_prepare.json");

  await fs.mkdir(outputDir, { recursive: true });
  await demucsWorkspaceSafety.ensureContainedDirectory(cacheDir, workspace, { create: false });
  await demucsWorkspaceSafety.ensureContainedDirectory(cacheDir, stemDir, { create: false });
  emit({ type: "log", stage: "demucs", stream: "stdout", message: `demucs: sessions requested on ${requestedDevice}` });

  // A separation is kept as its mel tables; the stems stay only when asked
  // for (job.keepStems, or job.needStems to listen to them).
  const tablesPath = path.join(stemDir, onnxLib.MEL_TABLES_FILE);
  const keepStems = Boolean(job.keepStems || job.needStems);
  if (onnxLib.usesMelStems(manifest)) {
    return melStemsSeparate(onnxLib, manifest, job, {
      cacheDir, workspace, stemDir, tablesPath, outputDir, prepareResultPath, requestedDevice, keepStems,
    });
  }
  let storedTables = null;
  if (!job.forceDemucs) {
    const cachedStems = await demucsStemMap(cacheDir, stemDir, orch.stems);
    const haveStems = orch.stems.every((name) => cachedStems[name]);
    let melTables = storedTables = await readMelTables(onnxLib, manifest, tablesPath);
    let stems = haveStems ? cachedStems : {};
    if (!melTables && haveStems) {
      // Separated before mel tables were kept.
      melTables = await writeMelTables(onnxLib, manifest, job, cacheDir, tablesPath, cachedStems);
      if (!keepStems) stems = await removeStems(cacheDir, cachedStems);
    }
    if (melTables && (haveStems || !job.needStems)) {
      const prepareOutput = {
        detail: "cached",
        demucsRan: false,
        featuresWritten: false,
        stems,
        melTablesPath: tablesPath,
        executionProvider: null,
        cacheHit: true,
        requestedDevice,
        cache: { workspace, stemDir, featurePath: null, featureMetaPath: null },
      };
      await writeVerifiedAtomic(
        prepareResultPath,
        `${JSON.stringify(prepareOutput, null, 2)}\n`,
        { rootDirectory: outputDir, label: "Demucs preparation metadata" }
      );
      emit({
        type: "stage",
        stage: "demucs",
        status: "completed",
        cache: "hit",
        backend: "onnxruntime-node",
        cacheHit: true,
        requestedDevice,
      });
      const songMapShown = await emitStoredSongMap(onnxLib, stemDir);
      return { ...prepareOutput, melTables, demucsModel: orch.model, songMapShown };
    }
  }

  emit({
    type: "stage",
    stage: "demucs",
    status: "running",
    backend: "onnxruntime-node",
    requestedDevice,
  });
  emit({
    type: "log",
    stage: "demucs",
    stream: "stdout",
    message: `ONNX Demucs: model=${orch.model} requestedDevice=${requestedDevice} segment=${orch.segmentLength} overlap=${orch.overlap} sources=${orch.sources.join(",")} stems=${orch.stems.join(",")}`,
  });

  const audioPath = path.resolve(job.audioPath);
  await assertFileExists(audioPath, "Audio for ONNX Demucs");

  emit({ type: "log", stage: "demucs", stream: "stdout", message: `decoding ${audioPath} -> ${orch.sampleRate}Hz stereo` });
  const decoded = await onnxLib.decodeStereoF32(audioPath, { sampleRate: orch.sampleRate });
  if (decoded.channels !== orch.audioChannels) {
    throw new Error(`ONNX Demucs requires ${orch.audioChannels}-channel audio; got ${decoded.channels}`);
  }
  const length = decoded.length;
  emit({ type: "log", stage: "demucs", stream: "stdout", message: `decoded ${length} samples (${(length / orch.sampleRate).toFixed(1)}s)` });
  const songMap = {
    rate: onnxLib.MAP_RATE,
    seconds: length / orch.sampleRate,
    mix: onnxLib.mixLevels([decoded.left, decoded.right], orch.sampleRate),
    stems: Object.fromEntries(orch.stems.map((name) => [name, []])),
  };
  emit({ type: "song_map", kind: "mix", rate: songMap.rate, seconds: songMap.seconds, levels: songMap.mix });

  const { stems, device: executionProvider } = await onnxLib.separateStems({
    manifest,
    device: requestedDevice,
    left: decoded.left,
    right: decoded.right,
    log: (m) => emit({ type: "log", stage: "demucs", stream: "stdout", message: m }),
    onDevice: (device) => emit({
      type: "stage",
      stage: "demucs",
      status: "running",
      backend: "onnxruntime-node",
      device,
      requestedDevice,
    }),
    onProgress: ({ index, total, offset, chunkLength }) => {
      emit({
        type: "log",
        stage: "demucs",
        stream: "stdout",
        message: `segment ${index}/${total} offset=${offset} chunk=${chunkLength}`,
      });
      emit({ type: "stage", stage: "demucs", status: "running", progress: total ? index / total : 0, audioSeconds: length / orch.sampleRate });
    },
    onStems: ({ from, levels }) => {
      for (const [name, values] of Object.entries(levels)) songMap.stems[name].push(...values);
      emit({ type: "song_map", kind: "stems", from, levels });
    },
  });

  // The stems go to disk only when they're kept. The mel tables read the
  // same WAV bytes from memory either way.
  const stemsMap = {};
  const stemWavs = {};
  const { channelOrder } = onnxLib.melTableSpec(manifest);
  for (const stem of stems) {
    const tableStem = !storedTables && channelOrder.includes(stem.name);
    if (!keepStems && !tableStem) continue;
    const wav = onnxLib.stereoWavBuffer(stem.left, stem.right, orch.sampleRate, { bits: 32 });
    if (tableStem) stemWavs[stem.name] = { wav };
    if (!keepStems) continue;
    const outPath = path.join(stemDir, `${stem.name}.wav`);
    await demucsWorkspaceSafety.ensureContainedDirectory(cacheDir, stemDir, { create: false });
    await demucsWorkspaceSafety.assertSafeLeaf(stemDir, outPath);
    await writeVerifiedAtomic(outPath, wav, { rootDirectory: cacheDir, label: "Demucs WAV" });
    const writtenStem = await readVerifiedFile(outPath, { label: `Demucs ${stem.name} stem` });
    stemsMap[stem.name] = { path: outPath, identity: writtenStem.identity, format: "wav", mime: "audio/wav" };
  }
  // Stored tables stay as they were (separating again only to play the stems),
  // so later charts match earlier ones.
  const melTables = storedTables || await writeMelTables(onnxLib, manifest, job, cacheDir, tablesPath, stemWavs);
  // Later runs of this song show the same map without separating again.
  await writeVerifiedAtomic(path.join(stemDir, onnxLib.MAP_FILE), JSON.stringify(songMap), {
    rootDirectory: cacheDir,
    label: "Song map",
  });

  const prepareOutput = {
    detail: "onnx-runtime",
    demucsRan: true,
    featuresWritten: false,
    stems: stemsMap,
    melTablesPath: tablesPath,
    executionProvider,
    requestedDevice,
    cache: {
      workspace,
      stemDir,
      featurePath: null,
      featureMetaPath: null,
    },
  };
  await writeVerifiedAtomic(
    prepareResultPath,
    `${JSON.stringify(prepareOutput, null, 2)}\n`,
    { rootDirectory: outputDir, label: "Demucs preparation metadata" }
  );

  emit({
    type: "stage",
    stage: "demucs",
    status: "completed",
    backend: "onnxruntime-node",
    device: executionProvider,
    requestedDevice,
  });
  return { ...prepareOutput, melTables, demucsModel: orch.model, songMapShown: true };
}

// Separation by a mel stem model (melStems.mjs): it writes the stem mel
// tables directly and makes no stem audio. Stems to listen to (job.needStems,
// or kept) are rendered from the tables as masks on the mix, so playing them
// never separates again.
async function melStemsSeparate(onnxLib, manifest, job, ctx) {
  const { cacheDir, workspace, stemDir, tablesPath, outputDir, prepareResultPath, requestedDevice, keepStems } = ctx;
  const recipe = onnxLib.melStemsRecipe(manifest);
  const { channelOrder, listenOnly } = onnxLib.melTableSpec(manifest);
  const stemNames = [...channelOrder.filter((channel) => channel !== "full"), ...listenOnly];
  const log = (message) => emit({ type: "log", stage: "demucs", stream: "stdout", message });
  const finish = async (fields) => {
    const prepareOutput = {
      featuresWritten: false,
      melTablesPath: tablesPath,
      requestedDevice,
      cache: { workspace, stemDir, featurePath: null, featureMetaPath: null },
      ...fields,
    };
    await writeVerifiedAtomic(
      prepareResultPath,
      `${JSON.stringify(prepareOutput, null, 2)}\n`,
      { rootDirectory: outputDir, label: "Stem separation metadata" }
    );
    return prepareOutput;
  };

  let melTables = job.forceDemucs ? null : await readMelTables(onnxLib, manifest, tablesPath);
  let stems = melTables ? await demucsStemMap(cacheDir, stemDir, stemNames) : {};
  const haveStems = stemNames.every((name) => stems[name]);
  if (melTables && (haveStems || !keepStems)) {
    const prepareOutput = await finish({
      detail: "cached", demucsRan: false, stems: keepStems ? stems : {}, executionProvider: null, cacheHit: true,
    });
    emit({ type: "stage", stage: "demucs", status: "completed", cache: "hit", backend: "onnxruntime-node", cacheHit: true, requestedDevice });
    const songMapShown = await emitStoredSongMap(onnxLib, stemDir);
    return { ...prepareOutput, melTables, demucsModel: recipe.model, songMapShown };
  }

  const audioPath = path.resolve(job.audioPath);
  await assertFileExists(audioPath, "Audio for stem separation");
  log(`decoding ${audioPath} -> ${recipe.sampleRate}Hz stereo`);
  const decoded = await onnxLib.decodeStereoF32(audioPath, { sampleRate: recipe.sampleRate });
  const seconds = decoded.length / recipe.sampleRate;
  let executionProvider = null;
  let fullMel = null;
  const ran = !melTables;
  if (ran) {
    emit({ type: "stage", stage: "demucs", status: "running", backend: "onnxruntime-node", requestedDevice });
    log(`ONNX mel stem model: model=${recipe.model} requestedDevice=${requestedDevice} window=${recipe.window} overlap=${recipe.overlap} stems=${recipe.stems.join(",")}`);
    const songMap = {
      rate: onnxLib.MAP_RATE,
      seconds,
      mix: onnxLib.mixLevels([decoded.left, decoded.right], recipe.sampleRate),
      stems: Object.fromEntries(recipe.stems.map((name) => [name, []])),
    };
    emit({ type: "song_map", kind: "mix", rate: songMap.rate, seconds: songMap.seconds, levels: songMap.mix });
    const out = await onnxLib.separateWithMelStems({
      manifest,
      device: requestedDevice,
      left: decoded.left,
      right: decoded.right,
      log,
      onDevice: (device) => emit({ type: "stage", stage: "demucs", status: "running", backend: "onnxruntime-node", device, requestedDevice }),
      onProgress: ({ index, total }) => {
        log(`window ${index}/${total}`);
        emit({ type: "stage", stage: "demucs", status: "running", progress: total ? index / total : 0, audioSeconds: seconds });
      },
      onStems: ({ from, levels }) => {
        for (const [name, values] of Object.entries(levels)) songMap.stems[name].push(...values);
        emit({ type: "song_map", kind: "stems", from, levels });
      },
    });
    executionProvider = out.device;
    fullMel = out.fullMel;
    melTables = out.melTables;
    const bytes = await onnxLib.encodeMelTables(melTables);
    await demucsWorkspaceSafety.assertSafeLeaf(path.dirname(tablesPath), tablesPath);
    await writeVerifiedAtomic(tablesPath, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
      rootDirectory: cacheDir,
      label: "Stem mel tables",
    });
    log(`mel tables: stored ${(bytes.byteLength / 1e6).toFixed(1)} MB (${melTables.channels.join(", ")})`);
    await writeVerifiedAtomic(path.join(stemDir, onnxLib.MAP_FILE), JSON.stringify(songMap), {
      rootDirectory: cacheDir,
      label: "Song map",
    });
  }

  const stemsMap = {};
  if (keepStems) {
    if (!fullMel) {
      const melSession = await onnxLib.loadMelSession(manifest, "cpu");
      fullMel = await onnxLib.runMelGraph(melSession, onnxLib.averageMono(decoded.left, decoded.right));
    }
    for (const name of stemNames) {
      const table = melTables.mels[name];
      const frames = Math.min(table.nFrames, fullMel.nFrames);
      const stem = onnxLib.renderStem({
        left: decoded.left, right: decoded.right, mixDb: fullMel.mel, stemDb: table.mel,
        nMels: table.nMels, nFrames: frames, sampleRate: recipe.sampleRate, hop: recipe.hop,
      });
      const wav = onnxLib.stereoWavBuffer(stem.left, stem.right, recipe.sampleRate, { bits: 32 });
      const outPath = path.join(stemDir, `${name}.wav`);
      await demucsWorkspaceSafety.ensureContainedDirectory(cacheDir, stemDir, { create: false });
      await demucsWorkspaceSafety.assertSafeLeaf(stemDir, outPath);
      await writeVerifiedAtomic(outPath, wav, { rootDirectory: cacheDir, label: "Stem WAV" });
      const written = await readVerifiedFile(outPath, { label: `${name} stem` });
      stemsMap[name] = { path: outPath, identity: written.identity, format: "wav", mime: "audio/wav" };
    }
    log(`stems rendered from the mel tables: ${stemNames.join(", ")}`);
  }

  const prepareOutput = await finish({
    detail: ran ? "onnx-runtime" : "rendered", demucsRan: ran, stems: stemsMap, executionProvider, cacheHit: !ran,
  });
  emit({ type: "stage", stage: "demucs", status: "completed", backend: "onnxruntime-node", device: executionProvider, requestedDevice, ...(ran ? {} : { cache: "hit", cacheHit: true }) });
  const songMapShown = ran ? true : await emitStoredSongMap(onnxLib, stemDir);
  return { ...prepareOutput, melTables, demucsModel: recipe.model, songMapShown };
}

// A separation's stored map, for a run that reuses it. False when it has none
// (separated before maps were kept).
async function emitStoredSongMap(onnxLib, stemDir) {
  let stored;
  try {
    stored = JSON.parse(await fs.readFile(path.join(stemDir, onnxLib.MAP_FILE), "utf8"));
  } catch {
    return false;
  }
  emit({ type: "song_map", kind: "mix", rate: stored.rate, seconds: stored.seconds, levels: stored.mix });
  emit({ type: "song_map", kind: "stems", from: 0, levels: stored.stems });
  return true;
}

async function prepareDemucsOnnx(job, jobPath, { lifecycle = createGenerationLifecycle({ emit }) } = {}) {
  const generator = await resolveGeneratorConfig(job.generatorId, job);
  const outputDir = path.resolve(job.outputDir);
  if (!job.demucsWorkspace) throw new Error("Electron did not provide a Demucs workspace.");
  const workspace = await demucsWorkspaceSafety.ensureContainedDirectory(
    path.resolve(job.cacheDir),
    path.resolve(job.demucsWorkspace),
    { create: false }
  );
  const logPath = path.join(outputDir, "engine.log");
  const prepared = await lifecycle.runStage("demucs", () =>
    onnxSeparate(job, jobPath, { command: "prepare-demucs", generator })
  );
  const device = prepared.executionProvider ?? null;

  const sourceSeparation = {
    id: job.demucsSeparation?.id || DEFAULT_DEMUCS_ID,
    name: job.demucsSeparation?.name || "Default separation",
    profile: job.demucsSeparation?.profile || `Standard Demucs (ONNX ${prepared.demucsModel || "htdemucs"})`,
    sourceTransform: job.sourceTransform || job.demucsSeparation?.sourceTransform || null,
    sourceVariantKey: job.sourceTransform?.key || job.demucsSeparation?.sourceVariantKey || "lead-in:0",
  };

  const result = {
    schemaVersion: 1,
    jobId: job.jobId,
    status: "completed",
    generatorId: job.generatorId,
    generatorLabel: generator.label,
    engineVersion: job.engineVersion || ENGINE_VERSION,
    outputDir,
    logPath,
    audioSha256: job.audioSha256 || null,
    originalAudioSha256: job.originalAudioSha256 || job.audioSha256 || null,
    sourceTransform: job.sourceTransform || null,
    id: sourceSeparation.id,
    name: sourceSeparation.name,
    profile: sourceSeparation.profile,
    sourceSeparation,
    provenance: {
      kind: "autochart-demucs-onnx",
      jobPath,
      generatorId: job.generatorId,
      generatorLabel: generator.label,
      engineVersion: job.engineVersion || ENGINE_VERSION,
      runtime: {
        platform: CURRENT_PLATFORM,
        backend: "onnxruntime-node",
        executionProvider: device,
        requestedDevice: String(prepared.requestedDevice || job.requestedHardwareMode || job.hardwareMode || job.demucsDevice || "auto"),
        devices: { demucs: device },
      },
      demucs: {
        model: prepared.demucsModel || "htdemucs",
        backend: "onnx",
        segment_samples: 343980,
        overlap: 0.25,
        format: "wav",
      },
      sourceSeparation,
      sourceTransform: job.sourceTransform || null,
    },
    stems: prepared.stems || {},
    cache: {
      cacheDir: path.resolve(job.cacheDir),
      workspace,
      ...(prepared.cache || {}),
    },
    metrics: {
      demucsRan: Boolean(prepared.demucsRan),
      featuresWritten: Boolean(prepared.featuresWritten),
      detail: prepared.detail || null,
    },
    createdAt: Date.now(),
  };
  return result;
}

// The source chart lives at <jobDir>/source_chart/notes.chart, written by
// Electron when a run asks for imported chart sync.
async function resolveSourceChartPath(job, jobPath) {
  const provided = String(job.sourceChart?.path || job.sourceChartPath || "").trim();
  if (!provided) {
    throw new Error("Imported chart sync was selected, but no source notes.chart was provided.");
  }
  const jobDir = path.dirname(path.resolve(jobPath));
  const sourceDir = await demucsWorkspaceSafety.ensureContainedDirectory(
    jobDir,
    path.dirname(path.resolve(provided)),
    { create: false }
  );
  return demucsWorkspaceSafety.assertSafeLeaf(
    sourceDir,
    path.join(sourceDir, path.basename(provided)),
    { allowMissing: false }
  );
}

async function loadSourceChart(job, jobPath) {
  const chartPath = await resolveSourceChartPath(job, jobPath);
  const chartFile = await readVerifiedFile(chartPath, {
    label: "Imported source chart",
    maxBytes: 64 * 1024 * 1024,
  });
  const expectedSha256 = String(job.sourceChart?.sha256 || "").trim().toLowerCase();
  if (expectedSha256 && chartFile.sha256 !== expectedSha256) {
    throw new Error("The imported notes.chart changed after this generation was queued.");
  }
  return { chartPath, chartFile };
}

// Timing straight from the imported chart: no beat model runs, and both the beat
// grid and the emitted tempo map come from the human-authored [SyncTrack].
async function beatsFromSourceChart(job, jobPath, { onnxLib, cacheDir, timingDir, beatsJsonPath, timingMode, sourceChart }) {
  const audioPath = path.resolve(job.audioPath);
  await assertFileExists(audioPath, "Audio for imported chart sync");
  const { chartPath, chartFile } = sourceChart;
  emit({
    type: "stage",
    stage: "timing",
    status: "running",
    backend: "source-chart",
    detector: SOURCE_CHART_DETECTOR,
  });
  emit({ type: "log", stage: "timing", stream: "stdout", message: `timing: reading [SyncTrack] from ${chartPath}` });
  const audioDuration = await onnxLib.decodeDurationSeconds(audioPath);
  const beats = onnxLib.sourceChartBeats(chartFile.data.toString("utf8"), audioDuration);
  emit({
    type: "log",
    stage: "timing",
    stream: "stdout",
    message: `beat: imported chart sync grid (${beats.beatTimes.length} beats, ${beats.downbeatTimes.length} downbeats, tempo≈${beats.tempoBpm.toFixed(2)} bpm over ${audioDuration.toFixed(1)}s)`,
  });

  const payload = {
    schemaVersion: 1,
    detector: SOURCE_CHART_DETECTOR,
    resolution: beats.resolution,
    offset: beats.offset,
    beatTimes: Array.from(beats.beatTimes),
    downbeatTimes: Array.from(beats.downbeatTimes),
    rawBeatTimes: Array.from(beats.rawBeatTimes),
    smoothedBeatTimes: [],
    syncLines: beats.syncLines,
    nLeadIn: 0,
    tempoBpm: beats.tempoBpm,
    timingMode,
    timingSmoothing: { enabled: false },
    audioPath,
    audioDuration,
    audioSha256: job.audioSha256 || null,
    sourceChart: {
      path: chartPath,
      sha256: chartFile.sha256,
      versionId: textValue(job.sourceChart?.versionId, ""),
      name: textValue(job.sourceChart?.name, ""),
    },
    createdAt: Date.now(),
  };
  await writeVerifiedAtomic(
    beatsJsonPath,
    `${JSON.stringify(payload, null, 2)}\n`,
    { rootDirectory: cacheDir, label: "Demucs timing cache" }
  );

  emit({
    type: "stage",
    stage: "timing",
    status: "completed",
    backend: "source-chart",
    detector: SOURCE_CHART_DETECTOR,
    beats: beats.beatTimes.length,
    downbeats: beats.downbeatTimes.length,
    nLeadIn: 0,
    tempoBpm: beats.tempoBpm,
    timingMode,
    smoothing: false,
    path: beatsJsonPath,
  });

  return { beats, beatsJsonPath, timingDir, executionProvider: null, requestedDevice: null };
}

function usableTimingCache(cached, usesSourceChartTiming) {
  const syncLines = Array.isArray(cached?.syncLines) && cached.syncLines.length ? cached.syncLines : null;
  return Boolean(
    cached && Array.isArray(cached.beatTimes) && cached.beatTimes.length && Array.isArray(cached.downbeatTimes) &&
    (!usesSourceChartTiming || syncLines)
  );
}

// Beat maps belong to the analysis audio, not to one separation: every
// separation and every generator of the same audio reads one map per timing
// setting, so their takes can share a final chart. Electron passes
// job.timingWorkspace (<cache>/features/fretformer_timing_v1/<audio sha>); a job
// without it keeps the older per-separation <workspace>/timing layout.
async function resolveTimingRoot(job, cacheDir, workspace) {
  if (!job.timingWorkspace) return path.join(workspace, "timing");
  return demucsWorkspaceSafety.ensureContainedDirectory(cacheDir, path.resolve(String(job.timingWorkspace)));
}

// Maps detected before they were shared live under each separation. Adopt the
// active separation's first, then the default separation's, then any other
// separation of the same audio, so new takes keep the timing of older ones.
async function adoptLegacyTiming(cacheDir, workspace, timingKey, beatsJsonPath, usesSourceChartTiming) {
  const separationsRoot = path.dirname(workspace);
  const workspaces = [workspace, path.join(separationsRoot, DEFAULT_DEMUCS_ID)];
  try {
    const entries = await fs.readdir(separationsRoot, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) workspaces.push(path.join(separationsRoot, entry.name));
    }
  } catch {
    // No sibling separations to look at.
  }
  const seen = new Set();
  for (const candidateWorkspace of workspaces) {
    const legacyDir = path.join(path.resolve(candidateWorkspace), "timing", timingKey);
    if (seen.has(legacyDir)) continue;
    seen.add(legacyDir);
    try {
      const canonicalDir = await demucsWorkspaceSafety.ensureContainedDirectory(cacheDir, legacyDir, { create: false });
      const read = await readVerifiedFile(path.join(canonicalDir, "beats.json"), {
        label: "Separation timing cache",
        maxBytes: 64 * 1024 * 1024,
      });
      const cached = JSON.parse(read.data.toString("utf8"));
      if (!usableTimingCache(cached, usesSourceChartTiming)) continue;
      await writeVerifiedAtomic(beatsJsonPath, read.data, { rootDirectory: cacheDir, label: "Shared timing cache" });
      return { cached, from: path.join(canonicalDir, "beats.json") };
    } catch {
      // Missing, unsafe, or unreadable legacy entries are cache misses.
    }
  }
  return null;
}

async function onnxDetectBeats(job, jobPath, opts = {}) {
  const onnxLib = loadOnnxLibrary();
  const generator = opts.generator || await resolveGeneratorConfig(job.generatorId, job);
  const settings = opts.settings || normalizeTranscriberSettings(job, generator);
  // Imported chart sync runs no beat model, so it needs no device.
  const usesSourceChartTiming = settings.detector === SOURCE_CHART_DETECTOR;
  const manifest = usesSourceChartTiming ? null : await onnxLib.loadModelsManifest(ENGINE_ROOT, job);
  const orch = usesSourceChartTiming ? null : onnxLib.beatOrchestration(manifest);
  const requestedDevice = usesSourceChartTiming
    ? null
    : await onnxLib.resolveDevice(resolveOnnxDevice(job), onnxLib.graphPath(manifest, "transcriber-mel"));
  const smoothingEnabled = Boolean(settings.smoothing?.enabled);
  const timingMode = usesSourceChartTiming ? "source-chart" : smoothingEnabled ? "smoothed" : "raw";
  // Masked-diffusion Beat This when asked for, else the fine-tuned Beat This.
  // Either can be missing: the newer models need only the masked-diffusion
  // one (Beat This downloads when it's picked), and a model that doesn't name
  // the masked-diffusion one borrows its component when it's installed. A
  // run whose beat finder isn't there uses the other one. The cache is keyed
  // by the detector that actually runs, so every model shares its beats.
  const wantsMd = settings.timingDetector === MD_TIMING_DETECTOR;
  let beatManifest = manifest;
  if (wantsMd && !usesSourceChartTiming && onnxLib.beatDetectorFor(manifest, "md") !== "md") {
    const shared = await sharedBeatComponents();
    beatManifest = await onnxLib.borrowComponent(ENGINE_ROOT, job, manifest, shared.mdBeat) || manifest;
    if (beatManifest !== manifest) {
      emit({ type: "log", stage: "timing", stream: "stdout", message: `timing: masked-diffusion beat graphs from ${shared.mdBeat}` });
    }
  }
  const beatDetector = usesSourceChartTiming ? null : onnxLib.beatDetectorFor(beatManifest, wantsMd ? "md" : "beat_this");
  const timingSettings = !usesSourceChartTiming && wantsMd !== (beatDetector === "md")
    ? { ...settings, timingDetector: beatDetector === "md" ? MD_TIMING_DETECTOR : DEFAULT_TRANSCRIBER_SETTINGS.timingDetector }
    : settings;
  if (!usesSourceChartTiming && wantsMd && beatDetector !== "md") {
    emit({ type: "log", stage: "timing", stream: "stdout", message: "timing: the masked-diffusion beat finder isn't installed; using Beat This" });
  }
  if (!usesSourceChartTiming && !wantsMd && beatDetector === "md") {
    emit({ type: "log", stage: "timing", stream: "stdout", message: "timing: Beat This isn't installed for this model; using the masked-diffusion beat finder" });
  }
  const detectorLabel = beatDetector === "md" ? "md_beat_this_v1" : "beat_this_ft_v4";

  if (!job.demucsWorkspace) throw new Error("Electron did not provide a Demucs workspace.");
  const cacheDir = path.resolve(job.cacheDir);
  const workspace = await demucsWorkspaceSafety.ensureContainedDirectory(
    cacheDir,
    path.resolve(job.demucsWorkspace),
    { create: false }
  );
  // Two source charts over the same audio must not share a timing cache entry.
  const sourceChart = usesSourceChartTiming ? await loadSourceChart(job, jobPath) : null;
  const sourceChartKey = sourceChart ? `v2_${sourceChart.chartFile.sha256}` : "";
  const timingKey = transcriberTimingCacheKey(timingSettings, sourceChartKey);
  const timingRoot = await resolveTimingRoot(job, cacheDir, workspace);
  const timingDir = await demucsWorkspaceSafety.ensureContainedDirectory(
    cacheDir,
    path.join(timingRoot, timingKey)
  );
  const beatsJsonPath = path.join(timingDir, "beats.json");

  await demucsWorkspaceSafety.ensureContainedDirectory(cacheDir, timingDir, { create: false });
  if (!usesSourceChartTiming) {
    emit({ type: "log", stage: "timing", stream: "stdout", message: `timing: sessions requested on ${requestedDevice}` });
  }
  if (!job.forceBeats && !job.forceDemucs) {
    await demucsWorkspaceSafety.ensureContainedDirectory(cacheDir, timingDir, { create: false });
    let cached = await readJsonIfExists(beatsJsonPath);
    let adoptedFrom = "";
    if (!usableTimingCache(cached, usesSourceChartTiming) && job.timingWorkspace) {
      const adopted = await adoptLegacyTiming(cacheDir, workspace, timingKey, beatsJsonPath, usesSourceChartTiming);
      if (adopted) {
        cached = adopted.cached;
        adoptedFrom = adopted.from;
      }
    }
    const cachedSyncLines = Array.isArray(cached?.syncLines) && cached.syncLines.length ? cached.syncLines : null;
    if (usableTimingCache(cached, usesSourceChartTiming)) {
      const beats = {
        beatTimes: cached.beatTimes,
        downbeatTimes: cached.downbeatTimes,
        rawBeatTimes: Array.isArray(cached.rawBeatTimes) ? cached.rawBeatTimes : cached.beatTimes,
        smoothedBeatTimes: Array.isArray(cached.smoothedBeatTimes) ? cached.smoothedBeatTimes : (smoothingEnabled ? cached.beatTimes : []),
        nLeadIn: cached.nLeadIn,
        tempoBpm: cached.tempoBpm,
        timingMode: cached.timingMode || timingMode,
        detector: cached.detector || (usesSourceChartTiming ? SOURCE_CHART_DETECTOR : "beat_this_ft_v4_onnx"),
        syncLines: cachedSyncLines,
        resolution: cached.resolution,
        offset: cached.offset,
      };
      emit({
        type: "stage",
        stage: "timing",
        status: "completed",
        cache: "hit",
        backend: usesSourceChartTiming ? "source-chart" : "onnxruntime-node",
        cacheHit: true,
        requestedDevice,
        beats: beats.beatTimes.length,
        downbeats: beats.downbeatTimes.length,
        nLeadIn: beats.nLeadIn,
        tempoBpm: beats.tempoBpm,
        timingMode: beats.timingMode,
        smoothing: smoothingEnabled,
        path: beatsJsonPath,
      });
      if (smoothingEnabled) {
        emit({ type: "stage", stage: "smoothing", status: "completed", cache: "hit", backend: "onnxruntime-node" });
      }
      if (adoptedFrom) {
        emit({ type: "log", stage: "timing", stream: "stdout", message: `timing: adopted separation beat map ${adoptedFrom}` });
      }
      emit({ type: "log", stage: "timing", stream: "stdout", message: `reusing cached beats in ${beatsJsonPath}` });
      return { beats, beatsJsonPath, timingDir, executionProvider: null, cacheHit: true, requestedDevice };
    }
  }

  if (usesSourceChartTiming) {
    return beatsFromSourceChart(job, jobPath, { onnxLib, cacheDir, timingDir, beatsJsonPath, timingMode, sourceChart });
  }

  emit({
    type: "stage",
    stage: "timing",
    status: "running",
    backend: "onnxruntime-node",
    detector: detectorLabel,
    requestedDevice,
    smoothing: smoothingEnabled,
  });
  const audioPath = path.resolve(job.audioPath);
  await assertFileExists(audioPath, "Audio for ONNX beat detection");
  emit({ type: "log", stage: "timing", stream: "stdout", message: `decoding ${audioPath} -> ${orch.sampleRate}Hz mono (requestedDevice=${requestedDevice})` });
  const mono = await onnxLib.decodeMono(audioPath, { sampleRate: orch.sampleRate });
  emit({ type: "log", stage: "timing", stream: "stdout", message: `decoded ${mono.length} samples (${(mono.length / orch.sampleRate).toFixed(1)}s)` });

  const { beats, device: executionProvider } = await onnxLib.detectTiming({
    manifest: beatDetector === "md" ? beatManifest : manifest,
    device: requestedDevice,
    mono,
    smooth: smoothingEnabled,
    detector: beatDetector,
    log: (m) => emit({ type: "log", stage: "timing", stream: "stdout", message: m }),
    onDevice: (device) => emit({
      type: "stage",
      stage: "timing",
      status: "running",
      backend: "onnxruntime-node",
      detector: detectorLabel,
      device,
      requestedDevice,
      smoothing: smoothingEnabled,
    }),
    onSmoothingStart: () => opts.lifecycle?.enter("smoothing"),
    onSmoothingError: (error) => opts.lifecycle?.fail(error, "smoothing"),
    onChunk: (chunk) => {
      const { event, progress } = onnxLib.beatsMapEvent(chunk);
      emit(event);
      emit({ type: "stage", stage: "timing", status: "running", progress, audioSeconds: mono.length / orch.sampleRate });
    },
  });

  const payload = {
    schemaVersion: 1,
    detector: beats.detector,
    sampleRate: orch.sampleRate,
    fps: orch.fps,
    chunkSize: orch.chunkSize,
    borderSize: orch.borderSize,
    overlapMode: orch.overlapMode,
    beatTimes: Array.from(beats.beatTimes),
    downbeatTimes: Array.from(beats.downbeatTimes),
    rawBeatTimes: Array.from(beats.rawBeatTimes),
    smoothedBeatTimes: Array.from(beats.smoothedBeatTimes),
    nLeadIn: beats.nLeadIn,
    tempoBpm: beats.tempoBpm,
    timingMode,
    timingSmoothing: settings.smoothing,
    audioPath,
    audioSha256: job.audioSha256 || null,
    createdAt: Date.now(),
  };
  await writeVerifiedAtomic(
    beatsJsonPath,
    `${JSON.stringify(payload, null, 2)}\n`,
    { rootDirectory: cacheDir, label: "Demucs timing cache" }
  );

  emit({
    type: "stage",
    stage: "timing",
    status: "completed",
    backend: "onnxruntime-node",
    device: executionProvider,
    requestedDevice,
    beats: beats.beatTimes.length,
    downbeats: beats.downbeatTimes.length,
    nLeadIn: beats.nLeadIn,
    tempoBpm: beats.tempoBpm,
    timingMode,
    smoothing: smoothingEnabled,
    path: beatsJsonPath,
  });
  if (smoothingEnabled) {
    emit({ type: "stage", stage: "smoothing", status: "completed", backend: "onnxruntime-node", device: executionProvider });
  }

  return { beats, beatsJsonPath, timingDir, executionProvider, requestedDevice };
}

// The mix as the transcriber reads it: mono 22.05 kHz.
async function decodeFullMono(onnxLib, audioPath) {
  const fullStereo = await onnxLib.decodeStereoF32(audioPath, { sampleRate: onnxLib.TRANSCRIBER_RATE });
  return onnxLib.averageMono(fullStereo.left, fullStereo.right);
}

// One stem as the transcriber reads it, mono 22.05 kHz. stem is its WAV bytes
// ({ wav }) or a stored stem ({ path, identity }).
async function decodeStemMono(onnxLib, name, stem) {
  let wav = stem && stem.wav;
  if (!wav) {
    if (!stem || !stem.path) throw new Error(`mel tables: missing ${name} stem`);
    wav = (await readVerifiedFile(stem.path, {
      expectedIdentity: stem.identity,
      label: `Demucs ${name} stem`,
      maxBytes: 2 * 1024 * 1024 * 1024,
    })).data;
  }
  const s = await onnxLib.decodeStereoF32Buffer(wav, { sampleRate: onnxLib.TRANSCRIBER_RATE });
  return onnxLib.averageMono(s.left, s.right);
}

// Makes a separation's mel tables from its stems and stores them in its stem
// folder. The mix and the stems go through FFmpeg side by side.
async function writeMelTables(onnxLib, manifest, job, cacheDir, tablesPath, stems) {
  const log = (message) => emit({ type: "log", stage: "demucs", stream: "stdout", message });
  const { channelOrder } = onnxLib.melTableSpec(manifest);
  const names = channelOrder.filter((channel) => channel !== "full");
  const [fullMono, ...monos] = await Promise.all([
    decodeFullMono(onnxLib, path.resolve(job.audioPath)),
    ...names.map((name) => decodeStemMono(onnxLib, name, stems && stems[name])),
  ]);
  const stemMonos = Object.fromEntries(names.map((name, i) => [name, monos[i]]));
  const tables = await onnxLib.makeMelTables({ manifest, fullMono, stemMonos, log });
  const bytes = await onnxLib.encodeMelTables(tables);
  await demucsWorkspaceSafety.assertSafeLeaf(path.dirname(tablesPath), tablesPath);
  await writeVerifiedAtomic(tablesPath, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
    rootDirectory: cacheDir,
    label: "Stem mel tables",
  });
  log(`mel tables: stored ${(bytes.byteLength / 1e6).toFixed(1)} MB (${tables.channels.join(", ")})`);
  return tables;
}

// The stored mel tables, or null when there are none this model can read.
async function readMelTables(onnxLib, manifest, tablesPath) {
  try {
    const read = await readVerifiedFile(tablesPath, { label: "Stem mel tables", maxBytes: 512 * 1024 * 1024 });
    const tables = await onnxLib.decodeMelTables(read.data);
    return onnxLib.tablesMatch(tables, onnxLib.melTableSpec(manifest)) ? tables : null;
  } catch {
    return null;
  }
}

// Deletes the stem files once their mel tables are stored; returns what's left.
async function removeStems(cacheDir, stems) {
  const rootIdentity = await fs.lstat(cacheDir);
  for (const stem of Object.values(stems)) {
    const parentDirectory = path.dirname(stem.path);
    await removeVerifiedPath(stem.path, {
      rootDirectory: cacheDir,
      rootIdentity,
      parentDirectory,
      parentIdentity: await fs.lstat(parentDirectory),
      identity: stem.identity,
      label: "Demucs stem",
    });
  }
  return {};
}

// A drums, bass or vocals run on a song with no sections yet (job.songSections,
// set by the app) writes the song's sections with an installed guitar model's
// section model, on this run's mel tables and beats. Kept in sections.json
// beside the beats, by section model, so later runs on the same audio and
// timing read them. Any problem skips the pass: the part's take still saves.
// Returns { list: [{ timeSec, name }], from, timingKey } (times without the
// lead-in) or null.
async function songSectionsPass({ job, onnxLib, demucsStage, beatStage, fullMono, audioDuration, device, settings }) {
  const log = (message) => emit({ type: "log", stage: "transcription", stream: "stdout", message });
  try {
    const melTables = demucsStage.melTables || null;
    const generators = (await loadEngineManifest()).generators || [];
    const candidates = generators.filter((generator) =>
      generator?.id !== job.generatorId && !generator?.capabilities?.instrument && generator?.models?.onnxFolder);
    const folders = candidates.map((generator) => generator.models.onnxFolder);
    const manifest = melTables && await onnxLib.findModelManifest(ENGINE_ROOT, job, folders, (candidate) => {
      const roles = onnxLib.songSectionRoles(candidate);
      if (!roles) return false;
      roles.forEach((role) => onnxLib.graphPath(candidate, role));
      return onnxLib.tablesMatch(melTables, onnxLib.melTableSpec(candidate));
    });
    if (!manifest) {
      log("sections: no installed guitar model with a section model reads this run's stems; no sections");
      return null;
    }
    const from = candidates[folders.indexOf(path.basename(manifest.folder))]?.id || path.basename(manifest.folder);
    const cacheDir = path.resolve(job.cacheDir);
    const cachePath = path.join(beatStage.timingDir, "sections.json");
    const timingKey = path.basename(beatStage.timingDir);
    const leadInSec = (Number(job.sourceTransform?.leadInSilenceMs) || 0) / 1000;
    const stored = (cached) => ({
      list: cached.filter((section) => section.timeSec - leadInSec >= 0)
        .map((section) => ({ timeSec: Math.round((section.timeSec - leadInSec) * 1000) / 1000, name: section.name })),
      from,
      timingKey,
    });
    const cache = (await readJsonIfExists(cachePath).catch(() => null)) || {};
    if (Array.isArray(cache[from])) {
      log(`sections: ${cache[from].length} sections from the cache (${from})`);
      return stored(cache[from]);
    }
    log(`sections: writing the song's sections with ${from}`);
    const list = await onnxLib.songSections({
      manifest,
      device,
      fullMono,
      melTables,
      audioDuration,
      beatTimes: Float64Array.from(beatStage.beats.beatTimes),
      resolution: beatStage.beats.resolution || CHART_OUTPUT_RESOLUTION,
      syncLines: beatStage.beats.syncLines,
      seed: settings.seed,
      log,
    });
    if (!list) return null;
    await writeVerifiedAtomic(cachePath, `${JSON.stringify({ ...cache, [from]: list }, null, 2)}\n`, {
      rootDirectory: cacheDir,
      label: "Song sections cache",
    });
    return stored(list);
  } catch (err) {
    log(`sections: skipped (${String(err && err.message || err)})`);
    return null;
  }
}

async function generateOnnx(job, jobPath, { lifecycle = createGenerationLifecycle({ emit }) } = {}) {
  const generator = await resolveGeneratorConfig(job.generatorId, job);
  const onnxLib = loadOnnxLibrary();
  const outputDir = path.resolve(job.outputDir);
  const logPath = path.join(outputDir, "engine.log");
  let transcriberExecutionProvider = null;
  const device = resolveOnnxDevice(job);
  const settings = normalizeTranscriberSettings(job, generator);
  // Beat-diffusion inpainting (dev/test): the tokens of an existing take plus
  // the hole spans to refill, read from the file a writeTokens run wrote.
  if (job.inpaint && job.inpaint.tokensPath) {
    const tokensFile = JSON.parse(await fs.readFile(path.resolve(job.inpaint.tokensPath), "utf8"));
    if (!Array.isArray(tokensFile.tokens)) {
      throw new Error(`inpaint: ${job.inpaint.tokensPath} has no tokens array`);
    }
    settings.inpaint = { tokens: tokensFile.tokens, holes: Array.isArray(job.inpaint.holes) ? job.inpaint.holes : [] };
  }
  let demucsStage = null;
  let beatStage = null;
  let activeGenerationStage = "audio";
  const audioPath = path.resolve(job.audioPath);
  try {
    await lifecycle.runStage("audio", async () => {
      emit({ type: "stage", stage: "audio", status: "running", backend: "onnxruntime-node", device });
      await assertFileExists(audioPath, "Audio for ONNX generator");
      emit({ type: "stage", stage: "audio", status: "completed", backend: "onnxruntime-node", device });
    });
    activeGenerationStage = "demucs";
    demucsStage = await lifecycle.runStage("demucs", () =>
      onnxSeparate(job, jobPath, { command: "generate", generator })
    );
    // A model that reads only the mix, or a separation from before maps were
    // kept: the transcription needs this decode anyway, so it reuses it.
    let decodedMix = null;
    if (!demucsStage.songMapShown) {
      decodedMix = await decodeFullMono(onnxLib, audioPath);
      emit({ type: "song_map", kind: "mix", rate: onnxLib.MAP_RATE, seconds: decodedMix.length / 22050, levels: onnxLib.mixLevels([decodedMix], 22050) });
    }
    activeGenerationStage = "timing";
    beatStage = await lifecycle.runStage("timing", () =>
      onnxDetectBeats(job, jobPath, { command: "generate", generator, settings, lifecycle })
    );
    emit({
      type: "song_map",
      kind: "beats",
      final: true,
      beats: onnxLib.roundTimes(beatStage.beats.beatTimes),
      downbeats: onnxLib.roundTimes(beatStage.beats.downbeatTimes || []),
    });
    const timingOutputPath = path.join(outputDir, "timing.json");
    const timingRead = await readVerifiedFile(beatStage.beatsJsonPath, {
      label: "Demucs timing cache",
      maxBytes: 64 * 1024 * 1024,
    });
    await writeVerifiedAtomic(timingOutputPath, timingRead.data, {
      rootDirectory: outputDir,
      label: "Generated timing cache",
    });
    beatStage = { ...beatStage, timingOutputPath };
    activeGenerationStage = "transcription";
    const transcriptionResult = await lifecycle.runStage("transcription", async () => {
    const manifest = await onnxLib.loadModelsManifest(ENGINE_ROOT, job);
    const transcriberRuntime = await resolveOnnxTranscriberDevice(job, onnxLib, manifest, device);
    const transcriberDevice = transcriberRuntime.device;
    emit({
      type: "log",
      stage: "transcription",
      stream: "stdout",
      message: `transcription: sessions requested on ${transcriberDevice}${transcriberRuntime.note ? ` (${transcriberRuntime.note})` : ""}`,
    });
    emit({
      type: "stage",
      stage: "transcription",
      status: "running",
      backend: "onnxruntime-node",
      requestedDevice: transcriberDevice,
    });
    emit({ type: "log", stage: "transcription", stream: "stdout", message: "transcription: decoding the mix to mono 22050 (stems come from the separation's mel tables)" });
    const fullMono = decodedMix || await decodeFullMono(onnxLib, audioPath);
    const audioDuration = fullMono.length / 22050;
    const beatTimes = Float64Array.from(beatStage.beats.beatTimes);
    const resolution = beatStage.beats.resolution || CHART_OUTPUT_RESOLUTION;
    const offset = beatStage.beats.offset || 0;
    const transcription = await onnxLib.transcribe({
      manifest,
      device: transcriberDevice,
      settings,
      knobNames: descriptorKnobNames(generator),
      fullMono,
      stemMonos: {},
      melTables: demucsStage.melTables || null,
      audioDuration,
      beatTimes,
      resolution,
      offset,
      // Imported chart sync hands back the source tempo map so the chart keeps it
      // verbatim; a detected grid is turned back into tempo anchors.
      syncLines: beatStage.beats.syncLines,
      log: (m) => emit({ type: "log", stage: "transcription", stream: "stdout", message: m }),
      onDevice: (device) => {
        transcriberExecutionProvider = device;
        emit({
          type: "stage",
          stage: "transcription",
          status: "running",
          backend: "onnxruntime-node",
          device,
          requestedDevice: transcriberDevice,
        });
      },
      onPartial: (partial) => emit(onnxLib.partialChartEvent(job, partial)),
      // beat-diffusion models: every step, for the live score
      onDiffusion: (detail) => emit({ type: "beat_diffusion", stage: "transcription", ...detail }),
    });
    const { tokens, structure, syncLines, nBeats } = transcription;
    // A song longer than the model reads, or denser than it writes, gets a
    // chart that stops short; the take's chart validation says so.
    const { warnings: chartWarnings, chartedUntil } = onnxLib.chartLengthWarnings({
      manifest, tokens, nBeats, beatTimes, audioDuration,
    });
    for (const message of chartWarnings) emit({ type: "log", stage: "transcription", stream: "stderr", message: `warning: ${message}` });
    const decoderSettings = onnxLib.buildDecoderSettings(settings, transcription);
    emit({
      type: "stage",
      stage: "transcription",
      status: "completed",
      backend: "onnxruntime-node",
      device: transcriberExecutionProvider,
      requestedDevice: transcriberDevice,
      nTokens: tokens.length,
    });
    const songSections = job.songSections
      ? await songSectionsPass({
        job, onnxLib, demucsStage, beatStage, fullMono, audioDuration, settings,
        device: transcriberExecutionProvider === "webgpu" ? "webgpu" : "cpu",
      })
      : null;

    const result = await lifecycle.runStage("chart", async () => {
      activeGenerationStage = "chart";
      emit({ type: "stage", stage: "chart", status: "running", backend: "onnxruntime-node" });
    const chartDir = path.join(outputDir, "chart");
    const chartPath = path.join(chartDir, "notes.chart");
    await fs.mkdir(chartDir, { recursive: true });
    const chart = onnxLib.chartFromTokens({
      tokens,
      structure,
      nBeats,
      resolution,
      syncLines,
      offset,
      metadata: onnxLib.chartMetadataOf(job),
      difficulty: settings.difficulty,
      chartFormat: onnxLib.chartFormatOf(manifest),
      instrument: onnxLib.instrumentOf(manifest),
      tokenFormat: onnxLib.drumTokenFormatOf(manifest),
      swapCymbals: settings.swapCymbals,
      vocalTake: transcription.vocalTake || null,
    });
    const { text: chartText, noteLineCount, events, issues, vocals } = chart;
    await writeVerifiedAtomic(chartPath, chartText, {
      rootDirectory: outputDir,
      label: "Chart output",
    });
    emit({ type: "log", stage: "chart", stream: "stdout", message: `chart: wrote ${chartPath} (${noteLineCount} note lines, ${events.length} events)` });
    // Dev/test: the take's tokens, so an inpaint run can refill parts of it.
    if (job.writeTokens) {
      const tokensPath = path.join(chartDir, "tokens.json");
      await writeVerifiedAtomic(
        tokensPath,
        `${JSON.stringify({ tokens, nBeats, prefix: transcription.prefix.cond }, null, 2)}\n`,
        { rootDirectory: outputDir, label: "Chart tokens" }
      );
      emit({ type: "log", stage: "chart", stream: "stdout", message: `chart: wrote ${tokensPath} (${tokens.length} tokens, ${nBeats} beats)` });
    }
    const reportPath = path.join(chartDir, "full_song_report.json");
    const fullReport = onnxLib.buildGenerationReport({
      job,
      generatorLabel: generator.label,
      backend: "onnxruntime-node",
      manifest,
      settings,
      transcription,
      chart,
      beats: { ...beatStage.beats, beatTimes },
      audioDuration,
      timingExtra: {
        rawBeatCount: beatStage.beats.rawBeatTimes.length,
        smoothedBeatCount: beatStage.beats.smoothedBeatTimes.length,
        downbeatCount: beatStage.beats.downbeatTimes.length,
        path: timingOutputPath,
      },
      extra: {
        descriptor_conditioning: decoderSettings.descriptorTrained,
        decode_issues: {
          orphan_modifiers: issues.orphan_modifiers,
          orphan_positions: issues.orphan_positions,
          notes_without_position: issues.notes_without_position,
          duplicate_positions: issues.duplicate_positions,
          details: issues.details.slice(0, 5),
        },
        chart_validation: {
          has_notes_chart: await exists(chartPath),
          chart_path: chartPath,
          note_line_count: noteLineCount,
          event_count: events.length,
          ...(chartWarnings.length ? { warnings: chartWarnings, charted_until_seconds: chartedUntil } : {}),
        },
        prefix: transcription.prefix,
        featureBuild: {
          ...transcription.featureBuild,
          demucsModel: demucsStage.demucsModel || null,
        },
        generatedStats: null,
        // A vocals take's pitched notes (a .chart can't hold them): the song's
        // saved vocals form, kept with the take.
        ...(vocals ? { vocals } : {}),
        // A model that writes words: whether lyrics were pasted, the language
        // and the lines it wrote.
        ...(transcription.lyrics ? { lyrics: transcription.lyrics } : {}),
      },
    });
    fullReport.generatedStats = await chartTimingStats(chartPath);
    await writeVerifiedAtomic(
      reportPath,
      `${JSON.stringify(fullReport, null, 2)}\n`,
      { rootDirectory: outputDir, label: "Chart report" }
    );

    const generation = effectiveTranscriberGeneration(job, settings);
    const chartResult = {
      schemaVersion: 1,
      jobId: job.jobId,
      status: "completed",
      generatorId: job.generatorId,
      generatorLabel: generator.label,
      engineVersion: job.engineVersion || ENGINE_VERSION,
      outputDir,
      chartPath,
      reportPath,
      timingPath: beatStage.timingOutputPath,
      logPath,
      generation,
      provenance: {
        kind: "autochart-engine-onnx",
        jobPath,
        generatorId: job.generatorId,
        generatorLabel: generator.label,
        engineVersion: job.engineVersion || ENGINE_VERSION,
        runtime: {
          platform: CURRENT_PLATFORM,
          backend: "onnxruntime-node",
          executionProvider: transcriberExecutionProvider,
          requestedDevice: String(job.requestedHardwareMode || job.hardwareMode || job.transcriberDevice || "auto"),
          autoResolvedDevice: onnxLib.getAutoDeviceResolution && onnxLib.getAutoDeviceResolution(),
          devices: {
            demucs: demucsStage.executionProvider || null,
            timing: beatStage.executionProvider || null,
            transcriber: transcriberExecutionProvider,
          },
          cachedStages: [
            ...(demucsStage.cacheHit ? ["demucs"] : []),
            ...(beatStage.cacheHit ? ["timing"] : []),
          ],
        },
        milestone: 5,
        stages: [...(demucsStage.skipped ? [] : ["demucs"]), "timing", "transcription", "chart"],
        settings,
        decoderSettings,
        generation,
        sourceSeparation: job.demucsSeparation || null,
        sourceTransform: job.sourceTransform || null,
        sourceChart: settings.detector === SOURCE_CHART_DETECTOR ? job.sourceChart || null : null,
      },
      cache: {
        cacheDir: path.resolve(job.cacheDir),
        workspace: path.resolve(
          job.demucsWorkspace || path.join(job.cacheDir, "features", "fretformer_demucs_v1", shortStableKey(job))
        ),
        timingMode: beatStage.beats.timingMode,
      },
      metrics: {
        tokenStats: fullReport.token_stats,
        chartValidation: fullReport.chart_validation,
        decodeIssues: fullReport.decode_issues,
        eventCount: fullReport.event_count,
        noteLineCount: fullReport.note_line_count,
        timing: fullReport.timing,
      },
      sourceSeparation: job.demucsSeparation || null,
      sourceTransform: job.sourceTransform || null,
      // The song's own sections (songSectionsPass), for the app to keep.
      ...(songSections ? { songSections } : {}),
      createdAt: Date.now(),
    };
    emit({ type: "stage", stage: "chart", status: "completed", backend: "onnxruntime-node", chartPath, noteLineCount, eventCount: events.length });
    return chartResult;
    });
    return result;
    });
    return transcriptionResult;
  } catch (err) {
    const message = String(err && err.message || err);
    const failure = lifecycle.fail(err, activeGenerationStage);
    const result = {
      schemaVersion: 1,
      jobId: job.jobId,
      status: "failed",
      error: message,
      errorCode: err?.code === ENGINE_WINDOWS_VC_RUNTIME ? err.code : null,
      failedStage: failure.stage,
      generatorId: job.generatorId,
      generatorLabel: generator.label,
      engineVersion: job.engineVersion || ENGINE_VERSION,
      outputDir,
      logPath,
      chartPath: null,
      reportPath: null,
      beatsPath: beatStage?.beatsJsonPath || null,
      beats: {
        nBeats: beatStage?.beats?.beatTimes?.length || 0,
        nDownbeats: beatStage?.beats?.downbeatTimes?.length || 0,
        nLeadIn: beatStage?.beats?.nLeadIn || 0,
        tempoBpm: beatStage?.beats?.tempoBpm || null,
        timingMode: beatStage?.beats?.timingMode || null,
        path: beatStage?.beatsJsonPath || null,
      },
      provenance: {
        kind: "autochart-engine-onnx",
        jobPath,
        generatorId: job.generatorId,
        generatorLabel: generator.label,
        engineVersion: job.engineVersion || ENGINE_VERSION,
        runtime: {
          platform: CURRENT_PLATFORM,
          backend: "onnxruntime-node",
          executionProvider: transcriberExecutionProvider,
          devices: {
            demucs: demucsStage?.executionProvider || null,
            timing: beatStage?.executionProvider || null,
            transcriber: transcriberExecutionProvider,
          },
          notRunStages: [
            ...(demucsStage && !demucsStage.skipped ? [] : ["demucs"]),
            ...(beatStage ? [] : ["timing", "smoothing"]),
            ...(transcriberExecutionProvider ? [] : ["transcription"]),
            "chart",
          ],
        },
        milestone: 5,
        note: failure.note,
        stages: failure.completedStages,
        error: message,
      },
      createdAt: Date.now(),
    };
    return result;
  }
}

// Regenerate: new notes for bar spans of an existing chart on the chart's own
// tempo map (no beat tracking), shared with the browser via pipeline.inpaintChart.
// job.inpaint: { chartText, difficulty, regions: [{ startTick, endTick }],
// knobs: { [knobName]: 0..6 } (missing = auto), tries: 1..8, seed }.
async function inpaintOnnx(job, jobPath, { lifecycle = createGenerationLifecycle({ emit }) } = {}) {
  const generator = await resolveGeneratorConfig(job.generatorId, job);
  const onnxLib = loadOnnxLibrary();
  const outputDir = path.resolve(job.outputDir);
  const request = plainObject(job.inpaint);
  const chartText = String(request.chartText || "");
  const difficulty = normalizeDifficulty(request.difficulty);
  const settings = normalizeTranscriberSettings(job, generator);
  const seed = integerValue(request.seed, settings.seed, { min: 0, max: 2 ** 31 - 2 });
  const audioPath = path.resolve(job.audioPath);
  let activeStage = "audio";
  let executionProvider = null;
  try {
    await lifecycle.runStage("audio", async () => {
      emit({ type: "stage", stage: "audio", status: "running", backend: "onnxruntime-node" });
      await assertFileExists(audioPath, "Audio for Regenerate");
      emit({ type: "stage", stage: "audio", status: "completed", backend: "onnxruntime-node" });
    });
    activeStage = "demucs";
    const demucsStage = await lifecycle.runStage("demucs", () =>
      onnxSeparate(job, jobPath, { command: "generate", generator })
    );
    activeStage = "transcription";
    const result = await lifecycle.runStage("transcription", async () => {
      emit({ type: "stage", stage: "transcription", status: "running", backend: "onnxruntime-node" });
      const manifest = await onnxLib.loadModelsManifest(ENGINE_ROOT, job);
      onnxLib.requireInpaintMode(manifest, { label: generator.label });
      const runtime = await resolveOnnxTranscriberDevice(job, onnxLib, manifest, resolveOnnxDevice(job));
      emit({
        type: "log",
        stage: "transcription",
        stream: "stdout",
        message: `transcription: sessions requested on ${runtime.device}${runtime.note ? ` (${runtime.note})` : ""}`,
      });
      const fullMono = await decodeFullMono(onnxLib, audioPath);
      const decoded = await onnxLib.inpaintChart({
        manifest,
        device: runtime.device,
        settings,
        seed,
        knobs: plainObject(request.knobs),
        knobNames: descriptorKnobNames(generator),
        chartText,
        difficulty,
        regions: Array.isArray(request.regions) ? request.regions : [],
        tries: request.tries ?? 1,
        swapCymbals: request.swapCymbals === true,
        fullMono,
        melTables: demucsStage.melTables || null,
        label: generator.label,
        log: (m) => emit({ type: "log", stage: "transcription", stream: "stdout", message: m }),
        onDevice: (device) => {
          executionProvider = device;
          emit({ type: "stage", stage: "transcription", status: "running", backend: "onnxruntime-node", device, requestedDevice: runtime.device });
        },
        onProgress: (progress) => emit({ type: "inpaint_progress", ...progress }),
      });
      executionProvider = executionProvider || decoded.device;
      emit({ type: "stage", stage: "transcription", status: "completed", backend: "onnxruntime-node", device: executionProvider });

      activeStage = "chart";
      return lifecycle.runStage("chart", async () => {
        emit({ type: "stage", stage: "chart", status: "running", backend: "onnxruntime-node" });
        const chartDir = path.join(outputDir, "chart");
        const chartPath = path.join(chartDir, "notes.chart");
        await fs.mkdir(chartDir, { recursive: true });
        await writeVerifiedAtomic(chartPath, decoded.chartText, {
          rootDirectory: outputDir,
          label: "Chart output",
        });
        emit({ type: "stage", stage: "chart", status: "completed", backend: "onnxruntime-node", chartPath });
        return {
          schemaVersion: 1,
          jobId: job.jobId,
          status: "completed",
          generatorId: job.generatorId,
          generatorLabel: generator.label,
          engineVersion: job.engineVersion || ENGINE_VERSION,
          outputDir,
          chartPath,
          reportPath: null,
          logPath: path.join(outputDir, "engine.log"),
          inpaint: decoded.inpaint,
          provenance: {
            kind: "autochart-engine-onnx-inpaint",
            jobPath,
            generatorId: job.generatorId,
            runtime: { platform: CURRENT_PLATFORM, backend: "onnxruntime-node", executionProvider, cachedStages: demucsStage.cacheHit ? ["demucs"] : [] },
          },
          createdAt: Date.now(),
        };
      });
    });
    return result;
  } catch (err) {
    const failure = lifecycle.fail(err, activeStage);
    return { ...failedEngineResult(job, jobPath, err, failure.stage), executionProvider };
  }
}

// Word by word: an LRC's lines force-aligned to the song's vocal (the
// vocals models' aligner), so a take from timed lyrics can use the times the
// words are actually sung. job.alignLyrics:
// { lines: [{ start, end, syllables }] } (seconds; end = a following empty
// stamp, else null). Returns the lines with per-syllable times and ends.
async function alignLyricsOnnx(job, jobPath, { lifecycle = createGenerationLifecycle({ emit }) } = {}) {
  const onnxLib = loadOnnxLibrary();
  const generator = await resolveGeneratorConfig(job.generatorId, job);
  const outputDir = path.resolve(job.outputDir);
  const request = plainObject(job.alignLyrics);
  const rawLines = Array.isArray(request.lines) ? request.lines : [];
  const audioPath = path.resolve(job.audioPath);
  let activeStage = "audio";
  let executionProvider = null;
  try {
    await lifecycle.runStage("audio", async () => {
      emit({ type: "stage", stage: "audio", status: "running", backend: "onnxruntime-node" });
      await assertFileExists(audioPath, "Audio for word timing");
      emit({ type: "stage", stage: "audio", status: "completed", backend: "onnxruntime-node" });
    });
    activeStage = "demucs";
    const demucsStage = await lifecycle.runStage("demucs", () =>
      onnxSeparate(job, jobPath, { command: "generate", generator })
    );
    activeStage = "transcription";
    const result = await lifecycle.runStage("transcription", async () => {
      emit({ type: "stage", stage: "transcription", status: "running", backend: "onnxruntime-node", phase: "separating" });
      const manifest = await onnxLib.loadModelsManifest(ENGINE_ROOT, job);
      const runtime = await resolveOnnxTranscriberDevice(job, onnxLib, manifest, resolveOnnxDevice(job));
      emit({
        type: "log",
        stage: "transcription",
        stream: "stdout",
        message: `align: sessions requested on ${runtime.device}${runtime.note ? ` (${runtime.note})` : ""}`,
      });
      const t0 = Date.now();
      const fullMono = await decodeFullMono(onnxLib, audioPath);
      const vocalTable = demucsStage.melTables?.mels?.vocals || null;
      if (!vocalTable) throw new Error("align: the separation holds no vocal stem");
      // The stored tables can hold more frames than the mix's own mel (they
      // were made from padded stems): both are cut to the shorter one, so a
      // band's row lines up in each.
      const melSession = await onnxLib.loadMelSession(manifest, "cpu");
      const fullMel = await onnxLib.runMelGraph(melSession, fullMono);
      const nMels = fullMel.nMels;
      const nFrames = Math.min(fullMel.nFrames, vocalTable.nFrames);
      const restride = (mel, from) => {
        if (from === nFrames) return mel;
        const out = new Float32Array(nMels * nFrames);
        for (let m = 0; m < nMels; m += 1) out.set(mel.subarray(m * from, m * from + nFrames), m * nFrames);
        return out;
      };
      const y16 = onnxLib.vocalWave16({
        mono: fullMono,
        vocalDb: restride(vocalTable.mel, vocalTable.nFrames),
        fullDb: restride(fullMel.mel, fullMel.nFrames),
        nMels,
        nFrames,
      });
      const separated = Math.round((Date.now() - t0) / 100) / 10;
      emit({ type: "log", stage: "transcription", stream: "stdout", message: `align: vocal ${(y16.length / 16000).toFixed(1)}s in ${separated}s` });
      const session = await onnxLib.loadAligner(manifest, runtime.device);
      const lines = rawLines.map((line) => ({
        start: Number(line?.start),
        end: line?.end == null ? null : Number(line.end),
        syllables: (Array.isArray(line?.syllables) ? line.syllables : []).map(String),
      })).filter((line) => Number.isFinite(line.start) && line.syllables.length);
      if (!lines.length) throw new Error("The lyrics have no timed lines to match.");
      const t1 = Date.now();
      let fellBack = false;
      const matched = await onnxLib.matchLyrics({
        session,
        y16,
        lines,
        onProgress: (done, total, clip = {}) => emit({
          type: "align_progress",
          phase: "matching",
          done,
          total,
          ...(clip.clip ? { clip: clip.clip.map((time) => Math.round(time * 100) / 100) } : {}),
          ...(clip.lines ? {
            lines: clip.lines.map((line) => ({
              index: line.index,
              times: line.times.map((time) => (time == null ? null : Math.round(time * 100) / 100)),
            })),
          } : {}),
        }),
        fallbackSession: runtime.device === "cpu" ? null : () => onnxLib.loadAligner(manifest, "cpu"),
        log: (message) => emit({ type: "log", stage: "transcription", stream: "stdout", message }),
        onFallback: () => { fellBack = true; },
      });
      executionProvider = fellBack ? "cpu" : sessionDeviceOf(onnxLib, session, runtime.device);
      const elapsed = Math.round((Date.now() - t1) / 100) / 10;
      emit({ type: "log", stage: "transcription", stream: "stdout", message: `align: ${matched.length} lines matched in ${elapsed}s` });
      emit({ type: "stage", stage: "transcription", status: "completed", backend: "onnxruntime-node", device: executionProvider });
      return {
        schemaVersion: 1,
        jobId: job.jobId,
        status: "completed",
        generatorId: job.generatorId,
        generatorLabel: generator.label,
        engineVersion: job.engineVersion || ENGINE_VERSION,
        outputDir,
        chartPath: null,
        reportPath: null,
        logPath: path.join(outputDir, "engine.log"),
        alignLyrics: { lines: matched.map((line) => ({ start: line.start, end: line.end, times: line.times })) },
        provenance: {
          kind: "autochart-engine-onnx-align-lyrics",
          jobPath,
          generatorId: job.generatorId,
          runtime: { platform: CURRENT_PLATFORM, backend: "onnxruntime-node", executionProvider, cachedStages: demucsStage.cacheHit ? ["demucs"] : [] },
        },
        createdAt: Date.now(),
      };
    });
    return result;
  } catch (err) {
    const failure = lifecycle.fail(err, activeStage);
    return { ...failedEngineResult(job, jobPath, err, failure.stage), executionProvider };
  }
}

function sessionDeviceOf(onnxLib, session, fallback) {
  try {
    return onnxLib.sessionDevice(session, fallback) || fallback;
  } catch {
    return fallback;
  }
}

function resolveOnnxDevice(job) {
  const hwMode = String(job && job.hardwareMode || "").trim().toLowerCase();
  if (process.env.ELECTRON_RUN_AS_NODE === "1") return "cpu";
  if (hwMode === "cpu") return "cpu";
  if (hwMode === "webgpu") return "webgpu";
  if (hwMode === "cuda") return "cuda";
  if (hwMode === "gpu") return "webgpu";
  const jobDev = String((job && (job.transcriberDevice || job.demucsDevice || job.timingDevice)) || "").trim().toLowerCase();
  if (jobDev === "cpu") return "cpu";
  if (jobDev === "webgpu") return "webgpu";
  if (jobDev === "cuda") return "cuda";
  if (jobDev === "gpu") return "webgpu";
  return "auto";
}
async function resolveOnnxTranscriberDevice(job, onnxLib, manifest, resolvedDevice) {
  if (process.env.ELECTRON_RUN_AS_NODE === "1") {
    return { device: "cpu", note: "forced to CPU because ELECTRON_RUN_AS_NODE cannot initialize Dawn" };
  }
  const override = String(process.env.AUTOCHART_ONNX_TRANSCRIBER_DEVICE || "").trim().toLowerCase();
  if (["cpu", "webgpu", "cuda"].includes(override)) {
    return { device: override, note: `forced by AUTOCHART_ONNX_TRANSCRIBER_DEVICE` };
  }
  const encoderGraph = onnxLib.graphPath(manifest, onnxLib.transcriberProbeRole(manifest));
  if (resolvedDevice !== "cuda") {
    return { device: await onnxLib.resolveDevice(resolvedDevice, encoderGraph), note: "" };
  }
  const webgpuAvailable = await onnxLib.probeWebgpuAvailable(encoderGraph);
  return webgpuAvailable
    ? { device: "webgpu", note: "preferred over cuda" }
    : { device: "cuda", note: "webgpu unavailable; retaining cuda" };
}

module.exports = { onnxDetectBeats };

async function shutdownAndExit(code) {
  try {
    const loaderPath = require.resolve("../lib/onnx/sessionLoader.cjs");
    const cached = require.cache[loaderPath];
    if (cached && cached.exports && typeof cached.exports.releaseAllSessions === "function") {
      await cached.exports.releaseAllSessions();
    }
  } catch { /* ignore */ }
  return finishProcess(code);
}

if (require.main === module) main().then(
  (result) => shutdownAndExit(result?.status === "completed" ? 0 : 1),
  (err) => {
    const runtimeFailure = classifyEngineRuntimeError(err, { stderr: "" });
    if (runtimeFailure) {
      try {
        const detail = err?.cause?.stack || err?.stack || err?.message || String(err);
        process.stderr.write(`${detail}\n`);
      } catch { /* logs are best effort */ }
      emit({
        type: "error",
        code: runtimeFailure.code,
        message: WINDOWS_VC_RUNTIME_FAILURE,
      });
    } else {
      emit({ type: "error", message: err.message || String(err) });
    }
    return shutdownAndExit(1);
  }
);
