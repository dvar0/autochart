// The browser engine's jobs, run in the engine worker: generate a chart,
// prepare a separation, inpaint part of a chart, over audio held in memory.
// Every part's models run here (guitar, bass, drums, vocals), on Demucs or a
// mel stem model's stems; stage orchestration lives in pipeline.mjs.

import engineManifest from "../manifest.json" with { type: "json" };
import { demucsOrchestration, sharedComponentIds } from "../lib/onnx/manifest.mjs";
import { beatOrchestration } from "../lib/onnx/beatDetect.mjs";
import {
  TRANSCRIBER_RATE, separateStems, separateWithMelStems, detectTiming, beatDetectorFor, sourceChartBeats, transcribe,
  inpaintChart, requireInpaintMode, transcriberChannels, needsStems, chartFromTokens, chartFormatOf, instrumentOf,
  drumTokenFormatOf, makeMelTables, melTableSpec, songSectionRoles, songSections, chartLengthWarnings, chartMetadataOf,
  partialChartEvent, buildDecoderSettings, buildGenerationReport,
} from "../lib/onnx/pipeline.mjs";
import { usesMelStems, melStemsRecipe, renderStem } from "../lib/onnx/melStems.mjs";
import { loadMelSession, runMelGraph } from "../lib/onnx/buildBeatMel.mjs";
import { averageMono } from "../lib/onnx/resample.mjs";
import { encodeMelTables, decodeMelTables, tablesMatch } from "../lib/onnx/melTables.mjs";
import {
  MD_TIMING_DETECTOR, SOURCE_CHART_DETECTOR, descriptorKnobNames, effectiveTranscriberGeneration, integerValue,
  normalizeDifficulty, normalizeTranscriberSettings, plainObject,
} from "../lib/transcriberSettings.mjs";
import { dropWebgpuDevice, loadManifest, releaseSessions, runDevice, takeWebgpuError, takeWebgpuOutOfMemory, skipsWebgpuForF16, transcriberDevice as pickTranscriberDevice } from "./host.mjs";
import { checkStorageRoom, ensureModelFiles, missingModelFiles, roleFiles, separationFiles } from "./modelStore.mjs";
import {
  beatsKey, loadBeats, saveBeats, stemKey, loadStems, saveStems, loadMelTables, saveMelTables, loadSongMap, saveSongMap,
} from "./stemStore.mjs";
import { stereoAt, ffmpegMonoAt, averageMonoAt } from "./audio.mjs";
import { MAP_RATE, beatsMapEvent, mixLevels, roundTimes } from "../lib/onnx/songMap.mjs";

const CHART_OUTPUT_RESOLUTION = 192;
const DEFAULT_DEMUCS_ID = "demucs_default";
const BACKEND = "onnxruntime-web";

function stemSetOf(generator) {
  const separation = plainObject(generator?.separation);
  return separation.cacheSubdir ? String(separation.stemSet || separation.cacheSubdir) : "htdemucs";
}

// The run's audio with the source transform's lead-in silence in front.
function withLeadIn(audio, sourceTransform) {
  const ms = Number(sourceTransform?.leadInSilenceMs) || 0;
  const pad = Math.round((ms / 1000) * audio.sampleRate);
  if (!pad) return audio;
  const left = new Float32Array(pad + audio.left.length);
  const right = new Float32Array(pad + audio.right.length);
  left.set(audio.left, pad);
  right.set(audio.right, pad);
  return { left, right, sampleRate: audio.sampleRate };
}

