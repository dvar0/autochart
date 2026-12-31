// The generation pipeline both engines run: separate stems, find the beats,
// transcribe, write the chart. Inputs and outputs are plain arrays; decoding
// audio, caching, files and progress events stay with the caller (the desktop
// engine in engine/bin, the browser engine in engine/web).

import { demucsOrchestration } from "./manifest.mjs";
import { createGraphSession, loadTables, sessionDevice } from "./runtime.mjs";
import { loadDemucsSessions, separate, foldStems } from "./demucsSeparate.mjs";
import { beatOrchestration, loadBeatSessions, detectBeats, finishBeats, medianBpm } from "./beatDetect.mjs";
import { mdStage, loadMdBeatSessions, detectMdBeats } from "./mdBeat.mjs";
import { CHANNEL_ORDER, DEFAULT_REF_ONLY_MIXES, loadMelSession, runMelGraph, buildBeatMel, stemMelTables } from "./buildBeatMel.mjs";
import { melRecipe, tableChannels, roundMelTables } from "./melTables.mjs";
import { computePrefixBias } from "./prefixTables.mjs";
import { loadEncoderSessions, loadDecoderSession, runEncoder, generate, generateLong, makeRng, disposeGpuTensor } from "./transcribe.mjs";
import { generateWithForcedSolo } from "./forceSolo.mjs";
import * as stream from "./chartEventStream.mjs";
import { BEAT_DIFFUSION_ROLES, BeatDiffusionDecoder, beatDiffusionStage, encodeAudio, encodeAudioOutputs, generateWindowed, loadBeatDiffusion } from "./beatDiffusion.mjs";
import { EV_SECTION, EV_SOLO_START, SECTION_ROLES, audioFeatures, eventCounts, loadSectionModel, sectionModelStage, v2Lane, writeSections, writeSectionsWindowed } from "./sectionModel.mjs";
import { LANE_VOCAB_KEYS, barStartBeats, beatNotes, decodeStarPower, joinStream, laneMarks, laneStarPhrases, mergeLanes, splitBeatStream, starPowerChartLines } from "./beatLanes.mjs";
import { readBeatDiffusionStream, readChartStream, encodeStream, spliceTrackNotes } from "./chartTokens.mjs";
import { loadFimDecoderSession, inpaint as runFimInpaint, fillEvents } from "./inpaint.mjs";
import { stemLevels, framePower, melStemLevels } from "./songMap.mjs";
import { separateMelStems, melStemsRecipe, loadMelStemsSession, usesMelStems } from "./melStems.mjs";
import { averageMono } from "./resample.mjs";
import { partTrackSection } from "../../../shared/chartWriter.js";
import { barTicksFromSyncLines, placeInstrumentStarPower } from "../../../shared/starPowerRules.js";
import { sourceChartBeatGrid } from "../chartTiming.mjs";
import { NPS_BIN_COUNT, SOURCE_CHART_DETECTOR, npsBin } from "../transcriberSettings.mjs";
import {
  DRUM_INSTRUMENT, drumVocabKeys, drumBeatHits, drumBoardNotes, drumChartText, drumHitCount,
  drumNoteLines, drumPrefixTokens, drumRegionLines, readDrumBeatDiffusionStream, spliceDrumTrackNotes,
  mergeFillLane, splitDrumStream, splitFillLane, swapHitCymbals,
} from "./drumTokens.mjs";
import {
  VOCAL_INSTRUMENT, VOCAL_VOCAB_KEYS, splitVocalStream, vocalBoardNotes, vocalChartText, vocalGrid, vocalNoteCount,
  vocalSourceToken,
} from "./vocalTokens.mjs";
import { isVocalLmModel, lmEvents, writeVocalTake } from "./vocalLm.mjs";
import {
  MAX_LONG_SONG_BEATS, centeredWindow, groupHoles, sliceBeatMel, shiftBarStarts,
  windowParams, windowSchedule,
} from "./slidingWindow.mjs";

export { MAX_LONG_SONG_BEATS };

export const TRANSCRIBER_RATE = 22050;
const VOCAB_KEYS = ["DIFF_BASE", "DESC_BASE", "N_DESCRIPTORS", "DESCRIPTOR_BIN_COUNT", "VOCAB_SIZE"];
const ZERO_DECODE_ISSUES = Object.freeze({ orphanModifiers: 0, orphanPositions: 0, notesWithoutPosition: 0, duplicatePositions: 0 });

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

