import { takeNumber } from "./takeNames.js";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import * as chartWriter from "@autochart/chart-writer";
import { DIFF } from "../../data/difficultyMetadata.js";
import { parseChart } from "../../lib/chart/parseChart.js";
import { buildPlayablePartTrack } from "../../lib/chart/tempoMap.js";
import {
  buildEditorPreviewTrack,
  makeEditedVersion,
  nextEditName,
  parseEditableChart,
  restoreEditHistory,
  updateEditedVersion,
  notesFromNoteLines,
  writeEditableChart,
} from "./edit/chartEditor.js";
import { isUnsupportedGenerationTarget } from "./generationGate.js";
import { engineFailureMessage } from "../../lib/engineErrors.js";
import { canRetryUsingCpu } from "./hardwareRecovery.js";
import { mergeScoreEvent } from "./liveDiffusion.js";
import { mergeSongMap } from "./liveScore.js";
import { spreadLines } from "../../lib/chart/lyrics.js";
import {
  beginExclusiveMediaTransaction,
  beginMediaRequest,
  buildSourceReplacementRecord,
} from "./sourceReplacement.js";
import { createEditorState, editorChangeMutates, editorReducer } from "./edit/editorReducer.js";

// Editor changes that keep the doc but aren't edits of their own, for the
// usage counts (editorChangeMutates needs them saved; they aren't new work).
const NON_EDIT_OPS = new Set(["undo", "redo", "applyRedo", "pickRedoTakes"]);
import { CATALOG_DEFAULT_GENERATOR_ID, DEFAULT_INPAINT_GENERATOR_ID, PART_BY_ID, MODEL_FAMILIES, defaultGeneratorIdFrom, downloadableModelForGenerator, generatorPart, partCanInpaint, partGeneratorChoices, partGeneratorFrom, partPickKey, savedGeneratorChoice, selectableGeneratorsFrom } from "../../data/modelFamilies.js";
import {
  LITE_FAMILY, LITE_GENERATOR_ID, nextSeparationClock, separationIsSlow, separationSecondsLeft,
} from "./liteOffer.js";
import { updateAppSettings } from "../../services/appSettings.js";
import { count, editFlush, editOp } from "../../services/usageCounts.js";
import { isWebApp } from "../../services/runtimeBridge.js";
import { defaultFormatId, isFormatReady, libraryFormat, resolveFormat, stubExportMessage } from "../../data/exportFormats.js";
import { difficultyName as difficultyKey, guitarTakeCounts } from "../../../shared/usageFields.js";
import { withStoredParts } from "../../../shared/takeMerge.js";
import { activeModelInstalls, installAssets, subscribeModelInstallEvents, subscribeModelInstalls } from "../../services/modelSetup.js";
import { formatSize, generationDownloadSize } from "../../data/generationCatalog.js";
import {
  DEFAULT_GENERATION_CONTROLS,
  DEFAULT_GENERATOR_ID,
  DEFAULT_TIMING_DETECTOR_ID,
  SOURCE_CHART_TIMING_DETECTOR_ID,
  TRANSCRIBER_MODEL,
  buildGenerationSettings,
  controlsForGenerationPreset,
  controlsFromSavedGeneration,
  descriptorKnobsForGenerator,
  getGenerationPreset,
  generationVersionName,
  nextTakeNumber,
  normalizeLeadInSilenceSeconds,
  timingDetectorLabel,
} from "../../data/generationSettings.js";
import { createGeneratedVersionFromResult } from "../../services/chartVersions.js";
import {
  FINAL_ARRANGEMENT_ID,
  FINAL_SLOT_ORDER,
  FINAL_VERSION_ID,
  buildFinalArrangementList as buildFinalArrangementListForRecord,
  buildFinalChartVersion,
  buildFinalSlotVersions,
  cleanFinalSlots,
  emptyFinalSlots,
  finalSlotsFromRecord,
  finalValidationMessage,
  getVersionDifficulty,
  slotsAfterEdit,
  slotsAfterRemoval,
  versionSourceVariantKey,
} from "../../services/finalChart.js";
import {
  alignLyrics,
  exportChart,
  cancelGeneration,
  canAlignLyrics,
  canInpaint,
  generateChart,
  holdProjectTurn,
  inpaintChart,
  listGenerators,
  prepareDemucs,
  queueSongRunning,
  releaseProjectTurn,
  requiresPathBackedAudio,
  readEngineCacheFile,
  readEngineCacheUrl,
  saveChartToGameLibrary,
  subscribeGenerationEvents,
} from "../../services/generation.js";
import { isVideoMedia, makeVideoThumbnail, readMediaFileMetadata } from "../../services/mediaMetadata.js";
import { probeAudioUrlDuration, shouldStreamAudio } from "../../services/audioStreamPolicy.js";
import { unsupportedSongMessage } from "../../services/browserAudio.js";
import { resolveVideoBackground } from "../../services/videoPreview.js";
import useLibraryFolderGate, { isMissingLibraryFolderError } from "../../hooks/useLibraryFolderGate.js";
import {
  getSongRecord,
  getStoredAssetSource,
  markProjectExported,
  playableVersion,
  readVersionsFromRecord,
  versionsForSave,
  recordToImported,
  saveSongRecord,
  updateSongRecord,
} from "../../services/songLibrary.js";
import { DEFAULT_DEMUCS_ID, importedTakeName, newSongId } from "../../services/songSchema.js";
import { flushPendingSaves, registerPendingSave } from "../../services/pendingSaves.js";
import { initialPartSlots, matchedLyricsTake, withLyrics } from "../../services/runInput.js";
import { queueJobFor, queueJobIdFor, queueRunByJob, stopQueue, subscribeQueue, subscribeQueueRecords } from "../../services/generationQueue.js";
import {
  generatorDifficultyIds,
  generatorStemSetId,
  hasSeparation,
  readsStems,
  separationStemSet,
  sourceChartPayloadFromVersions,
} from "../../services/projectRun.js";
import { msg, t, tn } from "../../i18n/index.js";
import { modelLabel } from "../../data/humanLabels.js";
import { isGuitarTake, isImportedGuitarTake } from "../../../shared/finalSlots.js";
import { exportsWithoutGuitar, hasVocalNotes } from "../../../shared/partTracks.js";
import { versionLeadInMs } from "../../../shared/projectFile.js";
import { finalPhraseTracks, openingPartFor } from "./partTakes.js";
import { separationLeadInName } from "./separationNames.js";
import { renderStemWav } from "./stemRender.js";
import { stemParts, stemRowsFor } from "./stemSets.js";
import { isEditTab } from "./WorkTabs.jsx";

export { generatorStemSetId, hasSeparation, separationStemSet };

// Inpaint's model: Fretformer 2 stays the Generate model; its Inpaint
// sibling rewrites picked bars.
// Families with a fill-in-the-middle model, in the order the picker lists them.
const FILL_IN_FAMILIES = MODEL_FAMILIES.filter((family) => family.inpaintGeneratorId);
// The Inpaint model's style knobs, for the browser preview where no generator is listed.
const INPAINT_FALLBACK_KNOBS = descriptorKnobsForGenerator({ capabilities: { descriptorKnobs: ["speed", "chords", "hopos", "taps", "movement"] } });
const EMPTY_DETAILS = { title: "", artist: "", album: "", year: "", genre: "", charter: "Autochart" };
// Timing a lyrics take's words: how far apart stretches done together start
// their glides on the board, and how long the board stays after the last one
// starts (LiveScore.jsx LyricsMatchLayer: its stagger, glide and flash).
const LYRICS_SWEEP_MS = 1100;
const LYRICS_BOARD_HOLD_MS = 2400;
// How long a part's takes wait for their next change before they're saved:
// the Edit tabs make one per click, and every save rewrites the project.
const PART_SAVE_DELAY_MS = 1200;
export const MIN_COMPARE_CHARTS = 2;
export const MAX_COMPARE_CHARTS = 4;
export const COMPARE_SLOT_LABELS = ["A", "B", "C", "D"];
// Per-slot histogram colors for the compare timeline (A purple, B orange, …).
export const COMPARE_LANE_COLORS = ["#6860b5", "#ea76cb", "#5a9e7a", "#c49030"];

function emptySourceArtifacts() {
  return { demucs: { activeId: DEFAULT_DEMUCS_ID, activeBySourceVariant: {}, items: [] } };
}

function normalizeSourceArtifactsState(sourceArtifacts = {}) {
  const demucs = sourceArtifacts.demucs || {};
  return {
    ...sourceArtifacts,
    demucs: {
      activeId: demucs.activeId || DEFAULT_DEMUCS_ID,
      activeBySourceVariant: demucs.activeBySourceVariant || {},
      items: Array.isArray(demucs.items) ? demucs.items.filter(Boolean) : [],
    },
  };
}

// The seconds of silence a separation put in front of the song.
export function separationLeadInSeconds(artifact) {
  const transform = artifact?.sourceTransform || sourceTransformFromKey(artifact?.sourceVariantKey);
  return transform.leadInSilenceSeconds || 0;
}

function sourceTransformFromKey(key = "lead-in:0") {
  const ms = Number(String(key).match(/lead-in:(\d+)/)?.[1] || 0);
  const leadInSilenceMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const leadInSilenceSeconds = leadInSilenceMs / 1000;
  return {
    kind: leadInSilenceMs > 0 ? "lead-in-silence" : "original",
    leadInSilenceSeconds,
    leadInSilenceMs,
    key: `lead-in:${leadInSilenceMs}`,
    label: leadInSilenceMs > 0 ? `+${leadInSilenceSeconds}s lead-in` : "No lead-in",
  };
}

function defaultDemucsIdForSourceVariant(sourceVariantKey = "lead-in:0") {
  return sourceVariantKey === "lead-in:0"
    ? DEFAULT_DEMUCS_ID
    : `${DEFAULT_DEMUCS_ID}__${sourceVariantKey.replace(/[^a-z0-9]+/gi, "_")}`;
}

function compactSourceVariantLabel(sourceTransform = null) {
  const ms = Number(sourceTransform?.leadInSilenceMs || 0);
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const seconds = ms / 1000;
  return `+${Number.isInteger(seconds) ? seconds : seconds.toFixed(2).replace(/0+$/g, "").replace(/\.$/, "")}s`;
}

function defaultDemucsName(sourceTransform = null) {
  const ms = Number(sourceTransform?.leadInSilenceMs || 0);
  return Number.isFinite(ms) && ms > 0 ? `Default separation (${sourceTransform.label || compactSourceVariantLabel(sourceTransform)})` : "Default separation";
}

function defaultDemucsArtifact(stored = null, sourceTransform = null) {
  const transform = sourceTransform || stored?.sourceTransform || sourceTransformFromKey(stored?.sourceVariantKey);
  const sourceVariantKey = transform.key || "lead-in:0";
  return {
    id: stored?.id || defaultDemucsIdForSourceVariant(sourceVariantKey),
    engineId: stored?.engineId || DEFAULT_DEMUCS_ID,
    name: defaultDemucsName(transform),
    status: stored?.status || "on-demand",
    createdAt: stored?.createdAt || 0,
    updatedAt: stored?.updatedAt || 0,
    profile: stored?.profile || "Standard Demucs",
    audioSha256: stored?.audioSha256 || null,
    stems: stored?.stems || {},
    stemSets: stored?.stemSets || {},
    cache: stored?.cache || {},
    provenance: stored?.provenance || null,
    metrics: stored?.metrics || null,
    sourceTransform: transform,
    sourceVariantKey,
    source: "default",
  };
}

function sourceTransformFromControls(controls = {}) {
  const leadInSilenceSeconds = normalizeLeadInSilenceSeconds(controls.leadInSilenceSeconds);
  const leadInSilenceMs = Math.round(leadInSilenceSeconds * 1000);
  return {
    kind: leadInSilenceMs > 0 ? "lead-in-silence" : "original",
    leadInSilenceSeconds,
    leadInSilenceMs,
    key: `lead-in:${leadInSilenceMs}`,
    label: leadInSilenceMs > 0 ? `+${leadInSilenceSeconds}s lead-in` : "No lead-in",
  };
}

function sourceTransformFromVersion(version = null) {
  return sourceTransformFromKey(versionSourceVariantKey(version));
}

function leadInSilenceMsFromVersion(version = null) {
  return versionLeadInMs(version);
}

function demucsArtifactsFromSource(sourceArtifacts = {}, sourceTransforms = []) {
  const normalized = normalizeSourceArtifactsState(sourceArtifacts);
  const items = normalized.demucs.items || [];
  const transforms = new Map();
  for (const transform of [sourceTransformFromKey(), ...sourceTransforms]) {
    if (transform?.key) transforms.set(transform.key, transform);
  }
  for (const item of items) {
    const transform = item.sourceTransform || sourceTransformFromKey(item.sourceVariantKey);
    if (transform?.key) transforms.set(transform.key, transform);
  }
  const defaultArtifacts = [...transforms.values()].map((transform) => {
    const defaultId = defaultDemucsIdForSourceVariant(transform.key);
    const stored = items.find(
      (item) =>
        (item.id === defaultId || item.id === DEFAULT_DEMUCS_ID || item.engineId === DEFAULT_DEMUCS_ID) &&
        item.sourceVariantKey === transform.key
    );
    return defaultDemucsArtifact(stored, transform);
  });
  const generatedArtifacts = items.filter((item) => (item.engineId || item.id) !== DEFAULT_DEMUCS_ID);
  return [...defaultArtifacts, ...generatedArtifacts];
}

function upsertDemucsArtifact(sourceArtifacts, artifact, activeId = null) {
  const normalized = normalizeSourceArtifactsState(sourceArtifacts);
  const items = normalized.demucs.items || [];
  const nextItems = [artifact, ...items.filter((item) => item.id !== artifact.id)];
  const sourceVariantKey = artifact.sourceVariantKey;
  const activeBySourceVariant = {
    ...normalized.demucs.activeBySourceVariant,
    ...(activeId ? { [sourceVariantKey]: activeId } : {}),
  };
  return {
    ...normalized,
    demucs: {
      activeId: sourceVariantKey === "lead-in:0"
        ? activeId || normalized.demucs.activeId || artifact.id || DEFAULT_DEMUCS_ID
        : normalized.demucs.activeId || DEFAULT_DEMUCS_ID,
      activeBySourceVariant,
      items: nextItems,
    },
  };
}

const EMPTY_PREVIEW_AUDIO = Object.freeze({ path: "", buffer: null, url: null, stream: false, duration: 0 });

// Loads a cached engine audio file (padded lead-in analysis audio) for
// playback: a long/large take returns a streaming { url, stream: true }
// entry (a Range-capable autochart-media://cache/ URL, never read whole over
// IPC); a short one returns { buffer } as before.
async function loadPreviewCacheAudio(analysisPath) {
  const cacheInfo = await readEngineCacheUrl(analysisPath);
  if (cacheInfo?.url) {
    const duration = await probeAudioUrlDuration(cacheInfo.url);
    if (shouldStreamAudio({ size: cacheInfo.size || 0, durationSeconds: duration })) {
      return { buffer: null, url: cacheInfo.url, stream: true, duration };
    }
  }
  const buffer = await readEngineCacheFile(analysisPath);
  return { buffer, url: null, stream: false, duration: 0 };
}
// Padded lead-in audio files kept in memory while switching between takes.
const PREVIEW_AUDIO_CACHE_SIZE = 3;
const MISSING_ANALYSIS_AUDIO_TARGET = "\u0000missing-analysis-audio";
let nextPreviewBufferId = 1;
const previewBufferIds = new WeakMap();

function previewBufferIdentity(buffer) {
  if (!buffer || typeof buffer !== "object") return "";
  let id = previewBufferIds.get(buffer);
  if (!id) {
    id = nextPreviewBufferId;
    nextPreviewBufferId += 1;
    previewBufferIds.set(buffer, id);
  }
  return `b${id}`;
}

// The preview buffer cache and loaded audio belong to one song and its media:
// another song, or a replaced/cleared source, starts fresh without keeping
// the previous audio in memory.
function previewScopeKey(project) {
  const imported = project?.importedSong || null;
  const songId = imported?.id ?? project?.songId ?? "";
  const url = imported?.audioUrl || "";
  const pending = !imported && project?.sourceAudioFile ? previewBufferIdentity(project.sourceAudioFile) : "";
  return [songId, previewBufferIdentity(imported?.audioBuffer), url, pending].join("\u0000");
}

// A take with lead-in silence needs its padded analysis audio; a blank or
// non-string path is unusable, never a reason to fall back to the unpadded
// source (that would put every note late). Zero lead-in plays the source.
function usablePreviewAnalysisAudioPath(take) {
  if (leadInSilenceMsFromVersion(take) <= 0) return "";
  const path = take?.meta?.analysisAudioPath;
  return typeof path === "string" && path.trim() ? path : "";
}

function missingPreviewAudioMessage() {
  return t("This chart was generated with lead-in silence, but its padded audio cache is missing. Regenerate the chart before previewing.");
}

// The take whose audio the single preview (and its editors) play: another
// part's selected take, or the selected guitar take. Compare plays one shared
// audio, the longest lead-in any compared take was charted with; among tied
// longest takes, prefer one whose padded cache path is usable.
export function previewTakeFor({ previewMode, selectedSingleVersion, selectedCompareVersions, part = "guitar", partTake = null }) {
  if (previewMode === "compare") {
    const versions = (selectedCompareVersions || []).filter(Boolean);
    if (!versions.length) return null;
    const longestLeadInMs = Math.max(...versions.map((version) => leadInSilenceMsFromVersion(version)));
    const longest = versions.filter((version) => leadInSilenceMsFromVersion(version) === longestLeadInMs);
    if (longestLeadInMs > 0) {
      return longest.find((version) => usablePreviewAnalysisAudioPath(version)) || longest[0];
    }
    return longest[0];
  }
  if (part && part !== "guitar") return partTake || null;
  return selectedSingleVersion || null;
}

// The audio a take plays with: its padded cache audio when it was charted
// with lead-in silence, else the unpadded source. audioLeadInSeconds describes
// only the lead-in actually baked into that mounted audio.
export function resolvePreviewAudioSource(take, { previewAudio = EMPTY_PREVIEW_AUDIO, sourceAudioBuffer = null, sourceAudioUrl = null, sourceAudioDuration = 0 } = {}) {
  const leadInSeconds = leadInSilenceMsFromVersion(take) / 1000;
  const needsPaddedAudio = leadInSeconds > 0;
  const analysisAudioPath = needsPaddedAudio ? usablePreviewAnalysisAudioPath(take) : "";
  if (needsPaddedAudio && !analysisAudioPath) {
    // No usable padded cache path: never mount the unpadded source under a
    // take charted with lead-in. The caller shows the missing-cache error.
    return {
      analysisAudioPath: "",
      missingPaddedAudio: true,
      audioBuffer: null,
      audioUrl: null,
      audioDurationHint: 0,
      activeVideoOffset: leadInSeconds,
      audioLeadInSeconds: leadInSeconds,
    };
  }
  const entry = analysisAudioPath && previewAudio.path === analysisAudioPath ? previewAudio : null;
  const previewBuffer = entry?.buffer || null;
  const previewUrl = entry?.stream ? entry.url : null;
  const previewDuration = entry?.stream ? entry.duration || 0 : 0;
  return {
    analysisAudioPath,
    missingPaddedAudio: false,
    audioBuffer: analysisAudioPath ? previewBuffer : sourceAudioBuffer,
    audioUrl: analysisAudioPath ? previewUrl : sourceAudioUrl,
    audioDurationHint: analysisAudioPath ? previewDuration : sourceAudioDuration,
    activeVideoOffset: analysisAudioPath ? leadInSeconds : 0,
    audioLeadInSeconds: analysisAudioPath ? leadInSeconds : 0,
  };
}