// Downloads the model folder's files that aren't cached yet (or only the
// listed ones), reported as the given stage so the progress card shows the
// download in place of that step. With `quiet`, progress is only kept on it
// until quiet.show() is called, and reported from then on.
async function downloadModels(manifest, emit, { stage = "queued", only = null, quiet = null, devices = null } = {}) {
  let lastPercent = -1;
  let last = null;
  const report = ({ loaded, total, file, label }) => {
    const percent = total ? Math.floor((loaded / total) * 100) : 0;
    if (percent === lastPercent) return;
    lastPercent = percent;
    emit({
      type: "stage", stage, status: "running", progress: total ? loaded / total : 0, downloading: true,
      downloadedBytes: loaded, downloadBytes: total, downloadLabel: label || "",
    });
    emit({ type: "log", stage, stream: "stdout", downloading: true, message: `Downloading models: ${percent}% (${file})` });
  };
  if (quiet) {
    quiet.show = () => {
      quiet.hidden = false;
      if (last) report(last);
    };
  }
  const result = await ensureModelFiles(manifest, {
    only,
    devices,
    onProgress: (progress) => {
      last = progress;
      if (!quiet?.hidden) report(progress);
    },
  });
  if (result.downloaded) {
    emit({ type: "log", stage, stream: "stdout", message: `Downloaded ${result.downloaded} model files` });
  }
  // The step the download was shown on goes back to what it was doing.
  if (lastPercent >= 0) emit({ type: "download_done", stage });
}

function separationKey(job) {
  return stemKey({
    audioSha256: job.audioSha256,
    sourceVariantKey: job.sourceTransform?.key || "lead-in:0",
    separationId: String(job.separationId || DEFAULT_DEMUCS_ID),
    stemSet: stemSetOf(job.generator),
  });
}

// The model files a run needs before its first step. When the run separates,
// only Demucs downloads first; the rest comes in quietly while it separates
// (startRest), so the page shows one download, and a device too slow to
// separate can switch to Lite before all of it is in. Inpaint downloads
// everything up front.
// The beat finder a run's settings pick, merged into the model when the model
// lists it as optional or doesn't have it: Beat This downloads only for a
// newer model's run that picks it (an older model brings its own), and an
// older model borrows the masked-diffusion one when that's picked.
export function beatComponents(settings, generator = null) {
  if (!settings || settings.detector === SOURCE_CHART_DETECTOR) return [];
  const shared = sharedComponentIds(engineManifest);
  if (settings.timingDetector === MD_TIMING_DETECTOR) return [shared.mdBeat].filter(Boolean);
  return generator?.capabilities?.mdTiming ? [shared.beatThis].filter(Boolean) : [];
}

async function prepareModels(job, emit, { separationFirst = true, settings = null } = {}) {
  // Only the builds this run's device loads download (a graph with a CPU and
  // a WebGPU build); one a WebGPU-to-CPU fallback needs comes when it's used.
  job.modelDevices = [await runDevice(job.device)];
  const manifest = await loadManifest(job.modelUrl, { optional: beatComponents(settings, job.generator) });
  const devices = job.modelDevices;
  const separating = separationFirst && needsStems(manifest) && !(await storedSeparation(job, manifest));
  // Checked for the whole model up front, so a full device finds out before
  // separating rather than after.
  if (separating) await checkStorageRoom((await missingModelFiles(manifest, { devices })).total);
  await downloadModels(manifest, emit, { only: separating ? separationFiles(manifest, { devices }) : null, devices });
  emit({ type: "stage", stage: "queued", status: "completed" });
  return manifest;
}

// Starts downloading the rest of the model during separation, without showing it.
function startRest(job, manifest, emit) {
  const quiet = { hidden: true };
  const promise = downloadModels(manifest, emit, { stage: "timing", quiet, devices: job.modelDevices });
  promise.catch(() => {}); // awaited in downloadRest
  job.rest = { promise, quiet };
}

// After separation: whatever the model still needs, shown as the timing step
// if it's still coming.
async function downloadRest(job, manifest, emit) {
  if (!job.rest) return downloadModels(manifest, emit, { stage: "timing", devices: job.modelDevices });
  job.rest.quiet.show?.();
  await job.rest.promise;
}

// The stored separation this run can use: its mel tables, plus its stems when
// the run needs them (job.needStems, to play them). Null when it must separate.
async function storedSeparation(job, manifest) {
  const melTables = await storedMelTables(job, manifest);
  if (!melTables) return null;
  if (!job.needStems) return { melTables, stems: null };
  const stems = await loadStems(separationKey(job), separationStemNames(manifest));
  // A mel stem model's stems to play come from its tables, so it never separates again for them.
  if (!stems && usesMelStems(manifest)) return { melTables, stems: null, renderStems: true };
  return stems ? { melTables, stems } : null;
}

