// The generation pipeline both engines run: separate stems, find the beats,
// transcribe, write the chart. Inputs and outputs are plain arrays; decoding
// audio, caching, files and progress events stay with the caller (the desktop
// engine in engine/bin, the browser engine in engine/web).

import { demucsOrchestration } from "./manifest.mjs";
import { loadTables, sessionDevice } from "./runtime.mjs";
import { loadDemucsSessions, separate, foldStems } from "./demucsSeparate.mjs";
import { beatOrchestration, loadBeatSessions, detectBeats, finishBeats, medianBpm } from "./beatDetect.mjs";
import { mdStage, loadMdBeatSessions, detectMdBeats } from "./mdBeat.mjs";
import { CHANNEL_ORDER, DEFAULT_REF_ONLY_MIXES, loadMelSession, runMelGraph, buildBeatMel, stemMelTables } from "./buildBeatMel.mjs";
import { melRecipe, tableChannels, roundMelTables } from "./melTables.mjs";
import { computePrefixBias } from "./prefixTables.mjs";
import { loadEncoderSessions, loadDecoderSession, generate, makeRng } from "./transcribe.mjs";
import { generateWithForcedSolo } from "./forceSolo.mjs";
import * as stream from "./chartEventStream.mjs";
import { BeatDiffusionDecoder, beatDiffusionStage, encodeAudio, loadBeatDiffusion } from "./beatDiffusion.mjs";
import { LANE_VOCAB_KEYS, barStartBeats, beatNotes, decodeStarPower, joinStream, laneMarks, laneStarPhrases, starPowerChartLines } from "./beatLanes.mjs";
import { disposeGpuTensor } from "./transcribe.mjs";
import { stemLevels, framePower, melStemLevels } from "./songMap.mjs";
import { separateMelStudent, studentRecipe, loadStudentSession, usesMelStudent } from "./stemStudent.mjs";
import { averageMono } from "./resample.mjs";
import { partTrackSection } from "../../../shared/chartWriter.js";
import { NPS_BIN_COUNT, npsBin } from "../transcriberSettings.mjs";
import {
  DRUM_INSTRUMENT, DRUM_VOCAB_KEYS, drumBeatHits, drumBoardNotes, drumChartText, drumDifficultyToken, drumHitCount, drumNoteLines,
  isDrumModel, splitDrumStream,
} from "./drumTokens.mjs";

const VOCAB_KEYS = ["DIFF_BASE", "DESC_BASE", "N_DESCRIPTORS", "DESCRIPTOR_BIN_COUNT", "VOCAB_SIZE"];