// A mel stem model over stereo audio at its rate (22.05 kHz): no stem audio, the
// stem mel tables straight away (melStems.mjs). onStems gets the song map's
// stem levels as windows settle; onProgress({ index, total }) after each window.
export async function separateWithMelStems({
  manifest, device, left, right, log = null, onDevice = null, onProgress = null, onStems = null,
}) {
  const recipe = melStemsRecipe(manifest);
  const fullMono = averageMono(left, right);
  const melSession = await loadMelSession(manifest, "cpu");
  const fullMel = await runMelGraph(melSession, fullMono);
  const spec = melTableSpec(manifest);
  if (log) log(`loading the ${recipe.model} stem model`);
  const t0 = Date.now();
  const session = await loadMelStemsSession(manifest, device, log);
  const executionProvider = sessionDevice(session, device);
  if (log) log(`stem model loaded on ${executionProvider} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (onDevice) onDevice(executionProvider);
  const mixPower = onStems ? framePower([left, right], recipe.sampleRate, 0, left.length).power : null;
  let mapFrom = 0;
  const { mels } = await separateMelStems({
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

// Whether a model has the fine-tuned Beat This graphs (the newer models get
// them as an optional component).
export function hasBeatThis(manifest) {
  return Object.values(manifest?.graphs || {}).some((graph) => graph?.role === "beat-core");
}

// The beat detector a run uses: the one asked for (or the model's default,
// stages.beat.detector), when the model has it, else the one it has:
// "md" (masked-diffusion Beat This) or "beat_this" (the fine-tuned Beat This).
export function beatDetectorFor(manifest, requested = null) {
  const want = requested || manifest?.stages?.beat?.detector || "beat_this";
  const has = { md: Boolean(mdStage(manifest)), beat_this: hasBeatThis(manifest) };
  if (want === "md" ? has.md : has.beat_this) return want === "md" ? "md" : "beat_this";
  if (has.md) return "md";
  return "beat_this";
}

export const BEAT_DETECTOR_IDS = Object.freeze({ beat_this: "beat_this_ft_v4_onnx", md: "md_beat_this_v1_onnx" });

function detectedBeats(detected, { smooth, detector }) {
  const activeBeatTimes = smooth ? detected.beatTimes : detected.rawBeatTimes;
  return {
    beatTimes: Float64Array.from(activeBeatTimes),
    downbeatTimes: Float64Array.from(detected.downbeatTimes),
    rawBeatTimes: Float64Array.from(detected.rawBeatTimes),
    smoothedBeatTimes: smooth ? Float64Array.from(detected.beatTimes) : new Float64Array(0),
    nLeadIn: smooth ? detected.nLeadIn : 0,
    tempoBpm: medianBpm(activeBeatTimes),
    timingMode: smooth ? "smoothed" : "raw",
    detector,
    syncLines: null,
  };
}

// Timing straight from an imported chart's [SyncTrack], shared by desktop and web.
export function sourceChartBeats(chartText, audioDuration) {
  const grid = sourceChartBeatGrid(chartText, { audioDuration });
  const beatTimes = Float64Array.from(grid.beatTimes);
  return {
    beatTimes,
    downbeatTimes: Float64Array.from(grid.downbeatTimes),
    rawBeatTimes: beatTimes,
    smoothedBeatTimes: new Float64Array(0),
    nLeadIn: 0,
    tempoBpm: medianBpm(beatTimes),
    timingMode: "source-chart",
    detector: SOURCE_CHART_DETECTOR,
    syncLines: grid.syncLines,
    resolution: grid.resolution,
    offset: grid.offset,
  };
}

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
  const beats = detectedBeats(detected, { smooth, detector: BEAT_DETECTOR_IDS.beat_this });
  if (log) log(`beat: using ${beats.timingMode} timing grid (${beats.beatTimes.length} beats)`);
  return { beats, device: executionProvider, orch };
}

async function detectMdTiming({ manifest, device, mono, smooth, log, onDevice, onSmoothingStart, onSmoothingError, onChunk }) {
  const orch = beatOrchestration(manifest);
  const sessions = await loadMdBeatSessions(manifest, device, log);
  if (onDevice) onDevice(sessions.device);
  const raw = await detectMdBeats(mono, manifest, sessions, { log, onChunk });
  const detected = await finishBeats(raw.beatTimes, raw.downbeatTimes, orch, { log, smooth, onSmoothingStart, onSmoothingError });
  const beats = detectedBeats(detected, { smooth, detector: BEAT_DETECTOR_IDS.md });
  if (log) log(`beat (md): using ${beats.timingMode} timing grid (${beats.beatTimes.length} beats)`);
  return { beats, device: sessions.device, orch };
}

function transcriberStageOf(manifest) {
  return manifest.stages && manifest.stages.transcriber ? manifest.stages.transcriber : {};
}

// The token format the guitar and bass models write notes in: "v2" (explicit
// HOPO kind, sustains to the next note; chartEventStream.mjs) or "v1".
export function chartFormatOf(manifest) {
  return transcriberStageOf(manifest).modelConfig?.chartFormat === "v2" ? "v2" : "v1";
}

// The part a model charts, from its modelConfig.instrument: "guitar", "bass",
// "drums" or "vocals". Bass uses the guitar's notes and tokens, written in the
// bass track (GUITAR_LANE_PARTS); drums and vocals have their own (SINGLE_LANE_PARTS).
// The graph a device probe loads to see where the transcription can run.
export function transcriberProbeRole(manifest) {
  if (isVocalLmModel(manifest)) return "lm-text-head";
  return beatDiffusionStage(manifest) ? BEAT_DIFFUSION_ROLES.audio : "transcriber-encoder";
}

export const BASS_INSTRUMENT = "bass";
export const GUITAR_INSTRUMENT = "guitar";
export function instrumentOf(manifest) {
  return String(transcriberStageOf(manifest).modelConfig?.instrument || GUITAR_INSTRUMENT);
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
// A mel stem model's tables carry its name, so a new stem model's songs separate again.
// A stem model's stems the note model doesn't read (folded into another channel, like
// piano into other) are stored after them, to see and hear on the Separation tab.
export function melTableSpec(manifest) {
  const channelOrder = transcriberChannels(manifest);
  const refOnlyMixes = transcriberRefMixes(manifest);
  const read = tableChannels(channelOrder, refOnlyMixes);
  const recipe = usesMelStems(manifest) ? melStemsRecipe(manifest) : null;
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

// The one answer to "can this model inpaint, and by which path": "beat-diffusion",
// "fim", or null. Beat diffusion covers the guitar (structure lane in beat
// format), the bass (no structure lane, markers inline in the notes) and the
// drums (beat-lane format, fill lane per beat). The catalog's
// capabilities.inpaint says the same for the UI.
export function inpaintModeOf(manifest, { allowFim = true } = {}) {
  if (beatDiffusionStage(manifest)) {
    const modelConfig = transcriberStageOf(manifest).modelConfig || {};
    const instrument = instrumentOf(manifest);
    const beatLanes = (modelConfig.laneFormat || "beat") === "beat";
    if (instrument === GUITAR_INSTRUMENT && modelConfig.structureLane !== false && beatLanes) return "beat-diffusion";
    if (instrument === BASS_INSTRUMENT) return "beat-diffusion";
    if (instrument === DRUM_INSTRUMENT && beatLanes) return "beat-diffusion";
  }
  return allowFim && transcriberStageOf(manifest).fim ? "fim" : null;
}

export function requireInpaintMode(manifest, { allowFim = true, label = null } = {}) {
  const mode = inpaintModeOf(manifest, { allowFim });
  if (!mode) throw new Error(label ? `${label} can't regenerate part of a chart.` : "inpaint isn't available for this model");
  return mode;
}

function validateChannels(modelConfig, channelOrder) {
  if (modelConfig.inChannels != null && Number(modelConfig.inChannels) !== channelOrder.length) {
    throw new Error(`transcription: model expects ${modelConfig.inChannels} channels but the manifest orders ${channelOrder.length}`);
  }
}

function validateVocab(vocab, expected, label = "") {
  const prefix = label ? `${label} model` : "model";
  for (const [key, value] of Object.entries(expected)) {
    if (vocab[key] != null && Number(vocab[key]) !== value) {
      throw new Error(`transcription: ${prefix} vocab ${key}=${vocab[key]} does not match the engine (${value})`);
    }
  }
}

function resolveDescriptorNames(vocab, knobNames) {
  const descNames = Array.isArray(vocab.DESCRIPTOR_NAMES) && vocab.DESCRIPTOR_NAMES.length
    ? vocab.DESCRIPTOR_NAMES.map(String)
    : stream.DESCRIPTOR_NAMES;
  if (descNames.join(",") !== knobNames.join(",")) {
    throw new Error(`transcription: model knobs (${descNames.join(", ")}) do not match generator knobs (${knobNames.join(", ")})`);
  }
  return descNames;
}

function knobBinsOf(descNames, primary, fallback = null) {
  return descNames.map((name) => {
    const raw = primary?.[name] != null ? primary[name] : fallback?.[name];
    if (raw == null) return stream.DESC_AUTO_BIN;
    const n = Math.trunc(Number(raw));
    return Number.isFinite(n) ? Math.max(0, Math.min(6, n)) : stream.DESC_AUTO_BIN;
  });
}

function resolveSyncLines(syncLines, beatTimes, resolution) {
  return Array.isArray(syncLines) && syncLines.length
    ? syncLines
    : stream.beatsToSyncLines(beatTimes, resolution, 0.5);
}

function beatDiffusionDevice(model, device) {
  return Object.values(model.sessions).map((s) => sessionDevice(s, device)).includes("cpu")
    ? "cpu"
    : sessionDevice(model.sessions.head, device) || device;
}

function samplerForRun(stage) {
  const sampler = { ...(stage.sampler || {}) };
  delete sampler.temperature;
  delete sampler.topP;
  return sampler;
}

function beatDiffusionPrefix({ difficulty, descNames, bins, structure, solos, npsBase, nps, guidanceScale }) {
  const flags = stream.structurePrefixTokens(structure, { solos });
  const npsTokens = (value) => (npsBase != null ? [npsBase + npsBin(value)] : []);
  // The model's prefix has no BOS; the stream it returns starts with one.
  const prefixTokens = [stream.difficultyToken(difficulty), ...bins.map((b, k) => stream.descriptorToken(k, b)), ...flags, ...npsTokens(nps)];
  // With every knob on auto the two rows are the same, so guidance is skipped.
  const useCfg = guidanceScale > 1.0 && (bins.some((b) => b !== stream.DESC_AUTO_BIN) || nps != null);
  const uncondPrefixTokens = useCfg
    ? [stream.difficultyToken(difficulty), ...descNames.map((_, k) => stream.descriptorToken(k, stream.DESC_AUTO_BIN)), ...flags, ...npsTokens(null)]
    : null;
  return { prefixTokens, useCfg, uncondPrefixTokens };
}

// Bar spans in ticks -> sorted, merged beat holes inside the song.
function regionsToHoles(regions, resolution, nBeats) {
  const holes = [];
  const spans = (Array.isArray(regions) ? regions : [])
    .map((r) => [Math.max(0, Math.floor(Number(r.startTick) / resolution)), Math.min(nBeats, Math.ceil(Number(r.endTick) / resolution))])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .sort((x, y) => x[0] - y[0]);
  for (const span of spans) {
    const last = holes[holes.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else holes.push(span.slice());
  }
  if (!holes.length) throw new Error("Pick bars inside the song to regenerate.");
  return holes;
}

function makePartialEmitter({ onPartial, nBeats, resolution, syncLines, offset, instrument = "guitar" }) {
  let sequence = 0;
  let lastPartialAt = 0;
  return (progress, done, contentOf) => {
    if (!onPartial) return;
    const now = Date.now();
    // a windowed run flags each window's end so the board sees the boundary
    // even inside the throttle window
    const unthrottled = done || progress.windowDone === true;
    if (!unthrottled && now - lastPartialAt < 400) return;
    lastPartialAt = now;
    const { eventCount, noteLines = [], decodeIssues = ZERO_DECODE_ISSUES } = contentOf(progress);
    sequence += 1;
    onPartial({
      sequence,
      complete: done,
      done,
      phase: progress.phase,
      ...(instrument !== "guitar" ? { instrument } : {}),
      // a windowed run reports the real write front; anything else keeps the
      // share of the whole run
      committedBeats: done
        ? nBeats
        : (Number.isFinite(progress.front) ? Math.floor(progress.front) : Math.floor(progress.fraction * nBeats)),
      totalBeats: nBeats,
      tokenCount: 0,
      eventCount,
      noteLineCount: noteLines.length,
      noteLines,
      decodeIssues,
      ...(sequence === 1 ? { timing: { resolution, syncLines, offset } } : {}),
    });
  };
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
  if (settings.inpaint) requireInpaintMode(manifest, { allowFim: false });
  if (isVocalLmModel(manifest)) {
    return transcribeVocalLm({
      manifest, device, settings, fullMono, stemMonos, melTables, audioDuration,
      beatTimes, resolution, offset, syncLines, log, onDevice, onPartial, onDiffusion,
    });
  }
  if (beatDiffusionStage(manifest) && SINGLE_LANE_PARTS[instrumentOf(manifest)]) {
    return transcribeSingleLane({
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
  validateChannels(modelConfig, channelOrder);
  const vocab = transcriberStage.vocab || {};
  // The token layout is compiled into chartEventStream.mjs; refuse a model
  // whose manifest disagrees instead of feeding it the wrong prefix ids.
  validateVocab(vocab, Object.fromEntries(VOCAB_KEYS.map((key) => [key, stream[key]])));
  const descNames = resolveDescriptorNames(vocab, knobNames);
  const descriptorTrained = Boolean(transcriberStage && transcriberStage.prefixConditioning);

  // Silence, or a clip shorter than a beat, leaves nothing to chart.
  const wholeBeats = beatTimes.findIndex((time) => time > audioDuration);
  if ((wholeBeats < 0 ? beatTimes.length : wholeBeats) < 2) {
    throw new Error("No beat was found in this audio, so there's nothing to chart. It may be silent or too short.");
  }
  const sampleOnlyAfterPrefix = Boolean(transcriberStage.decode && transcriberStage.decode.sampleOnlyAfterPrefix);
  // A song longer than the model reads charts through sliding windows
  // (generateLong) when the model's decode allows it; v1's prefix sampling
  // can't be continued, so it keeps the model's own beat clamp.
  const songBeats = wholeBeats < 0 ? beatTimes.length - 1 : wholeBeats - 1;
  const longSong = sampleOnlyAfterPrefix && songBeats > maxBeats;
  const melSession = await loadMelSession(manifest, device);
  if (onDevice) onDevice(sessionDevice(melSession, device));
  const finalSyncLines = resolveSyncLines(syncLines, beatTimes, resolution);
  if (log) log(`transcription: building beat_mel (${beatTimes.length - 1} beats, audio ${audioDuration.toFixed(1)}s)`);
  const { beatMel, beatMask, nBeats, nFramesFinal, refDb } = await buildBeatMel({
    melSession,
    fullMono22050: fullMono,
    stemMonos22050: stemMonos,
    melTables,
    beatTimes,
    maxBeats: longSong ? MAX_LONG_SONG_BEATS : maxBeats,
    audioDuration,
    channelOrder,
    refOnlyMixes,
    log,
  });
  const beatMelShape = [1, nBeats, channelOrder.length, 80, 32];
  if (log) log(`transcription: beat_mel shape [${beatMelShape.join(", ")}] nFrames=${nFramesFinal} refDb=${refDb.toFixed(3)}`);

  const bins = knobBinsOf(descNames, settings.knobs);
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
  let forceSolo = Boolean(structure && settings.solos && settings.forceSolo);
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
  if (longSong) {
    if (forceSolo && log) log("transcription: force-a-solo is not available for a song this long; charting without one");
    // The report must not claim a solo was forced: the windowed decode has no
    // single pass to place one in.
    forceSolo = false;
    decodeResult = await generateLong({ ...generateOptions, log });
  } else if (forceSolo) {
    ({ result: decodeResult, forcedSolo } = await generateWithForcedSolo(generateOptions, {
      structure,
      seed: settings.seed,
      log,
    }));
  } else {
    decodeResult = await generate(generateOptions);
  }
  // A dense song under the beat limit can still run past the model's token
  // budget: continue from what the first pass committed, window by window.
  if (!longSong && !forceSolo && sampleOnlyAfterPrefix) {
    const maxTokens = Number(modelConfig.maxTokens || 8192);
    const soFar = Array.from(decodeResult.tokens);
    if (soFar.length >= maxTokens && soFar[soFar.length - 1] !== stream.EOS_TOKEN) {
      const decodedBeats = soFar.reduce((n, t) => (t === stream.BEAT_TOKEN ? n + 1 : n), 0);
      if (decodedBeats < nBeats) {
        if (log) log(`transcription: the chart ran past the model's ${maxTokens} tokens at beat ${decodedBeats}; continuing in windows`);
        decodeResult = await generateLong({ ...generateOptions, initialTokens: soFar, log });
      }
    }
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

// A model folder with a section model (sectionModel.mjs) writes the structure
// with it instead of the note model's writer: best of `takes` sampled takes
// (one greedy take when the notes are greedy). It reads the audio encoder's
// audio_encoded output. Off with settings.sectionModel false, and for songs
// longer than it reads.
async function sectionLaneWriter({ manifest, settings, structure, sampler, nBeats, barStarts, greedy, log }) {
  const spec = sectionModelStage(manifest);
  if (!spec || !structure || settings.sectionModel === false) return null;
  if ((sampler.structureOrder || "first") !== "first") return null;
  if (nBeats > Number(spec.maxBeats || 1280)) {
    if (log) log(`transcription: ${nBeats} beats is over the section model's ${spec.maxBeats}; the note model writes the sections`);
    return null;
  }
  const encoder = Object.values(manifest.graphs || {}).find((g) => g.role === "beat-diffusion-audio-encoder");
  if (!encoder?.outputs?.some((o) => o.name === "audio_encoded")) {
    if (log) log("transcription: the audio encoder has no audio_encoded output; the note model writes the sections");
    return null;
  }
  const model = await loadSectionModel(manifest, log);
  const own = spec.sampler || {};
  return async (encoded) => {
    const t0 = Date.now();
    const { feats, n, d } = audioFeatures(encoded);
    const out = await writeSections(model, {
      feats, n, d,
      bars: barStarts,
      difficulty: settings.difficulty,
      takes: greedy ? 1 : Number(own.takes ?? 32),
      temperature: greedy ? 0 : Number(own.temperature ?? 0.8),
      topP: Number(own.topP ?? 1.0),
      rng: greedy ? null : makeRng((Number(settings.seed) + 0x5ec7) >>> 0),
      dropSolos: settings.solos === false,
    });
    if (log) {
      const c = eventCounts(out.events);
      log(`transcription: section model: ${c.sections} sections, ${c.solos} solos, ${c.starPower} star power phrases (take ${out.picked + 1} of ${out.takes.length}, ${((Date.now() - t0) / 1000).toFixed(2)}s)`);
    }
    return out;
  };
}

// The section model's lanes for a song longer than it reads: the same
// eligibility as sectionLaneWriter, but the S3 windowed writer (one pass over
// the song, window by window, with global form hints). Returns
// { lanes, noteLanes } or null when the note model's own writer runs instead.
async function longSongSectionLanes({ manifest, settings, structure, sampler, nBeats, barStarts, greedy, model, beatMel, channelOrder, log }) {
  const spec = sectionModelStage(manifest);
  if (!spec || !structure || settings.sectionModel === false) return null;
  if ((sampler.structureOrder || "first") !== "first") return null;
  const encoder = Object.values(manifest.graphs || {}).find((g) => g.role === "beat-diffusion-audio-encoder");
  if (!encoder?.outputs?.some((o) => o.name === "audio_encoded")) return null;
  const own = spec.sampler || {};
  const t0 = Date.now();
  const out = await writeSectionsWindowed(await loadSectionModel(manifest, log), {
    audio: model.sessions,
    beatMel,
    channels: channelOrder.length,
    nBeats,
    barStarts,
    difficulty: settings.difficulty,
    takes: greedy ? 1 : Number(own.takes ?? 32),
    temperature: greedy ? 0 : Number(own.temperature ?? 0.8),
    topP: Number(own.topP ?? 1.0),
    rng: greedy ? null : makeRng((Number(settings.seed) + 0x5ec7) >>> 0),
    dropSolos: settings.solos === false,
    log,
  });
  if (log) {
    log(`transcription: windowed section model: ${out.counts.sections} sections, ${out.counts.solos} solos, ` +
      `${out.counts.starPower} star power phrases over ${out.windows.length} windows (${((Date.now() - t0) / 1000).toFixed(2)}s)`);
  }
  return out;
}

// The graphs a guitar model's section model needs to write a song's sections
// on their own (songSections), or null when the model can't: no section
// model, or an audio encoder without the audio_encoded output it reads.
export function songSectionRoles(manifest) {
  if (!beatDiffusionStage(manifest) || !sectionModelStage(manifest) || instrumentOf(manifest) !== GUITAR_INSTRUMENT) return null;
  const encoder = Object.values(manifest.graphs || {}).find((g) => g.role === BEAT_DIFFUSION_ROLES.audio);
  if (!encoder?.outputs?.some((o) => o.name === "audio_encoded")) return null;
  return ["transcriber-mel", BEAT_DIFFUSION_ROLES.audio, ...Object.values(SECTION_ROLES)];
}

// A song's sections from a guitar model's section model alone, for a drums,
// bass or vocals take on a song no guitar take charts: that model's mel
// features from the part run's mel tables and beats, its audio encoder, then
// the section model at Expert with its own takes and temperature. Its solos
// and star power are left out. Returns [{ timeSec, name }] in the run's audio
// time, or null when the song is longer than the section model reads.
export async function songSections({
  manifest, device, fullMono, melTables, audioDuration,
  beatTimes, resolution, syncLines = null, seed = 0, log = null,
}) {
  const spec = sectionModelStage(manifest);
  const stage = transcriberStageOf(manifest);
  const maxBeats = Number(spec.maxBeats || 1280);
  const wholeBeats = beatTimes.findIndex((time) => time > audioDuration);
  const songBeats = wholeBeats < 0 ? beatTimes.length - 1 : wholeBeats - 1;
  const longSong = songBeats > maxBeats;
  const channelOrder = transcriberChannels(manifest);
  const melSession = await loadMelSession(manifest, device);
  const { beatMel, nBeats } = await buildBeatMel({
    melSession,
    fullMono22050: fullMono,
    stemMonos22050: null,
    melTables,
    beatTimes,
    maxBeats: longSong
      ? MAX_LONG_SONG_BEATS
      : Math.min(maxBeats, Number(stage.modelConfig?.maxBeats || 1280)),
    audioDuration,
    channelOrder,
    refOnlyMixes: transcriberRefMixes(manifest),
    log,
  });
  // Its outputs stay on the CPU: the section model reads audio_encoded there.
  const audio = await createGraphSession(manifest, BEAT_DIFFUSION_ROLES.audio, { device, log });
  const model = await loadSectionModel(manifest, log);
  const own = spec.sampler || {};
  const t0 = Date.now();
  const bars = barStartBeats(resolveSyncLines(syncLines, beatTimes, resolution), resolution, nBeats);
  const out = longSong
    ? await writeSectionsWindowed(model, {
        audio: { audio },
        beatMel,
        channels: channelOrder.length,
        nBeats,
        barStarts: bars,
        difficulty: "expert",
        takes: Number(own.takes ?? 32),
        temperature: Number(own.temperature ?? 0.8),
        topP: Number(own.topP ?? 1.0),
        rng: makeRng((Number(seed) + 0x5ec7) >>> 0),
        log,
      })
    : await (async () => {
        const { encoded } = await encodeAudioOutputs({ audio }, beatMel, nBeats, channelOrder.length);
        if (!encoded || (encoded.location && encoded.location !== "cpu")) throw new Error("sections: the audio encoder gave no audio_encoded on the CPU");
        const { feats, n, d } = audioFeatures(encoded);
        return writeSections(model, {
          feats, n, d,
          bars,
          difficulty: "expert",
          takes: Number(own.takes ?? 32),
          temperature: Number(own.temperature ?? 0.8),
          topP: Number(own.topP ?? 1.0),
          rng: makeRng((Number(seed) + 0x5ec7) >>> 0),
        });
      })();
  const types = (stage.structure?.SECTION_TYPES || []).map(String);
  const marks = out.events
    .filter(([token, beat]) => token >= EV_SECTION && token < EV_SOLO_START && beat < nBeats && types[token - EV_SECTION])
    .map(([token, beat]) => [beat, types[token - EV_SECTION]]);
  // Named as a guitar take's chart names them ("Chorus 2").
  const { globalEvents } = stream.structureChartLines({ sections: marks }, resolution);
  const list = marks.map(([beat], i) => ({
    timeSec: Math.round(beatTimes[beat] * 1000) / 1000,
    name: globalEvents[i].text.match(/section ([^"]+)"/)[1],
  }));
  if (log) log(`sections: section model wrote ${list.length} sections (${longSong ? `${out.windows.length} windows` : `take ${out.picked + 1} of ${out.takes.length}`}, ${((Date.now() - t0) / 1000).toFixed(2)}s)`);
  return list;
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
  validateChannels(modelConfig, channelOrder);
  const vocab = stage.vocab || {};
  validateVocab(vocab, Object.fromEntries(VOCAB_KEYS.map((key) => [key, stream[key]])));
  validateVocab(vocab, LANE_VOCAB_KEYS);
  const descNames = resolveDescriptorNames(vocab, knobNames);
  // Models trained with the NPS knob read it as the prefix's last token.
  const npsBase = vocab.NPS_BASE != null ? Number(vocab.NPS_BASE) : null;
  if (npsBase != null && vocab.NPS_AUTO_BIN != null && Number(vocab.NPS_AUTO_BIN) !== NPS_BIN_COUNT) {
    throw new Error(`transcription: model NPS bins (${vocab.NPS_AUTO_BIN}) do not match the engine (${NPS_BIN_COUNT})`);
  }

  const melSession = await loadMelSession(manifest, device);
  if (onDevice) onDevice(sessionDevice(melSession, device));
  const finalSyncLines = resolveSyncLines(syncLines, beatTimes, resolution);
  if (log) log(`transcription: building beat_mel (${beatTimes.length - 1} beats, audio ${audioDuration.toFixed(1)}s)`);
  const wholeBeats = beatTimes.findIndex((time) => time > audioDuration);
  const songBeats = wholeBeats < 0 ? beatTimes.length - 1 : wholeBeats - 1;
  const longSong = songBeats > maxBeats;
  const { beatMel, nBeats, nFramesFinal, refDb } = await buildBeatMel({
    melSession,
    fullMono22050: fullMono,
    stemMonos22050: stemMonos,
    melTables,
    beatTimes,
    maxBeats: longSong ? MAX_LONG_SONG_BEATS : maxBeats,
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

  // Inpainting (dev/test): refill the holes of an existing chart's tokens with
  // this song's audio (eligibility already checked in transcribe).
  const inpaint = settings.inpaint || null;
  let inpaintParts = null;
  if (inpaint) {
    if (modelConfig.structureLane === false) {
      // bass: no structure lane, the markers sit inline in the note tokens
      const notes = splitDrumStream(inpaint.tokens || []);
      if (notes.length !== nBeats) {
        throw new Error(
          `inpaint: the chart's ${notes.length} beats don't match this song's ${nBeats}; ` +
          "the tokens must come from a take of the same audio and timing"
        );
      }
      inpaintParts = { notes, lanes: new Array(nBeats).fill(null) };
    } else {
      inpaintParts = splitBeatStream(inpaint.tokens || []);
      if (inpaintParts.notes.length !== nBeats) {
        throw new Error(
          `inpaint: the chart's ${inpaintParts.notes.length} beats don't match this song's ${nBeats}; ` +
          "the tokens must come from a take of the same audio and timing"
        );
      }
    }
  }

  const bins = knobBinsOf(descNames, settings.knobs);
  const structure = stage.structure || null;
  const nps = npsBase != null ? settings.nps ?? null : null;
  if (settings.nps != null && npsBase == null && log) log("transcription: this model has no NPS knob; ignored");
  const { prefixTokens, useCfg, uncondPrefixTokens } = beatDiffusionPrefix({
    difficulty: settings.difficulty, descNames, bins, structure, solos: settings.solos, npsBase, nps, guidanceScale: settings.guidanceScale,
  });
  if (settings.forceSolo && log) log("transcription: force-a-solo is not available for this model; ignored");

  const model = await loadBeatDiffusion(manifest, device, log);
  const executionProvider = beatDiffusionDevice(model, device);
  if (onDevice) onDevice(executionProvider);
  // the take's own temperature and top-p, not the model's defaults
  const sampler = samplerForRun(stage);
  const greedy = settings.temperature <= 0;
  // inpainting keeps the chart's own structure, so no lane writer runs; a
  // long song's lanes come from the windowed section model instead
  const laneWriter = inpaint || longSong ? null : await sectionLaneWriter({ manifest, settings, structure, sampler, nBeats, barStarts, greedy, log });
  if (log) {
    log(`transcription: beat diffusion (device=${executionProvider}, ${greedy ? "greedy" : "sampled"}, T=${settings.temperature}, top_p=${settings.topP}, seed=${settings.seed}, ${useCfg ? `CFG w=${settings.guidanceScale}` : "no CFG"}${npsBase != null ? `, NPS ${nps ?? "auto"}` : ""}, draft ${sampler.draftSteps} steps, ${sampler.reviseRounds} revisions, ${barStarts.length} bars)`);
  }

  const sendPartial = makePartialEmitter({ onPartial, nBeats, resolution, syncLines: finalSyncLines, offset, instrument });
  const emitPartial = (progress, done = false) => sendPartial(progress, done, ({ beats }) => {
    const shown = beats ? beats.map((b) => b || []) : new Array(nBeats).fill([]);
    const { events, issues } = stream.decodeTokens(joinStream(prefixTokens, shown), { chartFormat });
    return {
      eventCount: events.length,
      noteLines: stream.flattenNoteLines(stream.eventsToChartNotes(events, resolution)),
      decodeIssues: {
        orphanModifiers: issues.orphan_modifiers,
        orphanPositions: issues.orphan_positions,
        notesWithoutPosition: issues.notes_without_position,
        duplicatePositions: issues.duplicate_positions,
      },
    };
  });

  const t0 = Date.now();
  const decoder = new BeatDiffusionDecoder(model);
  let tokens;
  if (longSong) {
    // a song past the model's beat limit: windows, one bar-aligned window at
    // a time, the structure written by the windowed section model when the
    // model has one (or the model's own writer per window when not)
    const lanes = inpaint ? null : await longSongSectionLanes({
      manifest, settings, structure, sampler, nBeats, barStarts, greedy,
      model, beatMel, channelOrder, log,
    });
    const { windowSize, overlap } = windowParams(nBeats, { windowSize: 1024, overlap: 512, lookahead: 0 }, maxBeats);
    const windows = windowSchedule(nBeats, { windowSize, overlap, lookahead: 0 });
    if (log) log(`transcription: ${nBeats} beats over the model's ${maxBeats}; ${windows.length} windows of ${windowSize} beats (overlap ${overlap})`);
    tokens = await generateWindowed(decoder, {
      sessions: model.sessions,
      beatMel,
      channels: channelOrder.length,
      nBeats,
      windows,
      prefix: prefixTokens,
      uncondPrefix: uncondPrefixTokens,
      guidanceScale: useCfg ? settings.guidanceScale : 1.0,
      temperature: settings.temperature,
      topP: settings.topP,
      rng: makeRng(settings.seed),
      barStarts,
      ...(lanes ? { lanes: lanes.lanes, conditionLanes: lanes.noteLanes } : {}),
      ...(inpaint ? {
        notes: inpaintParts.notes,
        lanes: inpaintParts.lanes,
        conditionLanes: sectionModelStage(manifest) ? v2Lane(inpaintParts.lanes) : inpaintParts.lanes,
        holes: Array.isArray(inpaint.holes) ? inpaint.holes : [],
      } : {}),
      ...sampler,
      gumbelScale: greedy ? 0 : sampler.gumbelScale,
      onProgress: (progress) => emitPartial(progress),
      onDetail: live.detail,
      log,
    });
  } else {
  const { states: audioStates, encoded } = await encodeAudioOutputs(model.sessions, beatMel, nBeats, channelOrder.length);
  try {
    const decodeOptions = {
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
    };
    tokens = inpaint
      ? await decoder.inpaint({
          ...decodeOptions,
          notes: inpaintParts.notes,
          lanes: inpaintParts.lanes,
          // the notes are charted in the lane the model trained on when a
          // section model wrote the markers
          conditionLanes: sectionModelStage(manifest) ? v2Lane(inpaintParts.lanes) : inpaintParts.lanes,
          holes: Array.isArray(inpaint.holes) ? inpaint.holes : [],
        })
      : await decoder.generate({
          ...decodeOptions,
          laneWriter: laneWriter && (() => laneWriter(encoded)),
        });
  } finally {
    disposeGpuTensor(audioStates);
  }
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

// Regenerate (inpaint) bar spans of an existing chart on the chart's own tempo
// map. Shared by the desktop and browser hosts for both fill-in-the-middle
// (Fretformer 2 / Lite) and beat-diffusion models: both build the beat grid
// and mel features, turn tick regions into merged beat holes, run `tries`
// candidates with 150 ms throttled progress, pick the best try per hole, and
// return the spliced chart alongside every region's tries and scores.
export async function inpaintChart({
  manifest, device, settings, knobs = {}, knobNames, seed = settings.seed,
  chartText, difficulty, regions, tries = 1, swapCymbals = false,
  fullMono, melTables = null, label = null,
  log = null, onDevice = null, onProgress = null,
}) {
  const mode = requireInpaintMode(manifest, { label });
  if (!Number.isInteger(tries) || tries < 1 || tries > 8) {
    throw new Error(`inpaint: tries must be an integer from 1 to 8 (got ${tries})`);
  }
  const stage = transcriberStageOf(manifest);
  const modelConfig = stage.modelConfig || {};
  const structure = stage.structure || null;
  const channelOrder = transcriberChannels(manifest);
  const refOnlyMixes = transcriberRefMixes(manifest);
  const vocab = stage.vocab || {};
  const instrument = instrumentOf(manifest);
  const structureLane = modelConfig.structureLane !== false;
  let descNames = null;
  if (mode === "beat-diffusion" && instrument !== DRUM_INSTRUMENT) {
    validateVocab(vocab, LANE_VOCAB_KEYS);
    descNames = resolveDescriptorNames(vocab, knobNames);
  }

  const audioDuration = fullMono.length / TRANSCRIBER_RATE;
  const grid = sourceChartBeatGrid(chartText, { audioDuration });
  const resolution = grid.resolution;
  const beatTimes = Float64Array.from(grid.beatTimes);
  const melSession = await loadMelSession(manifest, device);
  const modelMaxBeats = Number(modelConfig.maxBeats || 1280);
  const gridWholeBeats = beatTimes.findIndex((time) => time > audioDuration);
  const gridSongBeats = gridWholeBeats < 0 ? beatTimes.length - 1 : gridWholeBeats - 1;
  // a chart longer than the model reads regenerates window by window: one
  // centered bar-aligned window around each hole (or span of holes)
  const longSong = gridSongBeats > modelMaxBeats;
  const { beatMel, beatMask, nBeats } = await buildBeatMel({
    melSession,
    fullMono22050: fullMono,
    stemMonos22050: {},
    melTables,
    beatTimes,
    maxBeats: longSong ? MAX_LONG_SONG_BEATS : modelMaxBeats,
    audioDuration,
    channelOrder,
    refOnlyMixes,
    log,
  });

  const holes = regionsToHoles(regions, resolution, nBeats);
  const holeBeats = holes.map(([a, b]) => b - a);
  const totalWork = holeBeats.reduce((sum, n) => sum + n, 0) * tries;
  const regionOf = (hole, data) => ({
    startTick: hole[0] * resolution,
    endTick: hole[1] * resolution,
    ...(Array.isArray(data) ? { noteLines: data } : data),
  });
  let lastSent = 0;
  const shouldSend = (force = false) => {
    if (!onProgress) return false;
    const now = Date.now();
    if (!force && now - lastSent < 150) return false;
    lastSent = now;
    return true;
  };

  let executionProvider;
  let regionsOut;
  let holesOut;
  if (mode === "beat-diffusion") {
    const finalSyncLines = resolveSyncLines(grid.syncLines, beatTimes, resolution);
    const barStarts = barStartBeats(finalSyncLines, resolution, nBeats);

    // The prefix and the chart as the model sees it: guitar and bass read
    // their notes track (bass: the DoubleBass one, no structure lane, the
    // markers inline in the notes) with the knob prefix; drums read the drum
    // stream (a fill lane per beat for v7) with the drum flag prefix.
    let prefixTokens;
    let useCfg = false;
    let uncondPrefixTokens = null;
    let chartFormat = null;
    let tokenFormat = null;
    let read;
    let condLanes = null;
    if (instrument === DRUM_INSTRUMENT) {
      validateVocab(vocab, SINGLE_LANE_PARTS[DRUM_INSTRUMENT].vocabKeysFor(stage), DRUM_INSTRUMENT);
      tokenFormat = drumTokenFormatOf(manifest);
      prefixTokens = SINGLE_LANE_PARTS[DRUM_INSTRUMENT].prefixTokens({ ...settings, difficulty }, stage);
      read = readDrumBeatDiffusionStream(chartText, difficulty, { nBeats, prefix: prefixTokens, tokenFormat, swapCymbals });
      condLanes = read.lanes;
    } else {
      const npsBase = vocab.NPS_BASE != null ? Number(vocab.NPS_BASE) : null;
      const bins = knobBinsOf(descNames, knobs, settings.knobs);
      const nps = npsBase != null ? (settings.nps ?? null) : null;
      ({ prefixTokens, useCfg, uncondPrefixTokens } = beatDiffusionPrefix({
        difficulty, descNames, bins, structure, solos: settings.solos, npsBase, nps, guidanceScale: settings.guidanceScale,
      }));
      chartFormat = chartFormatOf(manifest);
      read = readBeatDiffusionStream(chartText, difficulty, { nBeats, prefix: prefixTokens, structure, part: instrument, structureLane });
      if (log) log(`inpaint: read the chart back as ${nBeats} beats, ${holes.length} span(s)${read.lost.starSkipsClipped ? `, ${read.lost.starSkipsClipped} star power skip(s) clipped` : ""}`);
      // the notes are charted in the lane the model trained on when a section
      // model wrote the markers
      condLanes = structureLane ? (sectionModelStage(manifest) ? v2Lane(read.lanes) : read.lanes) : null;
    }

    const model = await loadBeatDiffusion(manifest, device, log);
    executionProvider = beatDiffusionDevice(model, device);
    if (onDevice) onDevice(executionProvider);
    const sampler = samplerForRun(stage);
    const greedy = settings.temperature <= 0;

    // A try's hole regions: decode the whole refilled chart (v2 HOPO kinds
    // and holds resolve against the notes around each hole), keep each hole's
    // beats. Drums: the hole's instants as note lines plus its roll/swell
    // phrases.
    const linesOf = instrument === DRUM_INSTRUMENT
      ? (tokens) => {
          const beats = splitDrumStream(tokens);
          return holes.map(([start, end]) => drumRegionLines(beats, start, end, resolution, tokenFormat, { swapCymbals }));
        }
      : (tokens) => {
          const { events } = stream.decodeTokens(tokens, { chartFormat });
          return holes.map(([start, end]) => stream.flattenNoteLines(
            stream.eventsToChartNotes(events.filter((e) => e.beat >= start && e.beat < end), resolution),
          ));
        };
    const tryLines = [];
    const trySeams = [];
    let shown = holes.map(() => (instrument === DRUM_INSTRUMENT ? { noteLines: [], phraseLines: [] } : []));
    const send = (tryIndex, fraction, lines) => {
      if (!shouldSend(fraction >= 1)) return;
      if (lines) shown = lines;
      onProgress({
        done: Math.min(totalWork, Math.round(totalWork * ((tryIndex + fraction) / tries))),
        total: totalWork,
        hole: 0,
        holes: holes.length,
        candidate: tryIndex,
        candidates: tries,
        regions: holes.map((hole, h) => regionOf(hole, shown[h])),
      });
    };

    const t0 = Date.now();
    const decoder = new BeatDiffusionDecoder(model);
    // A long chart regenerates one centered bar-aligned window per group of
    // holes (all the holes that fit one window share it), with generous chart
    // context on both sides of each hole.
    const regenWindows = longSong ? (() => {
      const W = windowParams(nBeats, { windowSize: 1024, overlap: 0, lookahead: 0 }, modelMaxBeats).windowSize;
      return groupHoles(holes, nBeats, W, { context: 128 }).map((group) => ({
        ...centeredWindow(group.spanStart, group.spanEnd, nBeats, W, { context: 128 }),
        group,
      }));
    })() : null;
    // A window's refilled chart as note lines for the hole [lo, hi) of its
    // window: the beats shifted back to the song's own (global) ticks.
    const windowLinesOf = instrument === DRUM_INSTRUMENT
      ? (tokens, win, lo, hi) => drumRegionLines(
          new Array(win.offset).fill([]).concat(splitDrumStream(tokens)),
          win.offset + lo, win.offset + hi, resolution, tokenFormat, { swapCymbals },
        )
      : (tokens, win, lo, hi) => {
          const { events } = stream.decodeTokens(tokens, { chartFormat });
          const shifted = events.map((e) => ({ ...e, beat: e.beat + win.offset }));
          return stream.flattenNoteLines(stream.eventsToChartNotes(
            shifted.filter((e) => e.beat >= win.offset + lo && e.beat < win.offset + hi), resolution,
          ));
        };
    const emptyHoleLines = () => (instrument === DRUM_INSTRUMENT ? { noteLines: [], phraseLines: [] } : []);
    let audioStates = null;
    const windowStates = new Map();
    try {
      if (regenWindows) {
        if (log) log(`inpaint: ${nBeats} beats over the model's ${modelMaxBeats}; ${regenWindows.length} window(s) around ${holes.length} span(s), ${tries} tries each, seed ${seed}, device ${executionProvider}`);
        for (const [wi, win] of regenWindows.entries()) {
          windowStates.set(wi, await encodeAudio(
            model.sessions,
            sliceBeatMel(beatMel, channelOrder.length, win.offset, win.winLen),
            win.winLen,
            channelOrder.length,
          ));
        }
      } else {
        audioStates = (await encodeAudioOutputs(model.sessions, beatMel, nBeats, channelOrder.length)).states;
        if (log) log(`inpaint: ${holes.length} span(s) over ${nBeats} beats, ${tries} tries each, seed ${seed}, device ${executionProvider}`);
      }
      for (let k = 0; k < tries; k += 1) {
        if (!regenWindows) {
          const { tokens, holeScores } = await decoder.inpaintScored({
          audioStates,
          nBeats,
          prefix: prefixTokens,
          uncondPrefix: uncondPrefixTokens,
          guidanceScale: useCfg ? settings.guidanceScale : 1.0,
          temperature: settings.temperature,
          topP: settings.topP,
          rng: makeRng((Number(seed) + k) >>> 0),
          barStarts,
          notes: read.notes,
          lanes: read.lanes,
          conditionLanes: condLanes,
          holes,
          ...sampler,
          gumbelScale: greedy ? 0 : sampler.gumbelScale,
          onProgress: ({ fraction, beats }) => {
            if (!beats) return;
            const mergedBeats = instrument === DRUM_INSTRUMENT
              ? (structureLane ? beats.map((b, i) => mergeFillLane(b || [], read.lanes[i])) : beats.map((b) => b || []))
              : (structureLane ? mergeLanes(beats.map((b) => b || []), read.lanes) : beats.map((b) => b || []));
            send(k, fraction, linesOf(joinStream(prefixTokens, mergedBeats)));
          },
        });
        tryLines.push(linesOf(tokens));
        trySeams.push(holeScores);
        send(k, 1, tryLines[tryLines.length - 1]);
        } else {
          // windowed: each window runs its own tries for the holes it holds
          tryLines.push(holes.map(emptyHoleLines));
          trySeams.push(new Array(holes.length).fill(-Infinity));
          for (const [wi, win] of regenWindows.entries()) {
            const localHoles = [];
            for (const hole of win.group.holes) {
              const lo = Math.max(win.offset, hole.start) - win.offset;
              const hi = Math.min(win.offset + win.winLen, hole.end) - win.offset;
              if (hi > lo) localHoles.push([lo, hi, hole.i]);
            }
            if (!localHoles.length) continue;
            const winNotes = read.notes.slice(win.offset, win.offset + win.winLen);
            const winLanes = read.lanes ? read.lanes.slice(win.offset, win.offset + win.winLen) : null;
            const winCond = condLanes ? condLanes.slice(win.offset, win.offset + win.winLen) : winLanes;
            const { tokens, holeScores } = await decoder.inpaintScored({
              audioStates: windowStates.get(wi),
              nBeats: win.winLen,
              prefix: prefixTokens,
              uncondPrefix: uncondPrefixTokens,
              guidanceScale: useCfg ? settings.guidanceScale : 1.0,
              temperature: settings.temperature,
              topP: settings.topP,
              rng: makeRng((Number(seed) + k) >>> 0),
              barStarts: shiftBarStarts(barStarts, win.offset, win.winLen),
              notes: winNotes,
              lanes: winLanes,
              conditionLanes: winCond,
              holes: localHoles.map(([lo, hi]) => [lo, hi]),
              ...sampler,
              gumbelScale: greedy ? 0 : sampler.gumbelScale,
              onProgress: ({ fraction }) => send(k, fraction, tryLines[k]),
            });
            localHoles.forEach(([lo, hi, gi], hIdx) => {
              trySeams[k][gi] = holeScores[hIdx];
              tryLines[k][gi] = windowLinesOf(tokens, win, lo, hi);
            });
            send(k, 1, tryLines[k]);
          }
          send(k, 1, tryLines[k]);
        }
      }
    } finally {
      disposeGpuTensor(audioStates);
      for (const states of windowStates.values()) disposeGpuTensor(states);
    }
    const chosen = holes.map((_, h) => {
      let best = 0;
      for (let k = 1; k < tries; k += 1) if (trySeams[k][h] > trySeams[best][h]) best = k;
      return best;
    });
    if (log) log(`inpaint: ${tries} tries in ${((Date.now() - t0) / 1000).toFixed(1)}s (graph calls ${JSON.stringify(decoder.calls)})`);
    regionsOut = holes.map(([start, end], h) => ({
      startTick: start * resolution,
      endTick: end * resolution,
      chosen: chosen[h],
      tries: tryLines.map((data, k) => (instrument === DRUM_INSTRUMENT
        ? { noteLines: data[h].noteLines, phraseLines: data[h].phraseLines, seam: trySeams[k][h] }
        : { noteLines: data[h], seam: trySeams[k][h] })),
    }));
    holesOut = holes.map(([startBeat, endBeat], h) => ({
      startBeat,
      endBeat,
      chosen: chosen[h],
      seams: trySeams.map((seams) => seams[h]),
    }));
  } else {
    const parsed = readChartStream(chartText, difficulty, {
      sectionTypes: structure ? structure.SECTION_TYPES : [],
      sectionLabels: stage.fim.sectionLabels,
    });
    const { prefixBiasOf } = await prefixBiasMaker(manifest);
    const encoderSession = await loadEncoderSessions(manifest, device);
    const session = await loadFimDecoderSession(manifest, device);
    executionProvider = sessionDevice(session, device);
    if (onDevice) onDevice(executionProvider);

    // Chosen fills so far, so progress shows finished holes beside the one being written.
    const kept = [];
    const linesOf = (fillTokens, startBeat) =>
      stream.flattenNoteLines(stream.eventsToChartNotes(fillEvents(fillTokens, startBeat), resolution));
    let decoded;
    if (!longSong) {
    const tokens = encodeStream(parsed.events, nBeats, {
      difficulty,
      solos: parsed.solos,
      sections: parsed.sections,
      structure,
      sectionFlag: Boolean(structure && structure.mode === "solo_sections"),
    });
    const encoderCtx = await runEncoder(encoderSession, beatMel, beatMask, nBeats);
    try {
      if (log) log(`inpaint: ${holes.length} span(s) over ${nBeats} beats, ${tries} tries each, seed ${seed}, device ${executionProvider}`);
      decoded = await runFimInpaint({
        manifest,
        session,
        encoderCtx,
        nBeats,
        tokens,
        holes,
        knobs,
        knobNames,
        makePrefixBias: prefixBiasOf,
        guidanceScale: settings.guidanceScale,
        temperature: Number(stage.fim.temperature ?? settings.temperature),
        topP: Number(stage.fim.topP ?? settings.topP),
        rng: makeRng(seed),
        candidates: tries,
        onProgress: ({ hole, candidate, beats, fill }) => {
          if (!shouldSend()) return;
          const before = holeBeats.slice(0, hole).reduce((sum, n) => sum + n, 0) * tries;
          onProgress({
            done: before + candidate * holeBeats[hole] + beats,
            total: totalWork,
            hole,
            holes: holes.length,
            candidate,
            candidates: tries,
            regions: [...kept, regionOf(holes[hole], linesOf(fill, holes[hole][0]))],
          });
        },
        onHole: (fill) => kept.push(regionOf([fill.startBeat, fill.endBeat], linesOf(fill.fills[fill.chosen], fill.startBeat))),
        log,
      });
    } finally {
      for (const t of [encoderCtx.alignedMemory, encoderCtx.crossK, encoderCtx.crossV, encoderCtx.memInvalid]) disposeGpuTensor(t);
    }
    regionsOut = decoded.holes.map((hole) => ({
      startTick: hole.startBeat * resolution,
      endTick: hole.endBeat * resolution,
      chosen: hole.chosen,
      tries: hole.fills.map((fill, i) => ({ noteLines: linesOf(fill, hole.startBeat), seam: hole.seams[i] })),
    }));
    holesOut = decoded.holes.map(({ startBeat, endBeat, chosen, seams, cfg, bins }) => ({ startBeat, endBeat, chosen, seams, cfg, bins }));
    } else {
      // A chart longer than the model reads: one centered bar-aligned window
      // per group of holes, the fill-in-the-middle run on the window's own
      // tokens and encoder states, the chosen fills spliced back by beat.
      const W = windowParams(nBeats, { windowSize: 1024, overlap: 0, lookahead: 0 }, modelMaxBeats).windowSize;
      const groups = groupHoles(holes, nBeats, W, { context: 256 });
      if (log) log(`inpaint: ${nBeats} beats over the model's ${modelMaxBeats}; ${groups.length} window(s) around ${holes.length} span(s), ${tries} tries each, seed ${seed}, device ${executionProvider}`);
      const sectionFlag = Boolean(structure && structure.mode === "solo_sections");
      const fillsByHole = new Map();
      for (const group of groups) {
        const win = centeredWindow(group.spanStart, group.spanEnd, nBeats, W, { context: 256 });
        const localEvents = parsed.events
          .filter((e) => e.beat >= win.offset && e.beat < win.offset + win.winLen)
          .map((e) => ({ ...e, beat: e.beat - win.offset }));
        // A solo or section still running at the window's first beat is
        // restated there. Shifting a start that falls before the window leaves
        // a negative beat encodeStream never writes, so the window would see
        // an end with no start, or no section at all.
        const localSolos = parsed.solos
          .map(([start, end]) => {
            let s = start - win.offset;
            let e = end == null ? null : end - win.offset;
            if (s < 0 && (e == null || e > 0)) s = 0;
            if (e != null && e > win.winLen) e = null;
            return [s, e];
          })
          .filter(([start, end]) => start >= 0 && start < win.winLen && (end == null || end > start));
        const localSections = parsed.sections
          .filter(([beat]) => beat > win.offset && beat < win.offset + win.winLen)
          .map(([beat, type]) => [beat - win.offset, type]);
        const running = parsed.sections.filter(([beat]) => beat <= win.offset).sort((a, b) => a[0] - b[0]).at(-1);
        if (running && !localSections.some(([beat]) => beat === 0)) localSections.unshift([0, running[1]]);
        const winTokens = encodeStream(localEvents, win.winLen, {
          difficulty,
          solos: localSolos,
          sections: localSections,
          structure,
          sectionFlag,
        });
        const localHoles = group.holes.map((hole) => [
          Math.max(0, hole.start - win.offset),
          Math.min(win.winLen, hole.end - win.offset),
        ]);
        const winCtx = await runEncoder(
          encoderSession,
          sliceBeatMel(beatMel, channelOrder.length, win.offset, win.winLen),
          beatMask.subarray(win.offset, win.offset + win.winLen),
          win.winLen,
        );
        let winDecoded;
        try {
          winDecoded = await runFimInpaint({
            manifest,
            session,
            encoderCtx: winCtx,
            nBeats: win.winLen,
            tokens: winTokens,
            holes: localHoles,
            knobs,
            knobNames,
            makePrefixBias: prefixBiasOf,
            guidanceScale: settings.guidanceScale,
            temperature: Number(stage.fim.temperature ?? settings.temperature),
            topP: Number(stage.fim.topP ?? settings.topP),
            rng: makeRng(seed),
            candidates: tries,
            onProgress: ({ hole, candidate, beats, fill }) => {
              if (!shouldSend()) return;
              const gi = group.holes[hole].i;
              onProgress({
                done: Math.min(totalWork, Math.round(totalWork * ((candidate + beats / Math.max(1, holeBeats[gi])) / (tries * holes.length)))),
                total: totalWork,
                hole: gi,
                holes: holes.length,
                candidate,
                candidates: tries,
                regions: [...kept, regionOf(holes[gi], linesOf(fill, holes[gi][0]))],
              });
            },
            log,
          });
        } finally {
          for (const t of [winCtx.alignedMemory, winCtx.crossK, winCtx.crossV, winCtx.memInvalid]) disposeGpuTensor(t);
        }
        winDecoded.holes.forEach((fill, hIdx) => {
          const gi = group.holes[hIdx].i;
          const global = { ...fill, startBeat: holes[gi][0], endBeat: holes[gi][1] };
          fillsByHole.set(gi, global);
          kept.push(regionOf(holes[gi], linesOf(fill.fills[fill.chosen], holes[gi][0])));
        });
      }
      regionsOut = holes.map((hole, gi) => {
        const fill = fillsByHole.get(gi);
        return {
          startTick: fill.startBeat * resolution,
          endTick: fill.endBeat * resolution,
          chosen: fill.chosen,
          tries: fill.fills.map((f, i) => ({ noteLines: linesOf(f, fill.startBeat), seam: fill.seams[i] })),
        };
      });
      holesOut = holes.map((hole, gi) => {
        const { startBeat, endBeat, chosen, seams, cfg, bins } = fillsByHole.get(gi);
        return { startBeat, endBeat, chosen, seams, cfg, bins };
      });
    }
  }

  const chartOut = mode === "beat-diffusion" && instrument === DRUM_INSTRUMENT
    ? spliceDrumTrackNotes(chartText, difficulty, regionsOut.map((r) => ({
        ...r,
        noteLines: r.tries[r.chosen].noteLines,
        phraseLines: r.tries[r.chosen].phraseLines,
      })))
    : spliceTrackNotes(chartText, difficulty, regionsOut.map((r) => ({ ...r, noteLines: r.tries[r.chosen].noteLines })), instrument);
  return {
    device: executionProvider,
    nBeats,
    chartText: chartOut,
    inpaint: {
      difficulty,
      resolution,
      seed,
      regions: regionsOut,
      holes: holesOut,
      tries,
    },
  };
}

// What differs between the drum and vocal models (transcribeSingleLane,
// chartFromTokens): their vocab, how a decoded stream splits into beats and
// counts, what the live board and highway show, the prefix tokens, and the
// chart writer.
const NO_ISSUES = { orphan_modifiers: 0, orphan_positions: 0, notes_without_position: 0, duplicate_positions: 0, details: [] };
const SINGLE_LANE_PARTS = {
  [DRUM_INSTRUMENT]: {
    // the vocab keys depend on the model's token format (v0: 217 tokens, v3:
    // 311 with DYN/LANE in beats and FLAG tokens in the prefix, v7: 338 with
    // four flags, a fill-rate token and a fill lane per beat)
    vocabKeysFor: (stage) => drumVocabKeys(stage?.modelConfig?.tokenFormat),
    split: splitDrumStream,
    count: drumHitCount,
    countUnit: "hits",
    boardNotes: drumBoardNotes,
    noteLines: drumNoteLines,
    // v7 models prompt with their own fixed defaults (stage.promptDefaults):
    // the app shows no flag controls for them
    prefixTokens: (settings, stage) => {
      const tokenFormat = stage?.modelConfig?.tokenFormat;
      const fixed = tokenFormat === "drum_combo_v7" ? stage?.promptDefaults || {} : null;
      return drumPrefixTokens(
        settings.difficulty,
        fixed ? fixed.flags || {} : settings.drumFlags || {},
        tokenFormat,
        fixed ? fixed.fillRate || "auto" : "auto",
      );
    },
    chart({ tokens, metadata, difficulty, resolution, syncLines, offset, stage, tokenFormat, swapCymbals }) {
      const beats = splitDrumStream(tokens);
      const { text, noteLineCount } = drumChartText(beats, {
        ...metadata, difficulty, resolution, syncLines, offset,
        tokenFormat: tokenFormat || stage?.modelConfig?.tokenFormat,
        swapCymbals,
      });
      return {
        text,
        noteLineCount,
        // [beat, position, [kick, red, yellow, blue, green]] per hit
        events: beats.flatMap((beat, b) => drumBeatHits(beat).map(([pos, hit]) => [b, pos, swapCymbals ? swapHitCymbals(hit)[0] : hit])),
        issues: NO_ISSUES,
        structureMarks: { solos: [], sections: [] },
      };
    },
  },
  [VOCAL_INSTRUMENT]: {
    vocabKeys: VOCAL_VOCAB_KEYS,
    split: splitVocalStream,
    count: (beats) => vocalNoteCount(vocalGrid(beats)),
    countUnit: "notes",
    boardNotes: vocalBoardNotes,
    noteLines: () => [],
    prefixTokens: () => [vocalSourceToken("official")],
    chart({ tokens, metadata, resolution, syncLines, offset, vocalTake }) {
      const grid = vocalTake ? vocalTake.grid : vocalGrid(splitVocalStream(tokens));
      const { text, noteLineCount, vocals } = vocalChartText(grid, { ...metadata, resolution, syncLines, offset, lyrics: vocalTake?.lyrics });
      return {
        text,
        noteLineCount,
        events: grid,
        issues: NO_ISSUES,
        structureMarks: { solos: [], sections: [] },
        vocals,
      };
    },
  },
};

// Where the guitar's notes and tokens are written: bass goes in its own track
// and leaves the song's sections out.
const GUITAR_LANE_PARTS = {
  [GUITAR_INSTRUMENT]: { track: null, sections: true },
  [BASS_INSTRUMENT]: { track: BASS_INSTRUMENT, sections: false },
};

// The drum and vocal models' transcription: the same mel features and
// diffusion loop as transcribeBeatDiffusion, notes lane only, no knobs and no
// CFG: the drum model's prefix is the difficulty plus its three prompt flags
// (dynamics, fills, roll lanes, each off/on/auto), or for vocals the source
// imitated (official charts). Same result shape; tokens hold drum hits
// (drumTokens.mjs) or vocal notes (vocalTokens.mjs), and the result's
// instrument says so. Both stream their steps to the live board (drum and
// vocal modes); only drums stream notes to the live highway, which can't show
// pitched vocals.
async function transcribeSingleLane({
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
  validateChannels(modelConfig, channelOrder);
  const instrument = instrumentOf(manifest);
  const part = SINGLE_LANE_PARTS[instrument];
  validateVocab(stage.vocab || {}, part.vocabKeysFor ? part.vocabKeysFor(stage) : part.vocabKeys, instrument);
  const melSession = await loadMelSession(manifest, device);
  if (onDevice) onDevice(sessionDevice(melSession, device));
  const finalSyncLines = resolveSyncLines(syncLines, beatTimes, resolution);
  if (log) log(`transcription: building beat_mel (${beatTimes.length - 1} beats, audio ${audioDuration.toFixed(1)}s)`);
  const wholeBeats = beatTimes.findIndex((time) => time > audioDuration);
  const songBeats = wholeBeats < 0 ? beatTimes.length - 1 : wholeBeats - 1;
  const longSong = songBeats > maxBeats;
  const { beatMel, nBeats, nFramesFinal, refDb } = await buildBeatMel({
    melSession, fullMono22050: fullMono, stemMonos22050: stemMonos, melTables,
    beatTimes, maxBeats: longSong ? MAX_LONG_SONG_BEATS : maxBeats, audioDuration, channelOrder, refOnlyMixes, log,
  });
  const beatMelShape = [1, nBeats, channelOrder.length, 80, 32];
  const barStarts = barStartBeats(finalSyncLines, resolution, nBeats);
  // only what is shown and written has its cymbals swapped, never the tokens
  const written = { swapCymbals: Boolean(settings.swapCymbals) };
  const live = diffusionEvents(onDiffusion, null, (beat) => part.boardNotes(beat, written), instrument);
  live.plan(nBeats, beatTimes, barStarts);
  const prefixTokens = part.prefixTokens(settings, stage);

  // Inpainting (dev/test): refill the holes of an existing chart's tokens with
  // this song's audio (eligibility already checked in transcribe). A
  // structure-lane drum model keeps each beat's fill lane apart from its
  // notes, as its stream holds them.
  const inpaint = settings.inpaint || null;
  let inpaintParts = null;
  if (inpaint) {
    const beats = splitDrumStream(inpaint.tokens || []);
    if (beats.length !== nBeats) {
      throw new Error(
        `inpaint: the chart's ${beats.length} beats don't match this song's ${nBeats}; ` +
        "the tokens must come from a take of the same audio and timing"
      );
    }
    if (modelConfig.structureLane !== false) {
      inpaintParts = { notes: beats.map((b) => splitFillLane(b)[0]), lanes: beats.map((b) => splitFillLane(b)[1]) };
    } else {
      inpaintParts = { notes: beats, lanes: new Array(nBeats).fill(null) };
    }
  }

  const model = await loadBeatDiffusion(manifest, device, log);
  const executionProvider = beatDiffusionDevice(model, device);
  if (onDevice) onDevice(executionProvider);
  const sampler = samplerForRun(stage);
  const greedy = settings.temperature <= 0;
  if (log) {
    log(`transcription: ${instrument} beat diffusion (device=${executionProvider}, ${greedy ? "greedy" : "sampled"}, T=${settings.temperature}, top_p=${settings.topP}, seed=${settings.seed}, draft ${sampler.draftSteps} steps, ${sampler.reviseRounds} revisions, ${barStarts.length} bars)`);
  }

  const sendPartial = makePartialEmitter({ onPartial, nBeats, resolution, syncLines: finalSyncLines, offset, instrument });
  const emitPartial = (progress, done = false) => sendPartial(progress, done, ({ beats }) => {
    const shown = beats ? beats.map((b) => b || []) : [];
    return {
      eventCount: part.count(shown),
      noteLines: part.noteLines(shown, resolution, written),
    };
  });

  const t0 = Date.now();
  const decoder = new BeatDiffusionDecoder(model);
  let tokens;
  let finalBeats = null;
  if (longSong) {
    // a song past the model's beat limit: bar-aligned windows, the fill lane
    // (a structure-lane drum model) written per window with the committed
    // overlap spliced in
    const { windowSize, overlap } = windowParams(nBeats, { windowSize: 1024, overlap: 512, lookahead: 0 }, maxBeats);
    const windows = windowSchedule(nBeats, { windowSize, overlap, lookahead: 0 });
    if (log) log(`transcription: ${nBeats} beats over the model's ${maxBeats}; ${windows.length} windows of ${windowSize} beats (overlap ${overlap})`);
    tokens = await generateWindowed(decoder, {
      sessions: model.sessions,
      beatMel,
      channels: channelOrder.length,
      nBeats,
      windows,
      prefix: prefixTokens,
      temperature: settings.temperature,
      topP: settings.topP,
      rng: makeRng(settings.seed),
      barStarts,
      ...(inpaint ? {
        notes: inpaintParts.notes,
        lanes: inpaintParts.lanes,
        conditionLanes: inpaintParts.lanes,
        holes: Array.isArray(inpaint.holes) ? inpaint.holes : [],
      } : {}),
      ...sampler,
      gumbelScale: greedy ? 0 : sampler.gumbelScale,
      onProgress: (progress) => emitPartial(progress),
      onDetail: live.detail,
      log,
    });
    finalBeats = part.split(tokens);
  } else {
  const audioStates = await encodeAudio(model.sessions, beatMel, nBeats, channelOrder.length);
  try {
    tokens = inpaint
      ? await decoder.inpaint({
          audioStates,
          nBeats,
          prefix: prefixTokens,
          temperature: settings.temperature,
          topP: settings.topP,
          rng: makeRng(settings.seed),
          barStarts,
          ...sampler,
          gumbelScale: greedy ? 0 : sampler.gumbelScale,
          notes: inpaintParts.notes,
          lanes: inpaintParts.lanes,
          conditionLanes: inpaintParts.lanes,
          holes: Array.isArray(inpaint.holes) ? inpaint.holes : [],
          onProgress: (progress) => emitPartial(progress),
          onDetail: live.detail,
        })
      : await decoder.generate({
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
    finalBeats = part.split(tokens);
  } finally {
    disposeGpuTensor(audioStates);
  }
  }
  live.done();
  const elapsed = Math.round((Date.now() - t0) / 10) / 100;
  if (log) log(`transcription: ${tokens.length} tokens, ${part.count(finalBeats)} ${part.countUnit} in ${elapsed}s (graph calls ${JSON.stringify(decoder.calls)})`);
  emitPartial({ phase: "done", fraction: 1, beats: finalBeats }, true);
  return {
    tokens,
    instrument,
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

// The vocal language model (vocalLm.mjs): it hears the vocal stem a segment
// at a time, writes the lines (or reads the pasted lyrics), then the notes
// with their syllables, and the aligner re-places them. The result has no
// tokens; vocalTake holds the notes and words (chartFromTokens reads it).
// The live board gets the beat grid, then the model's own events.
async function transcribeVocalLm({
  manifest, device, settings,
  fullMono, stemMonos = null, melTables = null, audioDuration,
  beatTimes, resolution, offset = 0, syncLines = null,
  log = null, onDevice = null, onPartial = null, onDiffusion = null,
}) {
  const stage = transcriberStageOf(manifest);
  const maxBeats = Number(stage.modelConfig?.maxBeats || 1280);
  const channelOrder = transcriberChannels(manifest);
  const refOnlyMixes = transcriberRefMixes(manifest);
  const live = diffusionEvents(onDiffusion, null, vocalBoardNotes, VOCAL_INSTRUMENT);
  const melSession = await loadMelSession(manifest, device);
  const finalSyncLines = resolveSyncLines(syncLines, beatTimes, resolution);
  if (log) log(`transcription: building beat_mel (${beatTimes.length - 1} beats, audio ${audioDuration.toFixed(1)}s)`);
  // the ears graph reads at most maxBeats beats; a longer song's beat states
  // are computed window by window inside writeVocalTake
  const wholeBeats = beatTimes.findIndex((time) => time > audioDuration);
  const songBeats = wholeBeats < 0 ? beatTimes.length - 1 : wholeBeats - 1;
  const longSong = songBeats > maxBeats;
  const { beatMel, nBeats, nFramesFinal, refDb, db } = await buildBeatMel({
    melSession, fullMono22050: fullMono, stemMonos22050: stemMonos, melTables,
    beatTimes, maxBeats: longSong ? MAX_LONG_SONG_BEATS : maxBeats, audioDuration, channelOrder, refOnlyMixes, log, keepDb: ["vocals", "full"],
  });
  if (!db.vocals || !db.full) throw new Error("vocals: the model needs the full mix and vocal channels");
  const beatMelShape = [1, nBeats, channelOrder.length, 80, 32];
  live.plan(nBeats, beatTimes, barStartBeats(finalSyncLines, resolution, nBeats));

  // The notes written so far (slides aside, as a take counts them), from the
  // board's events: each beat's notes as it's written, then as it's placed.
  const notesAt = new Map();
  let noteCount = 0;
  const countNotes = (event) => {
    if (event.kind === "step" || event.kind === "lm-aligned") {
      for (const [beat, notes] of event.set || []) {
        noteCount -= notesAt.get(beat) || 0;
        const n = (notes || []).filter((note) => note[3] !== 1).length;
        notesAt.set(beat, n);
        noteCount += n;
      }
    }
    onDiffusion?.(event);
  };
  const sendPartial = makePartialEmitter({ onPartial, nBeats, resolution, syncLines: finalSyncLines, offset, instrument: VOCAL_INSTRUMENT });
  const emitPartial = (progress, done = false) => sendPartial(progress, done, () => ({ eventCount: noteCount }));

  const take = await writeVocalTake({
    manifest, device, mono: fullMono, vocalDb: db.vocals, fullDb: db.full, nMels: 80, nFrames: nFramesFinal,
    beatTimes, nBeats, beatMel, beatMelShape,
    settings: { lyrics: settings.lyrics, language: settings.lyricsLanguage, seed: settings.seed },
    log, onDevice, live: lmEvents(countNotes), onProgress: (progress) => emitPartial(progress),
  });
  live.done();
  noteCount = take.grid.filter((note) => note[3] !== "slide").length;
  const elapsed = Math.round(take.stats.seconds * 100) / 100;
  emitPartial({ phase: "done", fraction: 1 }, true);
  return {
    tokens: [],
    vocalTake: { grid: take.grid, lyrics: take.lyrics },
    instrument: VOCAL_INSTRUMENT,
    stats: { generationSeconds: elapsed, nTokens: take.stats.tokens, nBeats },
    device: take.device,
    structure: null,
    forceSolo: false,
    forcedSolo: null,
    syncLines: finalSyncLines,
    nBeats,
    descNames: [],
    bins: [],
    descriptorTrained: false,
    useCfg: false,
    prefix: { cond: [], uncond: null },
    lyrics: {
      given: take.lyricsGiven,
      language: take.language,
      lines: take.segments.flatMap((segment) => segment.lines),
      retries: take.segments.filter((segment) => segment.linesFallback || segment.chartFallback).length,
    },
    featureBuild: { refDb, nFramesFinal, nBeats, maxBeats, channelOrder, beatMelShape },
  };
}

// The live score's events, small enough to stream: the beat grid first, then
// the structure as it is written (batched), every draft and redraw step (the
// beats committed, and every still-hidden beat's proposal with its
// confidence), and each revision's check and picked bars.
// instrument: "drums" or "vocals" puts the live board in its drum or vocal mode
// (notesOf = drumBoardNotes or vocalBoardNotes).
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
        // the board's section and star power marks are the guitar lane's; a
        // drum model's lane holds its fills
        if (instrument !== "guitar") return;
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
  const transcriberStage = transcriberStageOf(manifest);
  const maxTokens = Number(transcriberStage.modelConfig?.maxTokens || 8192);
  const modelMaxBeats = Number(transcriberStage.modelConfig?.maxBeats || 1280);
  const beatsInAudio = beatTimes.findIndex((time) => time > audioDuration);
  const songBeats = (beatsInAudio < 0 ? beatTimes.length : beatsInAudio) - 1;
  let decodedBeats = 0;
  for (const token of tokens) if (token === stream.BEAT_TOKEN) decodedBeats += 1;
  const outOfTokens = tokens.length >= maxTokens && tokens[tokens.length - 1] !== stream.EOS_TOKEN && decodedBeats < nBeats;
  const chartedBeats = outOfTokens ? decodedBeats : nBeats;
  if (!(chartedBeats < songBeats)) return { warnings: [], chartedUntil: null };
  const chartedUntil = beatTimes[chartedBeats];
  const clock = `${Math.floor(chartedUntil / 60)}:${String(Math.floor(chartedUntil % 60)).padStart(2, "0")}`;
  // a windowed chart that stops short hit the engine's sanity cap, not the
  // model's own (much lower) beat limit
  const beatReason = nBeats > modelMaxBeats
    ? `the engine charts at most ${nBeats} beats.`
    : `the model reads at most ${nBeats} beats.`;
  return {
    warnings: [
      `Only the first ${chartedBeats} of ${songBeats} beats were charted (to ${clock}): ` +
      (outOfTokens ? `the model writes at most ${maxTokens} tokens.` : beatReason),
    ],
    chartedUntil,
  };
}

// Tokens -> .chart text on the transcription's tempo map.
// chartFormat: the guitar and bass models' (chartFormatOf); instrument: the
// model's (instrumentOf); tokenFormat: the drum model's (drumTokenFormatOf).
// Bass writes its notes in the bass track (e.g. ExpertDoubleBass) with their
// solo markers; sections belong to the song, so they're left out. A model that
// writes no star power token gets its star power from the note rows
// (shared/starPowerRules.js). Vocals also return the take's pitched vocals
// (vocalTokens.mjs vocalsFromGrid), which a .chart can't hold; events are its
// notes. vocalTake: the vocal language model's notes and syllables (it writes
// no tokens). swapCymbals: a drum chart's blue and green cymbals trade places.
export function drumTokenFormatOf(manifest) {
  return String(transcriberStageOf(manifest).modelConfig?.tokenFormat || "drum_combo_v0");
}

// A guitar or bass part's chords from its note rows [tick, note number,
// sustain, modifiers]: one [tick, longest sustain] entry per tick, over the
// five frets and open (7). A forced HOPO (5) or tap (6) marks a note, so it is
// no fret of its own.
function chartChords(rows) {
  const sustains = new Map();
  for (const [tick, note, sustain] of rows) {
    if (!(note >= 0 && note <= 4) && note !== 7) continue;
    const held = Math.max(0, Number(sustain) || 0);
    sustains.set(tick, Math.max(sustains.get(tick) ?? 0, held));
  }
  return [...sustains.entries()].sort((a, b) => a[0] - b[0]);
}

export function chartFromTokens({ tokens, structure, nBeats, resolution, syncLines, offset = 0, metadata, difficulty, chartFormat = "v1", instrument = GUITAR_INSTRUMENT, vocalTake = null, tokenFormat = "drum_combo_v0", swapCymbals = false }) {
  const single = SINGLE_LANE_PARTS[instrument];
  if (single) return single.chart({ tokens, metadata, difficulty, resolution, syncLines, offset, vocalTake, tokenFormat, swapCymbals });
  const lane = GUITAR_LANE_PARTS[instrument];
  const { events, issues } = stream.decodeTokens(tokens, { chartFormat });
  const rows = stream.eventsToChartNotes(events, resolution);
  const structureMarks = stream.decodeStructure(tokens, structure);
  if (!lane.sections) structureMarks.sections = [];
  const { trackEvents, globalEvents } = stream.structureChartLines(structureMarks, resolution, nBeats);
  if (structure && structure.STAR_START_TOKEN != null) {
    structureMarks.starPower = decodeStarPower(tokens);
    trackEvents.push(...starPowerChartLines(structureMarks.starPower, resolution));
  } else {
    // No star power token in this model: the rules place it from the notes
    const chords = chartChords(rows);
    const barTicks = barTicksFromSyncLines(syncLines || [], resolution, chords.length ? chords[chords.length - 1][0] : 0);
    const phrases = placeInstrumentStarPower(chords, barTicks, resolution, {
      instrument: instrument === BASS_INSTRUMENT ? "bass" : "guitar",
      style: "hybrid",
    });
    for (const [tick, length] of phrases) trackEvents.push({ tick, order: 1.5, text: `S 2 ${length}` });
  }
  const { text, noteLineCount } = stream.writeChartText(rows, {
    ...metadata,
    difficulty,
    resolution,
    syncLines,
    offset,
    globalEvents,
    trackEvents,
    ...(lane.track ? { track: partTrackSection(lane.track, difficulty) } : {}),
  });
  return { text, noteLineCount, events, issues, structureMarks };
}

export function chartMetadataOf(job) {
  return {
    title: String(job.title || job.metadata?.title || "Untitled").trim() || "Untitled",
    artist: String(job.metadata?.artist || "Unknown Artist").trim() || "Unknown Artist",
    charter: String(job.metadata?.charter || "Autochart").trim() || "Autochart",
  };
}

export function partialChartEvent(job, partial) {
  return {
    type: "partial_chart",
    schemaVersion: 1,
    stage: "transcription",
    songKey: job.jobId,
    songName: job.title || job.metadata?.title || "Autochart",
    ...partial,
  };
}

export function buildDecoderSettings(settings, transcription) {
  return {
    difficulty: settings.difficulty,
    temperature: settings.temperature,
    topP: settings.topP,
    seed: settings.seed,
    guidanceScale: settings.guidanceScale,
    knobs: settings.knobs,
    knobsActive: settings.knobsActive,
    descriptorTrained: transcription.descriptorTrained,
  };
}

export function buildGenerationReport({
  job, generatorLabel, backend, manifest, settings, transcription, chart, beats, audioDuration, timingExtra = null, extra = null,
}) {
  const { tokens, structure, forceSolo, forcedSolo, nBeats, descNames, bins, useCfg } = transcription;
  return {
    schemaVersion: 1,
    generatorId: job.generatorId,
    generatorLabel,
    backend,
    model: manifest.profileId || null,
    difficulty: settings.difficulty,
    temperature: settings.temperature,
    top_p: settings.topP,
    seed: settings.seed,
    descriptor_knobs: transcription.descriptorTrained && descNames
      ? Object.fromEntries(descNames.map((name, i) => [name, bins[i] === stream.DESC_AUTO_BIN ? "auto" : bins[i]]))
      : null,
    guidance_scale: useCfg ? settings.guidanceScale : null,
    structure: structure
      ? {
          solos_flag: settings.solos,
          force_solo: forceSolo,
          forced_solo: forcedSolo,
          solos: chart.structureMarks.solos,
          sections: chart.structureMarks.sections,
          ...(chart.structureMarks.starPower ? { star_power: chart.structureMarks.starPower } : {}),
        }
      : null,
    event_count: chart.events.length,
    note_line_count: chart.noteLineCount,
    token_stats: {
      n_tokens: tokens.length,
      generation_seconds: transcription.stats?.generationSeconds,
      n_beats: nBeats,
    },
    timing: {
      detector: beats.detector || BEAT_DETECTOR_IDS.beat_this,
      timingMode: beats.timingMode,
      smoothing: settings.smoothing,
      nBeats: beats.beatTimes.length - 1,
      nLeadIn: beats.nLeadIn,
      tempoBpm: beats.tempoBpm,
      audioDuration,
      ...(timingExtra || {}),
    },
    ...(extra || {}),
  };
}