// The stems a separation keeps to play: Demucs' own, or a mel stem model's
// channels and the stems it only keeps to listen to.
function separationStemNames(manifest) {
  if (!usesMelStems(manifest)) return demucsOrchestration(manifest).stems;
  const { channelOrder, listenOnly } = melTableSpec(manifest);
  return [...channelOrder.filter((channel) => channel !== "full"), ...listenOnly];
}

// A mel stem model's stems, made from its tables as masks on the mix, to play
// them (job.needStems).
async function renderMelStems(manifest, melTables, stereo, fullMel = null) {
  const recipe = melStemsRecipe(manifest);
  let mix = fullMel;
  if (!mix) {
    const melSession = await loadMelSession(manifest, "cpu");
    mix = await runMelGraph(melSession, averageMono(stereo.left, stereo.right));
  }
  const stems = separationStemNames(manifest).map((name) => {
    const table = melTables.mels[name];
    const stem = renderStem({
      left: stereo.left, right: stereo.right, mixDb: mix.mel, stemDb: table.mel,
      nMels: table.nMels, nFrames: Math.min(table.nFrames, mix.nFrames), sampleRate: recipe.sampleRate, hop: recipe.hop,
    });
    return { name, left: stem.left, right: stem.right };
  });
  return { stems, sampleRate: recipe.sampleRate, model: recipe.model };
}

async function storedMelTables(job, manifest) {
  const bytes = await loadMelTables(separationKey(job));
  if (!bytes) return null;
  try {
    const melTables = await decodeMelTables(bytes);
    return tablesMatch(melTables, melTableSpec(manifest)) ? melTables : null;
  } catch {
    return null;
  }
}

// Each stem the transcriber reads, as mono 22.05 kHz.
function stemMonosOf(manifest, separated) {
  const stemMonos = {};
  for (const name of transcriberChannels(manifest).filter((channel) => channel !== "full")) {
    const stem = separated.stems.find((s) => s.name === name);
    if (!stem) throw new Error(`transcription: missing ${name} stem`);
    stemMonos[name] = averageMonoAt(stem.left, stem.right, separated.sampleRate, TRANSCRIBER_RATE);
  }
  return stemMonos;
}

function fullMonoOf(audio) {
  return averageMonoAt(audio.left, audio.right, audio.sampleRate, TRANSCRIBER_RATE);
}