// Loads the padded cache audio of whichever take is on stage (the selected
// part take or the guitar take, or compare's longest-lead take). The loaded
// state and cache are scoped to the current song/media, and the path is
// tagged on the loaded state, so a switch never plays the previous take's or
// song's audio under the new timeline.
export function usePreviewAudio(project, { part = "guitar", partTake = null } = {}) {
  const scopeKey = previewScopeKey(project);
  const [renderScopeKey, setRenderScopeKey] = useState(scopeKey);
  const [loadedPreview, setLoadedPreview] = useState(() => ({ scopeKey: null, ...EMPTY_PREVIEW_AUDIO }));
  const previewAudioCacheRef = useRef({ scopeKey: null, entries: new Map() });
  const previewAudioRequestRef = useRef(0);
  const [previewAudioError, setPreviewAudioError] = useState({ scopeKey: null, key: "", message: "" });
  const hasSongMedia = Boolean(project.importedSong || project.songId || project.sourceAudioFile);
  // A new song/media can arrive before the project's own selection state has
  // caught up (its props-change effect runs after this render). Don't act on
  // the previous song's take under the new scope; wait for the next render.
  const take = hasSongMedia && renderScopeKey === scopeKey ? previewTakeFor({
    previewMode: project.previewMode,
    selectedSingleVersion: project.selectedSingleVersion,
    selectedCompareVersions: project.selectedCompareVersions,
    part,
    partTake,
  }) : null;
  const leadInMs = leadInSilenceMsFromVersion(take);
  const needsPaddedAudio = leadInMs > 0;
  const previewAnalysisAudioPath = needsPaddedAudio ? usablePreviewAnalysisAudioPath(take) : "";
  const previewTargetKey = needsPaddedAudio
    ? previewAnalysisAudioPath || MISSING_ANALYSIS_AUDIO_TARGET
    : "";
  const sourceAudioBuffer = project.importedSong?.audioBuffer || null;
  const sourceAudioUrl = project.importedSong?.audioUrl || null;
  const sourceAudioDuration = project.importedSong?.audioDurationSeconds || 0;

  useEffect(() => {
    let cancelled = false;
    const requestId = ++previewAudioRequestRef.current;
    const cacheHolder = previewAudioCacheRef.current;
    const scopeChanged = cacheHolder.scopeKey !== scopeKey;
    if (scopeChanged) {
      previewAudioCacheRef.current = { scopeKey, entries: new Map() };
      setRenderScopeKey(scopeKey);
      setLoadedPreview({ scopeKey, ...EMPTY_PREVIEW_AUDIO });
      setPreviewAudioError({ scopeKey, key: "", message: "" });
    }
    const cache = previewAudioCacheRef.current.entries;
    if (!needsPaddedAudio) {
      if (!scopeChanged) {
        setPreviewAudioError((current) => (
          current.scopeKey === scopeKey && current.key ? { scopeKey, key: "", message: "" } : current
        ));
      }
      return () => {
        cancelled = true;
      };
    }
    if (!previewAnalysisAudioPath) {
      setLoadedPreview({ scopeKey, ...EMPTY_PREVIEW_AUDIO });
      setPreviewAudioError({
        scopeKey,
        key: previewTargetKey,
        message: missingPreviewAudioMessage(),
      });
      return () => {
        cancelled = true;
      };
    }
    if (!scopeChanged) {
      setPreviewAudioError((current) => (
        current.scopeKey === scopeKey && current.key ? { scopeKey, key: "", message: "" } : current
      ));
    }
    const cached = cache.get(previewAnalysisAudioPath);
    if (cached) {
      // Refresh its place in the small most-recently-used cache.
      cache.delete(previewAnalysisAudioPath);
      cache.set(previewAnalysisAudioPath, cached);
      setLoadedPreview({ scopeKey, path: previewAnalysisAudioPath, ...cached });
      setPreviewAudioError({ scopeKey, key: "", message: "" });
      return () => {
        cancelled = true;
      };
    }
    // A long padded take is not read whole over IPC: it streams from a
    // Range-capable autochart-media://cache/ URL instead (same path-boundary
    // checks as readDemucsStem). Short takes still read into memory.
    loadPreviewCacheAudio(previewAnalysisAudioPath)
      .then((entry) => {
        if (cancelled || requestId !== previewAudioRequestRef.current) return;
        if (previewAudioCacheRef.current.entries !== cache) return;
        cache.set(previewAnalysisAudioPath, entry);
        for (const key of cache.keys()) {
          if (cache.size <= PREVIEW_AUDIO_CACHE_SIZE) break;
          cache.delete(key);
        }
        setLoadedPreview({ scopeKey, path: previewAnalysisAudioPath, ...entry });
        setPreviewAudioError({ scopeKey, key: "", message: "" });
      })
      .catch(() => {
        // The cached padded analysis audio is missing or unreadable. Without
        // it the chart can't be aligned to the original (unpadded) source —
        // falling back would put notes `leadInSeconds` late — so surface a
        // hard error instead of silently hanging on "Loading chart…".
        if (cancelled || requestId !== previewAudioRequestRef.current) return;
        if (previewAudioCacheRef.current.entries !== cache) return;
        setLoadedPreview({ scopeKey, ...EMPTY_PREVIEW_AUDIO });
        setPreviewAudioError({
          scopeKey,
          key: previewTargetKey,
          message: missingPreviewAudioMessage(),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, previewAnalysisAudioPath, previewTargetKey, needsPaddedAudio]);

  useEffect(() => () => {
    previewAudioRequestRef.current += 1;
    previewAudioCacheRef.current = { scopeKey: null, entries: new Map() };
  }, []);

  // A cached take is ready on the render that selects it (no empty frame on
  // the way back to a take heard before).
  const cacheHolder = previewAudioCacheRef.current;
  const cacheMatchesScope = cacheHolder.scopeKey === scopeKey;
  const cachedEntry = previewAnalysisAudioPath && cacheMatchesScope && loadedPreview.path !== previewAnalysisAudioPath
    ? cacheHolder.entries.get(previewAnalysisAudioPath) || null
    : null;
  const mountedPreviewAudio = loadedPreview.scopeKey === scopeKey && loadedPreview.path === previewAnalysisAudioPath
    ? loadedPreview
    : cachedEntry ? { path: previewAnalysisAudioPath, ...cachedEntry } : EMPTY_PREVIEW_AUDIO;
  const source = resolvePreviewAudioSource(take, {
    previewAudio: mountedPreviewAudio,
    sourceAudioBuffer,
    sourceAudioUrl,
    sourceAudioDuration,
  });
  return {
    ...source,
    previewAudioError: previewTargetKey && previewAudioError.scopeKey === scopeKey && previewAudioError.key === previewTargetKey
      ? previewAudioError.message
      : "",
  };
}

function effectiveGenerator(generators = [], generatorId = "", preferences = {}) {
  const selectable = selectableGeneratorsFrom(generators, preferences);
  return selectable.find((generator) => generator.id === generatorId) || selectable[0] || generators[0] || null;
}

export function demucsAuditionKey(artifactId, stemSetId, stem) {
  return `${artifactId}:${stemSetId}:${stem}`;
}

export function separationStemsFor(artifact, generator = null) {
  return separationStemSet(artifact, generatorStemSetId(generator));
}

// Whether a separation already has cached stems on disk for this generator's
// separation model. When it does, a generation reuses them and never re-runs
// Demucs, so the live card must not claim it's "separating stems" — that only
// happens for a fresh separation (e.g. a new lead-in variant, or a model with
// its own stems on a separation it hasn't used yet).
function separationIsCached(artifact, generator = null) {
  if (!artifact) return false;
  if (generatorStemSetId(generator) !== "htdemucs") return hasSeparation(artifact, generatorStemSetId(generator));
  if (artifact.cache?.workspace) return true;
  return hasSeparation(artifact);
}

function demucsArtifactFromResult(result, fallback = {}) {
  const now = Date.now();
  return {
    id: fallback.id || result.id || DEFAULT_DEMUCS_ID,
    engineId: result.engineId || fallback.engineId || result.id || fallback.id || DEFAULT_DEMUCS_ID,
    name: result.name || fallback.name || "Demucs separation",
    status: "ready",
    createdAt: result.createdAt || fallback.createdAt || now,
    updatedAt: now,
    profile: result.profile || fallback.profile || "Standard Demucs",
    audioSha256: result.audioSha256 || fallback.audioSha256 || null,
    stems: result.stems || fallback.stems || {},
    stemSets: result.stemSets || fallback.stemSets || {},
    cache: result.cache || fallback.cache || {},
    provenance: result.provenance || fallback.provenance || null,
    metrics: result.metrics || fallback.metrics || null,
    sourceTransform: result.sourceTransform || fallback.sourceTransform || null,
    sourceVariantKey: result.sourceTransform?.key || fallback.sourceVariantKey || "lead-in:0",
  };
}

// A separation's stored tables file as it was when saved.
function tablesKey(artifact, stemSetId) {
  const tables = artifact?.stemSets?.[stemSetId]?.melTables;
  return tables?.path ? `${tables.path}|${JSON.stringify(tables.identity || null)}` : "";
}

function sourceVariantKeyFromArtifact(artifact) {
  return artifact.sourceVariantKey;
}

// The separation a lead-in's charts use, from its separations (all made with
// that lead-in): the first of `preferredIds` that holds the stem set, else the
// newest that does, else the first preferred one (to be filled by the run).
export function separationForLeadIn(artifacts, preferredIds, stemSetId) {
  const preferred = preferredIds.map((id) => artifacts.find((artifact) => artifact.id === id)).filter(Boolean);
  const holds = (artifact) => hasSeparation(artifact, stemSetId);
  const made = (artifact) => Number(artifact.updatedAt || artifact.createdAt || 0);
  const newest = artifacts.filter(holds).sort((a, b) => made(b) - made(a))[0];
  return preferred.find(holds) || newest || preferred[0] || null;
}

function newDemucsId() {
  return `demucs_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function preferredGeneratorDifficulty(generator) {
  const supported = generatorDifficultyIds(generator);
  return supported.includes("expert") ? "expert" : supported[supported.length - 1] || "expert";
}

function stageStatusMessage(event) {
  const names = {
    queued: msg("Queued generation job"),
    timing: msg("Detecting timing grid"),
    smoothing: msg("Smoothing timing grid"),
    demucs: msg("Preparing Demucs separation"),
    features: msg("Building stem features"),
    chart: msg("Generating chart"),
    done: msg("Finalizing chart"),
    saved: msg("Loading generated chart"),
  };
  const name = names[event.stage] ? t(names[event.stage]) : event.stage || t("Generation");
  if (event.cache === "hit") return t("{step}: reused.", { step: name });
  if (event.status === "completed") return t("{step}: done.", { step: name });
  if (event.status === "failed") return t("{step}: failed.", { step: name });
  return t("{step}…", { step: name });
}

// Scrape a percentage out of an engine log line (tqdm bars, "45.2%", etc).
// Returns the last percent mentioned, or null when the line has none.
function parseLogPercent(message = "") {
  const matches = String(message).match(/(\d{1,3}(?:\.\d+)?)\s*%/g);
  if (!matches) return null;
  const value = Number.parseFloat(matches[matches.length - 1]);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

// Last engine manifest any workspace loaded. A newly opened project starts from
// it so the model picker is filled on the first frame, then refreshes it.
let lastGeneratorManifest = null;

function generatorStateFromManifest(manifest) {
  return {
    generators: manifest?.generators || [],
    setupStatus:
      manifest?.setup || manifest?.supportedPlatform === false
        ? {
            ...(manifest.setup || {}),
            supportedPlatform: manifest.supportedPlatform,
            platform: manifest.platform,
            arch: manifest.arch,
            ready: Boolean(manifest.setup?.ready),
            message: manifest.error || manifest.setup?.message || "",
            status: manifest.status || manifest.setup?.status || "",
          }
        : null,
    engineError: manifest?.available === false ? manifest.error || t("Generator engine is unavailable.") : "",
    preferences: manifest?.preferences || {},
  };
}

function pickGeneratorId(generators, current, preferences = {}) {
  return selectableGeneratorsFrom(generators, preferences).some((generator) => generator.id === current)
    ? current
    : defaultGeneratorIdFrom(generators, preferences);
}

function initialCompareVersionIds(versions, importedVersion, generatedVersion) {
  const first = importedVersion?.id || versions[0]?.id || "imported";
  const second = generatedVersion?.id || versions[1]?.id || first;
  return [first, second];
}

function fileBaseName(name) {
  return name.replace(/\.[^/.]+$/, "").replace(/[_.-]+/g, " ").trim();
}

function cleanPartialNoteLines(lines = []) {
  return lines
    .map((line) => Array.isArray(line) ? line.slice(0, 3).map((value) => Number(value)) : null)
    .filter((line) => line && line.every(Number.isFinite));
}

function mergePartialChartEvent(previous = null, event = {}) {
  const timing = event.timing || previous?.timing || null;
  const noteLines = Array.isArray(event.noteLines)
    ? cleanPartialNoteLines(event.noteLines)
    : previous?.noteLines || [];
  return {
    ...(previous || {}),
    timing,
    noteLines,
    sequence: Number(event.sequence) || previous?.sequence || 0,
    complete: Boolean(event.complete),
    committedBeats: Number(event.committedBeats) || 0,
    totalBeats: Number(event.totalBeats) || previous?.totalBeats || 0,
    tokenCount: Number(event.tokenCount) || previous?.tokenCount || 0,
    eventCount: Number(event.eventCount) || previous?.eventCount || 0,
    noteLineCount: Number(event.noteLineCount) || noteLines.length,
    decodeIssues: event.decodeIssues || previous?.decodeIssues || null,
    instrument: event.instrument || previous?.instrument || "guitar",
    updatedAt: Date.now(),
  };
}

function chartTextFromPartial(live, difficulty = "expert", metadata = {}) {
  const timing = live?.timing;
  const syncLines = Array.isArray(timing?.syncLines) ? timing.syncLines : [];
  if (!syncLines.length) return "";
  return chartWriter.writeChartText(cleanPartialNoteLines(live.noteLines), {
    title: metadata.title || "Live Transcription",
    artist: metadata.artist || "Unknown Artist",
    charter: "Autochart",
    genre: metadata.genre || "",
    difficulty,
    // A drum or bass run's lines go in that part's section.
    ...(live.instrument && live.instrument !== "guitar" ? { track: chartWriter.partTrackSection(live.instrument, difficulty) } : {}),
    resolution: Number(timing.resolution) || 192,
    offset: Number(timing.offset) || 0,
    syncLines,
  }).text;
}

// One engine event's effect on a run's state.
export function runAfterEvent(run, event) {
  if (event.type === "song_map") return { ...run, map: mergeSongMap(run.map, event) };
  if (event.type === "stage") {
    // Engine time, and the queue keeps when a stage began (`since`), so a run
    // opened partway through still shows real step times.
    const at = Number(event.time) || Date.now();
    const status = event.status || "running";
    const earlier = run.stages?.[event.stage];
    const next = {
      ...run,
      map: mergeSongMap(run.map, event),
      stages: {
        ...run.stages,
        [event.stage]: {
          status,
          cache: event.cache === "hit",
          downloading: Boolean(event.downloading),
          since: earlier?.since || Number(event.since) || at,
          until: status === "running" ? 0 : at,
          // A download is shown on a step that may not have started: the
          // step as it was, to go back to when the download ends.
          ...(event.downloading ? { beforeDownload: earlier?.downloading ? earlier.beforeDownload : earlier || null } : {}),
        },
      },
    };
    // The ONNX demucs stage emits a `progress` field as an index/total
    // fraction. Capture it as a 0..100 in-stage percent so the canonical
    // progress function can map it into the demucs stage range only — it
    // must never leak as the whole-run percent.
    //
    // A download's fraction is not chart progress: the step it falls on has
    // barely begun, so its own percent would sit at the step's start (2% on a
    // first run). The browser version reports downloads apart from it, and
    // every surface shows the download's own percent while one runs.
    if (typeof event.progress === "number" && Number.isFinite(event.progress) && event.stage && !event.downloading) {
      const frac = Math.max(0, Math.min(1, event.progress));
      next.stageProgress = { ...(run.stageProgress || {}), [event.stage]: frac * 100 };
    }
    // The model a download is fetching, in bytes across the whole download,
    // and the label of the model it belongs to (the engine's catalog name).
    if (event.downloading) {
      next.download = {
        loaded: Number(event.downloadedBytes) || 0,
        total: Number(event.downloadBytes) || 0,
        label: String(event.downloadLabel || ""),
      };
    }
    // Time the separation so a slow device can be offered Lite. Once
    // it's slow it stays slow for the run, so the offer doesn't flicker.
    if (event.stage === "demucs" && event.status === "running" && !event.downloading) {
      next.separationClock = nextSeparationClock(run.separationClock, event);
      if (!run.slowSeparation && separationIsSlow(next.separationClock)) next.slowSeparation = true;
    }
    // Gone once no step is waiting on one (other steps' events come in
    // while a download runs alongside them).
    if (!Object.values(next.stages).some((info) => info?.downloading)) next.download = null;
    return next;
  }
  // The download shown on a step ended: the step goes back to what it was.
  if (event.type === "download_done") {
    const info = run.stages?.[event.stage];
    if (!info?.downloading) return run;
    const stages = { ...run.stages };
    if (info.beforeDownload) stages[event.stage] = info.beforeDownload;
    else delete stages[event.stage];
    return { ...run, stages, download: null };
  }
  if (event.type === "partial_chart") {
    return { ...run, live: mergePartialChartEvent(run.live, event) };
  }
  // Beat-diffusion models stream every step for the live board. The queue
  // keeps one event per kind, so a watched run doesn't replay them.
  if (event.type === "beat_diffusion") {
    return run.writer ? { ...run, score: mergeScoreEvent(run.score, event) } : run;
  }
  if (event.type === "analysis_audio") {
    // The engine cached the run's analysis audio (padded when the run uses
    // lead-in silence). The live board plays this instead of the unpadded
    // source so in-flight playback matches the final take's timeline. The
    // event's lead-in is authoritative — the main process normalizes and
    // clamps it, and it is what's actually baked into the audio file.
    const ms = Number(event.leadInSilenceMs);
    return {
      ...run,
      analysisAudioPath: event.path || "",
      ...(Number.isFinite(ms) ? { leadInSilenceMs: ms, leadInSeconds: ms / 1000 } : {}),
    };
  }
  if (event.type === "runtime_fallback") {
    // The ONNX session loader latched a failed GPU EP (webgpu/cuda)
    // to CPU for the rest of this run. Surface it once on the run so the
    // progress panel can show a quiet inline notice. A run the GPU brought
    // down starts over, so what it had shown so far goes too.
    const fallback = {
      from: event.from || "",
      reason: event.reason || "",
      outOfMemory: Boolean(event.outOfMemory),
      restarted: Boolean(event.restarted),
    };
    if (event.restarted) {
      return { ...run, stages: {}, stageProgress: {}, download: null, live: null, score: null, runtimeFallback: fallback };
    }
    return run.runtimeFallback ? run : { ...run, runtimeFallback: fallback };
  }
  if (event.type === "log") {
    const logs = [...run.logs, { stream: event.stream || "stdout", message: event.message || "" }];
    const next = { ...run, logs: logs.length > 200 ? logs.slice(logs.length - 200) : logs };
    // Engine log events carry the stage they belong to; any percent in
    // the line (e.g. a tqdm bar) becomes real in-stage progress, mapped
    // into that stage's own range only — never shown raw.
    // A download's own percent isn't the step's.
    const percent = event.downloading ? null : parseLogPercent(event.message);
    if (percent != null && event.stage) {
      next.stageProgress = { ...(run.stageProgress || {}), [event.stage]: percent };
    }
    return next;
  }
  return run;
}

export function buildLiveGenerationPreview(live, difficulty, metadata) {
  if (!live) return null;
  const chartText = chartTextFromPartial(live, difficulty, metadata);
  const committedBeats = Number(live.committedBeats) || 0;
  const totalBeats = Number(live.totalBeats) || 0;
  const percent = totalBeats ? Math.min(100, Math.max(0, (committedBeats / totalBeats) * 100)) : 0;
  if (!chartText) {
    return { ...live, chartText: "", track: null, percent, noteCount: 0, durationSec: 0, committedSeconds: 0 };
  }
  try {
    const chart = parseChart(chartText);
    const track = buildPlayablePartTrack(chart, live.instrument || "guitar", difficulty);
    const resolution = Number(chart.song?.resolution) || Number(live.timing?.resolution) || 192;
    const lastNote = track.notes[track.notes.length - 1];
    const durationSec = totalBeats ? track.tempoMap.tickToSeconds(totalBeats * resolution) : lastNote?.endTime || 0;
    const committedSeconds = committedBeats ? track.tempoMap.tickToSeconds(committedBeats * resolution) : 0;
    track.visualDuration = Math.max(durationSec, committedSeconds, lastNote?.endTime || 0);
    return {
      ...live,
      chartText,
      track,
      percent,
      durationSec,
      committedSeconds,
      noteCount: track.notes.length,
    };
  } catch {
    return { ...live, chartText, track: null, percent, noteCount: 0, durationSec: 0, committedSeconds: 0 };
  }
}

export function fmtTime(seconds) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function revokeObjectUrlRef(ref) {
  if (ref.current) {
    URL.revokeObjectURL(ref.current);
    ref.current = null;
  }
}

function stemDisplayName(stem, stemSetId = "htdemucs") {
  // htdemucs_6s splits guitar out, so its "other" is everything left over.
  if (stemSetId !== "htdemucs" && stem === "other") return t("Other stem");
  const names = {
    guitar: msg("Guitar stem"),
    other: msg("Guitar / other stem"),
    piano: msg("Piano stem"),
    drums: msg("Drums stem"),
    bass: msg("Bass stem"),
    vocals: msg("Vocals stem"),
  };
  return names[stem] ? t(names[stem]) : t("{stem} stem", { stem });
}

// Stems heard together ("guitar+drums") read as "Guitar + Drums".
function stemsDisplayName(stem, stemSetId = "htdemucs") {
  const parts = stemParts(stem);
  if (parts.length < 2) return stemDisplayName(stem, stemSetId);
  const rows = stemRowsFor(stemSetId);
  return parts.map((id) => t(rows.find((row) => row.id === id)?.label || id)).join(" + ");
}

// An imported chart's guitar takes come from the chart and aren't saved.
function randomSeedValue() {
  return String(Math.floor(1000 + Math.random() * 9999000));
}

// A project that ships a human-charted notes.chart reuses its sync track by
// default; songs generated from bare audio have nothing to reuse.
function defaultTimingDetectorFor(versions, importedSong) {
  return sourceChartPayloadFromVersions(versions, importedSong)?.text
    ? SOURCE_CHART_TIMING_DETECTOR_ID
    : DEFAULT_TIMING_DETECTOR_ID;
}

// A blank project opens on guitar unless only other instruments are installed
// (for example, someone who unchecked Guitar in first-run Setup).
function defaultOpeningPart(generators = []) {
  if (!generators.length) return "guitar";
  if (generators.some((generator) => generatorPart(generator) === "guitar" && generator.setup?.ready)) return "guitar";
  for (const part of ["drums", "bass", "vocals"]) {
    if (generators.some((generator) => generatorPart(generator) === part && generator.setup?.ready)) return part;
  }
  return "guitar";
}

export default function useGenerateProject({ importedSong, onSaved, onGeneratedSong, onProjectIdentified, visible = true }) {
  const songId = importedSong?.id ?? null;
  const [generationControls, setGenerationControls] = useState(DEFAULT_GENERATION_CONTROLS);
  // Id of the take that just finished generating, so the deck can flash it as
  // new for a beat. Cleared on a timer.
  const [justGeneratedId, setJustGeneratedId] = useState("");
  const justGeneratedTimer = useRef(null);
  const flashJustGenerated = useCallback((id) => {
    setJustGeneratedId(id);
    clearTimeout(justGeneratedTimer.current);
    justGeneratedTimer.current = setTimeout(() => setJustGeneratedId(""), 1700);
  }, []);
  const [advancedSettingsOpen, setAdvancedSettingsOpen] = useState(false);
  // The take whose settings were last loaded with "Use settings", plus the
  // controls it loaded, so the console can say whether they still match.
  const [reusedFrom, setReusedFrom] = useState(null);
  const [cachedGeneratorState] = useState(() => generatorStateFromManifest(lastGeneratorManifest));
  const [generators, setGenerators] = useState(cachedGeneratorState.generators);
  // Model settings from Settings (default model, Inpaint drafting).
  const [generatorPreferences, setGeneratorPreferences] = useState(cachedGeneratorState.preferences);
  const [generatorId, setGeneratorId] = useState(() => {
    const { generators: cached, preferences } = cachedGeneratorState;
    const saved = savedGeneratorChoice(importedSong?.settings?.generation);
    return saved ? pickGeneratorId(cached, saved, preferences) : defaultGeneratorIdFrom(cached, preferences);
  });
  // True once the model comes from the project or the user. Until then the
  // workspace follows the default model from Settings as the manifest loads.
  const generatorChosenRef = useRef(Boolean(savedGeneratorChoice(importedSong?.settings?.generation)));
  // The model picked for each other part (drums, bass, vocals); empty follows
  // the first that can run. Remembered per person, not per project.
  const [partPicks, setPartPicks] = useState(() => {
    const picks = {};
    for (const part of ["drums", "bass", "vocals"]) {
      try { picks[part] = localStorage.getItem(partPickKey(part)) || ""; } catch { picks[part] = ""; }
    }
    return picks;
  });
  const [setupStatus, setSetupStatus] = useState(cachedGeneratorState.setupStatus);
  const [engineError, setEngineError] = useState(cachedGeneratorState.engineError);
  // False until the first model list arrives. A list already loaded (the idle
  // prefetch, or an earlier song) counts, so a later song doesn't flash the
  // catalog default while the scan runs.
  const [modelsResolved, setModelsResolved] = useState(() => lastGeneratorManifest != null);
  const [seenManifest, setSeenManifest] = useState(lastGeneratorManifest);
  const applyGeneratorManifest = (manifest) => {
    lastGeneratorManifest = manifest;
    const next = generatorStateFromManifest(manifest);
    setGenerators(next.generators);
    setGeneratorPreferences(next.preferences);
    setSetupStatus(next.setupStatus);
    setEngineError(next.engineError);
    setGeneratorId((current) => generatorChosenRef.current
      ? pickGeneratorId(next.generators, current, next.preferences)
      : defaultGeneratorIdFrom(next.generators, next.preferences));
  };
  // The prefetch finishes without rendering. Pick it up on the next render
  // (opening the song) so the plate never shows the catalog default.
  if (lastGeneratorManifest && seenManifest !== lastGeneratorManifest) {
    setSeenManifest(lastGeneratorManifest);
    applyGeneratorManifest(lastGeneratorManifest);
    if (!modelsResolved) setModelsResolved(true);
  }
  const [busyAction, setBusyAction] = useState("");
  const generationInFlightRef = useRef(false);
  // A GPU failure's CPU retry, kept with its part: later queued runs don't
  // take the offer away, and the queue never stops for it. One offer per
  // part; a new failure of the same part replaces it.
  const [cpuRetries, setCpuRetries] = useState([]);
  const takenRetriesRef = useRef(new WeakSet());
  const [statusMsg, setStatusMsg] = useState("");
  const [rbMissingSheet, setRbMissingSheet] = useState(null);
  // Bumped on each successful library save so the deck button can flash a
  // confirmation. A timestamp (not a bool) lets repeat saves re-trigger it.
  const [librarySavedAt, setLibrarySavedAt] = useState(0);
  // Asks for the songs folder (instead of a status line) when Save hits a
  // missing library folder, then resumes the save.
  const libraryFolderGate = useLibraryFolderGate();
  const [genRun, setGenRun] = useState(null);
  const [startingPart, setStartingPart] = useState("");
  // Parts queued behind the run on screen: "Add to queue" while another part
  // generates, and they run back to back in the order they were added, one
  // waiting run per part. Each entry carries the settings (and, for vocals,
  // the lyrics) as they stood when it was queued; things earlier runs produce
  // (stems, the song record, the part's slots) are resolved when the run
  // starts. Memory only: closing the app clears it.
  const [partQueue, setPartQueue] = useState([]);
  // Each part's final slots as shown, for a queued run to read when its turn
  // comes (parts.jsx keeps this current).
  const partSlotsRef = useRef({});
  // This project instance's key for the engine-turn hold.
  const turnKeyRef = useRef(`parts:${Math.random().toString(36).slice(2)}`);
  // Switching a slow run to Fretformer 2 Lite: { phase: "stopping" |
  // "downloading" | "starting" | "failed", percent, error }.
  const [liteSwitch, setLiteSwitch] = useState(null);
  const genRunRef = useRef(null);
  genRunRef.current = genRun;
  // The in-flight run's analysis audio. Loaded when the run uses lead-in
  // silence (the analysis audio is the PADDED source — see below) OR when the
  // source buffer isn't in memory yet (first-time songs have no importedSong
  // until the run saves; without this the live board gets audioBuffer=null and
  // play is silent). For lead-in runs this lets the live board play the same
  // padded timeline the chart is being written in — so 0:00 includes the
  // lead-in, matching the final take — instead of the unpadded source with a
  // negative chart offset. Skipped when lead-in is 0 AND a source buffer
  // already exists (byte-identical duplicate).
  const [liveAnalysisAudioBuffer, setLiveAnalysisAudioBuffer] = useState(null);
  // The same run audio as a streamable URL, for long takes that stream instead
  // of being read whole over IPC.
  const [liveAnalysisAudioUrl, setLiveAnalysisAudioUrl] = useState(null);
  // Whether the preview area should show the live generation board vs the
  // selected version's chart while a run is in flight. Defaults true at the
  // start of each generate (handleGenerate). Selecting any version in the
  // deck clears it so the user can get back to their existing chart; the live
  // stage's own "Chart" pill does the same.
  const [liveStageFocused, setLiveStageFocused] = useState(false);
  // Timing the words of a lyrics take (startLyricsAlign): the song map the
  // stage draws while it runs, the clip being listened to lit, each word's
  // time landing as a mark.
  const [lyricsAlignRun, setLyricsAlignRun] = useState(null);
  // The word-timing job in flight, so Stop can end it from anywhere: the tab
  // that started it may be gone when the run ends.
  const lyricsAlignJobRef = useRef(null);
  const cancelLyricsAlign = () => lyricsAlignJobRef.current?.cancel();
  // Whether the single-take preview is audibly playing right now. A ref, not
  // state: it's only read at generate time to decide whether the live board
  // may take over the stage — starting a generation must not interrupt a
  // listen (the live take card in the deck stays available to focus it).
  const previewPlayingRef = useRef(false);
  const reportPreviewPlaying = useCallback((playing) => {
    previewPlayingRef.current = Boolean(playing);
  }, []);
  // Ref mirror of previewMode so the async generate flow can read the mode at
  // COMPLETION time (the closure only has the value from when it started).
  const previewModeRef = useRef("single");
  const [details, setDetails] = useState(EMPTY_DETAILS);
  const [pendingAudioFile, setPendingAudioFile] = useState(null);
  const [pendingAlbumFile, setPendingAlbumFile] = useState(null);
  const [pendingAlbumUrl, setPendingAlbumUrl] = useState(null);
  // The saved cover was taken off (the generated one shows); the next save
  // removes it from the project.
  const [albumCleared, setAlbumCleared] = useState(false);
  // Separations whose stored tables can't be read any more (the cache was
  // cleared since). They show as not separated; the next chart separates the
  // song again. Keyed by file identity, so a fresh separation counts again.
  const [goneTables, setGoneTables] = useState(() => new Set());
  const [background, setBackground] = useState(null);
  const [videoSheetOpen, setVideoSheetOpen] = useState(false);
  const openVideoSheet = useCallback(() => setVideoSheetOpen(true), []);
  const closeVideoSheet = useCallback(() => setVideoSheetOpen(false), []);
  const [pendingBgFile, setPendingBgFile] = useState(null);
  const [pendingBgFromAudio, setPendingBgFromAudio] = useState(false);
  const [previewMode, setPreviewMode] = useState("single");
  useEffect(() => {
    previewModeRef.current = previewMode;
  }, [previewMode]);
  const pendingSeedSongIdRef = useRef(null);
  const [deckTab, setDeckTab] = useState("takes");
  // Which tab the right rail shows: "generate" (console + takes deck),
  // "regen" (regenerate bars) or "edit" (edit notes). The last two work on
  // the selected take through the editor session below.
  const [workTab, setWorkTab] = useState("generate");
  const [editorState, dispatchEditor] = useReducer(editorReducer, undefined, () => createEditorState(null));
  const [editorSourceVersionId, setEditorSourceVersionId] = useState("");
  // The Inpaint model picked for the take open in the editor (sourceKey).
  const [inpaintPick, setInpaintPick] = useState({ sourceKey: "", generatorId: "" });
  const [editorDraftVersionId, setEditorDraftVersionId] = useState("");
  const [editorDirty, setEditorDirty] = useState(false);
  const [editorSavedAt, setEditorSavedAt] = useState(0);
  const editorSavingRef = useRef(false);
  // The editor save in flight (resolves when it ends), and whether one is
  // running, so the autosave arms again once it ends.
  const editorSaveRef = useRef(Promise.resolve());
  const [editorSaving, setEditorSaving] = useState(false);
  const editorDirtyRef = useRef(editorDirty);
  editorDirtyRef.current = editorDirty;
  // Edits made this session whose place in the final chart isn't saved yet.
  const editSlotsUnsavedRef = useRef(new Set());
  const editorRevisionRef = useRef(0);
  editorRevisionRef.current = editorState.revision;
  const [localVersions, setLocalVersions] = useState([]);
  const unplayableVersionsRef = useRef([]);
  const [finalSlots, setFinalSlots] = useState(() => emptyFinalSlots());
  const [singleVersion, setSingleVersion] = useState("imported");
  const [compareVersionIds, setCompareVersionIds] = useState(["imported"]);
  const [compareSelection, setCompareSelection] = useState([]);
  // Takes of the song's other parts (drums, bass), so a compare can hold a
  // guitar take and a drum take side by side.
  const [partTakes, setPartTakes] = useState([]);
  // The part on screen (parts.jsx): its model's stems are the ones the
  // Separation tab and the stage's stem picker show.
  const [stemPart, setStemPartState] = useState(() => defaultOpeningPart(cachedGeneratorState.generators));
  const partTouchedRef = useRef(false);
  const selectStemPart = useCallback((next) => {
    partTouchedRef.current = true;
    setStemPartState(next);
  }, []);
  useEffect(() => {
    if (!importedSong && !partTouchedRef.current && generators.length > 0) {
      setStemPartState(defaultOpeningPart(generators));
    }
  }, [generators, importedSong]);
  // The song whose opening part was picked, so a refresh of the same song
  // keeps the part that's on.
  const lastPartSongIdRef = useRef(null);
  // The song's other parts as saved: { drums: { takes, slots, removed, meta }, bass: ... }.
  const [songParts, setSongParts] = useState({});
  // The latest parts and song, for a run that ends later (the lyrics align)
  // to save against what's on screen then, not what was when it started.
  const songPartsRef = useRef(songParts);
  songPartsRef.current = songParts;
  const songIdRef = useRef(songId);
  songIdRef.current = songId;
  // The song's own sections (record.sections), which a part's run can write.
  const [songSections, setSongSections] = useState(null);
  const [sourceArtifacts, setSourceArtifacts] = useState(() => emptySourceArtifacts());
  const [demucsAudition, setDemucsAudition] = useState(null);
  const [demucsAuditionLoadingKey, setDemucsAuditionLoadingKey] = useState("");
  const [demucsAuditionMode, setDemucsAuditionMode] = useState("single");
  // The stem picked on the highway's stage (heard and drawn on the board), for
  // the song it was picked on.
  const [stageStemPick, setStageStemPick] = useState({ songId: null, stem: null });
  // The separation the Separation stage shows (its card is picked in the deck).
  const [demucsViewId, setDemucsViewId] = useState("");
  const pendingAlbumUrlRef = useRef(null);
  const pendingBgUrlRef = useRef(null);
  // What a save still has to write: the picked cover/background/audio and the
  // details, as they are now (a run ends minutes after it started).
  const pendingAlbumFileRef = useRef(null);
  const pendingBgFileRef = useRef(null);
  const pendingAudioFileRef = useRef(null);
  const albumClearedRef = useRef(false);
  const backgroundRef = useRef(null);
  // Their writes, one chain each, so two quick changes land in order.
  const albumSaveChainRef = useRef(Promise.resolve());
  const bgSaveChainRef = useRef(Promise.resolve());
  const detailsRef = useRef(details);
  detailsRef.current = details;
  const detailsDirtyRef = useRef(false);
  const detailsSongIdRef = useRef(null);
  const detailsSaveChainRef = useRef(Promise.resolve());
  const partSaveTimerRef = useRef(0);
  // The part changes waiting to be written: the song they were made on, then
  // the latest of each part.
  const pendingPartsRef = useRef(null);
  const partSaveChainRef = useRef(Promise.resolve());
  const demucsAuditionUrlRef = useRef(null);
  const mediaRequestRef = useRef(0);
  const mediaTransactionRef = useRef(false);
  const busy = Boolean(busyAction);

  const setPendingAlbum = (file) => {
    pendingAlbumFileRef.current = file;
    setPendingAlbumFile(file);
  };
  const setPendingBg = (file) => {
    pendingBgFileRef.current = file;
    setPendingBgFile(file);
  };
  const setPendingAudio = (file) => {
    pendingAudioFileRef.current = file;
    setPendingAudioFile(file);
  };
  const markAlbumCleared = (cleared) => {
    albumClearedRef.current = cleared;
    setAlbumCleared(cleared);
  };
  const setBackgroundMedia = (next) => {
    backgroundRef.current = next;
    setBackground(next);
  };

  // The song the details belong to: the one they were typed on, else a new
  // project's seeded record. Never the song open now: details typed on a
  // project that has no record yet belong to that project alone.
  const detailsTargetSongId = () => detailsSongIdRef.current || pendingSeedSongIdRef.current || null;

  // Errors from a save the user made are reported while its project is still
  // the open one; a save that lands after another song opened stays quiet.
  const reportSaveError = (targetSongId, err) => {
    if ((songIdRef.current || pendingSeedSongIdRef.current) !== targetSongId) return;
    setStatusMsg(err?.message || t("Save failed"));
  };

  // Persist cover/background changes on an already-saved project right away,
  // serialized per channel so a quick clear or swap lands in order.
  const persistMediaAsset = (chainRef, targetSongId, patch, onDone) => {
    if (!targetSongId) return Promise.resolve();
    const next = chainRef.current
      .catch(() => {})
      .then(async () => {
        await updateSongRecord(targetSongId, patch);
        onDone?.();
        onSaved?.();
      })
      .catch((err) => reportSaveError(targetSongId, err));
    chainRef.current = next;
    return next;
  };

  const buildPendingMediaPatch = ({ includeAudio = true } = {}) => {
    const blobPatch = {};
    const assetPatch = {};
    const audioFile = pendingAudioFileRef.current;
    if (includeAudio && audioFile) {
      blobPatch.audio = audioFile;
      assetPatch.audio = audioFile.name || "song.bin";
    }
    const albumFile = pendingAlbumFileRef.current;
    if (albumFile) {
      blobPatch.albumArt = albumFile;
      assetPatch.albumArt = albumFile.name || "album.bin";
    } else if (albumClearedRef.current) {
      blobPatch.albumArt = null;
      assetPatch.albumArt = null;
    }
    const bgFile = pendingBgFileRef.current;
    if (bgFile) {
      const bgType = isVideoMedia(bgFile) ? "video" : "image";
      blobPatch.background = { type: bgType, blob: bgFile };
      assetPatch.background = { type: bgType, file: bgFile.name || "background.bin" };
    } else if (!backgroundRef.current) {
      blobPatch.background = null;
      assetPatch.background = null;
    }
    if (!Object.keys(blobPatch).length) return null;
    return { _blobs: blobPatch, assets: assetPatch };
  };

  const flushDetails = () => {
    if (!detailsDirtyRef.current) return detailsSaveChainRef.current;
    const targetSongId = detailsTargetSongId();
    if (!targetSongId) return Promise.resolve();
    const snapshot = {
      title: detailsRef.current.title,
      artist: detailsRef.current.artist,
      album: detailsRef.current.album,
      year: detailsRef.current.year,
      genre: detailsRef.current.genre,
      charter: detailsRef.current.charter,
    };
    detailsDirtyRef.current = false;
    const next = detailsSaveChainRef.current
      .catch(() => {})
      .then(async () => {
        await updateSongRecord(targetSongId, { meta: snapshot });
        onSaved?.();
      })
      .catch((err) => {
        // Still unsaved: the next flush writes it again.
        if (detailsTargetSongId() === targetSongId) detailsDirtyRef.current = true;
        reportSaveError(targetSongId, err);
      });
    detailsSaveChainRef.current = next;
    return next;
  };
  const flushDetailsRef = useRef(flushDetails);
  flushDetailsRef.current = flushDetails;

  // Writes whatever part changes are waiting: the latest of each part, once,
  // to the song they were changed on.
  const flushSongParts = () => {
    clearTimeout(partSaveTimerRef.current);
    partSaveTimerRef.current = 0;
    const pending = pendingPartsRef.current;
    pendingPartsRef.current = null;
    // A new project has no record yet: its parts go in with its first save.
    if (!pending?.songId) return partSaveChainRef.current;
    const targetSongId = pending.songId;
    const next = partSaveChainRef.current
      .catch(() => {})
      .then(async () => {
        await updateSongRecord(targetSongId, { parts: pending.parts });
        onSaved?.();
      })
      .catch((err) => {
        const queued = pendingPartsRef.current;
        // Unsaved: kept for its own song, behind anything newer for it.
        if (!queued || queued.songId === targetSongId) {
          pendingPartsRef.current = {
            songId: targetSongId,
            parts: { ...pending.parts, ...(queued?.parts || {}) },
          };
          if ((songIdRef.current || pendingSeedSongIdRef.current) === targetSongId) {
            setStatusMsg(err?.message || t("Could not save the take."));
          }
          return;
        }
        // Its song is no longer open and newer changes hold the slot: those
        // keep their place, and this one is said rather than lost quietly.
        setStatusMsg(err?.message || t("Could not save the take."));
      });
    partSaveChainRef.current = next;
    return next;
  };
  const flushSongPartsRef = useRef(flushSongParts);
  flushSongPartsRef.current = flushSongParts;

  useEffect(() => {
    const unregister = registerPendingSave(() => {
      void flushSongPartsRef.current();
      return Promise.all([
        flushDetailsRef.current(),
        albumSaveChainRef.current,
        bgSaveChainRef.current,
        partSaveChainRef.current,
      ]);
    });
    return () => {
      unregister();
      void Promise.all([
        flushDetailsRef.current(),
        flushSongPartsRef.current(),
        albumSaveChainRef.current,
        bgSaveChainRef.current,
      ]);
    };
  }, []);

  // The editors' changes are written when the tab, the project or the window
  // goes away, not only when their moment passes.
  useEffect(() => {
    if (!visible) void flushSongPartsRef.current();
  }, [visible]);

  useEffect(() => {
    if (workTab !== "edit") void flushSongPartsRef.current();
  }, [workTab]);

  useEffect(() => {
    if (!detailsDirtyRef.current || !detailsTargetSongId()) return undefined;
    const timer = setTimeout(() => { void flushDetailsRef.current(); }, 800);
    return () => clearTimeout(timer);
  }, [details, songId]);

  useEffect(() => {
    if (!visible) {
      previewPlayingRef.current = false;
      void flushDetailsRef.current();
    }
  }, [visible]);

  useEffect(() => {
    if (!visible) {
      // The idle startup workspace prefetches the model list so the first
      // opened project (and the main process's model scan) start warm.
      if (!lastGeneratorManifest) {
        listGenerators().then((manifest) => { lastGeneratorManifest ??= manifest; }).catch(() => {});
      }
      return undefined;
    }
    let active = true;
    if (lastGeneratorManifest) {
      applyGeneratorManifest(lastGeneratorManifest);
      setModelsResolved(true);
    }
    listGenerators()
      .then((manifest) => {
        if (!active) return;
        applyGeneratorManifest(manifest);
      })
      .catch((err) => {
        if (!active) return;
        setGenerators([]);
        setSetupStatus(null);
        setEngineError(err.message || t("Generator engine is unavailable."));
      })
      .finally(() => {
        if (active) setModelsResolved(true);
      });
    return () => {
      active = false;
    };
    // applyGeneratorManifest closes over the setters and the choice ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  useEffect(() => {
    const selected = effectiveGenerator(generators, generatorId, generatorPreferences);
    if (!selected) return;
    const supported = generatorDifficultyIds(selected);
    setGenerationControls((current) =>
      supported.includes(current.difficulty)
        ? current
        : { ...current, difficulty: preferredGeneratorDifficulty(selected) }
    );
  }, [generatorId, generators, generatorPreferences, generationControls.difficulty]);

  useEffect(() => {
    return subscribeGenerationEvents((event) => {
      if (!event) return;
      const activeRun = genRunRef.current;
      if (!activeRun || activeRun.finishedAt) return;
      if (event.jobId && event.jobId !== activeRun.jobId) return;
      const forActiveRun = (run) => {
        if (!run || run.finishedAt) return false;
        if (event.jobId && run.jobId && event.jobId !== run.jobId) return false;
        return true;
      };
      if (event.type === "canceled") {
        let matched = false;
        setGenRun((run) => {
          if (!forActiveRun(run)) return run;
          matched = true;
          return { ...run, finishedAt: Date.now(), ok: false, canceled: true, error: "", stopping: false };
        });
        if (matched) setStatusMsg(t("Stopped."));
        return;
      }
      if (event.type === "error") {
        const message = engineFailureMessage(event, t("Generation failed."));
        setStatusMsg(message);
        setGenRun((run) =>
          forActiveRun(run) ? { ...run, error: message, errorCode: event.code || "" } : run
        );
        return;
      }
      if (event.type === "stage") setStatusMsg(stageStatusMessage(event));
      setGenRun((run) => (forActiveRun(run) ? runAfterEvent(run, event) : run));
    });
  }, []);

  // A take the queue finishes for this open project joins its takes and final
  // chart without touching what's on screen, unless the run was being watched.
  // The other parts come back as the queue saved them (their takes, slots and
  // lyrics), so a later save here doesn't drop what the queue added.
  useEffect(() => {
    if (!songId) return undefined;
    const reload = async (jobId = "") => {
      const watched = Boolean(jobId) && watchedJobRef.current === jobId;
      try {
        // Part changes still waiting are in the record before it's read back.
        await flushSongPartsRef.current();
        const record = await getSongRecord(songId);
        if (!record) return;
        const { playable: versions, unplayable } = readVersionsFromRecord(record);
        unplayableVersionsRef.current = unplayable;
        setLocalVersions((current) => [...current, ...versions.filter((version) => !current.some((item) => item.id === version.id))]);
        setFinalSlots(finalSlotsFromRecord(record, versions));
        setSourceArtifacts(normalizeSourceArtifactsState(record.sourceArtifacts));
        setSongParts(record.parts || {});
        const newest = versions.filter((version) => version.source === "generated").at(-1);
        if (newest && watched) {
          if (!previewPlayingRef.current && previewModeRef.current !== "compare") setSingleVersion(newest.id);
          flashJustGenerated(newest.id);
        }
      } catch (error) {
        console.warn("[generation] Could not add the queue's take:", error);
      }
    };
    const offEvents = subscribeGenerationEvents((event) => {
      if (event?.type === "project_saved" && event.projectId === songId && queueSongRunning()) reload(event.jobId);
    });
    const offRecords = subscribeQueueRecords((id) => {
      if (id === songId) reload();
    });
    return () => {
      offEvents();
      offRecords();
    };
  }, [songId]);

  // While the queue charts this project, the page shows that run as its own:
  // the same progress and live notes, caught up from what the queue has seen.
  const watchedJobId = useSyncExternalStore(subscribeQueue, () => queueJobIdFor(songId));
  const watchedJobRef = useRef("");
  useEffect(() => {
    if (watchedJobId) {
      if (genRun?.jobId === watchedJobId) return;
      // The song's own runs (a project run or a queued part) keep the stage
      // until they're done; a Library queue run for this song waits for them.
      const ownRun = genRun && !genRun.watching && !genRun.finishedAt;
      if (ownRun || partQueue.length || generationInFlightRef.current) return;
      if (busyAction && !watchedJobRef.current) return;
      const job = queueJobFor(songId);
      if (!job) return;
      watchedJobRef.current = job.jobId;
      setGenRun(job.events.reduce(runAfterEvent, {
        songId,
        jobId: job.jobId,
        part: job.part || "guitar",
        watching: true,
        startedAt: job.startedAt,
        finishedAt: 0,
        ok: false,
        canceled: false,
        stopping: false,
        error: "",
        stages: {},
        logs: [],
        live: null,
        runtimeFallback: null,
        hardwareMode: job.hardwareMode === "cpu" ? "cpu" : "auto",
        generatorId: job.generatorId,
        modelLabel: job.generatorLabel || "",
        difficulty: job.difficulty,
        leadInSilenceMs: 0,
        leadInSeconds: 0,
        metadata: { title: job.title, artist: job.artist, charter: "Autochart", genre: "" },
        summary: [
          job.generatorLabel,
          DIFF[job.difficulty]?.name || job.difficulty,
          job.presetName && t(job.presetName),
          ...job.style.map(({ name, value }) => `${t(name)} ${value}`),
        ].filter(Boolean).join(" · "),
      }));
      setBusyAction("generating");
      setLiveStageFocused(previewModeRef.current !== "compare" && !previewPlayingRef.current);
      return;
    }
    const jobId = watchedJobRef.current;
    if (!jobId) return;
    watchedJobRef.current = "";
    setBusyAction("");
    setStatusMsg("");
    const ended = queueRunByJob(jobId);
    setGenRun((run) => (run?.jobId === jobId && !run.finishedAt
      ? {
          ...run,
          finishedAt: Date.now(),
          stopping: false,
          ok: ended?.status === "done",
          canceled: ended?.status === "waiting",
          error: ended?.status === "failed" ? ended.error : "",
        }
      : run));
  }, [watchedJobId, songId, genRun?.jobId, busyAction, partQueue]);

  // Drop a stale progress report when the user moves to a different song.
  // The run's songId is updated when a fresh generation saves a new record,
  // so the report survives its own song appearing.
  useEffect(() => {
    setGenRun((run) => (run && run.songId !== songId ? null : run));
    setLiteSwitch((current) => (current?.phase === "failed" ? null : current));
  }, [songId]);

  useEffect(() => {
    const nextSongId = importedSong?.id || null;
    // Part changes still waiting belong to the song leaving: they're written
    // to it here, before anything on this song is read or shown.
    const pendingParts = pendingPartsRef.current;
    void flushSongPartsRef.current();
    // The same song reloaded (its record saved by a run, or by another
    // window) keeps the details typed since: they're saved and left on
    // screen. A different song, or none, takes what its record has.
    const keepTypedDetails = Boolean(nextSongId)
      && detailsDirtyRef.current
      && detailsSongIdRef.current === nextSongId;
    if (detailsDirtyRef.current) void flushDetailsRef.current();
    if (!keepTypedDetails) {
      detailsDirtyRef.current = false;
      detailsSongIdRef.current = nextSongId;
    }
    pendingSeedSongIdRef.current = null;
    mediaRequestRef.current += 1;
    setLiveAnalysisAudioBuffer(null);
    setLiveAnalysisAudioUrl(null);
    setLiveStageFocused(false);
    setJustGeneratedId("");
    clearTimeout(justGeneratedTimer.current);
    if (!importedSong) {
      revokeObjectUrlRef(pendingAlbumUrlRef);
      revokeObjectUrlRef(pendingBgUrlRef);
      setDetails(EMPTY_DETAILS);
      setPendingAudio(null);
      setPendingAlbum(null);
      markAlbumCleared(false);
      setPendingAlbumUrl(null);
      setBackgroundMedia(null);
      setPendingBg(null);
      setPendingBgFromAudio(false);
      setGenerationControls(DEFAULT_GENERATION_CONTROLS);
      setAdvancedSettingsOpen(false);
      setReusedFrom(null);
      setStatusMsg("");
      setDeckTab("takes");
      resetEditorSession();
      setWorkTab("generate");
      setPreviewMode("single");
      unplayableVersionsRef.current = [];
      setLocalVersions([]);
      setFinalSlots(emptyFinalSlots());
      setSingleVersion("imported");
      setCompareVersionIds(["imported"]);
      setCompareSelection([]);
      setSourceArtifacts(emptySourceArtifacts());
      setSongParts({});
      revokeObjectUrlRef(demucsAuditionUrlRef);
      setDemucsAudition(null);
      setDemucsAuditionLoadingKey("");
      setDemucsAuditionMode("single");
      // A blank project opens on guitar, or whichever part is installed when
      // guitar isn't ready yet.
      lastPartSongIdRef.current = null;
      partTouchedRef.current = false;
      setStemPartState(defaultOpeningPart(generators));
      return;
    }
    revokeObjectUrlRef(pendingAlbumUrlRef);
    revokeObjectUrlRef(pendingBgUrlRef);
    const m = importedSong.meta || {};
    if (!keepTypedDetails) {
      setDetails({
        title: m.title || "",
        artist: m.artist || "",
        album: m.album || "",
        year: m.year || "",
        genre: m.genre || "",
        charter: importedSong.source === "generated" ? "Autochart" : m.charter || "",
      });
    }
    setBackgroundMedia(importedSong.background || null);
    setPendingAudio(null);
    setPendingAlbum(null);
    markAlbumCleared(false);
    setPendingAlbumUrl(null);
    setPendingBgFromAudio(false);
    const versions = importedSong.versions || [];
    unplayableVersionsRef.current = importedSong.unplayableVersions || [];
    // Reopen a project on the model it last generated with (when installed).
    const savedGeneratorId = savedGeneratorChoice(importedSong.settings?.generation);
    generatorChosenRef.current = Boolean(savedGeneratorId);
    setGeneratorId(savedGeneratorId || defaultGeneratorIdFrom(generators, generatorPreferences));
    const savedGenerator = generators.find((item) => item.id === savedGeneratorId) || null;
    setGenerationControls(
      controlsFromSavedGeneration(
        importedSong.settings?.generation,
        m.difficulty || importedSong.settings?.difficulty || "expert",
        { fallbackTimingDetector: defaultTimingDetectorFor(versions, importedSong), generator: savedGenerator }
      )
    );
    setAdvancedSettingsOpen(false);
    setReusedFrom(null);
    setPendingBg(null);
    setStatusMsg("");
    // The imported chart shows as its guitar takes: the one for the song's
    // difficulty, else its hardest.
    const importedTakes = versions.filter(isImportedGuitarTake);
    const importedVersion = importedTakes.find((v) => v.settings?.difficulty === m.difficulty)
      || importedTakes[importedTakes.length - 1]
      || versions.find((v) => v.source === "imported-chart") || versions[0];
    const activeVersion = versions.find((v) => v.id === importedSong.activeVersionId);
    const generatedVersion =
      activeVersion?.source === "generated" && activeVersion.status !== "draft"
        ? activeVersion
        : [...versions].reverse().find((v) => v.source === "generated" && v.status !== "draft");
    setLocalVersions(versions);
    setFinalSlots(finalSlotsFromRecord(importedSong, versions));
    setSourceArtifacts(normalizeSourceArtifactsState(importedSong.sourceArtifacts));
    // This song's own part changes were written after its record was read:
    // the screen keeps them over what the record holds, and the takes the
    // record brought back that they don't list stay (shared/takeMerge.js).
    setSongParts(pendingParts?.songId === nextSongId
      ? withStoredParts(pendingParts.parts, importedSong.parts)
      : importedSong.parts || {});
    setSongSections(importedSong.sections || null);
    setSingleVersion(importedSong.activeVersionId || importedVersion?.id || "imported");
    setCompareVersionIds(initialCompareVersionIds(versions, importedVersion, generatedVersion));
    setCompareSelection([]);
    setDeckTab("takes");
    resetEditorSession();
    setWorkTab("generate");
    // Each song opens on guitar. A song whose guitar holds nothing — its
    // drums, bass or vocals brought it in — opens on the first part that has
    // a take. A same-song refresh keeps the part that's on. The part is set
    // from the song, not read back, so this effect doesn't depend on it.
    if (lastPartSongIdRef.current !== importedSong.id) {
      lastPartSongIdRef.current = importedSong.id;
      setStemPartState(openingPartFor(versions, importedSong.parts));
    }
    revokeObjectUrlRef(demucsAuditionUrlRef);
    setDemucsAudition(null);
    setDemucsAuditionLoadingKey("");
    setDemucsAuditionMode("single");
    setPreviewMode("single");
  }, [importedSong]);

  useEffect(() => {
    return () => {
      revokeObjectUrlRef(pendingAlbumUrlRef);
      revokeObjectUrlRef(pendingBgUrlRef);
      mediaRequestRef.current += 1;
      revokeObjectUrlRef(demucsAuditionUrlRef);
    };
  }, []);

  const setField = (key) => (e) => {
    const value = e.target.value;
    detailsDirtyRef.current = true;
    detailsSongIdRef.current = songId || pendingSeedSongIdRef.current || null;
    setDetails((d) => {
      const next = { ...d, [key]: value };
      detailsRef.current = next;
      return next;
    });
  };

  // Cover extraction follows video readiness without holding up import,
  // playback, or generation. A source change/unmount discards stale results.
  useEffect(() => {
    if (background?.type !== "video" || importedSong?.albumUrl || pendingAlbumUrlRef.current || albumCleared) return;
    let active = true;
    (async () => {
      try {
        const url = await resolveVideoBackground(background);
        if (!active || !url) return;
        const cover = await makeVideoThumbnail(background.file || { name: "video" }, url);
        if (!active || !cover || pendingAlbumUrlRef.current) return;
        const coverUrl = URL.createObjectURL(cover);
        pendingAlbumUrlRef.current = coverUrl;
        setPendingAlbum(cover);
        setPendingAlbumUrl(coverUrl);
        // Generation may have already saved the source while video was being
        // prepared. Patch only the cover so its take/settings remain current.
        const projectId = songId || pendingSeedSongIdRef.current;
        if (projectId) {
          await persistMediaAsset(
            albumSaveChainRef,
            projectId,
            { _blobs: { albumArt: cover } },
            () => {
              if (pendingAlbumFileRef.current === cover) setPendingAlbum(null);
            }
          );
        }
      } catch {
        // The highway reports preview errors; a missing cover cannot block audio.
      }
    })();
    return () => { active = false; };
  }, [background, importedSong?.albumUrl, songId, albumCleared]);

  const pickBackground = (kind) => (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f || busy) return;
    const type = kind === "video" || isVideoMedia(f) ? "video" : "image";
    const url = URL.createObjectURL(f);
    revokeObjectUrlRef(pendingBgUrlRef);
    pendingBgUrlRef.current = url;
    setPendingBg(f);
    setPendingBgFromAudio(false);
    setBackgroundMedia({ type, url, file: f });
    const projectId = songId || pendingSeedSongIdRef.current;
    if (projectId) {
      persistMediaAsset(
        bgSaveChainRef,
        projectId,
        {
          _blobs: { background: { type, blob: f } },
          assets: { background: { type, file: f.name || "background.bin" } },
        },
        () => {
          if (pendingBgFileRef.current === f) setPendingBg(null);
        }
      );
    }
  };

  // A cover picked for the song; saved with the project, like its details.
  const pickAlbumArt = (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f || busy) return;
    if (!/^image\/(png|jpe?g|gif|webp)$/i.test(f.type || "") && !/\.(png|jpe?g|gif|webp)$/i.test(f.name || "")) {
      setStatusMsg(t("Pick a PNG, JPEG, GIF or WebP image for the cover."));
      return;
    }
    if (f.size > 24 * 1024 * 1024) {
      setStatusMsg(t("That image is too big for a cover (24 MB at most)."));
      return;
    }
    revokeObjectUrlRef(pendingAlbumUrlRef);
    const url = URL.createObjectURL(f);
    pendingAlbumUrlRef.current = url;
    setPendingAlbum(f);
    setPendingAlbumUrl(url);
    markAlbumCleared(false);
    const projectId = songId || pendingSeedSongIdRef.current;
    if (projectId) {
      persistMediaAsset(
        albumSaveChainRef,
        projectId,
        {
          _blobs: { albumArt: f },
          assets: { albumArt: f.name || "album.bin" },
        },
        () => {
          if (pendingAlbumFileRef.current === f) setPendingAlbum(null);
        }
      );
    }
  };

  // Back to the generated cover.
  const clearAlbumArt = () => {
    if (busy) return;
    revokeObjectUrlRef(pendingAlbumUrlRef);
    setPendingAlbum(null);
    setPendingAlbumUrl(null);
    markAlbumCleared(true);
    const projectId = songId || pendingSeedSongIdRef.current;
    if (projectId) {
      persistMediaAsset(albumSaveChainRef, projectId, {
        _blobs: { albumArt: null },
        assets: { albumArt: null },
      });
    }
  };

  const clearBackground = () => {
    if (busy) return;
    revokeObjectUrlRef(pendingBgUrlRef);
    setPendingBg(null);
    setPendingBgFromAudio(false);
    setBackgroundMedia(null);
    const projectId = songId || pendingSeedSongIdRef.current;
    if (projectId) {
      persistMediaAsset(bgSaveChainRef, projectId, {
        _blobs: { background: null },
        assets: { background: null },
      });
    }
  };

  const pickAudio = (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    handleMediaFile(f);
  };

  // On desktop a song brought in is saved as a project right away (a new
  // one, if a song is already open), so it's in the Library even before
  // anything is generated. The web keeps a new song unsaved until its first
  // run: its projects live in the tab, and a save counts as unexported work.
  const handleMediaFile = async (f) => {
    if (!f) return;
    const unsupported = await unsupportedSongMessage(f);
    if (unsupported) {
      setStatusMsg(unsupported);
      return;
    }
    const saveNow = Boolean(songId) || !isWebApp();
    // A new project's read can be superseded (StrictMode mounts it twice);
    // only the latest request saves.
    const transaction = songId ? beginExclusiveMediaTransaction(mediaTransactionRef) : null;
    if (songId && !transaction) return;
    const request = beginMediaRequest(mediaRequestRef);
    // New media invalidates what queued runs would have made.
    setPartQueue([]);
    setStatusMsg(t("Reading media metadata…"));
    if (saveNow) setBusyAction("replacing-source");
    try {
      const info = await readMediaFileMetadata(f, { skipVideoThumbnail: true });
      // A file that will stream (long or large) is not read into an
      // ArrayBuffer for preview: once saved, playback goes through its
      // asset URL instead of a whole-file decode.
      const streamReplacement = shouldStreamAudio({ size: f.size, durationSeconds: info?.durationSec || 0 });
      const previewBuffer = saveNow && !streamReplacement ? await f.arrayBuffer() : null;
      if (!request.isCurrent()) return;

      if (saveNow) {
        const replacementRecord = buildSourceReplacementRecord({
          file: f,
          mediaInfo: info,
          backgroundType: isVideoMedia(f) ? "video" : null,
        });
        const saved = await saveSongRecord(replacementRecord);
        if (!request.isCurrent()) return;
        const persisted = await getSongRecord(saved.id);
        if (!persisted) throw new Error("The new project could not be reloaded.");
        const payload = await recordToImported(persisted, { audioBuffer: previewBuffer });
        if (!request.isCurrent()) return;
        pendingSeedSongIdRef.current = null;
        onGeneratedSong?.(payload);
        onSaved?.();
        return;
      }

      setPendingAudio(f);
      setLiveAnalysisAudioBuffer(null);
      setLiveAnalysisAudioUrl(null);
      setGenRun(null);
      unplayableVersionsRef.current = [];
      setLocalVersions([]);
      setFinalSlots(emptyFinalSlots());
      setSingleVersion("imported");
      setCompareVersionIds(["imported"]);
      setCompareSelection([]);
      setSourceArtifacts(emptySourceArtifacts());
      resetEditorSession();
      setWorkTab("generate");
      setPreviewMode("single");
      setDeckTab("takes");
      revokeObjectUrlRef(demucsAuditionUrlRef);
      setDemucsAudition(null);
      setDemucsAuditionLoadingKey("");
      revokeObjectUrlRef(pendingAlbumUrlRef);
      if (info.albumBlob) {
        const albumUrl = URL.createObjectURL(info.albumBlob);
        pendingAlbumUrlRef.current = albumUrl;
        setPendingAlbum(info.albumBlob);
        markAlbumCleared(false);
        setPendingAlbumUrl(albumUrl);
      } else {
        setPendingAlbum(null);
        markAlbumCleared(false);
        setPendingAlbumUrl(null);
      }

      if (isVideoMedia(f)) {
        revokeObjectUrlRef(pendingBgUrlRef);
        const url = URL.createObjectURL(f);
        pendingBgUrlRef.current = url;
        setPendingBg(f);
        setPendingBgFromAudio(true);
        setBackgroundMedia({ type: "video", url, file: f });
      } else {
        revokeObjectUrlRef(pendingBgUrlRef);
        setPendingBg(null);
        setPendingBgFromAudio(false);
        setBackgroundMedia(null);
      }
      setDetails({
        title: info.meta.title || fileBaseName(f.name),
        artist: info.meta.artist || "",
        album: info.meta.album || "",
        year: info.meta.year || "",
        genre: info.meta.genre || "",
        charter: "Autochart",
      });
      setStatusMsg(info.albumBlob || isVideoMedia(f)
        ? t("Media metadata loaded.")
        : t("Media loaded. No embedded cover found."));
    } catch (err) {
      if (!request.isCurrent()) return;
      setStatusMsg(err.message || t("Could not read or save source media."));
    } finally {
      transaction?.release();
      if (request.isCurrent() && saveNow) setBusyAction("");
    }
  };

  const refreshImportedSong = async (preferredVersionId = null) => {
    if (!songId) return null;
    // A part change still waiting for its moment is in the record before it's
    // read back, or the read would put the screen's older copy back.
    await flushSongPartsRef.current();
    const savedRecord = await getSongRecord(songId);
    if (!savedRecord) return null;
    const { playable, unplayable } = readVersionsFromRecord(savedRecord);
    unplayableVersionsRef.current = unplayable;
    setLocalVersions(playable);
    setSongParts(savedRecord.parts || {});
    if (preferredVersionId) setSingleVersion(preferredVersionId);
    return savedRecord;
  };

  // Saves one of the song's other parts (its takes, slots, names): on screen
  // now, written a moment after the last change (flushSongParts).
  const saveSongPart = useCallback((partId, next) => {
    songPartsRef.current = { ...songPartsRef.current, [partId]: next };
    setSongParts((current) => ({ ...current, [partId]: next }));
    if (!songId) return;
    // A change waiting for another song is written to it before this one
    // starts waiting, so no part is ever saved onto a song it isn't from.
    if (pendingPartsRef.current && pendingPartsRef.current.songId !== songId) {
      void flushSongPartsRef.current();
    }
    pendingPartsRef.current = {
      songId,
      parts: { ...(pendingPartsRef.current?.parts || {}), [partId]: next },
    };
    clearTimeout(partSaveTimerRef.current);
    partSaveTimerRef.current = setTimeout(() => { void flushSongPartsRef.current(); }, PART_SAVE_DELAY_MS);
  }, [songId]);

  // part: which part the run charts ("guitar" for a guitar run). A drums run
  // samples with the drums preset table, resolved from the shared controls.
  const buildRunSettings = (activeId = null, runGenerator = null, part = "guitar") => {
    const selectedRunGenerator = runGenerator || effectiveGenerator(generators, generatorId, generatorPreferences);
    // A part's model with one difficulty (vocals) makes that one, whatever
    // the guitar's difficulty is.
    const partDifficulties = runGenerator ? generatorDifficultyIds(runGenerator) : null;
    // NPS is the guitar's control: a part run never sends a target, whatever
    // the guitar's NPS setting says.
    const runControls = runGenerator ? { ...generationControls, nps: "auto" } : generationControls;
    const generationSettings = buildGenerationSettings({
      generatorId: selectedRunGenerator?.id || generatorId || DEFAULT_GENERATOR_ID,
      controls: partDifficulties?.length === 1 ? { ...runControls, difficulty: partDifficulties[0] } : runControls,
      generator: selectedRunGenerator,
      defaultTimingDetector: projectDefaultTimingDetector,
      part,
    });
    const sourceTransform = generationSettings.generation.resolved.timingDetector === SOURCE_CHART_TIMING_DETECTOR_ID
      ? sourceTransformFromKey()
      : sourceTransformFromControls(generationControls);
    // Until the model list arrives the console sits on the catalog default,
    // and saving it would pin the song to Fretformer 2 on reopen. While the
    // user hasn't picked a model, a save keeps the project's saved model
    // fields instead of the stand-in; a project without one names no model.
    const generation = { ...generationSettings.generation };
    if (!modelsResolved && !generatorChosenRef.current && !runGenerator) {
      const savedGeneration = importedSong?.settings?.generation || null;
      if (savedGeneration?.generatorId) {
        generation.generatorId = savedGeneration.generatorId;
        generation.controls = { ...generation.controls };
        const savedControls = savedGeneration.controls || {};
        // These follow the model, and the fresh build made them for the stand-in.
        for (const key of ["knobs", "nps", "drumFlags", "solos", "forceSolo", "guidanceScale"]) {
          if (savedControls[key] != null) generation.controls[key] = savedControls[key];
        }
      } else {
        delete generation.generatorId;
      }
    }
    return {
      difficulty: generationSettings.difficulty,
      generation: {
        ...generation,
        sourceTransform,
        ...(generatorChosenRef.current ? { modelPicked: true } : {}),
      },
      sourceTransform,
      demucsSeparation: activeDemucsArtifact,
      ...(activeId ? { activeVersionId: activeId } : {}),
    };
  };

  const baseTrack = importedSong?.track || null;
  const sourceChartPayload = sourceChartPayloadFromVersions(localVersions, importedSong);
  const hasSourceChartSync = Boolean(sourceChartPayload?.text);
  const projectDefaultTimingDetector = hasSourceChartSync
    ? SOURCE_CHART_TIMING_DETECTOR_ID
    : DEFAULT_TIMING_DETECTOR_ID;
  const usesSourceChartSync = generationControls.timingDetector === SOURCE_CHART_TIMING_DETECTOR_ID;
  const sourceAudioBuffer = importedSong?.audioBuffer || null;
  const sourceAudioUrl = importedSong?.audioUrl || null;
  const albumUrl = albumCleared ? null : pendingAlbumUrl || importedSong?.albumUrl || null;
  const sourceAudioFile = pendingAudioFile || importedSong?.audioFile || null;
  const sourceAudioName = pendingAudioFile?.name || importedSong?.audioName || "";
  const sourceAudioMeta = pendingAudioFile
    ? `${formatSize(pendingAudioFile.size)}${pendingBgFromAudio ? ` · ${t("video background")}` : ""}`
    : importedSong?.audioName
      ? t("Imported media")
      : "";
  const normalizedSourceArtifacts = normalizeSourceArtifactsState(sourceArtifacts);
  const currentSourceTransform = usesSourceChartSync ? sourceTransformFromKey() : sourceTransformFromControls(generationControls);
  const knownSourceTransforms = [
    currentSourceTransform,
    ...localVersions.filter((version) => version.source === "generated").map(sourceTransformFromVersion),
  ];
  const demucsArtifacts = demucsArtifactsFromSource(normalizedSourceArtifacts, knownSourceTransforms);
  // The picked separation for a lead-in: the active one for that lead-in that
  // holds the model's stems, else the default to fill by the next run. A
  // queued run looks its snapshot's lead-in up here, so it keeps the
  // separation its recipe was added with.
  const preferredDemucsIdFor = (key) =>
    normalizedSourceArtifacts.demucs.activeBySourceVariant?.[key]
    || (key === "lead-in:0" ? normalizedSourceArtifacts.demucs.activeId : "")
    || defaultDemucsIdForSourceVariant(key);
  const demucsArtifactForKey = (key, stemSetId) => separationForLeadIn(
    demucsArtifacts.filter((artifact) => sourceVariantKeyFromArtifact(artifact) === key),
    [preferredDemucsIdFor(key), defaultDemucsIdForSourceVariant(key)],
    stemSetId
  ) || defaultDemucsArtifact(null, sourceTransformFromKey(key));
  // New charts use this lead-in's separation. Separating again gives the same
  // stems, so one per lead-in is enough; of older duplicates, the picked one
  // wins unless only another holds the selected model's stems.
  const chartStemSetId = generatorStemSetId(effectiveGenerator(generators, generatorId, generatorPreferences));
  const activeDemucsArtifact = demucsArtifactForKey(currentSourceTransform.key, chartStemSetId);
  const activeDemucsId = activeDemucsArtifact.id;
  // The other parts' models (drums, bass) and their separation for this lead-in.
  const partGenerators = {
    drums: partGeneratorFrom(generators, "drums", partPicks.drums),
    bass: partGeneratorFrom(generators, "bass", partPicks.bass),
    vocals: partGeneratorFrom(generators, "vocals", partPicks.vocals || generatorPreferences.defaultVocalsGeneratorId),
  };
  const partGeneratorChoicesFor = (part) => partGeneratorChoices(generators, part);
  const selectPartGenerator = (part, id) => {
    if (!partGeneratorChoices(generators, part).some((generator) => generator.id === id)) return;
    setPartPicks((current) => ({ ...current, [part]: id }));
    try { localStorage.setItem(partPickKey(part), id); } catch { /* the pick just isn't remembered */ }
  };
  const partDemucsArtifactFor = (part) => demucsArtifactForKey(
    currentSourceTransform.key,
    generatorStemSetId(partGenerators[part])
  );

  const versionOptions = localVersions.length
    ? localVersions
    : baseTrack
      ? [
          {
            id: "imported",
            name: importedTakeName(importedSong?.meta),
            source: "imported-chart",
            status: "charted",
            settings: buildRunSettings(),
            meta: {
              noteCount: importedSong?.meta?.noteCount ?? baseTrack.notes?.length ?? 0,
              durationSec: importedSong?.meta?.durationSec ?? 0,
            },
            track: baseTrack,
            chart: { text: "" },
          },
        ]
      : [];

  const buildSongFinalArrangementList = (slots = finalSlots, versions = versionOptions) =>
    buildFinalArrangementListForRecord(importedSong, slots, versions);

  const persistFinalSlots = async (slots, { quiet = true } = {}) => {
    if (!songId) return;
    try {
      await updateSongRecord(songId, {
        arrangements: buildSongFinalArrangementList(slots),
        meta: {
          availableDifficulties: FINAL_SLOT_ORDER.filter((difficulty) => slots[difficulty]),
        },
      });
      if (!quiet) setStatusMsg(t("Final chart saved."));
      onSaved?.();
    } catch (err) {
      setStatusMsg(err.message || t("Could not save the final chart."));
    }
  };

  const updateFinalSlot = (difficulty, versionId, { persist = true } = {}) => {
    const draft = { ...finalSlots };
    // A generated take fills at most one final slot: assigning moves it, never
    // copies it. An imported chart is different — one version legitimately
    // holds several difficulty sections, so assigning it keeps its other slots.
    if (versionId && versionOptions.find((v) => v.id === versionId)?.source !== "imported-chart") {
      for (const slot of FINAL_SLOT_ORDER) {
        if (draft[slot] === versionId) draft[slot] = "";
      }
    }
    draft[difficulty] = versionId;
    const nextSlots = cleanFinalSlots(draft, versionOptions.filter(isGuitarTake));
    setFinalSlots(nextSlots);
    if (persist) void persistFinalSlots(nextSlots);
  };

  // Saves deck details stored on takes: a name given by hand, a place in the
  // row. patchById maps take ids to the meta fields to set (null clears one).
  const updateTakeMeta = async (patchById) => {
    if (!songId || !localVersions.length) return;
    const nextVersions = localVersions.map((version) => {
      const patch = patchById[version.id];
      if (!patch) return version;
      const meta = { ...(version.meta || {}) };
      for (const [key, value] of Object.entries(patch)) {
        if (value == null) delete meta[key];
        else meta[key] = value;
      }
      return { ...version, meta };
    });
    setLocalVersions(nextVersions);
    try {
      const saving = await takesWithEditorChart(nextVersions);
      await updateSongRecord(songId, { versions: versionsForSave(saving, unplayableVersionsRef.current) });
      onSaved?.();
    } catch (err) {
      setStatusMsg(err.message || t("Could not save the take."));
      await refreshImportedSong();
    }
  };

  // Removes one take, or several at once.
  const removeCandidate = async (versionOrList) => {
    const removing = [].concat(versionOrList).filter((version) => version && version.source !== "imported-chart");
    if (!songId || !removing.length) return;
    const removedIds = new Set(removing.map((version) => version.id));
    setBusyAction("removing");
    setStatusMsg("");
    try {
      const sourceVersions = (await takesWithEditorChart(versionOptions)).filter(
        (item) => !removedIds.has(item.id) && item.id !== FINAL_VERSION_ID
      );
      const cleanSlots = removing.reduce(
        (slots, version) => slotsAfterRemoval(slots, version, sourceVersions),
        finalSlots
      );
      const fallbackVersion =
        sourceVersions.find((item) => item.source === "generated") ||
        sourceVersions.find((item) => item.source === "imported-chart") ||
        sourceVersions[0] ||
        null;
      const nextActiveId = removedIds.has(activeVersionId) || activeVersionId === FINAL_VERSION_ID
        ? fallbackVersion?.id || null
        : activeVersionId;

      await updateSongRecord(songId, {
        versions: versionsForSave(sourceVersions, unplayableVersionsRef.current),
        // The takes this save takes away. The list can't say it by itself: a
        // take a run saved since this project opened isn't in it, and stays.
        removedVersions: [...removedIds, FINAL_VERSION_ID],
        arrangements: buildSongFinalArrangementList(cleanSlots, sourceVersions),
        // Settings merge key by key on save: send only what changed, so a
        // run's settings saved since this project opened stay.
        settings: { activeVersionId: nextActiveId },
        meta: {
          availableDifficulties: FINAL_SLOT_ORDER.filter((difficulty) => cleanSlots[difficulty]),
        },
      });
      setFinalSlots(cleanSlots);
      setSingleVersion(nextActiveId || fallbackVersion?.id || "imported");
      setCompareVersionIds((ids) =>
        ids.map((id) => (removedIds.has(id) || id === FINAL_VERSION_ID ? fallbackVersion?.id || ids[0] : id))
      );
      const remainingSelection = compareSelection.filter((id) => !removedIds.has(id));
      setCompareSelection(remainingSelection);
      if (previewMode === "compare" && remainingSelection.length < MIN_COMPARE_CHARTS) {
        setPreviewMode("single");
      }
      await refreshImportedSong(nextActiveId || fallbackVersion?.id || null);
      // Removing the take that is being edited closes the editor cleanly.
      if (removedIds.has(editorDraftVersionId) || removedIds.has(editorSourceVersionId)) {
        resetEditorSession();
        setWorkTab("generate");
      }
      setStatusMsg(removing.length === 1
        ? t("Removed {take}.", { take: removing[0].name })
        : tn(removing.length, "Removed {count} take.", "Removed {count} takes."));
      onSaved?.();
    } catch (err) {
      setStatusMsg(err.message || t("Could not remove take."));
    } finally {
      setBusyAction("");
    }
  };

  const updateGenerationControl = (key, value) => {
    setGenerationControls((current) => ({ ...current, [key]: value }));
  };

  const updateAdvancedNumberControl = (key, value) => {
    updateGenerationControl(key, value.replace(/[^\d.]/g, ""));
  };

  const applyGenerationPreset = (presetId) => {
    setGenerationControls((current) => controlsForGenerationPreset(presetId, current));
  };

  const resetCurrentGenerationPreset = () => {
    setGenerationControls((current) =>
      controlsForGenerationPreset(current.presetId, {
        ...DEFAULT_GENERATION_CONTROLS,
        presetId: current.presetId,
        timingDetector: projectDefaultTimingDetector,
      })
    );
  };

  const handleSave = async () => {
    if (!songId) {
      setStatusMsg(t("Import a song from the Library before saving."));
      return;
    }
    const saveVersionId = activeVersionId || singleVersion;
    setBusyAction("saving");
    setStatusMsg("");
    try {
      await Promise.all([bgSaveChainRef.current, albumSaveChainRef.current, detailsSaveChainRef.current]).catch(() => {});
      // Written below as it is now, whatever was typed while those ran.
      const typed = detailsRef.current;
      detailsDirtyRef.current = false;
      const patch = {
        meta: {
          title: typed.title,
          artist: typed.artist,
          album: typed.album,
          year: typed.year,
          genre: typed.genre,
          charter: typed.charter,
        },
        settings: buildRunSettings(saveVersionId),
        arrangements: buildSongFinalArrangementList(),
        sourceArtifacts: normalizedSourceArtifacts,
        ...(buildPendingMediaPatch({ includeAudio: true }) || {}),
      };
      await updateSongRecord(songId, patch);
      await refreshImportedSong(saveVersionId);
      // The shown cover stays as picked (the project as opened still has the old one).
      setPendingAlbum(null);
      setPendingBg(null);
      setPendingBgFromAudio(false);
      onSaved?.();
      setStatusMsg(t("Project saved."));
    } catch (err) {
      setStatusMsg(err.message || t("Save failed"));
    } finally {
      setBusyAction("");
    }
  };

  const persistSourceArtifacts = async (nextArtifacts, { quiet = true } = {}) => {
    if (!songId) return;
    try {
      await updateSongRecord(songId, { sourceArtifacts: nextArtifacts });
      if (!quiet) setStatusMsg(t("Separation choice saved."));
      onSaved?.();
    } catch (err) {
      setStatusMsg(err.message || t("Could not save separation choice."));
    }
  };
  const ensurePathBackedAudioSource = (_audioFile, storedSource = null) => {
    if (!requiresPathBackedAudio()) return { source: null, persisted: false };
    if (storedSource?.kind === "project-asset") {
      return { source: storedSource, persisted: true };
    }
    if (!pendingAudioFile && importedSong?.audioSource?.kind === "project-asset") {
      return { source: importedSong.audioSource, persisted: false };
    }
    return { source: null, persisted: false };
  };

  const selectDemucsSeparation = async (id) => {
    const nextId = id || defaultDemucsIdForSourceVariant(currentSourceTransform.key);
    const artifact = demucsArtifacts.find((item) => item.id === nextId) || null;
    const sourceVariantKey = artifact?.sourceVariantKey || currentSourceTransform.key;
    const nextArtifacts = {
      ...normalizedSourceArtifacts,
      demucs: {
        ...normalizedSourceArtifacts.demucs,
        activeId: sourceVariantKey === "lead-in:0" ? nextId : normalizedSourceArtifacts.demucs.activeId,
        activeBySourceVariant: {
          ...(normalizedSourceArtifacts.demucs.activeBySourceVariant || {}),
          [sourceVariantKey]: nextId,
        },
      },
    };
    setSourceArtifacts(nextArtifacts);
    await persistSourceArtifacts(nextArtifacts);
  };

  // `generator` picks the separation model (its stem set); the selected model by
  // default. needStems: separate again if only the mel tables are kept (to play them).
  const prepareDemucsSeparation = async ({ id = "", name = "", makeActive = true, sourceTransform = null, generator: pickedGenerator = partGenerator, needStems = false } = {}) => {
    // The model list picks the separation's stem set, so a run started before
    // it arrives could separate for the wrong model.
    if (!modelsResolved) {
      setStatusMsg(t("Checking models…"));
      return null;
    }
    // A model that reads only the mix (Lite) separates with the model whose
    // stems it lists.
    const generator = readsStems(pickedGenerator)
      ? pickedGenerator
      : generators.find((g) => readsStems(g) && generatorStemSetId(g) === generatorStemSetId(pickedGenerator)) || pickedGenerator;
    const runAudioFile = pendingAudioFile || importedSong?.audioFile || null;
    if (!runAudioFile) {
      setStatusMsg(t("Choose a media file before separating."));
      return null;
    }
    const generatorSetup = generator?.setup;
    if (generatorSetup && !generatorSetup.ready) {
      setStatusMsg(generatorSetup.message || t("Separation needs setup before this model can run."));
      return null;
    }

    const runSourceTransform = sourceTransform || currentSourceTransform;
    const separationId = id || newDemucsId();
    const existing = demucsArtifacts.find((artifact) => artifact.id === separationId) || null;
    const generatedIndex = demucsArtifacts.filter(
      (artifact) => (artifact.engineId || artifact.id) !== DEFAULT_DEMUCS_ID && artifact.sourceVariantKey === runSourceTransform.key
    ).length + 1;
    const runName =
      name ||
      existing?.name ||
      ((existing?.engineId || separationId) === DEFAULT_DEMUCS_ID
        ? defaultDemucsName(runSourceTransform)
        : `Regenerated separation ${generatedIndex}${runSourceTransform.leadInSilenceMs ? ` (${runSourceTransform.label})` : ""}`);

    setBusyAction("separating");
    setStatusMsg(t("Separating stems…"));
    try {
      const runAudioResolution = ensurePathBackedAudioSource(
        runAudioFile,
        pendingAudioFile ? null : importedSong?.audioSource
      );
      const result = await prepareDemucs({
        audioFile: runAudioFile,
        audioName: sourceAudioName,
        audioSource: runAudioResolution.source,
        generatorId: generator?.id || generatorId,
        separationId: existing?.engineId || separationId,
        name: runName,
        metadata: details,
        sourceTransform: runSourceTransform,
        needStems,
      });
      const artifact = demucsArtifactFromResult(result, {
        ...existing,
        id: separationId,
        name: runName,
        sourceTransform: runSourceTransform,
        sourceVariantKey: runSourceTransform.key,
      });
      const nextArtifacts = upsertDemucsArtifact(
        normalizedSourceArtifacts,
        artifact,
        makeActive ? artifact.id : null
      );
      setSourceArtifacts(nextArtifacts);
      if (songId) await persistSourceArtifacts(nextArtifacts);
      setDemucsViewId(artifact.id);
      setStatusMsg(t("Stems ready ({leadIn}).", { leadIn: separationLeadInName(artifact) }));
      return artifact;
    } catch (err) {
      setStatusMsg(engineFailureMessage(err, t("Separation failed.")));
      throw err;
    } finally {
      setBusyAction("");
    }
  };

  // stemSetId says which model's stems to play (defaults to the selected
  // model's). Kept stem files play as they are; otherwise the stem is made
  // from the separation's mel tables, never by separating again.
  const loadDemucsStem = async (artifact, stem, { activate = false, stemSetId = generatorStemSetId(partGenerator) } = {}) => {
    if (!artifact) return null;
    const key = demucsAuditionKey(artifact.id, stemSetId, stem);
    setDemucsAuditionLoadingKey(key);
    setStatusMsg("");
    try {
      // Stems heard together are made from the tables even when kept as files.
      const stemInfo = stemParts(stem).length > 1 ? null : separationStemSet(artifact, stemSetId)?.[stem];
      const tablesPath = artifact.stemSets?.[stemSetId]?.melTables?.path || "";
      let data;
      let mime;
      if (stemInfo?.path) {
        data = await readEngineCacheFile(stemInfo.path);
        mime = stemInfo.mime || (stemInfo.format === "wav" ? "audio/wav" : "audio/flac");
      } else if (tablesPath && sourceAudioBuffer) {
        const transform = artifact.sourceTransform || sourceTransformFromKey(artifact.sourceVariantKey);
        data = await renderStemWav({
          songBytes: sourceAudioBuffer,
          leadInSeconds: transform.leadInSilenceSeconds || 0,
          tablesPath,
          rows: stemRowsFor(stemSetId),
          stem,
        });
        mime = "audio/wav";
      } else {
        throw new Error(t("This separation has no {stem} stem.", { stem: stemsDisplayName(stem, stemSetId).toLowerCase() }));
      }
      const url = URL.createObjectURL(new Blob([data], { type: mime }));
      const nextAudition = {
        id: artifact.id,
        name: artifact.name,
        stem,
        stemSet: stemSetId,
        stemName: stemsDisplayName(stem, stemSetId),
        label: `${separationLeadInName(artifact)} · ${stemsDisplayName(stem, stemSetId)}`,
        url,
        data,
        mime,
      };
      if (activate) {
        revokeObjectUrlRef(demucsAuditionUrlRef);
        demucsAuditionUrlRef.current = url;
        setDemucsAudition(nextAudition);
      }
      return nextAudition;
    } catch (err) {
      setStatusMsg(err.message || t("Could not play the separated audio."));
      throw err;
    } finally {
      setDemucsAuditionLoadingKey("");
    }
  };

  const stopDemucsAudition = () => {
    revokeObjectUrlRef(demucsAuditionUrlRef);
    setDemucsAudition(null);
  };

  const auditionDemucsStem = (artifact, stem, stemSetId) =>
    loadDemucsStem(artifact, stem, { activate: true, ...(stemSetId ? { stemSetId } : {}) });

  // A stem (or "mix", or ids joined with "+") heard live on the Separation
  // stage: StemLivePlayer streams it from the song and the tables, so nothing
  // is loaded here.
  const listenLive = (artifact, stem, stemSetId = generatorStemSetId(partGenerator)) => {
    if (!artifact) return;
    const stemName = stem === "mix" ? t("Full song") : stemsDisplayName(stem, stemSetId);
    revokeObjectUrlRef(demucsAuditionUrlRef);
    setDemucsAudition({
      id: artifact.id,
      name: artifact.name,
      stem,
      stemSet: stemSetId,
      stemName,
      label: `${separationLeadInName(artifact)} · ${stemName}`,
      live: true,
    });
  };

  // part "drums", "bass" or "vocals" runs that part's model and saves the take in the
  // part; partSlots are the part's slots as shown, saved first when the song
  // has none yet, so a new take doesn't push an imported one out.
  // lyrics: { text, language } for a vocals model that reads them.
  // Returns false only when another run is already in flight and this one was
  // refused. Every other outcome — started, failed, stopped — took the run,
  // so a queued entry can come off the list once this resolves.
  const handleGenerate = async ({ hardwareMode, settingsSnapshot, sourceSnapshot, part = "guitar", partSlots = null, lyrics = null } = {}) => {
    if (generationInFlightRef.current) return false;
    // The catalog default is only a stand-in until the real list arrives.
    // A run started in that window would chart with the wrong model.
    if (!modelsResolved) {
      setStatusMsg(t("Checking models…"));
      return true;
    }
    const partRun = Boolean(PART_BY_ID[part].ownTakes);
    const runPartGenerator = partRun ? partGenerators[part] : null;
    // A queued run keeps the model it was added with, even if the part's menu
    // changed while it waited.
    const snapshotGenerator = settingsSnapshot
      ? generators.find((item) => item.id === settingsSnapshot.generation?.generatorId) || null
      : null;
    const runGenerator = snapshotGenerator || (partRun ? runPartGenerator : selectedGenerator);
    const runGeneratorLabel = snapshotGenerator
      ? snapshotGenerator.label || part
      : partRun ? runPartGenerator?.label || part : selectedGeneratorLabel;
    if (partRun && !runGenerator) {
      setStatusMsg(t(PART_BY_ID[part].noModelInstalled));
      return true;
    }
    const runAudioFile = pendingAudioFile || importedSong?.audioFile || null;
    if (!runAudioFile) {
      setStatusMsg(t("Choose a media file before generating a chart."));
      return true;
    }
    const generatorSetup = runGenerator?.setup;
    if (generatorSetup && !generatorSetup.ready) {
      setStatusMsg(generatorSetup.message || t("Chart generation needs setup before this model can run."));
      return true;
    }
    // A snapshot keeps the recipe it was added with, vocals lyrics included;
    // without one, the console as it stands. Its lead-in picks the
    // separation, not whatever the console shows now.
    let runSettings = settingsSnapshot || withLyrics(buildRunSettings(null, runPartGenerator, part), runPartGenerator, lyrics);
    const runDemucsArtifact = settingsSnapshot
      ? demucsArtifactForKey(runSettings.sourceTransform?.key || currentSourceTransform.key, generatorStemSetId(runGenerator))
      : partRun ? partDemucsArtifactFor(part) : activeDemucsArtifact;
    if ((runDemucsArtifact?.engineId || runDemucsArtifact?.id) !== DEFAULT_DEMUCS_ID && !runDemucsArtifact?.cache?.workspace) {
      setDeckTab("demucs");
      setStatusMsg(t("Separate the song again, or pick another separation, before generating a chart."));
      return true;
    }
    generationInFlightRef.current = true;
    setCpuRetries((current) => current.filter((item) => item.part !== part));
    setGenRun(null);
    // Until the run has its genRun, this says which part is starting.
    setStartingPart(partRun ? part : "guitar");
    setBusyAction("generating");
    // Surface the live board only when it doesn't interrupt anything: never
    // yank the stage away from an open compare view or a take that's audibly
    // playing. The live take card in the deck shows run progress either way
    // and focuses the board on click.
    setLiveStageFocused(previewMode !== "compare" && !previewPlayingRef.current);
    setStatusMsg("");
    let retrySource;
    try {
      const runUsesSourceChartSync = runSettings.generation.resolved.timingDetector === SOURCE_CHART_TIMING_DETECTOR_ID;
      if (runUsesSourceChartSync && !sourceChartPayload?.text) {
        setStatusMsg(t("Imported chart sync needs the song's notes.chart."));
        return true;
      }
      const runSeed = runSettings.generation.resolved.seed;
      const runTimingDetector = runSettings.generation.controls.timingDetector;
      const runTimingSmoothing = Boolean(runSettings.generation.resolved.timingSmoothing?.enabled);
      const runDemucsSeparation = runDemucsArtifact;
      const runSourceTransform = runSettings.sourceTransform;
      const runLeadInSilenceMs = Number(runSourceTransform?.leadInSilenceMs) || 0;
      let runSongId = sourceSnapshot?.songId || songId || pendingSeedSongIdRef.current || null;
      let runAudioSource = sourceSnapshot?.audioSource || (pendingAudioFile ? null : importedSong?.audioSource || null);
      let runAudioWasPersisted = Boolean(sourceSnapshot?.audioWasPersisted);
      if (!runSongId) {
        const now = Date.now();
        // The cover and background go in with the project, so they aren't
        // pending once it's saved.
        const seededAlbum = pendingAlbumFileRef.current;
        const seededBg = pendingBgFileRef.current;
        const typed = detailsRef.current;
        const seedRecord = {
          schemaVersion: 2,
          id: newSongId(),
          createdAt: now,
          updatedAt: now,
          source: "generated",
          status: "generating",
          meta: {
            title: typed.title || fileBaseName(sourceAudioName || "Generated Song"),
            artist: typed.artist || "Unknown Artist",
            album: typed.album || "",
            year: typed.year || "",
            genre: typed.genre || "",
            charter: "Autochart",
            noteCount: 0,
            durationSec: 0,
            availableDifficulties: [],
          },
          settings: buildRunSettings(null, runPartGenerator, part),
          chart: { text: "" },
          versions: [],
          arrangements: [],
          // Takes and lyrics made before the song was first saved (a timed
          // lyrics take) go with it.
          parts: songPartsRef.current,
          sourceArtifacts: emptySourceArtifacts(),
          assets: {
            audio: "audio.bin",
            albumArt: seededAlbum ? "album.bin" : null,
            background: seededBg
              ? { type: isVideoMedia(seededBg) ? "video" : "image", file: "background.bin" }
              : null,
          },
          _blobs: {
            audio: runAudioFile,
            albumArt: seededAlbum || null,
            background: seededBg
              ? { type: isVideoMedia(seededBg) ? "video" : "image", blob: seededBg }
              : null,
          },
        };
        const saved = await saveSongRecord(seedRecord);
        runSongId = saved.id;
        runAudioWasPersisted = true;
        if (pendingAlbumFileRef.current === seededAlbum) setPendingAlbum(null);
        if (pendingBgFileRef.current === seededBg) setPendingBg(null);
        if (requiresPathBackedAudio()) {
          runAudioSource = await getStoredAssetSource(saved.id, saved.assets?.audio);
          if (runAudioSource?.kind !== "project-asset") {
            throw new Error("Saved project audio has no valid asset reference.");
          }
        }
        pendingSeedSongIdRef.current = runSongId;
        // Details typed before the project had an id are its own now: the
        // seed holds them, so only a change made meanwhile is left to save.
        detailsSongIdRef.current = runSongId;
        if (detailsDirtyRef.current && detailsRef.current === typed) detailsDirtyRef.current = false;
        onProjectIdentified?.(runSongId);
        onSaved?.();
      }
      if (songId) {
        // Part changes still waiting go in before this save reads the parts.
        await Promise.all([bgSaveChainRef.current, albumSaveChainRef.current, detailsSaveChainRef.current, flushSongPartsRef.current()]).catch(() => {});
        const latest = detailsRef.current;
        detailsDirtyRef.current = false;
        await updateSongRecord(songId, {
          meta: { ...latest },
          ...(buildPendingMediaPatch({ includeAudio: false }) || {}),
        });
      }
      const partOnRecord = songPartsRef.current[part];
      if (partRun && partSlots && !partOnRecord?.slots) {
        const savedPart = { ...(partOnRecord || {}), slots: partSlots };
        setSongParts((current) => ({ ...current, [part]: savedPart }));
        await updateSongRecord(runSongId, { parts: { [part]: savedPart } });
      }
      const runAudioResolution = ensurePathBackedAudioSource(runAudioFile, runAudioSource);
      runAudioSource = runAudioResolution.source || runAudioSource;
      runAudioWasPersisted = runAudioWasPersisted || runAudioResolution.persisted;
      retrySource = { songId: runSongId, audioSource: runAudioSource, audioWasPersisted: runAudioWasPersisted };
      const runJobId = crypto.randomUUID();
      setGenRun({
        songId: runSongId,
        jobId: runJobId,
        startedAt: Date.now(),
        finishedAt: 0,
        ok: false,
        canceled: false,
        stopping: false,
        error: "",
        stages: {},
        logs: [],
        live: null,
        score: null,
        // Models that write on the live board keep it for the whole run.
        writer: Boolean(runGenerator?.capabilities?.liveScore),
        part: partRun ? part : "guitar",
        runtimeFallback: null,
        hardwareMode: hardwareMode === "cpu" ? "cpu" : "auto",
        waitingForQueue: queueSongRunning(),
        willSeparate: readsStems(runGenerator) && !separationIsCached(runDemucsSeparation, runGenerator),
        generatorId: runSettings.generation.generatorId,
        // What a download in the run is for (the browser version fetches
        // what the model needs on its first run).
        modelLabel: runGenerator?.label || "",
        difficulty: runSettings.difficulty,
        // Source-transform lead-in, in ms + seconds, used by the live board to
        // align in-flight chart playback against the (usually unpadded) source
        // audio buffer. See LiveGeneration.jsx compareOffset.
        leadInSilenceMs: runLeadInSilenceMs,
        leadInSeconds: runLeadInSilenceMs / 1000,
        metadata: {
          title: details.title || fileBaseName(sourceAudioName || "Generated Song"),
          artist: details.artist || "Unknown Artist",
          charter: "Autochart",
          genre: details.genre || "",
        },
        summary: [
          runGeneratorLabel,
          DIFF[runSettings.difficulty]?.name || runSettings.difficulty,
          runTimingDetector === DEFAULT_TIMING_DETECTOR_ID ? null : timingDetectorLabel(runTimingDetector),
          runUsesSourceChartSync ? null : runTimingSmoothing ? "smoothing on" : "smoothing off",
          runSourceTransform.label,
          readsStems(runGenerator) ? runDemucsSeparation?.name || "Default separation" : null,
          selectedPreset.name,
          runSeed == null ? "random seed" : `seed ${runSeed}`,
        ].filter(Boolean).join(" · "),
      });
      const result = await generateChart({
        hardwareMode: hardwareMode === "cpu" ? "cpu" : undefined,
        jobId: runJobId,
        audioFile: runAudioFile,
        audioSource: runAudioSource,
        audioName: sourceAudioName,
        generatorId: runSettings.generation.generatorId,
        difficulty: runSettings.difficulty,
        generation: runSettings.generation,
        demucsSeparation: runDemucsSeparation,
        sourceTransform: runSourceTransform,
        sourceChart: runUsesSourceChartSync ? sourceChartPayload : null,
        metadata: { ...details, charter: "Autochart" },
        versionName: partRun
          ? generationVersionName(runGeneratorLabel, runSettings.generation, nextTakeNumber(songParts[part]?.takes || []), runGenerator)
          : generationVersionName(selectedGeneratorLabel, runSettings.generation, nextTakeNumber(versionOptions.filter((v) => v.source === "generated")), selectedGenerator),
        parentVersionId: partRun ? null : selectedSingleVersion?.id || null,
        // Where the vocals run's lyrics came from: a count field only.
        ...(runSettings.lyricsOrigin ? { lyricsOrigin: runSettings.lyricsOrigin } : {}),
        ...(partRun ? { part, songId: runSongId } : {}),
      });
      if (result.status === "canceled") {
        setStatusMsg(t("Stopped."));
        setGenRun((run) =>
          run
            ? { ...run, finishedAt: Date.now(), ok: false, canceled: true, error: "", stopping: false }
            : run
        );
        return;
      }
      if (partRun && result.chartText) {
        // The engine's side saved the take in the song's part (generateChart).
        if (!result.savedVersion) throw new Error(t("Drums, bass and vocals takes can only be saved in the desktop app."));
        // A part change still waiting goes in now, before the record is read
        // back with this run's take.
        await flushSongPartsRef.current();
        const savedRecord = await getSongRecord(runSongId);
        if (songId) {
          setSongParts(savedRecord?.parts || {});
          setSourceArtifacts(normalizeSourceArtifactsState(savedRecord?.sourceArtifacts));
          // The run may have written the song's sections.
          setSongSections(savedRecord?.sections || null);
        } else {
          const payload = await recordToImported(savedRecord);
          pendingSeedSongIdRef.current = null;
          onGeneratedSong?.(payload);
        }
        flashJustGenerated(result.savedVersion.id);
        setStatusMsg(part === "vocals" && !hasVocalNotes(result.savedVersion.vocals)
          ? t("{take} heard no singing, so it isn't in the final chart.", { take: result.savedVersion.name })
          : t("Generated {take} as a new take.", { take: result.savedVersion.name }));
        onSaved?.();
      } else if (result.chartText) {
        const resultSeparation = result.sourceSeparation || runDemucsSeparation;
        const sourceArtifact = resultSeparation
          ? demucsArtifactFromResult(resultSeparation, {
              ...runDemucsSeparation,
              sourceTransform: result.sourceTransform || runSourceTransform,
              sourceVariantKey: (result.sourceTransform || runSourceTransform).key,
            })
          : null;
        const nextSourceArtifacts = sourceArtifact
          ? upsertDemucsArtifact(normalizedSourceArtifacts, sourceArtifact, sourceArtifact.id)
          : normalizedSourceArtifacts;
        const generatedCount = nextTakeNumber(versionOptions.filter((v) => v.source === "generated"));
        const generated = result.savedVersion || createGeneratedVersionFromResult(
          result,
          selectedSingleVersion?.chart?.text ? selectedSingleVersion : null,
          {
            ...runSettings,
            model: result.generatorLabel || selectedGenerator?.label || "Generated",
            demucsSeparation: sourceArtifact || resultSeparation,
            sourceTransform: result.sourceTransform || runSourceTransform,
          },
          generatedCount
        );
        const versionsWithGenerated = [...versionOptions, generated];
        const currentFinalSlots = cleanFinalSlots(finalSlots, versionOptions.filter(isGuitarTake));
        const nextFinalSlots = cleanFinalSlots(
          {
            ...currentFinalSlots,
            [runSettings.difficulty]: currentFinalSlots[runSettings.difficulty] || generated.id,
          },
          versionsWithGenerated.filter(isGuitarTake)
        );
        const nextVersions = [...versionsForSave(versionOptions, unplayableVersionsRef.current), generated].filter(Boolean);
        const patch = {
          versions: nextVersions,
          settings: buildRunSettings(generated.id),
          arrangements: buildSongFinalArrangementList(nextFinalSlots, versionsWithGenerated),
          sourceArtifacts: nextSourceArtifacts,
          status: "charted",
          ...(songId ? {} : {
            meta: {
              noteCount: generated.meta?.noteCount || 0,
              durationSec: generated.meta?.durationSec || 0,
              availableDifficulties: [runSettings.difficulty],
            },
            chart: { text: result.chartText },
          }),
        };
        const pendingMedia = buildPendingMediaPatch({ includeAudio: !runAudioWasPersisted });
        if (pendingMedia) {
          patch._blobs = pendingMedia._blobs;
          patch.assets = pendingMedia.assets;
        }
        if (!result.savedVersion) await updateSongRecord(runSongId, patch);
        const keepListening =
          previewPlayingRef.current || previewModeRef.current === "compare";
        if (songId) {
          await refreshImportedSong(keepListening ? null : generated.id);
        } else {
          const savedRecord = await getSongRecord(runSongId);
          const payload = await recordToImported(savedRecord);
          unplayableVersionsRef.current = payload.unplayableVersions || [];
      setLocalVersions(payload.versions || []);
          setSingleVersion(generated.id);
          pendingSeedSongIdRef.current = null;
          onGeneratedSong?.(payload);
        }
        setSourceArtifacts(nextSourceArtifacts);
        setFinalSlots(nextFinalSlots);
        flashJustGenerated(generated.id);
        setStatusMsg(t("Generated {take} as a new take.", { take: generated.name }));
        onSaved?.();
      } else {
        setStatusMsg(result.chartPath ? t("Generated chart at {path}", { path: result.chartPath }) : result.message || `${result.jobId}: ${result.status}`);
      }
      setGenRun((run) => (run ? { ...run, finishedAt: Date.now(), ok: true } : run));
      // The browser downloads a model on its first run; re-read the list so
      // the console stops saying it will.
      if (generatorSetup?.downloaded === false) refreshGenerators().catch(() => {});
    } catch (err) {
      // Retain this run's song, media, metadata, and options, even if the
      // controls change before retry. The retry receives a fresh job ID, and
      // the offer stays with its part while the queue carries on.
      if (runSettings && retrySource && hardwareMode !== "cpu" && err?.code !== "storage_full") {
        setCpuRetries((current) => [
          ...current.filter((item) => item.part !== part),
          {
            part,
            songId: retrySource.songId,
            args: { hardwareMode: "cpu", settingsSnapshot: runSettings, sourceSnapshot: retrySource, part, partSlots },
            run: {
              finishedAt: 1,
              ok: false,
              canceled: false,
              hardwareMode: hardwareMode === "cpu" ? "cpu" : genRunRef.current?.hardwareMode || "auto",
              runtimeFallback: genRunRef.current?.runtimeFallback || null,
              error: engineFailureMessage(err, ""),
              errorCode: err?.code || "",
            },
          },
        ]);
      }
      const message = engineFailureMessage(err, t("Generation failed"));
      setStatusMsg(message);
      setGenRun((run) =>
        run
          ? { ...run, finishedAt: Date.now(), ok: false, error: run.error || message, errorCode: run.errorCode || err?.code || "" }
          : run
      );
    } finally {
      generationInFlightRef.current = false;
      setBusyAction("");
    }
  };

  const handleStopGenerate = async () => {
    if (!genRun || genRun.finishedAt || genRun.stopping || !genRun.jobId) return;
    const jobId = genRun.jobId;
    setGenRun((run) => (run && !run.finishedAt ? { ...run, stopping: true } : run));
    if (genRun.watching) {
      stopQueue();
      return;
    }
    try {
      const result = await cancelGeneration(jobId);
      if (!result?.ok || result.status === "idle") {
        setGenRun((run) =>
          run && run.jobId === jobId && !run.finishedAt ? { ...run, stopping: false } : run
        );
      }
    } catch {
      setGenRun((run) =>
        run && run.jobId === jobId && !run.finishedAt ? { ...run, stopping: false } : run
      );
    }
  };

  const ensureFinalVersionSaved = async () => {
    if (!songId) throw new Error(t("Generate or open a saved song before building the final chart."));
    const latestParts = lastPartSongIdRef.current === importedSong?.id ? songPartsRef.current : importedSong?.parts;
    const latestFinalSong = importedSong ? { ...importedSong, parts: latestParts || {} } : null;
    const previousFinalVersion = versionOptions.find((version) => version.id === FINAL_VERSION_ID) || null;
    const { slots: cleanSlots, finalVersion, versionsWithFinal } = buildFinalChartVersion({
      versions: await takesWithEditorChart(versionOptions),
      slots: finalSlots,
      previousVersion: previousFinalVersion,
      // A song whose guitar holds nothing exports on its parts' slots.
      partSlotsFilled: exportsWithoutGuitar(latestFinalSong),
      song: latestFinalSong,
    });
    // This save writes the details itself, so theirs is skipped here; one
    // typed meanwhile stays pending for its own autosave.
    const typed = detailsRef.current;
    detailsDirtyRef.current = false;
    await flushPendingSaves();
    const nextVersions = versionsForSave(versionsWithFinal, unplayableVersionsRef.current);
    await updateSongRecord(songId, {
      ...(buildPendingMediaPatch({ includeAudio: true }) || {}),
      versions: nextVersions,
      arrangements: buildSongFinalArrangementList(cleanSlots, versionsWithFinal),
      settings: {
        ...buildRunSettings(finalVersion.id),
        activeArrangementId: FINAL_ARRANGEMENT_ID,
      },
      meta: {
        ...typed,
        availableDifficulties: finalVersion.meta.availableDifficulties || [],
        noteCount: finalVersion.meta.noteCount || 0,
        durationSec: finalVersion.meta.durationSec || importedSong?.meta?.durationSec || 0,
      },
    });
    setPendingAlbum(null);
    setPendingBg(null);
    setPendingBgFromAudio(false);
    setFinalSlots(cleanSlots);
    await refreshImportedSong(finalVersion.id);
    onSaved?.();
    return finalVersion;
  };

  const handleExportFinal = async (formatId = null) => {
    if (!songId) {
      setStatusMsg(t("Open or generate a saved song before exporting."));
      return;
    }
    const platform = isWebApp() ? "web" : "desktop";
    const format = resolveFormat(formatId || defaultFormatId("export", platform), "export", platform);
    if (format.id === "video") {
      setStatusMsg("");
      setVideoSheetOpen(true);
      return;
    }
    if (finalTimingIssue) {
      setStatusMsg(finalTimingIssue);
      return;
    }
    if (!isFormatReady(format, platform, "export")) {
      setStatusMsg(stubExportMessage(format));
      return;
    }
    setBusyAction("exporting");
    setStatusMsg("");
    let finalVersion = null;
    try {
      finalVersion = await ensureFinalVersionSaved();
      const result = await exportChart(songId, finalVersion.id, format.id);
      if (result.canceled) {
        setStatusMsg(result.message || t("Export canceled."));
        return;
      }
      markProjectExported(songId);
      setStatusMsg(result.message || t("Exported final chart to {path}", { path: result.path }));
    } catch (err) {
      if (err?.code === "RB_MISSING_DIFFICULTIES") {
        setRbMissingSheet({
          songId,
          versionId: finalVersion?.id || null,
          missing: err.details?.missing || {},
          parts: err.details?.parts || null,
          format: format.id,
          onExported: (result) => {
            if (result?.message) setStatusMsg(result.message);
            markProjectExported(songId);
          },
        });
      } else {
        setStatusMsg(err.message || t("Final chart export failed"));
      }
    } finally {
      setBusyAction("");
    }
  };

  const saveFinalToLibrary = async (format) => {
    setBusyAction("saving-library");
    setStatusMsg("");
    try {
      const finalVersion = await ensureFinalVersionSaved();
      const result = await saveChartToGameLibrary(songId, finalVersion.id, format.id);
      if (!result?.canceled) markProjectExported(songId);
      setStatusMsg(result.message || t("Saved final chart to {library}: {path}", { library: format.libraryName, path: result.path }));
      setLibrarySavedAt(Date.now());
    } catch (err) {
      if (isMissingLibraryFolderError(err)) libraryFolderGate.request(() => saveFinalToLibrary(format), format.id);
      else setStatusMsg(err.message || t("Could not save final chart to {library}.", { library: format.libraryName }));
    } finally {
      setBusyAction("");
    }
  };

  const handleSaveFinalToLibrary = async (formatId = null, event = null) => {
    const platform = isWebApp() ? "web" : "desktop";
    const format = libraryFormat(formatId, platform);
    if (!songId) {
      setStatusMsg(t("Open or generate a saved song before saving to {library}.", { library: format.libraryName }));
      return;
    }
    if (finalTimingIssue) {
      setStatusMsg(finalTimingIssue);
      return;
    }
    if (!isFormatReady(format, platform, "library")) {
      setStatusMsg(stubExportMessage(format));
      return;
    }
    await libraryFolderGate.run(() => saveFinalToLibrary(format), event?.currentTarget, format.id);
  };


  // A guitar take in a final slot shows the final chart's star power and
  // solos (the Expert slot's take's), as the export writes them.
  const finalPhraseTrackById = useMemo(
    () => finalPhraseTracks(versionOptions, cleanFinalSlots(finalSlots, versionOptions.filter(isGuitarTake)), "guitar"),
    [versionOptions, finalSlots]
  );
  const decoratedVersions = versionOptions.map((v, index) => ({
    ...v,
    track: finalPhraseTrackById.get(v.id) || v.track,
    badge:
      v.source === "imported-chart"
        ? v.badge || "A"
        : v.id === FINAL_VERSION_ID
          ? "F"
        : v.meta?.edited
          ? "E"
        : v.status === "draft"
          ? "M"
          : takeNumber(v, index),
    noteCount: v.noteCount ?? v.meta?.noteCount ?? v.track?.notes?.length ?? 0,
  }));
  const candidateVersions = decoratedVersions.filter((v) => v.id !== FINAL_VERSION_ID);
  const assignableVersions = candidateVersions.filter(isGuitarTake);
  const cleanedFinalSlots = cleanFinalSlots(finalSlots, assignableVersions);
  const finalSlotVersions = buildFinalSlotVersions(cleanedFinalSlots, assignableVersions);
  const finalFilledCount = FINAL_SLOT_ORDER.filter((difficulty) => finalSlotVersions[difficulty]).length;
  // A song whose guitar difficulties hold nothing can still export: its
  // drums, bass or vocals fill their slots instead. Slots change in
  // songParts before the opened record refreshes, so the gate follows the
  // slots on screen once this song's parts have been loaded.
  const liveParts = lastPartSongIdRef.current === importedSong?.id ? songParts : importedSong?.parts;
  const finalSong = importedSong ? { ...importedSong, parts: liveParts || {} } : null;
  const finalHasParts = exportsWithoutGuitar(finalSong);
  const finalReadyLabel = `${finalFilledCount}/${FINAL_SLOT_ORDER.length}`;
  const finalTimingIssue = finalValidationMessage(finalSlotVersions);
  const selectedSingleVersion =
    decoratedVersions.find((v) => v.id === singleVersion) || decoratedVersions[0];
  const selectedCompareVersions = compareVersionIds
    .map((id, index) => decoratedVersions.find((v) => v.id === id) || partTakes.find((v) => v.id === id) || decoratedVersions[index] || decoratedVersions[0])
    .filter(Boolean);
  const track = selectedSingleVersion?.track || baseTrack;
  const noteCount = selectedSingleVersion?.noteCount ?? importedSong?.meta?.noteCount ?? track?.notes?.length ?? 0;
  const diff = generationControls.difficulty || "expert";
  const difficultyName = DIFF[diff]?.name || "Expert";
  const difficultyTone = DIFF[diff]?.color || "red";
  const activeCompareVersionId = selectedCompareVersions[1]?.id || selectedCompareVersions[0]?.id;
  const activeVersionId = previewMode === "single" ? singleVersion : activeCompareVersionId;
  const selectedGenerator = effectiveGenerator(generators, generatorId, generatorPreferences);
  // The model of the part on screen: its stems, separation and settings.
  const partGenerator = partGenerators[stemPart] || selectedGenerator;
  const partDemucsArtifact = partGenerator === selectedGenerator ? activeDemucsArtifact : partDemucsArtifactFor(stemPart);
  const selectableGenerators = selectableGeneratorsFrom(generators, generatorPreferences);
  const generatorForStemSet = (stemSetId) =>
    selectableGenerators.find((generator) => generatorStemSetId(generator) === stemSetId) || null;
  const selectGenerator = (id) => {
    if (!selectableGenerators.some((generator) => generator.id === id)) return;
    generatorChosenRef.current = true;
    setGeneratorId(id);
  };

  // Offered while a run's separation is on track to take well past the
  // song's length, unless the user said to keep going once before.
  const liteGenerator = generators.find((generator) => generator.id === LITE_GENERATOR_ID) || null;
  const liteOffer = genRun && !genRun.watching && !genRun.finishedAt && genRun.slowSeparation && !genRun.liteOfferDismissed
    && genRun.stages?.demucs?.status === "running" && genRun.generatorId !== LITE_GENERATOR_ID
    && liteGenerator && liteGenerator.setup?.status !== "unsupported"
    && !generatorPreferences.liteOfferDeclined && !liteSwitch
    ? { secondsLeft: separationSecondsLeft(genRun.separationClock), needsDownload: !liteGenerator.setup?.ready }
    : null;

  const liteOfferedFor = liteOffer ? genRun.jobId : "";
  useEffect(() => {
    if (liteOfferedFor) count("lite_offered");
  }, [liteOfferedFor]);

  const keepSeparating = () => {
    count("lite_declined");
    setGenRun((run) => (run ? { ...run, liteOfferDismissed: true } : run));
    setGeneratorPreferences((current) => ({ ...current, liteOfferDeclined: true }));
    updateAppSettings({ liteOfferDeclined: true }).catch(() => {});
  };

  const refreshGenerators = async () => {
    const manifest = await listGenerators();
    lastGeneratorManifest = manifest;
    const next = generatorStateFromManifest(manifest);
    setGenerators(next.generators);
    setGeneratorPreferences(next.preferences);
    setSetupStatus(next.setupStatus);
    return next.generators.find((generator) => generator.id === LITE_GENERATOR_ID) || null;
  };

  const [installingPacks, setInstallingPacks] = useState(activeModelInstalls);
  const [modelDownloadPercent, setModelDownloadPercent] = useState(null);
  // A failed download's message, per pack, so each part's download offer shows its own.
  const [modelDownloadErrors, setModelDownloadErrors] = useState({});
  useEffect(() => subscribeModelInstalls((packIds) => {
    setInstallingPacks(packIds);
    if (!packIds.length) {
      setModelDownloadPercent(null);
      refreshGenerators().catch(() => {});
    }
  }), []);
  useEffect(() => subscribeModelInstallEvents((event) => {
    if (Number.isFinite(event?.percent)) setModelDownloadPercent(Math.round(event.percent));
  }), []);

  // Stops the run, makes Lite the model new projects start with, downloads it
  // when it isn't yet, then runs again with the same settings on Lite.
  const switchToLite = async () => {
    if (liteSwitch && liteSwitch.phase !== "failed") return;
    count("lite_switched");
    // The rerun is the guitar run, so a queued guitar entry would be stale.
    setPartQueue((current) => current.filter((item) => item.part !== "guitar"));
    const jobId = genRun && !genRun.finishedAt ? genRun.jobId : "";
    setLiteSwitch({ phase: "stopping" });
    try {
      if (jobId) await cancelGeneration(jobId);
      await updateAppSettings({ defaultGeneratorId: LITE_GENERATOR_ID });
      let lite = await refreshGenerators();
      if (!lite?.setup?.ready) {
        setLiteSwitch({ phase: "downloading", percent: 0 });
        const unsubscribe = subscribeModelInstallEvents((event) => {
          const percent = Number(event?.percent);
          if (!Number.isFinite(percent)) return;
          setLiteSwitch((current) => (current?.phase === "downloading" ? { ...current, percent } : current));
        });
        try {
          await installAssets(LITE_FAMILY.packId);
        } finally {
          unsubscribe();
        }
        lite = await refreshGenerators();
      }
      if (!lite?.setup?.ready) throw new Error(lite?.setup?.message || t("{model} isn't ready.", { model: "Fretformer 2 Lite" }));
      generatorChosenRef.current = true;
      setGeneratorId(LITE_GENERATOR_ID);
      setLiteSwitch({ phase: "starting" });
    } catch (err) {
      setLiteSwitch({ phase: "failed", error: err.message || t("Couldn't switch to Lite.") });
    }
  };

  // The rerun starts once the stopped run has let go and Lite is selected.
  useEffect(() => {
    if (liteSwitch?.phase !== "starting" || busy || generationInFlightRef.current) return;
    if (selectedGenerator?.id !== LITE_GENERATOR_ID || !selectedGenerator.setup?.ready) return;
    setLiteSwitch(null);
    void handleGenerate();
  });

  // ----- the parts queue -----

  // The part the active run charts: "guitar" for a guitar run or a Library
  // queue job, or the part a part run saves into. "" when nothing generates.
  const runningPart = busyAction === "generating" ? (genRun?.part || startingPart || "guitar") : "";
  // A part's console locks while its own run is on. Every other part stays
  // editable, and the non-generation jobs (separating, saving, exporting)
  // keep locking the whole song.
  const partLocked = (part) => Boolean(busyAction)
    && (busyAction !== "generating" || runningPart === part);

  // Puts a part in the queue with its settings as they stand — the run keeps
  // this recipe whatever the console shows when its turn comes. A vocals
  // model that reads lyrics carries them too. One waiting run per part.
  const queuePartRun = (part, lyrics = null) => {
    if (partQueue.some((item) => item.part === part) || runningPart === part) return;
    const settings = part === "guitar"
      ? buildRunSettings()
      : withLyrics(buildRunSettings(null, partGenerators[part], part), partGenerators[part], lyrics);
    setPartQueue((current) => current.some((item) => item.part === part)
      ? current
      : [...current, { id: crypto.randomUUID(), part, settings, addedAt: Date.now() }]);
  };

  const removeFromPartQueue = (part) => {
    setPartQueue((current) => current.filter((item) => item.part !== part));
  };

  // The part's place in the queue, 1-based, or 0 when it isn't waiting.
  const partQueuePlace = (part) => {
    const place = partQueue.findIndex((item) => item.part === part);
    return place < 0 ? 0 : place + 1;
  };

  // While parts wait, or one of this song's runs is in flight, the song
  // holds the engine turn between its runs, so the Library's queue can't
  // slip a song in while the project count is briefly at zero. The hold
  // lets go once the queue is empty and nothing of the song's is running,
  // and with the project.
  useEffect(() => {
    if (partQueue.length || generationInFlightRef.current) holdProjectTurn(turnKeyRef.current);
    else releaseProjectTurn(turnKeyRef.current);
  }, [partQueue, busyAction]);
  useEffect(() => () => releaseProjectTurn(turnKeyRef.current), []);

  // The next queued run starts here, from an effect, so it launches with the
  // current render's handleGenerate: stems an earlier run separated, the song
  // record a first run created, and the part's slots are read as they stand
  // now, not as they were when the run was queued. The head comes off the
  // list as it's taken, so a run that can't start (its model went away, its
  // lead-in needs separating) drops and the rest carry on; the failure shows
  // in the status line as it does today.
  useEffect(() => {
    if (!partQueue.length || busyAction || (liteSwitch && liteSwitch.phase !== "failed")) return;
    if (generationInFlightRef.current) return;
    const head = partQueue[0];
    setPartQueue((current) => current.filter((item) => item.id !== head.id));
    void handleGenerate({
      part: head.part,
      settingsSnapshot: head.settings,
      hardwareMode: head.hardwareMode,
      sourceSnapshot: head.sourceSnapshot || null,
      partSlots: PART_BY_ID[head.part].ownTakes ? partSlotsRef.current?.[head.part] || null : null,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partQueue, busyAction, liteSwitch]);

  // "Use settings": load a generated take's whole recipe back into the console
  // (model, difficulty, sampling, knobs, structure, timing, lead-in, separation)
  // with its exact seed, so the next run differs only in what gets changed.
  const reuseVersionSettings = (versionId) => {
    const version = localVersions.find((v) => v.id === versionId);
    const generation = version?.settings?.generation;
    if (!generation) {
      setStatusMsg(t("This take has no saved generation settings."));
      return;
    }
    const takeGeneratorId = version.meta?.generatorId || generation.generatorId || "";
    const takeGenerator = generators.find((item) => item.id === takeGeneratorId) || null;
    const controls = controlsFromSavedGeneration(
      generation,
      generation.controls?.difficulty || version.settings?.difficulty || "expert",
      { fallbackTimingDetector: projectDefaultTimingDetector, generator: takeGenerator }
    );
    const seed = generation.resolved?.seed;
    if (seed != null) {
      controls.seedMode = "fixed";
      controls.seed = String(seed);
    }
    const generatorAvailable = selectableGenerators.some((generator) => generator.id === takeGeneratorId);
    if (generatorAvailable) {
      generatorChosenRef.current = true;
      setGeneratorId(takeGeneratorId);
    }
    setGenerationControls(controls);
    const demucsId = version.meta?.demucsId || version.provenance?.sourceSeparation?.id || version.settings?.demucsSeparation?.id || "";
    if (demucsId && demucsArtifacts.some((artifact) => artifact.id === demucsId) && demucsId !== activeDemucsArtifact?.id) {
      void selectDemucsSeparation(demucsId);
    }
    const decorated = decoratedVersions.find((v) => v.id === version.id);
    setReusedFrom({
      id: version.id,
      name: decorated?.name || version.name,
      badge: decorated?.badge || version.badge,
      controls: JSON.stringify(controls),
      generatorId: generatorAvailable ? takeGeneratorId : generatorId,
    });
    setStatusMsg(generatorAvailable || !takeGeneratorId ? "" : t("That take's model isn't installed. Its other settings are loaded."));
  };
  const reusedSettingsMatch = Boolean(
    reusedFrom
      && reusedFrom.generatorId === generatorId
      && reusedFrom.controls === JSON.stringify(generationControls)
  );
  const currentRunSettings = buildRunSettings();
  const currentGeneration = currentRunSettings.generation;
  const resolvedSettings = currentGeneration.resolved;
  const selectedGeneratorLabel = selectedGenerator?.label || TRANSCRIBER_MODEL.label;
  const selectedGeneratorSetup = selectedGenerator?.setup || null;

  // The Separation tab: one row per lead-in the shown part's model has stems for,
  // plus the current lead-in's (charts use it; it may not be separated yet).
  const noteTablesGone = (artifact, stemSetId) => {
    const key = tablesKey(artifact, stemSetId);
    if (key) setGoneTables((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
  };
  const separationLeadIns = (() => {
    const stemSetId = generatorStemSetId(partGenerator);
    const usable = (artifact) => hasSeparation(artifact, stemSetId) && !goneTables.has(tablesKey(artifact, stemSetId));
    const keys = new Set([currentSourceTransform.key]);
    for (const artifact of demucsArtifacts) {
      if (hasSeparation(artifact, stemSetId)) keys.add(sourceVariantKeyFromArtifact(artifact));
    }
    const takesBy = new Map();
    for (const version of stemPart !== "guitar" ? partTakes.filter((take) => take.part === stemPart) : candidateVersions) {
      if (version.source !== "generated") continue;
      const takeGeneratorId = version.meta?.generatorId || version.settings?.generation?.generatorId || "";
      if (generatorStemSetId(generators.find((item) => item.id === takeGeneratorId)) !== stemSetId) continue;
      const key = versionSourceVariantKey(version);
      takesBy.set(key, (takesBy.get(key) || 0) + 1);
    }
    return [...keys]
      .map((key) => {
        const current = key === currentSourceTransform.key;
        const artifact = current
          ? partDemucsArtifact
          : separationForLeadIn(
            demucsArtifacts.filter((item) => sourceVariantKeyFromArtifact(item) === key),
            [normalizedSourceArtifacts.demucs.activeBySourceVariant?.[key], defaultDemucsIdForSourceVariant(key)].filter(Boolean),
            stemSetId
          );
        return {
          key,
          transform: current ? currentSourceTransform : sourceTransformFromKey(key),
          artifact,
          separated: usable(artifact),
          cleared: hasSeparation(artifact, stemSetId) && !usable(artifact),
          current,
          takes: takesBy.get(key) || 0,
        };
      })
      .sort((a, b) => a.transform.leadInSilenceMs - b.transform.leadInSilenceMs);
  })();
  // A part's model isn't on this computer yet: Generate offers its download.
  // "guitar" is the picked chart model; the other parts use their own picked
  // generator (a part with no model, like vocals on timed lyrics, has none).
  const modelDownloadFor = (part = "guitar") => {
    if (isWebApp()) return null;
    const gen = part === "guitar" ? selectedGenerator : partGenerators[part];
    const setup = part === "guitar" ? selectedGeneratorSetup : partGenerators[part]?.setup || null;
    if (!gen || !setup || setup.ready || setup.status === "unsupported") return null;
    const model = downloadableModelForGenerator(gen.id);
    if (!model) return null;
    const pack = setupStatus?.scan?.packs?.find((item) => item.id === model.packId);
    const downloadable = pack ? pack.downloadable !== false : false;
    const remaining = Number(pack?.remainingDownloadBytes ?? pack?.missingBytes ?? 0);
    return {
      packId: model.packId,
      label: modelLabel(model.label),
      downloadable,
      action: setup.status === "corrupt"
        ? t("Repair {model}", { model: modelLabel(model.label) })
        : setup.status === "partial"
          ? t("Finish downloading {model}", { model: modelLabel(model.label) })
          : t("Download {model}", { model: modelLabel(model.label) }),
      message: installingPacks.includes(model.packId)
        ? t("{model} is downloading. Generate turns on when it's done.", { model: modelLabel(model.label) })
        : modelDownloadErrors[model.packId] || (!downloadable
          ? t("Not available to download yet.")
          : setup.status === "corrupt"
            ? t("{model} has a damaged file.", { model: modelLabel(model.label) })
            : setup.status === "partial"
              ? t("{model}'s download didn't finish.", { model: modelLabel(model.label) })
              : t("{model} isn't downloaded yet.", { model: modelLabel(model.label) })),
      size: (setup.status === "missing" || setup.status === "partial") && pack
        ? (remaining > 0 ? formatSize(remaining) : generationDownloadSize(pack))
        : "",
      installing: installingPacks.includes(model.packId),
      waiting: installingPacks.length > 0 && !installingPacks.includes(model.packId),
      percent: installingPacks.includes(model.packId) ? modelDownloadPercent : null,
    };
  };
  const modelDownload = modelDownloadFor("guitar");
  const downloadModel = async (packId) => {
    setModelDownloadErrors((current) => (current[packId] ? { ...current, [packId]: "" } : current));
    setModelDownloadPercent(null);
    try {
      await installAssets(packId);
    } catch (err) {
      setModelDownloadErrors((current) => ({ ...current, [packId]: err?.message || t("The download didn't finish.") }));
    }
  };
  const downloadSelectedModel = async () => {
    if (modelDownload?.packId) await downloadModel(modelDownload.packId);
  };
  const liveGeneration = useMemo(
    () => buildLiveGenerationPreview(
      genRun?.live,
      genRun?.difficulty || diff,
      genRun?.metadata || {
        title: details.title || "Live Transcription",
        artist: details.artist || "Unknown Artist",
        charter: "Autochart",
        genre: details.genre || "",
      }
    ),
    [genRun?.live, genRun?.difficulty, genRun?.metadata, diff, details.title, details.artist, details.genre]
  );
  const supportedDifficultyIds = generatorDifficultyIds(selectedGenerator);
  const selectedPreset = getGenerationPreset(generationControls.presetId);
  const hasMedia = Boolean(sourceAudioFile || track);
  const unsupportedTarget = isUnsupportedGenerationTarget(setupStatus);
  const setupBlocking = Boolean(
    setupStatus && !setupStatus.ready && !unsupportedTarget
  );
  const setupMessage =
    selectedGeneratorSetup?.status === "missing"
      ? t("Download it to start making charts.")
      : setupStatus?.message ||
        selectedGeneratorSetup?.message ||
        (engineError ? engineError : "");

  // Load the in-flight run's analysis audio for the live board. Needed when the
  // run uses lead-in silence (the analysis audio is the PADDED source, so live
  // playback shares the final take's timeline) AND when there's no source
  // buffer in memory yet (first-time generations have no importedSong until the
  // run completes and saves — without this, the live board gets audioBuffer=null
  // and play is a silent no-op). Skipped when lead-in is 0 AND a source buffer
  // exists, since the analysis audio is byte-identical to what's in memory and
  // loading it would just duplicate memory. Cleared when the run finishes so the
  // buffer doesn't outlive the board. On a read failure the board falls back to
  // the unpadded source + negative chart offset (see LiveGeneration.jsx).
  useEffect(() => {
    const analysisPath = genRun?.analysisAudioPath || "";
    const runNeedsPadded = (Number(genRun?.leadInSilenceMs) || 0) > 0;
    const needsRunAudio = runNeedsPadded || (!sourceAudioBuffer && !sourceAudioUrl);
    if (!analysisPath || !needsRunAudio || genRun?.finishedAt) {
      setLiveAnalysisAudioBuffer(null);
      setLiveAnalysisAudioUrl(null);
      return undefined;
    }
    let cancelled = false;
    loadPreviewCacheAudio(analysisPath)
      .then((entry) => {
        if (cancelled) return;
        if (entry.stream && entry.url) {
          setLiveAnalysisAudioBuffer(null);
          setLiveAnalysisAudioUrl({ url: entry.url, duration: entry.duration });
        } else {
          setLiveAnalysisAudioUrl(null);
          setLiveAnalysisAudioBuffer(entry.buffer);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLiveAnalysisAudioBuffer(null);
          setLiveAnalysisAudioUrl(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [genRun?.analysisAudioPath, genRun?.leadInSilenceMs, genRun?.finishedAt, sourceAudioBuffer, sourceAudioUrl]);

  useEffect(() => () => clearTimeout(justGeneratedTimer.current), []);

  // ----- takes deck orchestration -----

  const previewVersion = (versionId) => {
    setSingleVersion(versionId);
    setPreviewMode("single");
    // Selecting a version is an explicit "take me to that chart" gesture —
    // drop out of the live generation board.
    setLiveStageFocused(false);
  };

  const toggleCompareSelection = (versionId) => {
    const has = compareSelection.includes(versionId);
    let next = has
      ? compareSelection.filter((id) => id !== versionId)
      : [...compareSelection, versionId];
    if (next.length > MAX_COMPARE_CHARTS) next = next.slice(next.length - MAX_COMPARE_CHARTS);
    setCompareSelection(next);
    // Checking boxes is the compare: two or more checked opens it (the
    // button only steps back out), fewer closes it.
    if (next.length >= MIN_COMPARE_CHARTS) {
      setCompareVersionIds(next);
      setPreviewMode("compare");
    } else if (previewMode === "compare") {
      setPreviewMode("single");
    }
  };

  const toggleCompareMode = () => {
    if (previewMode === "compare") {
      setPreviewMode("single");
      return;
    }
    if (compareSelection.length < MIN_COMPARE_CHARTS) return;
    setCompareVersionIds(compareSelection.slice(0, MAX_COMPARE_CHARTS));
    setPreviewMode("compare");
  };

  const exitCompare = () => setPreviewMode("single");

  // ----- editor (non-destructive take editing) -----

  function resetEditorSession() {
    dispatchEditor({ type: "replaceDoc", doc: null });
    setEditorSourceVersionId("");
    setEditorDraftVersionId("");
    setEditorDirty(false);
    setEditorSavedAt(0);
  }

  const editorVersionOptions = localVersions.length ? localVersions : versionOptions;

  const startEditingVersion = (versionId) => {
    const version = editorVersionOptions.find((v) => v.id === versionId);
    if (!version?.chart?.text) {
      setStatusMsg(t("This take has no chart to edit."));
      return;
    }
    const difficulty = version.settings?.difficulty || "expert";
    const editingExistingDraft = version.status === "draft" && version.meta?.edited;
    let doc;
    try {
      doc = parseEditableChart(version.chart.text, difficulty);
      if (editingExistingDraft) doc = restoreEditHistory(doc, version.editHistory);
    } catch (err) {
      setStatusMsg(err.message || t("Could not open this take in the editor."));
      return;
    }
    dispatchEditor({ type: "replaceDoc", doc });
    setEditorSourceVersionId(editingExistingDraft ? version.parentId || version.id : version.id);
    setEditorDraftVersionId(editingExistingDraft ? version.id : "");
    setEditorDirty(false);
    setEditorSavedAt(editingExistingDraft ? version.updatedAt || 0 : 0);
    setSingleVersion(versionId);
    setPreviewMode("single");
    setStatusMsg("");
  };

  const ensureEditorDraft = () => {
    if (editorDraftVersionId) return editorDraftVersionId;
    const source = editorVersionOptions.find((v) => v.id === editorSourceVersionId);
    if (!source) return "";
    const doc = editorState.doc;
    const chartText = doc ? writeEditableChart(doc.chartText, doc) : source.chart.text;
    const draft = makeEditedVersion(source, chartText, nextEditName(source, editorVersionOptions.map((v) => v.name)), doc, editorVersionOptions);
    setLocalVersions((prev) => [...(prev.length ? prev : versionOptions), draft]);
    // The edit takes over its source's place in the final chart; the first
    // save writes it down.
    const difficulty = doc?.difficulty || getVersionDifficulty(source);
    setFinalSlots((slots) => slotsAfterEdit(slots, source, draft, difficulty, [...editorVersionOptions, draft]));
    editSlotsUnsavedRef.current.add(draft.id);
    setEditorDraftVersionId(draft.id);
    setSingleVersion(draft.id);
    return draft.id;
  };

  const applyEditorChange = (change) => {
    const mutating = editorChangeMutates(editorState, change);
    if (mutating) ensureEditorDraft();
    dispatchEditor(change);
    if (mutating) setEditorDirty(true);
    // Undo and redo change the doc but aren't edits of their own.
    if (mutating && editorSourceVersionId && !NON_EDIT_OPS.has(change.type)) markEditorEditOp();
  };

  // ----- edit_saved: one count per editing session on a take -----
  // Keyed on the take the editor opened; the "Edit N" copy that takes over
  // keeps it. Flushed on opening another take, leaving the editor, and when
  // the page hides or the app closes.
  const editorEditKeyRef = useRef("");

  const markEditorEditOp = () => {
    if (!editorSourceVersionId) return;
    // The session counts the take it opened: the draft one it resumed, else
    // the source take (the "Edit N" copy doesn't change that).
    const openedId = editorDraftVersionId || editorSourceVersionId;
    const source = editorVersionOptions.find((v) => v.id === openedId)
      || editorVersionOptions.find((v) => v.id === editorSourceVersionId)
      || null;
    editOp(`edit:guitar:${songId || "project"}:${editorSourceVersionId}`, {
      part: "guitar",
      difficulty: difficultyKey(editorState.doc?.difficulty || source?.settings?.difficulty),
      ...guitarTakeCounts(source, editorVersionOptions),
    });
    editorEditKeyRef.current = `edit:guitar:${songId || "project"}:${editorSourceVersionId}`;
  };

  useEffect(() => {
    const key = editorSourceVersionId ? `edit:guitar:${songId || "project"}:${editorSourceVersionId}` : "";
    if (editorEditKeyRef.current && editorEditKeyRef.current !== key) {
      editFlush(editorEditKeyRef.current);
    }
    editorEditKeyRef.current = key;
  }, [editorSourceVersionId, songId]);
  useEffect(() => () => editFlush(editorEditKeyRef.current), []);
  useEffect(() => registerPendingSave(() => editFlush(editorEditKeyRef.current)), []);

  // A save that sends the takes first waits for an editor save in flight
  // (else it would land after it and put back what it saved), and carries the
  // edit as it stands now, saved or not.
  const takesWithEditorChart = async (versions) => {
    await editorSaveRef.current;
    const doc = editorState.doc;
    if (!doc || !editorDraftVersionId) return versions;
    const chartText = writeEditableChart(doc.chartText, doc);
    return versions.map((v) => (v.id === editorDraftVersionId ? updateEditedVersion(v, chartText, doc) : v));
  };

  const undoEditorChange = () => applyEditorChange({ type: "undo" });
  const redoEditorChange = () => applyEditorChange({ type: "redo" });

  // Edits autosave into the draft take; `quiet` saves skip the busy state and
  // status line so typing in the editor never flickers the rest of the app.
  const saveEditorDraft = async ({ quiet = false } = {}) => {
    const doc = editorState.doc;
    if (!doc || editorSavingRef.current) return false;
    const source = editorVersionOptions.find((v) => v.id === editorSourceVersionId) || null;
    const chartText = writeEditableChart(doc.chartText, doc);
    const savedRevision = editorState.revision;
    editorSavingRef.current = true;
    setEditorSaving(true);
    let saveEnded;
    editorSaveRef.current = new Promise((resolve) => { saveEnded = resolve; });
    if (!quiet) {
      setBusyAction("saving-edit");
      setStatusMsg("");
    }
    try {
      let draftId = editorDraftVersionId;
      const existing = draftId ? editorVersionOptions.find((v) => v.id === draftId) : null;
      const draft = existing
        ? updateEditedVersion(existing, chartText, doc)
        : makeEditedVersion(source, chartText, nextEditName(source, editorVersionOptions.map((v) => v.name)), doc, editorVersionOptions);
      draftId = draft.id;
      const nextVersions = existing
        ? editorVersionOptions.map((v) => (v.id === draftId ? draft : v))
        : [...editorVersionOptions, draft];
      // A new edit takes over its source's place in the final chart, in the
      // same save that first writes it.
      const firstSave = !existing || editSlotsUnsavedRef.current.has(draftId);
      const nextSlots = firstSave ? slotsAfterEdit(finalSlots, source, draft, doc.difficulty, nextVersions) : null;
      if (songId) {
        await updateSongRecord(songId, {
          versions: versionsForSave(nextVersions, unplayableVersionsRef.current),
          settings: { activeVersionId: draftId },
          ...(nextSlots
            ? {
              arrangements: buildSongFinalArrangementList(nextSlots, nextVersions),
              meta: { availableDifficulties: FINAL_SLOT_ORDER.filter((difficulty) => nextSlots[difficulty]) },
            }
            : {}),
        });
        // The draft in the takes becomes what was just saved; the rest of
        // the list stays as it is now (a rename made meanwhile included). A
        // draft removed meanwhile stays removed.
        const songDifficulty = importedSong?.settings?.difficulty;
        setLocalVersions((current) => {
          const list = current.length ? current : nextVersions;
          if (list.some((v) => v.id === draftId)) {
            return list.map((v) => (v.id === draftId ? playableVersion(updateEditedVersion(v, chartText, doc), songDifficulty) : v));
          }
          return existing ? list : [...list, playableVersion(draft, songDifficulty)];
        });
      } else {
        setLocalVersions(nextVersions);
      }
      if (nextSlots) setFinalSlots(nextSlots);
      editSlotsUnsavedRef.current.delete(draftId);
      setEditorDraftVersionId(draftId);
      // The draft takes over the selection only while the edited take is
      // still the one selected; a save that lands after the user picked
      // another card leaves their pick alone.
      const editedIds = [editorSourceVersionId, editorDraftVersionId, draftId];
      setSingleVersion((current) => (editedIds.includes(current) ? draftId : current));
      // Changes made while this save was in flight stay dirty for the next one.
      if (editorRevisionRef.current === savedRevision) {
        editorDirtyRef.current = false;
        setEditorDirty(false);
      }
      setEditorSavedAt(Date.now());
      if (!quiet) setStatusMsg(t("Edit saved as draft."));
      onSaved?.();
      return true;
    } catch (err) {
      // Keep dirty editor state in memory so nothing is lost on a failed save.
      setStatusMsg(err.message || t("Could not save edit."));
      return false;
    } finally {
      editorSavingRef.current = false;
      setEditorSaving(false);
      saveEnded();
      if (!quiet) setBusyAction("");
    }
  };
  const saveEditorDraftRef = useRef(saveEditorDraft);
  saveEditorDraftRef.current = saveEditorDraft;
  // Saves an edit still waiting on the autosave, once a save in flight ends.
  const flushEditorDraft = async () => {
    await editorSaveRef.current;
    if (editorDirtyRef.current) await saveEditorDraftRef.current({ quiet: true });
  };
  const flushEditorDraftRef = useRef(flushEditorDraft);
  flushEditorDraftRef.current = flushEditorDraft;
  // Closing the project (opening another song unmounts it) or the app saves
  // what's pending. The save carries on after the unmount; its state updates
  // then do nothing.
  useEffect(() => {
    const unregister = registerPendingSave(() => flushEditorDraftRef.current());
    return () => {
      unregister();
      void flushEditorDraftRef.current();
    };
  }, []);

  useEffect(() => {
    if (!visible) void flushEditorDraftRef.current();
  }, [visible]);

  useEffect(() => {
    // An edit made while a save runs is armed again once that save ends.
    if (!editorDirty || !editorState.doc || busyAction || editorSaving) return undefined;
    // The latest render's save, so it sends the takes as they are by then.
    const timer = setTimeout(() => { void saveEditorDraftRef.current({ quiet: true }); }, 1200);
    return () => clearTimeout(timer);
  }, [editorDirty, editorState.doc, editorState.revision, busyAction, editorSaving]);

  const editorSourceVersion = decoratedVersions.find((v) => v.id === editorSourceVersionId) || null;
  const editorDraftVersion = decoratedVersions.find((v) => v.id === editorDraftVersionId) || null;
  const hasEditorSession = Boolean(editorSourceVersionId && editorState.doc);

  // Inpaint and Edit work on the selected take. They are closed while a
  // generation or separation runs (its result takes over the stage), and for
  // takes without a chart.
  const editBlockedReason =
    !hasMedia || !selectedSingleVersion
      ? t("Generate a take first")
      : busyAction === "generating" || busyAction === "separating"
        ? t("Wait for the generation to finish")
        : !selectedSingleVersion.chart?.text
          ? t("This take has no chart to edit")
          : "";

  // Switching tabs keeps the editor session: picks, selections, undo
  // history and the playhead all survive a trip to Generate and back. The
  // session is only replaced when a different take is selected.
  // `part`: the part being edited. Drums, bass and vocals have editors of
  // their own, so a song with no guitar take can still open them.
  const [partTabOpen, setPartTabOpen] = useState(false);
  const openWorkTab = async (tab, { part = "guitar" } = {}) => {
    if (tab === workTab) return;
    // Generate and the vocals Lyrics tab make takes: no editor session.
    if (!isEditTab(tab)) {
      setWorkTab(tab);
      setPartTabOpen(false);
      if (editorDirty) void saveEditorDraft({ quiet: true });
      return;
    }
    if (isEditTab(workTab)) {
      setWorkTab(tab);
      return;
    }
    if (editBlockedReason) {
      if (part === "guitar" || !hasMedia || busyAction === "generating" || busyAction === "separating") return;
      setPartTabOpen(true);
      setAdvancedSettingsOpen(false);
      setDeckTab("takes");
      setPreviewMode("single");
      setLiveStageFocused(false);
      setWorkTab(tab);
      return;
    }
    const editingId = editorDraftVersionId || editorSourceVersionId;
    if (!hasEditorSession || selectedSingleVersion.id !== editingId) {
      if (editorDirty && !(await saveEditorDraft({ quiet: true }))) return;
      startEditingVersion(selectedSingleVersion.id);
    }
    setAdvancedSettingsOpen(false);
    setDeckTab("takes");
    setPreviewMode("single");
    setLiveStageFocused(false);
    setWorkTab(tab);
  };
  const activeWorkTab = !isEditTab(workTab) || hasEditorSession || partTabOpen ? workTab : "generate";

  const editorPreviewTrack = useMemo(
    () => (editorState.doc ? buildEditorPreviewTrack(editorState.doc) : null),
    [editorState.doc]
  );

  // Inpaint runs a fill-in-the-middle model on the edited chart as it
  // stands, with the take's own audio, lead-in and separation. A take starts
  // on its own family's model (a Lite take on Lite, which needs no stems);
  // the pick lasts until another take is opened.
  const sourceGeneratorId = editorSourceVersion?.meta?.generatorId
    || editorSourceVersion?.settings?.generation?.generatorId || "";
  const sourceFillFamily = FILL_IN_FAMILIES.find((family) =>
    family.generatorId === sourceGeneratorId || family.inpaintGeneratorId === sourceGeneratorId);
  const sourceKey = editorSourceVersion?.id || "";
  // A model outside the families (Fretformer 3) that can inpaint takes its
  // own turns: listed once downloaded, and its takes start on it.
  const sourceInpaintGenerator = generators.find((g) => g.id === sourceGeneratorId && g.capabilities?.inpaint) || null;
  // Other takes (imported ones, or takes from a non-inpainting model) start on
  // the catalog default model (Fretformer 3) when it's ready, else Fretformer 2's
  // Inpaint model when that one is ready, else the catalog default.
  const catalogId = generatorPreferences.catalogDefaultGeneratorId || CATALOG_DEFAULT_GENERATOR_ID;
  const catalogInpaint = generators.find((g) => g.id === catalogId && g.capabilities?.inpaint);
  const defaultInpaintId = catalogInpaint?.setup?.ready
    ? catalogInpaint.id
    : generators.find((g) => g.id === DEFAULT_INPAINT_GENERATOR_ID)?.setup?.ready
      ? DEFAULT_INPAINT_GENERATOR_ID
      : catalogInpaint?.id || DEFAULT_INPAINT_GENERATOR_ID;
  const inpaintGeneratorId = (inpaintPick.sourceKey === sourceKey && inpaintPick.generatorId)
    || sourceFillFamily?.inpaintGeneratorId || sourceInpaintGenerator?.id || defaultInpaintId;
  const inpaintModels = [
    ...FILL_IN_FAMILIES.map((family) => {
      const generator = generators.find((g) => g.id === family.inpaintGeneratorId);
      return {
        generatorId: family.inpaintGeneratorId,
        label: family.label,
        ready: Boolean(generator?.setup?.ready),
        message: generator?.setup?.ready ? "" : t("Download {model} in Settings first", { model: family.label }),
      };
    }),
    ...generators
      .filter((generator) => generator.capabilities?.inpaint
        && generatorPart(generator) === "guitar"
        && generator.setup?.ready
        && !FILL_IN_FAMILIES.some((family) => family.inpaintGeneratorId === generator.id))
      .map((generator) => ({ generatorId: generator.id, label: modelLabel(generator.label), ready: true, message: "" })),
  ];
  const inpaintModel = inpaintModels.find((model) => model.generatorId === inpaintGeneratorId) || null;
  const inpaintGenerator = generators.find((g) => g.id === inpaintGeneratorId && g.capabilities?.inpaint) || null;
  const modelsLoading = !modelsResolved;
  const inpaintBlockedReason = modelsLoading
    ? t("Checking models…")
    : !canInpaint()
    ? t("Inpaint isn't available in this preview.")
    : !inpaintGenerator || (inpaintGenerator.setup && !inpaintGenerator.setup.ready)
      ? inpaintModel?.message || t("Download {model} in Settings first", { model: modelLabel(inpaintGenerator?.label) || "Fretformer 3" })
      : !(requiresPathBackedAudio() ? importedSong?.audioSource : importedSong?.audioFile)
        ? t("Save the song first")
        : "";
  // The shared Inpaint runner: any part (guitar, bass, drums) whose model can
  // redo bars calls this with its own chart text, difficulty, source take and
  // regions. `onProgress` gets { done, total, try, tries, regions } while
  // notes stream and { download } / { separating } before they come; the
  // promise resolves to { regions } with each region's raw tries
  // ({ noteLines, phraseLines?, seam }) and its chosen index.
  const startPartInpaint = ({ generatorId, chartText, difficulty, source, regions, knobs = {}, tries = 1, seed, blockedReason = "", onProgress }) => {
    const jobId = crypto.randomUUID();
    let unsubscribe = () => {};
    let canceled = false;
    const promise = (async () => {
      if (blockedReason) throw new Error(blockedReason);
      unsubscribe = subscribeGenerationEvents((event) => {
        if (event?.jobId !== jobId) return;
        // Before notes come: the browser downloads Inpaint on its first use,
        // and a song without stored stems separates first.
        if (event.type === "stage" && event.status === "running") {
          if (event.downloading && Number(event.downloadBytes) > 0) {
            onProgress?.({ download: { loaded: Number(event.downloadedBytes) || 0, total: Number(event.downloadBytes) } });
          } else if (event.stage === "demucs") {
            onProgress?.({ separating: true });
          }
          return;
        }
        if (event.type !== "inpaint_progress") return;
        onProgress?.({ done: event.done, total: event.total, try: event.candidate, tries: event.candidates, regions: event.regions || [] });
      });
      const result = await inpaintChart({
        jobId,
        generatorId,
        audioSource: importedSong.audioSource,
        audioFile: importedSong.audioFile,
        sourceTransform: source?.provenance?.sourceTransform || null,
        demucsSeparation: source?.provenance?.sourceSeparation || null,
        metadata: { title: details.title, artist: details.artist },
        inpaint: {
          chartText,
          difficulty,
          regions: regions.map(({ startTick, endTick }) => ({ startTick, endTick })),
          knobs,
          tries,
          seed,
        },
      });
      if (canceled || result.status === "canceled") throw new DOMException("Inpaint canceled", "AbortError");
      return { regions: result.inpaint.regions };
    })()
      .catch((err) => {
        if (err?.name !== "AbortError") setStatusMsg(engineFailureMessage(err, t("Inpaint failed.")));
        throw err;
      })
      .finally(() => unsubscribe());
    return {
      promise,
      cancel: () => {
        canceled = true;
        void cancelGeneration(jobId);
      },
    };
  };

  // The word-timed take lands in the song's vocals part the way the queue's
  // timed-lyrics take does: appended to its takes, every slot still empty
  // filled with it, everything else of the part kept. The part is read when
  // the run ends, so takes made meanwhile are not lost. A run whose song is
  // no longer open writes to that song's own record and leaves the open one
  // alone.
  const saveMatchedLyricsTake = async (take, runSongId) => {
    const record = runSongId ? await getSongRecord(runSongId) : null;
    // The song went away while the run was going: the take has nowhere to land.
    if (runSongId && !record) return;
    // The open song's parts are ahead of its record while a save is writing.
    const open = songIdRef.current === runSongId;
    const saved = (open ? songPartsRef.current?.vocals : null) || record?.parts?.vocals || {};
    const takes = Array.isArray(saved.takes) ? saved.takes : [];
    const baseSlots = saved.slots || initialPartSlots(record, "vocals") || {};
    const next = {
      ...saved,
      takes: [...takes, take],
      slots: Object.fromEntries(FINAL_SLOT_ORDER.map((difficulty) => [difficulty, baseSlots[difficulty] || take.id])),
    };
    if (open) {
      saveSongPart("vocals", next);
      flashJustGenerated(take.id);
      return;
    }
    // An unsaved project has no record to write; another song is open, so the
    // run's own song keeps the take in its saved record.
    if (!runSongId) return;
    await updateSongRecord(runSongId, { parts: { vocals: next } });
    onSaved?.();
  };

  // Word by word: the picked lyrics' timed lines aligned to the vocal
  // with the vocals model's aligner. onProgress gets { separating: true } or
  // { done, total } while it runs. When it ends, the hook builds the take
  // from lines, lang, beatMap and lyricsId, saves it into the song's vocals
  // part and calls onMade with it. The run outlives the tab that started it;
  // only cancel (or cancelLyricsAlign) stops it.
  const startLyricsAlign = ({ lines, lang = "", beatMap = {}, lyricsId = "", onMade, onProgress } = {}) => {
    const jobId = crypto.randomUUID();
    const runSongId = songId;
    const vocalsGenerator = partGenerators.vocals;
    let unsubscribe = () => {};
    let canceled = false;
    let boardUntil = 0;
    const blocked = modelsLoading
      ? t("Checking models…")
      : !canAlignLyrics()
        ? t("Word timing needs the desktop app.")
        : !vocalsGenerator || (vocalsGenerator.setup && !vocalsGenerator.setup.ready)
          ? t("Needs Vocals Small or Large. Get it in Settings.")
          : "";
    const promise = (async () => {
      if (blocked) throw new Error(blocked);
      // The board's lines: each syllable first where "Line by line" puts it.
      const boardLines = spreadLines(lines).map(({ start, end, at }, i) => ({
        start,
        syllables: lines[i].syllables,
        spread: at.slice(0, -1).map((share) => start + (end - start) * share),
      }));
      setLyricsAlignRun({ jobId, songId: runSongId, map: null, done: 0, total: 0, separating: false, lines: boardLines, found: [], clips: [] });
      const onRun = (change) => setLyricsAlignRun((run) => (run?.jobId === jobId ? { ...run, ...change(run) } : run));
      // Stretches done close together still land one after another, so the
      // board reads left to right.
      let sweepAt = -Infinity;
      unsubscribe = subscribeGenerationEvents((event) => {
        if (event?.jobId !== jobId) return;
        if (event.type === "stage" || event.type === "song_map") {
          onRun((run) => ({ map: mergeSongMap(run.map, event), separating: run.separating || (event.type === "stage" && event.stage === "demucs" && event.status === "running") }));
        }
        if (event.type === "align_progress" && Array.isArray(event.clip)) {
          // A stretch starts (lit while it's listened to), or is done: its
          // lines' syllables glide to where they were found.
          const now = performance.now();
          const at = Array.isArray(event.lines) ? Math.max(now, sweepAt + LYRICS_SWEEP_MS) : now;
          if (Array.isArray(event.lines)) {
            sweepAt = at;
            boardUntil = at + LYRICS_BOARD_HOLD_MS;
          }
          onRun((run) => {
            if (!Array.isArray(event.lines)) {
              return { clips: [...run.clips, { clip: event.clip, at, doneAt: 0 }], done: event.done, total: event.total };
            }
            const found = run.found.slice();
            for (const line of event.lines) {
              if (line.index >= 0 && line.index < run.lines.length) found[line.index] = { times: line.times, at };
            }
            const clips = run.clips.map((item, i) => (i === run.clips.length - 1 && !item.doneAt ? { ...item, doneAt: at } : item));
            return { clips, found, done: event.done, total: event.total };
          });
        }
        if (event.type === "stage" && event.status === "running") {
          if (event.stage === "demucs") onProgress?.({ separating: true });
          else if (event.stage === "transcription" && event.phase === "separating") onProgress?.({ separating: true });
          return;
        }
        if (event.type !== "align_progress") return;
        onProgress?.({ done: event.done, total: event.total });
      });
      const result = await alignLyrics({
        jobId,
        generatorId: vocalsGenerator?.id,
        audioSource: importedSong.audioSource,
        audioFile: importedSong.audioFile,
        // The lyrics' times are the song's own: no lead-in.
        sourceTransform: null,
        metadata: { title: details.title, artist: details.artist },
        alignLyrics: { lines },
      });
      if (canceled || result.status === "canceled") throw new DOMException("Matching canceled", "AbortError");
      return result.alignLyrics?.lines || [];
    })()
      .then(async (matched) => {
        // The board stays until the last stretch's words have landed; the run
        // itself is over.
        setLyricsAlignRun((run) => (run?.jobId === jobId ? { ...run, settled: true } : run));
        setTimeout(() => setLyricsAlignRun((run) => (run?.jobId === jobId ? null : run)), Math.max(0, boardUntil - performance.now()));
        const take = matchedLyricsTake({ lines, matched, lang, beatMap, lyricsId });
        if (!take) {
          setStatusMsg(t("The words didn't fit the singing. Try again."));
          return null;
        }
        onMade?.(take);
        await saveMatchedLyricsTake(take, runSongId);
        return take;
      })
      .catch((err) => {
        // Stopping is quiet; anything else says why. The run owns its errors,
        // so nothing is left for the caller to catch.
        if (err?.name !== "AbortError") setStatusMsg(engineFailureMessage(err, t("Timing the words failed. Try again.")));
        setLyricsAlignRun((run) => (run?.jobId === jobId ? null : run));
      })
      .finally(() => {
        unsubscribe();
        if (lyricsAlignJobRef.current?.jobId === jobId) lyricsAlignJobRef.current = null;
      });
    const job = {
      promise,
      cancel: () => {
        canceled = true;
        void cancelGeneration(jobId);
      },
    };
    lyricsAlignJobRef.current = { jobId, cancel: job.cancel };
    return job;
  };

  const startInpaint = ({ regions, knobs, tries, seed, onProgress }) => {
    const doc = editorState.doc;
    const source = editorSourceVersion;
    const toNotes = (regionsOut) => notesFromNoteLines(regionsOut.flatMap((region) => region.noteLines));
    const job = startPartInpaint({
      generatorId: inpaintGeneratorId,
      chartText: writeEditableChart(doc.chartText, doc),
      difficulty: doc.difficulty,
      source,
      regions,
      knobs,
      tries,
      seed,
      blockedReason: inpaintBlockedReason,
      onProgress: (progress) => {
        if (progress && "regions" in progress) {
          onProgress?.({ done: progress.done, total: progress.total, try: progress.try, tries: progress.tries, notes: toNotes(progress.regions || []) });
        } else {
          onProgress?.(progress);
        }
      },
    });
    const promise = job.promise.then(({ regions: resultRegions }) => ({
      areas: resultRegions.map((region) => ({
        startTick: region.startTick,
        endTick: region.endTick,
        tries: region.tries.map((item) => notesFromNoteLines(item.noteLines)),
        seams: region.tries.map((item) => item.seam),
        chosen: region.chosen,
      })),
    }));
    return { promise, cancel: job.cancel };
  };

  const editor = {
    doc: editorState.doc,
    selectedNoteIds: editorState.selectedNoteIds,
    selectedRangeIds: editorState.selectedRangeIds,
    regions: editorState.regions,
    revision: editorState.revision,
    canUndo: editorState.past.length > 0,
    canRedo: editorState.future.length > 0,
    dirty: editorDirty,
    savedAt: editorSavedAt,
    sourceVersion: editorSourceVersion,
    draftVersion: editorDraftVersion,
    previewTrack: editorPreviewTrack,
    hasSession: hasEditorSession,
    inpaintBlockedReason,
    inpaintModels,
    inpaintGeneratorId,
    setInpaintGeneratorId: (generatorId) => setInpaintPick({ sourceKey, generatorId }),
    inpaintKnobs: inpaintGenerator ? descriptorKnobsForGenerator(inpaintGenerator) : INPAINT_FALLBACK_KNOBS,
    startInpaint: canInpaint() ? startInpaint : null,
  };

  return {
    // song & media
    songId,
    importedSong,
    startLyricsAlign,
    lyricsAlignRun,
    cancelLyricsAlign,
    songSections,
    hasMedia,
    details,
    setField,
    background,
    albumUrl,
    sourceAudioFile,
    sourceAudioName,
    sourceAudioMeta,
    pickAudio,
    pickBackground,
    clearBackground,
    pickAlbumArt,
    clearAlbumArt,
    handleMediaFile,
    // status
    busy,
    busyAction,
    statusMsg,
    setStatusMsg,
    engineError,
    setupStatus,
    installingPacks,
    setupBlocking,
    setupMessage,
    unsupportedTarget,
    targetPlatform: setupStatus?.platform || "",
    targetArch: setupStatus?.arch || "",
    // engine & controls
    generators,
    modelsLoading,
    generatorId,
    selectedGenerator,
    selectableGenerators,
    selectGenerator,
    generatorForStemSet,
    selectedGeneratorSetup,
    selectedGeneratorLabel,
    modelDownload,
    modelDownloadFor,
    downloadModel,
    downloadSelectedModel,
    supportedDifficultyIds,
    selectedPreset,
    currentGeneration,
    resolvedSettings,
    generationControls,
    hasSourceChartSync,
    usesSourceChartSync,
    projectDefaultTimingDetector,
    setGenerationControls,
    updateGenerationControl,
    updateAdvancedNumberControl,
    applyGenerationPreset,
    resetCurrentGenerationPreset,
    advancedSettingsOpen,
    setAdvancedSettingsOpen,
    reuseVersionSettings,
    reusedFrom,
    reusedSettingsMatch,
    randomSeedValue,
    // run & actions
    genRun,
    liveGeneration,
    liveAnalysisAudioBuffer,
    liveStageFocused,
    // A run on another part keeps to that part's stage. With no guitar take
    // to show, a guitar run holds the stage; a drums, bass or vocals run
    // gives it up when one of that part's takes is picked.
    showingLiveStage: busyAction === "generating" && (genRun?.part || stemPart) === stemPart && (liveStageFocused || (stemPart === "guitar" && !track)),
    setLiveStageFocused,
    reportPreviewPlaying,
    handleGenerate,
    // A part's CPU-retry offer: it stays with its part while the queue runs,
    // and clicking it when the engine is busy queues the retry instead.
    canRetryUsingCpu: (part) => {
      const entry = cpuRetries.find((item) => item.part === part && item.songId === (songId || pendingSeedSongIdRef.current));
      return Boolean(entry) && canRetryUsingCpu(entry.run);
    },
    handleRetryUsingCpu: (part) => {
      const entry = cpuRetries.find((item) => item.part === part && item.songId === (songId || pendingSeedSongIdRef.current));
      // Each offer is taken once: a second click before the page catches up
      // would queue the same retry again.
      if (!entry || takenRetriesRef.current.has(entry)) return;
      takenRetriesRef.current.add(entry);
      setCpuRetries((current) => current.filter((item) => item !== entry));
      if (busyAction || generationInFlightRef.current) {
        setPartQueue((current) => current.some((item) => item.part === part)
          ? current
          : [...current, {
              id: crypto.randomUUID(),
              part,
              settings: entry.args.settingsSnapshot,
              hardwareMode: "cpu",
              sourceSnapshot: entry.args.sourceSnapshot,
              addedAt: Date.now(),
            }]);
        return;
      }
      void handleGenerate(entry.args);
    },
    // the parts queue
    runningPart,
    partsQueued: partQueue.length > 0,
    partQueuePlace,
    queuePartRun,
    removeFromPartQueue,
    partLocked,
    partSlotsRef,
    handleStopGenerate,
    liteOffer,
    liteSwitch,
    switchToLite,
    keepSeparating,
    handleSave,
    handleExportFinal,
    rbMissingSheet,
    closeRbMissingSheet: () => setRbMissingSheet(null),
    handleSaveFinalToLibrary,
    videoSheetOpen,
    openVideoSheet,
    closeVideoSheet,
    librarySavedAt,
    libraryFolderGate,
    deckTab,
    setDeckTab,
    // editor
    editor,
    startPartInpaint,
    applyEditorChange,
    saveEditorDraft,
    workTab: activeWorkTab,
    hasEditorSession,
    openWorkTab,
    editBlockedReason,
    undoEditorChange,
    redoEditorChange,
    demucsArtifacts,
    activeDemucsId,
    activeDemucsArtifact,
    currentSourceVariantKey: currentSourceTransform.key,
    currentSourceVariantLabel: compactSourceVariantLabel(currentSourceTransform),
    demucsAudition,
    demucsAuditionLoadingKey,
    demucsAuditionMode,
    setDemucsAuditionMode,
    demucsViewId,
    separationLeadIns,
    noteTablesGone,
    setDemucsViewId,
    loadDemucsStem,
    auditionDemucsStem,
    stopDemucsAudition,
    listenLive,
    stageStem: stageStemPick.songId === songId ? stageStemPick.stem : null,
    setStageStem: (stem) => setStageStemPick({ songId, stem: stem || null }),
    songBytes: sourceAudioBuffer,
    sourceAudioUrl,
    // Where the song's audio file lives on disk (desktop), for windowed
    // decoding of a streaming (long) song, and its length in seconds.
    audioSource: importedSong?.audioSource || null,
    audioDurationSeconds: importedSong?.audioDurationSeconds || 0,
    liveAnalysisAudioUrl,
    prepareDemucsSeparation,
    selectDemucsSeparation,
    // versions
    baseTrack,
    track,
    noteCount,
    decoratedVersions,
    candidateVersions,
    justGeneratedId,
    selectedSingleVersion,
    selectedCompareVersions,
    removeCandidate,
    updateTakeMeta,
    // preview & compare orchestration
    previewMode,
    previewVersion,
    compareSelection,
    toggleCompareSelection,
    setPartTakes,
    stemPart,
    setStemPart: selectStemPart,
    partGenerator,
    songParts,
    saveSongPart,
    partGenerators,
    partGeneratorChoicesFor,
    selectPartGenerator,
    partInpaints: (part) => partCanInpaint(generators, part),
    toggleCompareMode,
    exitCompare,
    // final slots
    cleanedFinalSlots,
    finalSlotVersions,
    finalFilledCount,
    finalHasParts,
    finalReadyLabel,
    finalTimingIssue,
    updateFinalSlot,
    // difficulty summary
    diff,
    difficultyName,
    difficultyTone,
  };
}
