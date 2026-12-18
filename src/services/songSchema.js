/** @typedef {'imported-chart' | 'generated'} SongSource */
/** @typedef {'charted' | 'draft' | 'generating'} SongStatus */

import { withStoredParts } from "../../shared/takeMerge.js";

export const SCHEMA_VERSION = 2;
export const DEFAULT_DEMUCS_ID = "demucs_default";

export function newSongId() {
  return "song_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

export function newVersionId(prefix = "ver") {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

// The source audio a take was charted from (its lead-in). 0.1/0.2 takes kept
// it in provenance.sourceTransform or the run's settings as well as in meta,
// so normalizeVersion and makeEditedVersion copy it into meta once.
export function sourceVariantMeta(version = null) {
  const meta = version?.meta || {};
  const transforms = [version?.provenance?.sourceTransform, version?.settings?.generation?.sourceTransform].filter(Boolean);
  const sourceVariantKey = meta.sourceVariantKey || transforms.find((transform) => transform.key)?.key || "lead-in:0";
  const keyMs = Number(sourceVariantKey.match(/^lead-in:(\d+)$/)?.[1]) || 0;
  const leadInSilenceMs = [meta.leadInSilenceMs, ...transforms.map((transform) => transform.leadInSilenceMs)]
    .map(Number)
    .find((ms) => Number.isFinite(ms) && ms > 0) || keyMs;
  return {
    sourceVariantKey,
    sourceVariantLabel: meta.sourceVariantLabel || transforms.find((transform) => transform.label)?.label || "No lead-in",
    leadInSilenceMs,
  };
}

function normalizeVersion(raw, fallback = {}) {
  const settings = raw?.settings || fallback.settings || {};
  const rawMeta = { ...(fallback.meta || {}), ...(raw?.meta || {}) };
  const chartText = raw?.chart?.text ?? raw?.chartText ?? fallback.chartText ?? "";
  const normalizedSettings = {
    difficulty: settings.difficulty || fallback.settings?.difficulty || "expert",
    model: settings.model || fallback.settings?.model || "",
  };
  // A stored take keeps only its own run settings; borrowing the project's
  // latest run would label imported takes with someone else's style.
  const generation = raw ? raw.settings?.generation : fallback.settings?.generation;
  if (generation) normalizedSettings.generation = generation;
  const provenance = raw?.provenance || fallback.provenance;
  const version = {
    id: raw?.id || fallback.id || newVersionId("ver"),
    name: raw?.name || fallback.name || "Chart Version",
    source: raw?.source || fallback.source || "generated",
    status: raw?.status || fallback.status || "charted",
    parentId: raw?.parentId ?? fallback.parentId ?? null,
    createdAt: raw?.createdAt ?? fallback.createdAt ?? Date.now(),
    updatedAt: raw?.updatedAt ?? fallback.updatedAt ?? raw?.createdAt ?? Date.now(),
    settings: normalizedSettings,
    meta: {
      ...rawMeta,
      ...sourceVariantMeta({ meta: rawMeta, provenance, settings: normalizedSettings }),
      noteCount: rawMeta.noteCount ?? 0,
      durationSec: rawMeta.durationSec ?? 0,
    },
    chart: { text: chartText },
  };
  // Library listings say whether a take has a chart instead of carrying it,
  // plus its beat grid's key.
  if (!chartText && raw?.chart?.hasText) {
    version.chart.hasText = true;
    if (raw.chart.timingKey) version.chart.timingKey = raw.chart.timingKey;
    // An imported chart's, in place of its text (shared/finalSlots.js).
    if (Array.isArray(raw.chart.guitarDifficulties)) version.chart.guitarDifficulties = raw.chart.guitarDifficulties;
  }
  if (provenance) version.provenance = provenance;
  if (raw?.metrics || fallback.metrics) {
    version.metrics = raw?.metrics || fallback.metrics;
  }
  // An edited draft's Inpaint tries, so reopening it later keeps them.
  if (raw?.editHistory) version.editHistory = raw.editHistory;
  return version;
}

function normalizeSourceArtifacts(raw = {}) {
  const demucs = raw?.demucs || {};
  const items = Array.isArray(demucs.items)
    ? demucs.items
        .filter((item) => item && typeof item === "object")
        .map((item) => ({
          id: item.id || DEFAULT_DEMUCS_ID,
          engineId: item.engineId || item.id || DEFAULT_DEMUCS_ID,
          name: item.name || (item.id === DEFAULT_DEMUCS_ID ? "Default separation" : "Demucs separation"),
          status: item.status || "ready",
          createdAt: item.createdAt ?? Date.now(),
          updatedAt: item.updatedAt ?? item.createdAt ?? Date.now(),
          profile: item.profile || "Standard Demucs",
          audioSha256: item.audioSha256 || null,
          stems: item.stems || {},
          // Per-model stem sets ({ htdemucs, htdemucs_6s }); `stems` stays v1's.
          stemSets: item.stemSets || {},
          cache: item.cache || {},
          sourceTransform: item.sourceTransform || null,
          sourceVariantKey: item.sourceVariantKey || item.sourceTransform?.key || "lead-in:0",
          provenance: item.provenance || null,
          metrics: item.metrics || null,
        }))
    : [];
  const activeId = demucs.activeId || raw?.activeDemucsId || DEFAULT_DEMUCS_ID;
  return {
    ...raw,
    demucs: {
      activeId,
      activeBySourceVariant: demucs.activeBySourceVariant || {},
      items,
    },
  };
}

// Where an imported song came from, and the song.ini details its export
// writes back (songImport.js importedIniDetails).
function importedSongDetails(meta) {
  const out = {};
  if (meta.importedFrom === "rock-band") out.importedFrom = "rock-band";
  if (Number.isFinite(Number(meta.previewStartMs)) && Number(meta.previewStartMs) > 0) out.previewStartMs = Math.round(Number(meta.previewStartMs));
  if (Number.isInteger(Number(meta.albumTrack)) && Number(meta.albumTrack) > 0) out.albumTrack = Number(meta.albumTrack);
  if (meta.fiveLaneDrums === true) out.fiveLaneDrums = true;
  if (meta.twoXBassPedal === true) out.twoXBassPedal = true;
  if (meta.partTiers && typeof meta.partTiers === "object" && !Array.isArray(meta.partTiers)) {
    const tiers = Object.fromEntries(Object.entries(meta.partTiers)
      .filter(([key, tier]) => /^diff_[a-z_]+$/.test(key) && Number.isInteger(tier) && tier >= 0 && tier <= 6));
    if (Object.keys(tiers).length) out.partTiers = tiers;
  }
  return out;
}

// The name of the take a song's own chart becomes; saved in English
// (generate/takeNames.js translates it).
export function importedTakeName(meta) {
  if (meta?.importedFrom === "rock-band") return meta?.twoXBassPedal ? "Imported Rock Band (2x Kick)" : "Imported Rock Band";
  return "Imported Clone Hero";
}

function importedVersionFromRecord(record) {
  const settings = record.settings || {};
  const meta = record.meta || {};
  return normalizeVersion(null, {
    id: "imported",
    name: importedTakeName(meta),
    source: "imported-chart",
    status: record.status || "charted",
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    settings: {
      difficulty: settings.difficulty || meta.difficulty || "expert",
      model: "",
    },
    meta: {
      noteCount: meta.noteCount ?? 0,
      durationSec: meta.durationSec ?? 0,
      chartProvenance: meta.chartProvenance || null,
      ...(meta.twoXBassPedal === true ? { twoXBassPedal: true } : {}),
    },
    chartText: record.chart?.text || record.chartText || "",
  });
}

export function normalizeVersions(record) {
  const rawVersions = Array.isArray(record?.versions) ? record.versions : [];
  const versions = rawVersions
    .map((v) => normalizeVersion(v, { settings: record.settings, meta: record.meta }))
    .filter((v) => v.chart.text || v.chart.hasText);
  const imported = importedVersionFromRecord(record);
  if (imported.chart.text && !versions.some((v) => v.id === imported.id)) {
    if (record?.source === "generated") {
      if (!versions.length) {
        versions.unshift({
          ...imported,
          id: "generated",
          name: record.settings?.model || "Generated Chart",
          source: "generated",
          // A project's only chart was its run's, so the run's settings are its.
          settings: {
            ...imported.settings,
            ...(record.settings?.generation ? { generation: record.settings.generation } : {}),
          },
        });
      }
    } else {
      versions.unshift(imported);
    }
  }
  return versions.length ? versions : imported.chart.text ? [imported] : [];
}

/** @param {object} result - importSongFolder() return value */
export function createSongFromImport(result) {
  const now = Date.now();
  const m = result.meta || {};
  const record = {
    schemaVersion: SCHEMA_VERSION,
    id: newSongId(),
    createdAt: now,
    updatedAt: now,
    source: "imported-chart",
    status: "charted",
    meta: {
      title: m.title || "Unknown",
      artist: m.artist || "Unknown",
      album: m.album || "",
      year: m.year || "",
      genre: m.genre || "",
      chartProvenance: m.chartProvenance || null,
      charter: m.charter || "",
      noteCount: m.noteCount ?? 0,
      durationSec: m.durationSec ?? 0,
      availableDifficulties: m.availableDifficulties || [],
      favorite: Boolean(m.favorite ?? m.fav),
      ...importedSongDetails(m),
    },
    settings: {
      difficulty: m.difficulty || "expert",
      style: "default",
      intensity: 0.5,
    },
    chart: { text: result.chartText || "" },
    arrangements: [],
    sourceArtifacts: normalizeSourceArtifacts(),
    assets: {
      audio: "audio.bin",
      albumArt: result.albumBlob ? "album.bin" : null,
      background: result.backgroundBlob
        ? {
            type: result.background?.type || "image",
            file: "background.bin",
          }
        : null,
      ...(result.stems && typeof result.stems === "object" ? { stems: result.stems } : {}),
    },
    _blobs: {
      audio: result.audioBlob,
      albumArt: result.albumBlob || null,
      background: result.backgroundBlob
        ? { type: result.background?.type || "image", blob: result.backgroundBlob }
        : null,
      ...(result.stemBlobs ? { stems: result.stemBlobs } : {}),
    },
  };
  // Vocals from the folder's notes.mid.
  if (result.vocals) record.parts = { vocals: { imported: result.vocals } };
  // The notes.mid's tracks the app doesn't open, for the export.
  if (result.otherTracks) record.otherTracks = result.otherTracks;
  if (result.restore) return restoredRecord(record, result.restore);
  return { ...record, versions: normalizeVersions(record) };
}

// An Autochart export reopened (shared/projectFile.js restoreProject): its
// project's takes and picks on the folder's audio and art. A notes.chart
// changed since the export comes back as a new take, and opens.
function restoredRecord(record, { project, activeVersionId, editedChart, dropped }) {
  const versions = (Array.isArray(project.versions) ? project.versions : []).map((v) => normalizeVersion(v));
  let activeId = activeVersionId;
  if (editedChart || !activeId) {
    const edited = normalizeVersion(null, {
      id: newVersionId("edit"),
      name: editedChart ? "Edited outside Autochart" : "Imported Clone Hero",
      source: "imported-chart",
      parentId: activeVersionId || null,
      settings: { difficulty: record.settings.difficulty, model: "" },
      meta: {
        noteCount: record.meta.noteCount,
        durationSec: record.meta.durationSec,
        chartProvenance: record.meta.chartProvenance,
      },
      chartText: record.chart.text,
    });
    versions.push(edited);
    activeId = edited.id;
  }
  const restored = {
    ...record,
    source: project.source || record.source,
    status: project.status || record.status,
    createdAt: project.createdAt || record.createdAt,
    meta: { ...record.meta, ...(project.meta || {}), favorite: false },
    settings: { ...record.settings, ...(project.settings || {}), activeVersionId: activeId },
    // Left-out takes stay out: the chart a project was imported with comes
    // back only when it plays on this audio.
    chart: dropped ? { text: "" } : project.chart?.text ? project.chart : record.chart,
    arrangements: Array.isArray(project.arrangements) ? project.arrangements : [],
    provenance: project.provenance || null,
    // Drums, bass and vocals takes; the folder's own vocals stay when the
    // project kept none.
    parts: { ...(record.parts || {}), ...(project.parts && typeof project.parts === "object" ? project.parts : {}) },
    ...(project.sections ? { sections: project.sections } : {}),
    ...(project.otherTracks ? { otherTracks: project.otherTracks } : {}),
    versions,
  };
  return { ...restored, versions: normalizeVersions(restored) };
}

/** Normalize legacy IndexedDB rows and in-memory records. */
export function migrateRecord(raw) {
  if (!raw || typeof raw !== "object") return raw;

  const meta = raw.meta || {};
  const migrated = {
    schemaVersion: SCHEMA_VERSION,
    id: raw.id,
    createdAt: raw.createdAt ?? Date.now(),
    updatedAt: raw.updatedAt ?? raw.createdAt ?? Date.now(),
    source: raw.source || "imported-chart",
    status: raw.status || (raw.chartText || raw.chart?.text ? "charted" : "draft"),
    meta: {
      title: meta.title || "Untitled",
      artist: meta.artist || "Unknown",
      album: meta.album || "",
      year: meta.year || "",
      genre: meta.genre || "",
      chartProvenance: meta.chartProvenance || null,
      charter: meta.charter || "Imported",
      noteCount: meta.noteCount ?? 0,
      durationSec: meta.durationSec ?? 0,
      availableDifficulties: meta.availableDifficulties || [],
      favorite: Boolean(meta.favorite ?? meta.fav ?? raw.favorite ?? raw.fav),
      ...importedSongDetails(meta),
    },
    settings: raw.settings || {
      difficulty: meta.difficulty || "expert",
      style: "default",
      intensity: 0.5,
    },
    chart: raw.chart || { text: raw.chartText || "" },
    versions: raw.versions || [],
    arrangements: Array.isArray(raw.arrangements) ? raw.arrangements : [],
    sourceArtifacts: normalizeSourceArtifacts(raw.sourceArtifacts),
    assets: raw.assets || {
      audio: raw.audio ? "audio.bin" : null,
      albumArt: raw.albumArt ? "album.bin" : null,
      background: raw.background
        ? { type: raw.background.type || "image", file: "background.bin" }
        : null,
    },
    provenance: raw.provenance || null,
    // The song's other parts (drums, bass, vocals): { [part]: { takes, slots } }.
    parts: raw.parts && typeof raw.parts === "object" ? raw.parts : {},
    // The song's own sections, from a sections-only run (electron/generatedTake.cjs).
    ...(raw.sections ? { sections: raw.sections } : {}),
    // The tracks of the song's notes.mid the app doesn't open, kept as they
    // came for the export (shared/vocalsExport.js keptMidiTracks).
    ...(raw.otherTracks ? { otherTracks: raw.otherTracks } : {}),
    // A Library listing's stand-ins for the parts and stems (shared/librarySummary.js).
    ...(raw.partSummary ? { partSummary: raw.partSummary } : {}),
    ...(Array.isArray(raw.separatedStemSets) ? { separatedStemSets: raw.separatedStemSets } : {}),
    ...(raw.coverUrl ? { coverUrl: raw.coverUrl } : {}),
  };

  if (raw.audio || raw.albumArt || raw.background) {
    migrated._blobs = {
      audio: raw.audio ?? null,
      albumArt: raw.albumArt ?? null,
      background: raw.background ?? null,
    };
  }

  const storedBlobs = raw._blobs || raw._idbBlobs;
  if (storedBlobs) {
    migrated._blobs = {
      ...(migrated._blobs || {}),
      ...storedBlobs,
    };
  }

  migrated.versions = normalizeVersions({ ...migrated, versions: raw.versions || [] });

  return migrated;
}

/** Strip runtime blobs before persisting manifest-only payloads. */
export function stripBlobs(record) {
  const { _blobs, _legacyBlobs, audio, albumArt, background, chartText, ...rest } = record;
  return rest;
}

export function mergeSongRecord(existing, patch) {
  const base = migrateRecord(existing);
  const next = migrateRecord({
    ...base,
    ...patch,
    updatedAt: Date.now(),
  });
  if (patch.meta) next.meta = { ...base.meta, ...patch.meta };
  if (patch.settings) next.settings = { ...base.settings, ...patch.settings };
  if (patch.chart) next.chart = { ...base.chart, ...patch.chart };
  if (patch.versions) next.versions = patch.versions.map((v) => normalizeVersion(v));
  if (patch.arrangements) next.arrangements = patch.arrangements;
  if (patch.sourceArtifacts) next.sourceArtifacts = normalizeSourceArtifacts(patch.sourceArtifacts);
  if (patch.assets) next.assets = { ...base.assets, ...patch.assets };
  // A part sent with its takes keeps the ones the stored part has that it
  // doesn't list (shared/takeMerge.js); removals name theirs.
  if (patch.parts) next.parts = withStoredParts(patch.parts, base.parts);
  if (patch._blobs || base._blobs) {
    next._blobs = { ...(base._blobs || {}), ...(patch._blobs || {}) };
  }
  // Replacing the song audio without sending stems clears old stems.
  if (patch._blobs?.audio && !Object.hasOwn(patch.assets || {}, "stems")) {
    next.assets = { ...(next.assets || {}), stems: null };
    if (next._blobs) delete next._blobs.stems;
  }
  return next;
}