// This run's separation as mel tables: stored when this song, lead-in and
// separation were separated before, else Demucs, then the tables are made
// and stored in place of the stems (kept too when job.needStems).
async function separation(job, manifest, audio, emit) {
  const songMap = {
    rate: MAP_RATE,
    seconds: audio.left.length / audio.sampleRate,
    mix: mixLevels([audio.left, audio.right], audio.sampleRate),
    stems: {},
  };
  emit({ type: "song_map", kind: "mix", rate: songMap.rate, seconds: songMap.seconds, levels: songMap.mix });
  if (!needsStems(manifest)) {
    emit({ type: "stage", stage: "demucs", status: "skipped", backend: BACKEND });
    return { melTables: null, key: null, cacheHit: false, device: null, skipped: true };
  }
  const key = separationKey(job);
  const stored = await storedSeparation(job, manifest);
  const log = (message) => emit({ type: "log", stage: "demucs", stream: "stdout", message });
  if (stored) {
    const storedMap = await loadSongMap(key);
    if (storedMap?.stems) emit({ type: "song_map", kind: "stems", from: 0, levels: storedMap.stems });
    if (stored.renderStems) {
      const rendered = await renderMelStems(manifest, stored.melTables, stereoAt(audio, melStemsRecipe(manifest).sampleRate));
      await releaseSessions();
      await saveStems(key, rendered);
      log(`stems made from the stored mel tables: ${rendered.stems.map((stem) => stem.name).join(", ")}`);
    }
    emit({ type: "stage", stage: "demucs", status: "completed", cache: "hit", backend: BACKEND });
    log("reusing the stored separation");
    return { melTables: stored.melTables, key, cacheHit: true, device: null };
  }
  emit({ type: "stage", stage: "demucs", status: "running", backend: BACKEND });
  if (usesMelStems(manifest)) return melStemsSeparation(job, manifest, audio, { key, songMap, log, emit });
  const orch = demucsOrchestration(manifest);
  const stereo = stereoAt(audio, orch.sampleRate);
  const out = await separateStems({
    manifest, device: job.device, left: stereo.left, right: stereo.right,
    log,
    onDevice: (device) => emit({ type: "stage", stage: "demucs", status: "running", backend: BACKEND, device }),
    onProgress: ({ index, total }) => emit({
      type: "stage", stage: "demucs", status: "running", progress: total ? index / total : 0,
      audioSeconds: stereo.left.length / orch.sampleRate,
    }),
    onStems: ({ from, levels }) => {
      for (const [name, values] of Object.entries(levels)) (songMap.stems[name] ||= []).push(...values);
      emit({ type: "song_map", kind: "stems", from, levels });
    },
  });
  await releaseSessions();
  await saveSongMap(key, songMap);
  // Stored tables stay as they were (separating again only to play the
  // stems), so later charts match earlier ones.
  let melTables = await storedMelTables(job, manifest);
  if (!melTables) {
    melTables = await makeMelTables({ manifest, fullMono: fullMonoOf(audio), stemMonos: stemMonosOf(manifest, out), log });
    await releaseSessions();
    const bytes = await encodeMelTables(melTables);
    await saveMelTables(key, bytes);
    log(`mel tables: stored ${(bytes.byteLength / 1e6).toFixed(1)} MB`);
  }
  if (job.needStems) await saveStems(key, out);
  emit({ type: "stage", stage: "demucs", status: "completed", backend: BACKEND, device: out.device });
  return { melTables, key, cacheHit: false, device: out.device };
}

// One stage on `device`; when WebGPU runs out of memory, the stage again on
// the CPU. The GPU stays on for the run's other stages and the next run (a
// small GPU can fit the stem model but not the beat finder after it).
async function gpuOrCpu(device, what, run, log) {
  try {
    return await run(device);
  } catch (err) {
    if (device === "cpu" || !(await takeWebgpuOutOfMemory())) throw err;
    takeWebgpuError();
    log(`not enough GPU memory for ${what}; running it on the CPU`);
    await releaseSessions();
    dropWebgpuDevice();
    return run("cpu");
  }
}

// Separation by a mel stems: the stem mel tables straight away, no stem
// audio (stems to play are made from the tables).
async function melStemsSeparation(job, manifest, audio, { key, songMap, log, emit }) {
  const recipe = melStemsRecipe(manifest);
  const stereo = stereoAt(audio, recipe.sampleRate);
  const seconds = stereo.left.length / recipe.sampleRate;
  const separate = (device) => separateWithMelStems({
    manifest, device, left: stereo.left, right: stereo.right, log,
    onDevice: (device) => emit({ type: "stage", stage: "demucs", status: "running", backend: BACKEND, device }),
    onProgress: ({ index, total }) => emit({
      type: "stage", stage: "demucs", status: "running", progress: total ? index / total : 0, audioSeconds: seconds,
    }),
    onStems: ({ from, levels }) => {
      for (const [name, values] of Object.entries(levels)) (songMap.stems[name] ||= []).push(...values);
      emit({ type: "song_map", kind: "stems", from, levels });
    },
  });
  const out = await gpuOrCpu(job.device, "the stem model", (device) => {
    songMap.stems = {};
    return separate(device);
  }, log);
  const melTables = out.melTables;
  const bytes = await encodeMelTables(melTables);
  await saveMelTables(key, bytes);
  await saveSongMap(key, songMap);
  log(`mel tables: stored ${(bytes.byteLength / 1e6).toFixed(1)} MB (${melTables.channels.join(", ")})`);
  if (job.needStems) await saveStems(key, await renderMelStems(manifest, melTables, stereo, out.fullMel));
  await releaseSessions();
  emit({ type: "stage", stage: "demucs", status: "completed", backend: BACKEND, device: out.device });
  return { melTables, key, cacheHit: false, device: out.device };
}