// Demucs over stereo audio at orch.sampleRate. Returns the folded stems.
// onStems gets each finished stretch's stem levels (songMap.mjs).
export async function separateStems({ manifest, device, left, right, log = null, onDevice = null, onProgress = null, onStems = null }) {
  const orch = demucsOrchestration(manifest);
  const length = left.length;
  if (log) log("loading separation models");
  const t0 = Date.now();
  const sessions = await loadDemucsSessions(manifest, device, log);
  const executionProvider = sessions.device || device;
  if (log) log(`separation models loaded on ${executionProvider} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (onDevice) onDevice(executionProvider);
  const planar = new Float32Array(2 * length);
  planar.set(left, 0);
  planar.set(right, length);
  if (log) log(`running ${orch.sources.length}-stem separation`);
  const sourceStems = await separate(planar, length, sessions, orch, {
    log,
    onProgress,
    onPower: onStems && (({ first, power }) => onStems({ from: first, levels: stemLevels(power, orch) })),
  });
  return { stems: foldStems(sourceStems, orch), device: executionProvider, model: orch.model, sampleRate: orch.sampleRate };
}

// A mel student over stereo audio at its rate (22.05 kHz): no stem audio, the
// stem mel tables straight away (stemStudent.mjs). onStems gets the song map's
// stem levels as windows settle; onProgress({ index, total }) after each window.
export async function separateWithMelStudent({
  manifest, device, left, right, log = null, onDevice = null, onProgress = null, onStems = null,
}) {
  const recipe = studentRecipe(manifest);
  const fullMono = averageMono(left, right);
  const melSession = await loadMelSession(manifest, "cpu");
  const fullMel = await runMelGraph(melSession, fullMono);
  const spec = melTableSpec(manifest);
  if (log) log(`loading the ${recipe.model} stem model`);
  const t0 = Date.now();
  const session = await loadStudentSession(manifest, device, log);
  const executionProvider = sessionDevice(session, device);
  if (log) log(`stem model loaded on ${executionProvider} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (onDevice) onDevice(executionProvider);
  const mixPower = onStems ? framePower([left, right], recipe.sampleRate, 0, left.length).power : null;
  let mapFrom = 0;
  const { mels } = await separateMelStudent({
    manifest,
    session,
    device,
    left,
    right,
    fullMel,
    channels: spec.channels,
    log,
    onWindow: ({ index, total, to, stems, frames }) => {
      if (onProgress) onProgress({ index, total });
      if (!onStems) return;
      const shown = Object.fromEntries(recipe.stems.map((name) => [name, stems[name]]));
      const step = melStemLevels({
        stems: shown, fullDb: fullMel.mel, nMels: fullMel.nMels, nFrames: frames,
        melRate: recipe.sampleRate / recipe.hop, mixPower, from: mapFrom, settled: to,
      });
      if (step.next > mapFrom) onStems({ from: mapFrom, levels: step.levels });
      mapFrom = step.next;
    },
  });
  const melTables = roundMelTables(mels, { recipe: spec.recipe, channels: spec.channels, samples: fullMono.length });
  return { melTables, fullMel, fullMono, device: executionProvider, model: recipe.model, sampleRate: recipe.sampleRate, stems: recipe.stems };
}

// The beat detector a run uses: "md" (masked-diffusion Beat This) when asked
// for and the model folder has it, else the fine-tuned Beat This.
export function beatDetectorFor(manifest, requested = null) {
  const want = requested || manifest?.stages?.beat?.detector || "beat_this";
  return want === "md" && mdStage(manifest) ? "md" : "beat_this";
}

export const BEAT_DETECTOR_IDS = Object.freeze({ beat_this: "beat_this_ft_v4_onnx", md: "md_beat_this_v1_onnx" });

// Beat This over mono audio at the beat stage's rate (22.05 kHz).
// detector: "beat_this" or "md" (see beatDetectorFor).
export async function detectTiming({
  manifest, device, mono, smooth, detector = "beat_this", log = null, onDevice = null, onSmoothingStart = null, onSmoothingError = null, onChunk = null,
}) {
  if (detector === "md") {
    return detectMdTiming({ manifest, device, mono, smooth, log, onDevice, onSmoothingStart, onSmoothingError, onChunk });
  }
  const orch = beatOrchestration(manifest);
  const sessions = await loadBeatSessions(manifest, device);
  const executionProvider = sessions.device || device;
  if (onDevice) onDevice(executionProvider);
  const detected = await detectBeats(mono, manifest, sessions, orch, {
    log, smooth, onSmoothingStart, onSmoothingError, onChunk,
  });
  const activeBeatTimes = smooth ? detected.beatTimes : detected.rawBeatTimes;
  const timingMode = smooth ? "smoothed" : "raw";
  const beats = {
    beatTimes: Float64Array.from(activeBeatTimes),
    downbeatTimes: Float64Array.from(detected.downbeatTimes),
    rawBeatTimes: Float64Array.from(detected.rawBeatTimes),
    smoothedBeatTimes: smooth ? Float64Array.from(detected.beatTimes) : new Float64Array(0),
    nLeadIn: smooth ? detected.nLeadIn : 0,
    tempoBpm: medianBpm(activeBeatTimes),
    timingMode,
    detector: "beat_this_ft_v4_onnx",
    syncLines: null,
  };
  if (log) log(`beat: using ${timingMode} timing grid (${beats.beatTimes.length} beats)`);
  return { beats, device: executionProvider, orch };
}

async function detectMdTiming({ manifest, device, mono, smooth, log, onDevice, onSmoothingStart, onSmoothingError, onChunk }) {
  const orch = beatOrchestration(manifest);
  const sessions = await loadMdBeatSessions(manifest, device, log);
  if (onDevice) onDevice(sessions.device);
  const raw = await detectMdBeats(mono, manifest, sessions, { log, onChunk });
  const detected = await finishBeats(raw.beatTimes, raw.downbeatTimes, orch, { log, smooth, onSmoothingStart, onSmoothingError });
  const activeBeatTimes = smooth ? detected.beatTimes : detected.rawBeatTimes;
  const timingMode = smooth ? "smoothed" : "raw";
  const beats = {
    beatTimes: Float64Array.from(activeBeatTimes),
    downbeatTimes: Float64Array.from(detected.downbeatTimes),
    rawBeatTimes: Float64Array.from(detected.rawBeatTimes),
    smoothedBeatTimes: smooth ? Float64Array.from(detected.beatTimes) : new Float64Array(0),
    nLeadIn: smooth ? detected.nLeadIn : 0,
    tempoBpm: medianBpm(activeBeatTimes),
    timingMode,
    detector: BEAT_DETECTOR_IDS.md,
    syncLines: null,
  };
  if (log) log(`beat (md): using ${timingMode} timing grid (${beats.beatTimes.length} beats)`);
  return { beats, device: sessions.device, orch };
}

function transcriberStageOf(manifest) {
  return manifest.stages && manifest.stages.transcriber ? manifest.stages.transcriber : {};
}

// The token format the model writes notes in: "v2" (explicit HOPO kind,
// sustains to the next note; chartEventStream.mjs) or "v1".
export function chartFormatOf(manifest) {
  if (isDrumModel(manifest)) return DRUM_INSTRUMENT;
  return transcriberStageOf(manifest).modelConfig?.chartFormat === "v2" ? "v2" : "v1";
}

// The part a model charts: "guitar", or another part's ("drums", "bass")
// from its modelConfig.instrument. Bass uses the guitar's notes and tokens,
// written in the bass track.
export const BASS_INSTRUMENT = "bass";
export function instrumentOf(manifest) {
  return String(transcriberStageOf(manifest).modelConfig?.instrument || "guitar");
}

// The channels the transcriber reads, in order: "full" is the mix, the rest are stems.
export function transcriberChannels(manifest) {
  const stage = transcriberStageOf(manifest);
  return Array.isArray(stage.channelOrder) && stage.channelOrder.length
    ? stage.channelOrder.map(String)
    : CHANNEL_ORDER;
}

function transcriberRefMixes(manifest) {
  const stage = transcriberStageOf(manifest);
  return stage.refOnlyMixes && typeof stage.refOnlyMixes === "object" ? stage.refOnlyMixes : DEFAULT_REF_ONLY_MIXES;
}

// The mel tables a model reads (see melTables.mjs): its mel recipe over these channels.
// A mel student's tables carry its name, so a new student's songs separate again.
// A student's stems the model doesn't read (folded into another channel, like
// piano into other) are stored after them, to see and hear on the Separation tab.
export function melTableSpec(manifest) {
  const channelOrder = transcriberChannels(manifest);
  const refOnlyMixes = transcriberRefMixes(manifest);
  const read = tableChannels(channelOrder, refOnlyMixes);
  const recipe = usesMelStudent(manifest) ? studentRecipe(manifest) : null;
  const listenOnly = recipe ? recipe.stems.filter((name) => !read.includes(name)) : [];
  // A folded channel (other = other + piano) is not the stem of that name, so
  // folded tables never stand in for a model that reads the stems apart.
  const folds = recipe
    ? Object.entries(recipe.stemFold).filter(([name, parts]) => read.includes(name) && parts.join(",") !== name)
    : [];
  const foldTag = folds.map(([name, parts]) => `+${name}=${parts.join("&")}`).join("");
  return {
    channelOrder,
    refOnlyMixes,
    recipe: melRecipe(transcriberStageOf(manifest)) + (recipe ? `+${recipe.model}${foldTag}` : ""),
    channels: [...read, ...listenOnly],
    listenOnly,
  };
}

// A separation's mel tables from its stems (22.05 kHz mono), made on the CPU
// so every device stores the same ones.
export async function makeMelTables({ manifest, fullMono, stemMonos, log = null }) {
  const { channelOrder, refOnlyMixes, recipe } = melTableSpec(manifest);
  const melSession = await loadMelSession(manifest, "cpu");
  return stemMelTables({ melSession, fullMono22050: fullMono, stemMonos22050: stemMonos, channelOrder, refOnlyMixes, recipe, log });
}

// A model that reads only the mix (Lite) skips separation.
export function needsStems(manifest) {
  return transcriberChannels(manifest).some((channel) => channel !== "full");
}

// The decoder's prefix bias for a header (BOS, difficulty, knobs, flags).
export async function prefixBiasMaker(manifest) {
  const transcriberStage = transcriberStageOf(manifest);
  const conditioning = transcriberStage.prefixConditioning;
  const tables = await loadTables(manifest, conditioning.file);
  const dModel = Number((transcriberStage.modelConfig && transcriberStage.modelConfig.dModel) || 512);
  const descPrefixScan = Number(conditioning.descPrefixScan || 8);
  // v1's manifest has no descriptorTokenBase, which keeps its original knob
  // lookup (see computePrefixBias); six-stem models declare the model's DESC_BASE.
  const descriptorTokenBase = Number(conditioning.descriptorTokenBase || 0);
  const prefixBiasOf = (prefixTokens) => computePrefixBias(prefixTokens, {
    descPrefixScan,
    pervasiveDifficulty: Boolean(conditioning.pervasiveDifficulty),
    pervasiveDescriptors: Boolean(conditioning.pervasiveDescriptors),
    dModel, tables, descriptorTokenBase,
  });
  return { prefixBiasOf, descPrefixScan };
}

// Mel features, prefix, then the autoregressive decode. fullMono and
// stemMonos are 22.05 kHz mono (melTables, when stored, stand in for
// stemMonos); beats carries the grid the chart is built on.
// onPartial gets the notes committed so far every few beats.
export async function transcribe({
  manifest, device, settings, knobNames,
  fullMono, stemMonos = null, melTables = null, audioDuration,
  beatTimes, resolution, offset = 0, syncLines = null,
  log = null, onDevice = null, onPartial = null, onDiffusion = null,
}) {
  if (beatDiffusionStage(manifest) && isDrumModel(manifest)) {
    return transcribeDrums({
      manifest, device, settings, fullMono, stemMonos, melTables, audioDuration,
      beatTimes, resolution, offset, syncLines, log, onDevice, onPartial, onDiffusion,
    });
  }
  if (beatDiffusionStage(manifest)) {
    return transcribeBeatDiffusion({
      manifest, device, settings, knobNames, fullMono, stemMonos, melTables, audioDuration,
      beatTimes, resolution, offset, syncLines, log, onDevice, onPartial, onDiffusion,
    });
  }
  const transcriberStage = transcriberStageOf(manifest);
  const modelConfig = (transcriberStage && transcriberStage.modelConfig) || {};
  const maxBeats = Number(modelConfig.maxBeats || 1280);
  const channelOrder = transcriberChannels(manifest);
  const refOnlyMixes = transcriberRefMixes(manifest);
  if (modelConfig.inChannels != null && Number(modelConfig.inChannels) !== channelOrder.length) {
    throw new Error(`transcription: model expects ${modelConfig.inChannels} channels but the manifest orders ${channelOrder.length}`);
  }
  const vocab = transcriberStage.vocab || {};
  // The token layout is compiled into chartEventStream.mjs; refuse a model
  // whose manifest disagrees instead of feeding it the wrong prefix ids.
  for (const key of VOCAB_KEYS) {
    if (vocab[key] != null && Number(vocab[key]) !== stream[key]) {
      throw new Error(`transcription: model vocab ${key}=${vocab[key]} does not match the engine (${stream[key]})`);
    }
  }
  const descNames = Array.isArray(vocab.DESCRIPTOR_NAMES) && vocab.DESCRIPTOR_NAMES.length
    ? vocab.DESCRIPTOR_NAMES.map(String)
    : stream.DESCRIPTOR_NAMES;
  if (descNames.join(",") !== knobNames.join(",")) {
    throw new Error(`transcription: model knobs (${descNames.join(", ")}) do not match generator knobs (${knobNames.join(", ")})`);
  }
  const descriptorTrained = Boolean(transcriberStage && transcriberStage.prefixConditioning);

  // Silence, or a clip shorter than a beat, leaves nothing to chart.
  const wholeBeats = beatTimes.findIndex((time) => time > audioDuration);
  if ((wholeBeats < 0 ? beatTimes.length : wholeBeats) < 2) {
    throw new Error("No beat was found in this audio, so there's nothing to chart. It may be silent or too short.");
  }
  const melSession = await loadMelSession(manifest, device);
  if (onDevice) onDevice(sessionDevice(melSession, device));
  const finalSyncLines = Array.isArray(syncLines) && syncLines.length
    ? syncLines
    : stream.beatsToSyncLines(beatTimes, resolution, 0.5);
  if (log) log(`transcription: building beat_mel (${beatTimes.length - 1} beats, audio ${audioDuration.toFixed(1)}s)`);
  const { beatMel, beatMask, nBeats, nFramesFinal, refDb } = await buildBeatMel({
    melSession,
    fullMono22050: fullMono,
    stemMonos22050: stemMonos,
    melTables,
    beatTimes,
    maxBeats,
    audioDuration,
    channelOrder,
    refOnlyMixes,
    log,
  });
  const beatMelShape = [1, nBeats, channelOrder.length, 80, 32];
  if (log) log(`transcription: beat_mel shape [${beatMelShape.join(", ")}] nFrames=${nFramesFinal} refDb=${refDb.toFixed(3)}`);

  const knobs = settings.knobs || {};
  const bins = descNames.map((name) => {
    const v = knobs[name];
    if (v == null) return stream.DESC_AUTO_BIN; // auto
    const n = Math.trunc(Number(v));
    if (!Number.isFinite(n)) return stream.DESC_AUTO_BIN;
    return Math.max(0, Math.min(6, n));
  });
  const prefixTokens = [stream.BOS_TOKEN, stream.difficultyToken(settings.difficulty)];
  for (let knex = 0; knex < descNames.length; knex += 1) {
    prefixTokens.push(stream.descriptorToken(knex, bins[knex]));
  }
  // Structure-marker models take solo/section flags after the knobs.
  const structure = transcriberStage.structure || null;
  const structurePrefix = stream.structurePrefixTokens(structure, { solos: settings.solos });
  prefixTokens.push(...structurePrefix);
  const { prefixBiasOf, descPrefixScan } = await prefixBiasMaker(manifest);
  const prefixBias = prefixBiasOf(prefixTokens);

  // All-Auto CFG reproduces the unguided logits exactly (cond == uncond), so
  // models that opt in skip the second decoder stream when no knob is set.
  const conditioning = transcriberStage.prefixConditioning;
  const cfgNeedsSetKnob = Boolean(conditioning && conditioning.cfgOnlyWithSetKnobs);
  const useCfg = settings.guidanceScale > 1.0 &&
    Boolean(conditioning && conditioning.pervasiveDescriptors) &&
    (!cfgNeedsSetKnob || settings.knobsActive);
  let uncondPrefixTokens = null, uncondPrefixBias = null;
  if (useCfg) {
    uncondPrefixTokens = [stream.BOS_TOKEN, stream.difficultyToken(settings.difficulty)];
    for (let knex = 0; knex < descNames.length; knex += 1) {
      uncondPrefixTokens.push(stream.descriptorToken(knex, stream.DESC_AUTO_BIN));
    }
    uncondPrefixTokens.push(...structurePrefix);
    uncondPrefixBias = prefixBiasOf(uncondPrefixTokens);
    if (log) log(`transcription: CFG w=${settings.guidanceScale} uncond prefix len ${uncondPrefixTokens.length}`);
  } else if (log) {
    log(`transcription: single-stream (no CFG; guidance=${settings.guidanceScale})`);
  }

  const encoderSession = await loadEncoderSessions(manifest, device);
  const decoderSession = await loadDecoderSession(manifest, device);
  const sessionDevices = [melSession, encoderSession, decoderSession].map((session) => sessionDevice(session, device));
  const executionProvider = sessionDevices.includes("cpu") ? "cpu" : sessionDevices[0] || device;
  if (onDevice) onDevice(executionProvider);
  const greedy = settings.temperature <= 0;
  const rng = greedy ? null : makeRng(settings.seed);
  if (log) log(`transcription: decode loop (device=${executionProvider}, requestedDevice=${device}, mode=${greedy ? "greedy" : "sampled"}, T=${settings.temperature}, top_p=${settings.topP}, seed=${settings.seed}, max_tokens=${Number(modelConfig.maxTokens || 8192)})`);

  let sequence = 0;
  const forceSolo = Boolean(structure && settings.solos && settings.forceSolo);
  const generateOptions = {
    manifest,
    encoderSession,
    decoderSession,
    beatMel,
    beatMask,
    nBeats,
    prefixTokens,
    prefixBias,
    temperature: settings.temperature,
    topP: settings.topP,
    rng,
    guidanceScale: useCfg ? settings.guidanceScale : 1.0,
    uncondPrefixTokens,
    uncondPrefixBias,
    sampleOnlyAfterPrefix: Boolean(transcriberStage.decode && transcriberStage.decode.sampleOnlyAfterPrefix),
    progressIntervalBeats: 4,
    onProgress: ({ tokens, committedBeats, totalBeats, done }) => {
      if (!onPartial || (committedBeats <= 0 && !done)) return;
      const { events, issues } = stream.decodeTokens(tokens);
      const filtered = done ? events : events.filter((e) => e.beat < committedBeats);
      const noteLines = stream.flattenNoteLines(stream.eventsToChartNotes(filtered, resolution));
      sequence += 1;
      onPartial({
        sequence,
        complete: done,
        done,
        committedBeats,
        totalBeats,
        tokenCount: tokens.length,
        eventCount: filtered.length,
        noteLineCount: noteLines.length,
        noteLines,
        decodeIssues: {
          orphanModifiers: issues.orphan_modifiers,
          orphanPositions: issues.orphan_positions,
          notesWithoutPosition: issues.notes_without_position,
          duplicatePositions: issues.duplicate_positions,
        },
        ...(sequence === 1 ? { timing: { resolution, syncLines: finalSyncLines, offset } } : {}),
      });
    },
    log,
  };
  let decodeResult;
  let forcedSolo = null;
  if (forceSolo) {
    ({ result: decodeResult, forcedSolo } = await generateWithForcedSolo(generateOptions, {
      structure,
      seed: settings.seed,
      log,
    }));
  } else {
    decodeResult = await generate(generateOptions);
  }
  const tokens = Array.from(decodeResult.tokens);
  if (log) log(`transcription: decoded ${tokens.length} tokens in ${decodeResult.stats.generationSeconds}s`);
  return {
    tokens,
    stats: decodeResult.stats,
    device: executionProvider,
    structure,
    forceSolo,
    forcedSolo,
    syncLines: finalSyncLines,
    nBeats,
    descNames,
    bins,
    descriptorTrained,
    useCfg,
    prefix: {
      cond: prefixTokens,
      uncond: uncondPrefixTokens,
      descPrefixScan,
      pervasiveDifficulty: Boolean(conditioning && conditioning.pervasiveDifficulty),
      pervasiveDescriptors: Boolean(conditioning && conditioning.pervasiveDescriptors),
    },
    featureBuild: { refDb, nFramesFinal, nBeats, maxBeats, channelOrder, beatMelShape },
  };
}

// The beat-diffusion models' transcription (beatDiffusion.mjs): same mel
// features as the transcriber, then the structure writer, the note draft and
// the revisions instead of the autoregressive decode. Same result shape as
// transcribe. Partial charts show the beats committed so far, wherever they are.
// onDiffusion gets every step for the live score (diffusionEvents below).
async function transcribeBeatDiffusion({
  manifest, device, settings, knobNames,
  fullMono, stemMonos = null, melTables = null, audioDuration,
  beatTimes, resolution, offset = 0, syncLines = null,
  log = null, onDevice = null, onPartial = null, onDiffusion = null,
}) {
  const stage = transcriberStageOf(manifest);
  const modelConfig = stage.modelConfig || {};
  const maxBeats = Number(modelConfig.maxBeats || 1280);
  const channelOrder = transcriberChannels(manifest);
  const refOnlyMixes = transcriberRefMixes(manifest);
  if (modelConfig.inChannels != null && Number(modelConfig.inChannels) !== channelOrder.length) {
    throw new Error(`transcription: model expects ${modelConfig.inChannels} channels but the manifest orders ${channelOrder.length}`);
  }
  const vocab = stage.vocab || {};
  for (const key of VOCAB_KEYS) {
    if (vocab[key] != null && Number(vocab[key]) !== stream[key]) {
      throw new Error(`transcription: model vocab ${key}=${vocab[key]} does not match the engine (${stream[key]})`);
    }
  }
  for (const [key, value] of Object.entries(LANE_VOCAB_KEYS)) {
    if (vocab[key] != null && Number(vocab[key]) !== value) {
      throw new Error(`transcription: model vocab ${key}=${vocab[key]} does not match the engine (${value})`);
    }
  }
  const descNames = (vocab.DESCRIPTOR_NAMES || stream.DESCRIPTOR_NAMES).map(String);
  if (descNames.join(",") !== knobNames.join(",")) {
    throw new Error(`transcription: model knobs (${descNames.join(", ")}) do not match generator knobs (${knobNames.join(", ")})`);
  }
  // Models trained with the NPS knob read it as the prefix's last token.
  const npsBase = vocab.NPS_BASE != null ? Number(vocab.NPS_BASE) : null;
  if (npsBase != null && vocab.NPS_AUTO_BIN != null && Number(vocab.NPS_AUTO_BIN) !== NPS_BIN_COUNT) {
    throw new Error(`transcription: model NPS bins (${vocab.NPS_AUTO_BIN}) do not match the engine (${NPS_BIN_COUNT})`);
  }

  const melSession = await loadMelSession(manifest, device);
  if (onDevice) onDevice(sessionDevice(melSession, device));
  const finalSyncLines = Array.isArray(syncLines) && syncLines.length
    ? syncLines
    : stream.beatsToSyncLines(beatTimes, resolution, 0.5);
  if (log) log(`transcription: building beat_mel (${beatTimes.length - 1} beats, audio ${audioDuration.toFixed(1)}s)`);
  const { beatMel, nBeats, nFramesFinal, refDb } = await buildBeatMel({
    melSession,
    fullMono22050: fullMono,
    stemMonos22050: stemMonos,
    melTables,
    beatTimes,
    maxBeats,
    audioDuration,
    channelOrder,
    refOnlyMixes,
    log,
  });
  const beatMelShape = [1, nBeats, channelOrder.length, 80, 32];
  const barStarts = barStartBeats(finalSyncLines, resolution, nBeats);
  // Bass: guitar notes, no structure writer (solo markers come with the notes).
  const instrument = instrumentOf(manifest);
  const live = diffusionEvents(onDiffusion, stage.structure, beatNotes, instrument);
  live.plan(nBeats, beatTimes, barStarts);
  const chartFormat = chartFormatOf(manifest);

  const knobs = settings.knobs || {};
  const bins = descNames.map((name) => {
    const v = knobs[name];
    if (v == null) return stream.DESC_AUTO_BIN;
    const n = Math.trunc(Number(v));
    return Number.isFinite(n) ? Math.max(0, Math.min(6, n)) : stream.DESC_AUTO_BIN;
  });
  const structure = stage.structure || null;
  const flags = stream.structurePrefixTokens(structure, { solos: settings.solos });
  const nps = npsBase != null ? settings.nps ?? null : null;
  if (settings.nps != null && npsBase == null && log) log("transcription: this model has no NPS knob; ignored");
  const npsTokens = (value) => (npsBase != null ? [npsBase + npsBin(value)] : []);
  // The model's prefix has no BOS; the stream it returns starts with one.
  const prefixTokens = [stream.difficultyToken(settings.difficulty), ...bins.map((b, k) => stream.descriptorToken(k, b)), ...flags, ...npsTokens(nps)];
  // With every knob on auto the two rows are the same, so guidance is skipped.
  const useCfg = settings.guidanceScale > 1.0 && (bins.some((b) => b !== stream.DESC_AUTO_BIN) || nps != null);
  const uncondPrefixTokens = useCfg
    ? [stream.difficultyToken(settings.difficulty), ...descNames.map((_, k) => stream.descriptorToken(k, stream.DESC_AUTO_BIN)), ...flags, ...npsTokens(null)]
    : null;
  if (settings.forceSolo && log) log("transcription: force-a-solo is not available for this model; ignored");

  const model = await loadBeatDiffusion(manifest, device, log);
  const executionProvider = Object.values(model.sessions).map((s) => sessionDevice(s, device)).includes("cpu")
    ? "cpu" : sessionDevice(model.sessions.head, device) || device;
  if (onDevice) onDevice(executionProvider);
  const sampler = { ...(stage.sampler || {}) };
  const greedy = settings.temperature <= 0;
  if (log) {
    log(`transcription: beat diffusion (device=${executionProvider}, ${greedy ? "greedy" : "sampled"}, T=${settings.temperature}, top_p=${settings.topP}, seed=${settings.seed}, ${useCfg ? `CFG w=${settings.guidanceScale}` : "no CFG"}${npsBase != null ? `, NPS ${nps ?? "auto"}` : ""}, draft ${sampler.draftSteps} steps, ${sampler.reviseRounds} revisions, ${barStarts.length} bars)`);
  }

  let sequence = 0;
  let lastPartialAt = 0;
  const emitPartial = ({ phase, fraction, beats }, done = false) => {
    if (!onPartial) return;
    const now = Date.now();
    if (!done && now - lastPartialAt < 400) return;
    lastPartialAt = now;
    const shown = beats ? beats.map((b) => b || []) : new Array(nBeats).fill([]);
    const { events, issues } = stream.decodeTokens(joinStream(prefixTokens, shown), { chartFormat });
    const noteLines = stream.flattenNoteLines(stream.eventsToChartNotes(events, resolution));
    sequence += 1;
    onPartial({
      sequence,
      complete: done,
      done,
      phase,
      ...(instrument !== "guitar" ? { instrument } : {}),
      committedBeats: done ? nBeats : Math.floor(fraction * nBeats),
      totalBeats: nBeats,
      tokenCount: 0,
      eventCount: events.length,
      noteLineCount: noteLines.length,
      noteLines,
      decodeIssues: {
        orphanModifiers: issues.orphan_modifiers,
        orphanPositions: issues.orphan_positions,
        notesWithoutPosition: issues.notes_without_position,
        duplicatePositions: issues.duplicate_positions,
      },
      ...(sequence === 1 ? { timing: { resolution, syncLines: finalSyncLines, offset } } : {}),
    });
  };

  const t0 = Date.now();
  const audioStates = await encodeAudio(model.sessions, beatMel, nBeats, channelOrder.length);
  const decoder = new BeatDiffusionDecoder(model);
  let tokens;
  try {
    tokens = await decoder.generate({
      audioStates,
      nBeats,
      prefix: prefixTokens,
      uncondPrefix: uncondPrefixTokens,
      guidanceScale: useCfg ? settings.guidanceScale : 1.0,
      temperature: settings.temperature,
      topP: settings.topP,
      rng: makeRng(settings.seed),
      barStarts,
      ...sampler,
      gumbelScale: greedy ? 0 : sampler.gumbelScale,
      onProgress: (progress) => emitPartial(progress),
      onDetail: live.detail,
    });
  } finally {
    disposeGpuTensor(audioStates);
  }
  live.done();
  const elapsed = Math.round((Date.now() - t0) / 10) / 100;
  if (log) log(`transcription: ${tokens.length} tokens in ${elapsed}s (graph calls ${JSON.stringify(decoder.calls)})`);
  emitPartial({ phase: "done", fraction: 1, beats: null }, true);
  return {
    tokens,
    ...(instrument !== "guitar" ? { instrument } : {}),
    stats: { generationSeconds: elapsed, nTokens: tokens.length, nBeats },
    device: executionProvider,
    structure,
    forceSolo: false,
    forcedSolo: null,
    syncLines: finalSyncLines,
    nBeats,
    descNames,
    bins,
    descriptorTrained: true,
    useCfg,
    prefix: { cond: prefixTokens, uncond: uncondPrefixTokens },
    featureBuild: { refDb, nFramesFinal, nBeats, maxBeats, channelOrder, beatMelShape },
  };
}

// The drum model's transcription: the same mel features and diffusion loop as
// transcribeBeatDiffusion, notes lane only, prefix [DIFF] (no knobs, no CFG).
// Same result shape; tokens hold drum hits (drumTokens.mjs), and the result's
// instrument says so.
async function transcribeDrums({
  manifest, device, settings,
  fullMono, stemMonos = null, melTables = null, audioDuration,
  beatTimes, resolution, offset = 0, syncLines = null,
  log = null, onDevice = null, onPartial = null, onDiffusion = null,
}) {
  const stage = transcriberStageOf(manifest);
  const modelConfig = stage.modelConfig || {};
  const maxBeats = Number(modelConfig.maxBeats || 1280);
  const channelOrder = transcriberChannels(manifest);
  const refOnlyMixes = transcriberRefMixes(manifest);
  if (modelConfig.inChannels != null && Number(modelConfig.inChannels) !== channelOrder.length) {
    throw new Error(`transcription: model expects ${modelConfig.inChannels} channels but the manifest orders ${channelOrder.length}`);
  }
  const vocab = stage.vocab || {};
  for (const [key, value] of Object.entries(DRUM_VOCAB_KEYS)) {
    if (vocab[key] != null && Number(vocab[key]) !== value) {
      throw new Error(`transcription: drum model vocab ${key}=${vocab[key]} does not match the engine (${value})`);
    }
  }
  const melSession = await loadMelSession(manifest, device);
  if (onDevice) onDevice(sessionDevice(melSession, device));
  const finalSyncLines = Array.isArray(syncLines) && syncLines.length
    ? syncLines
    : stream.beatsToSyncLines(beatTimes, resolution, 0.5);
  if (log) log(`transcription: building beat_mel (${beatTimes.length - 1} beats, audio ${audioDuration.toFixed(1)}s)`);
  const { beatMel, nBeats, nFramesFinal, refDb } = await buildBeatMel({
    melSession, fullMono22050: fullMono, stemMonos22050: stemMonos, melTables,
    beatTimes, maxBeats, audioDuration, channelOrder, refOnlyMixes, log,
  });
  const beatMelShape = [1, nBeats, channelOrder.length, 80, 32];
  const barStarts = barStartBeats(finalSyncLines, resolution, nBeats);
  const live = diffusionEvents(onDiffusion, null, drumBoardNotes, DRUM_INSTRUMENT);
  live.plan(nBeats, beatTimes, barStarts);
  const prefixTokens = [drumDifficultyToken(settings.difficulty)];

  const model = await loadBeatDiffusion(manifest, device, log);
  const executionProvider = Object.values(model.sessions).map((s) => sessionDevice(s, device)).includes("cpu")
    ? "cpu" : sessionDevice(model.sessions.head, device) || device;
  if (onDevice) onDevice(executionProvider);
  const sampler = { ...(stage.sampler || {}) };
  delete sampler.temperature;
  delete sampler.topP;
  const greedy = settings.temperature <= 0;
  if (log) {
    log(`transcription: drum beat diffusion (device=${executionProvider}, ${greedy ? "greedy" : "sampled"}, T=${settings.temperature}, top_p=${settings.topP}, seed=${settings.seed}, draft ${sampler.draftSteps} steps, ${sampler.reviseRounds} revisions, ${barStarts.length} bars)`);
  }

  let sequence = 0;
  let lastPartialAt = 0;
  const emitPartial = ({ phase, fraction, beats }, done = false) => {
    if (!onPartial) return;
    const now = Date.now();
    if (!done && now - lastPartialAt < 400) return;
    lastPartialAt = now;
    const shown = beats ? beats.map((b) => b || []) : [];
    const noteLines = drumNoteLines(shown, resolution);
    sequence += 1;
    onPartial({
      sequence,
      complete: done,
      done,
      phase,
      instrument: DRUM_INSTRUMENT,
      committedBeats: done ? nBeats : Math.floor(fraction * nBeats),
      totalBeats: nBeats,
      tokenCount: 0,
      eventCount: drumHitCount(shown),
      noteLineCount: noteLines.length,
      noteLines,
      decodeIssues: { orphanModifiers: 0, orphanPositions: 0, notesWithoutPosition: 0, duplicatePositions: 0 },
      ...(sequence === 1 ? { timing: { resolution, syncLines: finalSyncLines, offset } } : {}),
    });
  };

  const t0 = Date.now();
  const audioStates = await encodeAudio(model.sessions, beatMel, nBeats, channelOrder.length);
  const decoder = new BeatDiffusionDecoder(model);
  let tokens;
  let finalBeats = null;
  try {
    tokens = await decoder.generate({
      audioStates,
      nBeats,
      prefix: prefixTokens,
      temperature: settings.temperature,
      topP: settings.topP,
      rng: makeRng(settings.seed),
      barStarts,
      ...sampler,
      gumbelScale: greedy ? 0 : sampler.gumbelScale,
      onProgress: (progress) => emitPartial(progress),
      onDetail: live.detail,
    });
    finalBeats = splitDrumStream(tokens);
  } finally {
    disposeGpuTensor(audioStates);
  }
  live.done();
  const elapsed = Math.round((Date.now() - t0) / 10) / 100;
  if (log) log(`transcription: ${tokens.length} tokens, ${drumHitCount(finalBeats)} hits in ${elapsed}s (graph calls ${JSON.stringify(decoder.calls)})`);
  emitPartial({ phase: "done", fraction: 1, beats: finalBeats }, true);
  return {
    tokens,
    instrument: DRUM_INSTRUMENT,
    stats: { generationSeconds: elapsed, nTokens: tokens.length, nBeats },
    device: executionProvider,
    structure: null,
    forceSolo: false,
    forcedSolo: null,
    syncLines: finalSyncLines,
    nBeats,
    descNames: [],
    bins: [],
    descriptorTrained: false,
    useCfg: false,
    prefix: { cond: prefixTokens, uncond: null },
    featureBuild: { refDb, nFramesFinal, nBeats, maxBeats, channelOrder, beatMelShape },
  };
}

// The live score's events, small enough to stream: the beat grid first, then
// the structure as it is written (batched), every draft and redraw step (the
// beats committed, and every still-hidden beat's proposal with its
// confidence), and each revision's check and picked bars.
// instrument: "drums" puts the live board in its drum mode (notesOf =
// drumBoardNotes).
function diffusionEvents(onDiffusion, structure, notesOf = beatNotes, instrument = "guitar") {
  if (!onDiffusion) return { plan() {}, detail: null, done() {} };
  let sent = 0;
  let lastLayoutAt = 0;
  const round2 = (x) => Math.round(x * 100) / 100;
  return {
    plan(nBeats, beatTimes, barStarts) {
      onDiffusion({
        kind: "plan",
        nBeats,
        beatTimes: Array.from(beatTimes.slice(0, nBeats + 1), (t) => Math.round(t * 1000) / 1000),
        bars: barStarts,
        sectionTypes: Array.isArray(structure?.SECTION_TYPES) ? structure.SECTION_TYPES.map(String) : null,
        instrument,
      });
    },
    detail(event) {
      if (event.kind === "layout") {
        const now = Date.now();
        if (event.written < event.total && now - lastLayoutAt < 90) return;
        lastLayoutAt = now;
        onDiffusion({
          kind: "layout",
          from: sent,
          marks: event.lanes.slice(sent, event.written).map(laneMarks),
          stars: laneStarPhrases(event.lanes.slice(0, event.written)).map(([first, , lastBeat]) => [first, lastBeat + 1]),
        });
        sent = event.written;
      } else if (event.kind === "step") {
        const committed = new Set(event.committed);
        const set = [];
        const ghosts = [];
        event.hidden.forEach((beat, k) => {
          if (committed.has(beat)) set.push([beat, notesOf(event.sampled[k])]);
          else ghosts.push([beat, notesOf(event.sampled[k]), round2(event.confidence[k])]);
        });
        onDiffusion({ kind: "step", round: event.round, step: event.step, total: event.total, set, ghosts });
      } else {
        onDiffusion(event);
      }
    },
    done() {
      onDiffusion({ kind: "done" });
    },
  };
}

// Where a chart stops short of the song: the model reads at most maxBeats
// beats and writes at most maxTokens tokens. Returns the warnings for the
// take's chart validation (none when the whole song was charted) and, when
// short, the audio second the chart ends at.
export function chartLengthWarnings({ manifest, tokens, nBeats, beatTimes, audioDuration }) {
  const maxTokens = Number(transcriberStageOf(manifest).modelConfig?.maxTokens || 8192);
  const beatsInAudio = beatTimes.findIndex((time) => time > audioDuration);
  const songBeats = (beatsInAudio < 0 ? beatTimes.length : beatsInAudio) - 1;
  let decodedBeats = 0;
  for (const token of tokens) if (token === stream.BEAT_TOKEN) decodedBeats += 1;
  const outOfTokens = tokens.length >= maxTokens && tokens[tokens.length - 1] !== stream.EOS_TOKEN && decodedBeats < nBeats;
  const chartedBeats = outOfTokens ? decodedBeats : nBeats;
  if (!(chartedBeats < songBeats)) return { warnings: [], chartedUntil: null };
  const chartedUntil = beatTimes[chartedBeats];
  const clock = `${Math.floor(chartedUntil / 60)}:${String(Math.floor(chartedUntil % 60)).padStart(2, "0")}`;
  return {
    warnings: [
      `Only the first ${chartedBeats} of ${songBeats} beats were charted (to ${clock}): ` +
      (outOfTokens ? `the model writes at most ${maxTokens} tokens.` : `the model reads at most ${nBeats} beats.`),
    ],
    chartedUntil,
  };
}

// Tokens -> .chart text on the transcription's tempo map.
// chartFormat: the model's (chartFormatOf).
// instrument "bass" writes the notes in the bass track (e.g. ExpertDoubleBass)
// with their solo markers; sections belong to the song, so they're left out.
export function chartFromTokens({ tokens, structure, nBeats, resolution, syncLines, offset = 0, metadata, difficulty, chartFormat = "v1", instrument = "guitar" }) {
  if (chartFormat === DRUM_INSTRUMENT) {
    const beats = splitDrumStream(tokens);
    const { text, noteLineCount } = drumChartText(beats, { ...metadata, difficulty, resolution, syncLines, offset });
    return {
      text,
      noteLineCount,
      // [beat, position, [kick, red, yellow, blue, green]] per hit
      events: beats.flatMap((beat, b) => drumBeatHits(beat).map(([pos, hit]) => [b, pos, hit])),
      issues: { orphan_modifiers: 0, orphan_positions: 0, notes_without_position: 0, duplicate_positions: 0, details: [] },
      structureMarks: { solos: [], sections: [] },
    };
  }
  const { events, issues } = stream.decodeTokens(tokens, { chartFormat });
  const rows = stream.eventsToChartNotes(events, resolution);
  const structureMarks = stream.decodeStructure(tokens, structure);
  const bass = instrument === BASS_INSTRUMENT;
  if (bass) structureMarks.sections = [];
  const { trackEvents, globalEvents } = stream.structureChartLines(structureMarks, resolution, nBeats);
  if (structure && structure.STAR_START_TOKEN != null) {
    structureMarks.starPower = decodeStarPower(tokens);
    trackEvents.push(...starPowerChartLines(structureMarks.starPower, resolution));
  }
  const { text, noteLineCount } = stream.writeChartText(rows, {
    ...metadata,
    difficulty,
    resolution,
    syncLines,
    offset,
    globalEvents,
    trackEvents,
    ...(bass ? { track: partTrackSection(BASS_INSTRUMENT, difficulty) } : {}),
  });
  return { text, noteLineCount, events, issues, structureMarks };
}