async function timing(job, manifest, settings, audio, emit) {
  const audioDuration = audio.left.length / audio.sampleRate;
  if (settings.detector === SOURCE_CHART_DETECTOR) {
    if (!job.sourceChartText) throw new Error("Imported chart sync was selected, but no source notes.chart was provided.");
    emit({ type: "stage", stage: "timing", status: "running", backend: "source-chart", detector: SOURCE_CHART_DETECTOR });
    const beats = sourceChartBeats(job.sourceChartText, audioDuration);
    emit({ type: "log", stage: "timing", stream: "stdout", message: `beat: imported chart sync grid (${beats.beatTimes.length} beats)` });
    emit({ type: "stage", stage: "timing", status: "completed", backend: "source-chart", beats: beats.beatTimes.length, tempoBpm: beats.tempoBpm });
    return { beats, device: null };
  }
  const smooth = Boolean(settings.smoothing?.enabled);
  // The masked-diffusion beat finder when asked for and the model folder has
  // it, else Beat This.
  const detector = beatDetectorFor(manifest, settings.timingDetector === MD_TIMING_DETECTOR ? "md" : "beat_this");
  // Every model run on this audio and lead-in reuses its beats (a guitar take
  // and then drums share one beat map), keyed like the desktop's timing cache:
  // by the beat finder that runs and the smoothing.
  const cacheKey = beatsKey({ audioSha256: job.audioSha256, sourceVariantKey: job.sourceTransform?.key });
  const timingKey = [
    detector, settings.timingRaw ? "rawdet" : "", smooth ? `smooth_r${settings.smoothing.bpmRound}` : "rawgrid",
  ].filter(Boolean).join("_");
  const cached = job.audioSha256 ? await loadBeats(cacheKey, timingKey) : null;
  if (Array.isArray(cached?.beatTimes) && cached.beatTimes.length && Array.isArray(cached.downbeatTimes)) {
    emit({
      type: "stage", stage: "timing", status: "completed", cache: "hit", backend: BACKEND,
      beats: cached.beatTimes.length, downbeats: cached.downbeatTimes.length, nLeadIn: cached.nLeadIn, tempoBpm: cached.tempoBpm,
      timingMode: cached.timingMode, smoothing: smooth,
    });
    if (smooth) emit({ type: "stage", stage: "smoothing", status: "completed", cache: "hit", backend: BACKEND });
    emit({ type: "log", stage: "timing", stream: "stdout", message: `reusing the song's stored beats (${timingKey})` });
    return { beats: cached, device: null, cacheHit: true };
  }
  emit({ type: "stage", stage: "timing", status: "running", backend: BACKEND, smoothing: smooth });
  const mono = ffmpegMonoAt(audio, beatOrchestration(manifest).sampleRate);
  const log = (message) => emit({ type: "log", stage: "timing", stream: "stdout", message });
  const out = await gpuOrCpu(job.device, "the beat finder", (device) => detectTiming({
    manifest, device, mono, smooth, detector,
    log,
    onDevice: (device) => emit({ type: "stage", stage: "timing", status: "running", backend: BACKEND, device }),
    onSmoothingStart: () => emit({ type: "stage", stage: "smoothing", status: "running", backend: BACKEND }),
    onChunk: (chunk) => {
      const { event, progress } = beatsMapEvent(chunk);
      emit(event);
      emit({ type: "stage", stage: "timing", status: "running", backend: BACKEND, progress, audioSeconds: audioDuration });
    },
  }), log);
  await releaseSessions();
  const { beats } = out;
  if (job.audioSha256) {
    await saveBeats(cacheKey, timingKey, Object.fromEntries(Object.entries(beats).map(([name, value]) =>
      [name, ArrayBuffer.isView(value) ? Array.from(value) : value])));
  }
  emit({
    type: "stage", stage: "timing", status: "completed", backend: BACKEND, device: out.device,
    beats: beats.beatTimes.length, downbeats: beats.downbeatTimes.length, nLeadIn: beats.nLeadIn, tempoBpm: beats.tempoBpm,
    timingMode: beats.timingMode, smoothing: smooth,
  });
  if (smooth) emit({ type: "stage", stage: "smoothing", status: "completed", backend: BACKEND, device: out.device });
  return out;
}

export async function runGenerate(job, emit, runtime) {
  const generator = job.generator;
  const settings = normalizeTranscriberSettings(job, generator);
  const manifest = await prepareModels(job, emit, { settings });

  emit({ type: "stage", stage: "audio", status: "running", backend: BACKEND });
  const audio = withLeadIn(job.audio, job.sourceTransform);
  emit({ type: "stage", stage: "audio", status: "completed", backend: BACKEND });

  startRest(job, manifest, emit);
  const stems = await separation(job, manifest, audio, emit);
  await downloadRest(job, manifest, emit);
  const timed = await timing(job, manifest, settings, audio, emit);
  const { beats } = timed;
  emit({ type: "song_map", kind: "beats", final: true, beats: roundTimes(beats.beatTimes), downbeats: roundTimes(beats.downbeatTimes || []) });

  const transcriberDevice = pickTranscriberDevice(job.transcriberDevice || job.device, runtime, manifest);
  emit({ type: "stage", stage: "transcription", status: "running", backend: BACKEND, requestedDevice: transcriberDevice });
  const fullMono = fullMonoOf(audio);
  const audioDuration = fullMono.length / TRANSCRIBER_RATE;
  const beatTimes = Float64Array.from(beats.beatTimes);
  const resolution = beats.resolution || CHART_OUTPUT_RESOLUTION;
  const offset = beats.offset || 0;
  let transcriberProvider = null;
  const log = (message) => emit({ type: "log", stage: "transcription", stream: "stdout", message });
  if (skipsWebgpuForF16(job.transcriberDevice || job.device, runtime, manifest)) {
    log("WebGPU skipped for the chart model: this GPU has no shader-f16 support; using the CPU");
  }
  const transcription = await gpuOrCpu(transcriberDevice, "the chart model", (device) => transcribe({
    manifest,
    device,
    settings,
    knobNames: descriptorKnobNames(generator),
    fullMono,
    melTables: stems.melTables,
    audioDuration,
    beatTimes,
    resolution,
    offset,
    syncLines: beats.syncLines,
    log,
    onDevice: (device) => {
      transcriberProvider = device;
      emit({ type: "stage", stage: "transcription", status: "running", backend: BACKEND, device, requestedDevice: transcriberDevice });
    },
    onPartial: (partial) => emit(partialChartEvent(job, partial)),
    // beat-diffusion models: every step, for the live score
    onDiffusion: (detail) => emit({ type: "beat_diffusion", stage: "transcription", ...detail }),
  }), log);
  await releaseSessions();
  const { tokens, structure, nBeats } = transcription;
  emit({ type: "stage", stage: "transcription", status: "completed", backend: BACKEND, device: transcriberProvider, nTokens: tokens.length });
  const { warnings: chartWarnings, chartedUntil } = chartLengthWarnings({
    manifest, tokens, nBeats, beatTimes, audioDuration,
  });
  for (const message of chartWarnings) emit({ type: "log", stage: "transcription", stream: "stderr", message: `warning: ${message}` });

  emit({ type: "stage", stage: "chart", status: "running", backend: BACKEND });
  const chart = chartFromTokens({
    tokens,
    structure,
    nBeats,
    resolution,
    syncLines: transcription.syncLines,
    offset,
    metadata: chartMetadataOf(job),
    difficulty: settings.difficulty,
    chartFormat: chartFormatOf(manifest),
    instrument: instrumentOf(manifest),
    tokenFormat: drumTokenFormatOf(manifest),
    swapCymbals: settings.swapCymbals,
    vocalTake: transcription.vocalTake || null,
  });
  emit({ type: "stage", stage: "chart", status: "completed", backend: BACKEND, noteLineCount: chart.noteLineCount, eventCount: chart.events.length });
  const sections = job.songSections
    ? await songSectionsPass(job, { melTables: stems.melTables, beats, fullMono, audioDuration, settings, device: transcriberProvider, emit })
    : null;

  const generation = effectiveTranscriberGeneration(job, settings);
  const devices = { demucs: stems.device, timing: timed.device || null, transcriber: transcriberProvider };
  const decoderSettings = buildDecoderSettings(settings, transcription);
  const report = buildGenerationReport({
    job, generatorLabel: generator.label, backend: BACKEND, manifest, settings, transcription, chart, beats, audioDuration,
    extra: {
      // A vocals take's pitched notes (a .chart can't hold them), and what a
      // model that writes words read and heard.
      ...(chart.vocals ? { vocals: chart.vocals } : {}),
      ...(transcription.lyrics ? { lyrics: transcription.lyrics } : {}),
    },
  });
  const separationResult = job.demucsSeparation || null;
  return {
    schemaVersion: 1,
    jobId: job.jobId,
    status: "completed",
    generatorId: job.generatorId,
    generatorLabel: generator.label,
    engineVersion: job.engineVersion || "",
    generation,
    chartText: chart.text,
    report,
    provenance: {
      kind: "autochart-engine-onnx",
      generatorId: job.generatorId,
      generatorLabel: generator.label,
      engineVersion: job.engineVersion || "",
      runtime: {
        platform: "web",
        backend: BACKEND,
        executionProvider: transcriberProvider,
        requestedDevice: String(job.device || "auto"),
        devices,
        cachedStages: stems.cacheHit ? ["demucs"] : [],
      },
      stages: ["demucs", "timing", "transcription", "chart"],
      settings,
      decoderSettings,
      generation,
      sourceSeparation: separationResult,
      sourceTransform: job.sourceTransform || null,
      sourceChart: settings.detector === SOURCE_CHART_DETECTOR ? job.sourceChart || null : null,
    },
    metrics: {
      tokenStats: report.token_stats,
      eventCount: report.event_count,
      noteLineCount: report.note_line_count,
      timing: report.timing,
      ...(chartWarnings.length ? {
        chartValidation: { note_line_count: report.note_line_count, event_count: report.event_count, warnings: chartWarnings, charted_until_seconds: chartedUntil },
      } : {}),
    },
    audioSha256: job.audioSha256,
    sourceTransform: job.sourceTransform || null,
    sourceSeparation: separationResult,
    // The song's own sections (songSectionsPass), for the app to keep.
    ...(sections ? { songSections: sections } : {}),
    createdAt: Date.now(),
  };
}

// A drums, bass or vocals run on a song with no sections yet (job.songSections)
// writes the song's sections with a guitar model's section model
// (job.sectionsModelUrl), on this run's mel tables and beats. Its graphs
// download for it. Any problem skips the pass: the part's take still saves.
// Returns { list: [{ timeSec, name }], from, timingKey } (times without the
// lead-in) or null.
async function songSectionsPass(job, { melTables, beats, fullMono, audioDuration, settings, device, emit }) {
  const log = (message) => emit({ type: "log", stage: "transcription", stream: "stdout", message });
  try {
    const manifest = melTables && job.sectionsModelUrl ? await loadManifest(job.sectionsModelUrl) : null;
    const roles = manifest && songSectionRoles(manifest);
    if (!roles || !tablesMatch(melTables, melTableSpec(manifest))) {
      log("sections: no guitar model with a section model reads this run's stems; no sections");
      return null;
    }
    await downloadModels(manifest, emit, { stage: "transcription", only: roleFiles(manifest, roles, { devices: job.modelDevices }), devices: job.modelDevices });
    log(`sections: writing the song's sections with ${job.sectionsGeneratorId}`);
    const list = await songSections({
      manifest,
      device: device === "webgpu" ? "webgpu" : "cpu",
      fullMono,
      melTables,
      audioDuration,
      beatTimes: Float64Array.from(beats.beatTimes),
      resolution: beats.resolution || CHART_OUTPUT_RESOLUTION,
      syncLines: beats.syncLines,
      seed: settings.seed,
      log,
    });
    await releaseSessions();
    if (!list) return null;
    const leadInSec = (Number(job.sourceTransform?.leadInSilenceMs) || 0) / 1000;
    return {
      list: list.filter((section) => section.timeSec - leadInSec >= 0)
        .map((section) => ({ timeSec: Math.round((section.timeSec - leadInSec) * 1000) / 1000, name: section.name })),
      from: job.sectionsGeneratorId,
      timingKey: "",
    };
  } catch (err) {
    await releaseSessions();
    log(`sections: skipped (${String(err?.message || err)})`);
    return null;
  }
}

export async function runPrepareDemucs(job, emit) {
  const manifest = await prepareModels(job, emit);
  emit({ type: "stage", stage: "audio", status: "completed", backend: BACKEND });
  const audio = withLeadIn(job.audio, job.sourceTransform);
  const stems = await separation(job, manifest, audio, emit);
  return {
    schemaVersion: 1,
    jobId: job.jobId,
    status: "completed",
    id: job.demucsSeparation?.id || DEFAULT_DEMUCS_ID,
    name: job.demucsSeparation?.name || "Default separation",
    generatorId: job.generatorId,
    generatorLabel: job.generator.label,
    audioSha256: job.audioSha256,
    sourceTransform: job.sourceTransform || null,
    profile: "Standard Demucs",
    cache: { workspace: stems.key },
    provenance: { kind: "autochart-engine-onnx", runtime: { platform: "web", backend: BACKEND, devices: { demucs: stems.device } } },
    createdAt: Date.now(),
  };
}

// New notes for bar spans of a take, on the take's own tempo map.
export async function runInpaint(job, emit, runtime) {
  const generator = job.generator;
  const request = plainObject(job.inpaint);
  const chartText = String(request.chartText || "");
  const difficulty = normalizeDifficulty(request.difficulty);
  const settings = normalizeTranscriberSettings(job, generator);
  const seed = integerValue(request.seed, settings.seed, { min: 0, max: 2 ** 31 - 2 });
  // Web has no Electron IPC boundary, so tries is clamped once here.
  const tries = integerValue(request.tries, 1, { min: 1, max: 8 });
  const manifest = await prepareModels(job, emit, { separationFirst: false, settings });
  requireInpaintMode(manifest, { label: generator.label });

  emit({ type: "stage", stage: "audio", status: "completed", backend: BACKEND });
  const audio = withLeadIn(job.audio, job.sourceTransform);
  const stems = await separation(job, manifest, audio, emit);

  emit({ type: "stage", stage: "transcription", status: "running", backend: BACKEND });
  const device = pickTranscriberDevice(job.transcriberDevice || job.device, runtime, manifest);
  let decoded;
  try {
    decoded = await inpaintChart({
      manifest,
      device,
      settings,
      seed,
      knobs: plainObject(request.knobs),
      knobNames: descriptorKnobNames(generator),
      chartText,
      difficulty,
      regions: Array.isArray(request.regions) ? request.regions : [],
      tries,
      swapCymbals: request.swapCymbals === true,
      fullMono: fullMonoOf(audio),
      melTables: stems.melTables,
      label: generator.label,
      log: (message) => emit({ type: "log", stage: "transcription", stream: "stdout", message }),
      onDevice: (executionProvider) => emit({ type: "stage", stage: "transcription", status: "running", backend: BACKEND, device: executionProvider }),
      onProgress: (progress) => emit({ type: "inpaint_progress", ...progress }),
    });
  } finally {
    await releaseSessions();
  }
  emit({ type: "stage", stage: "transcription", status: "completed", backend: BACKEND, device: decoded.device });

  return {
    schemaVersion: 1,
    jobId: job.jobId,
    status: "completed",
    generatorId: job.generatorId,
    generatorLabel: generator.label,
    chartText: decoded.chartText,
    inpaint: decoded.inpaint,
    provenance: {
      kind: "autochart-engine-onnx-inpaint",
      generatorId: job.generatorId,
      runtime: { platform: "web", backend: BACKEND, executionProvider: decoded.device, cachedStages: stems.cacheHit ? ["demucs"] : [] },
    },
    createdAt: Date.now(),
  };
}
