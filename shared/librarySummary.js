// The Library's listing of a project: what its cards, detail panel and queue
// read, without the takes' charts, the parts' takes or the stems' details,
// which are nearly all of a manifest's size. Built in the Electron main
// process; projects are read in full when opened, exported or saved.

import { difficultySectionsWithNotes } from "./finalSlots.js";
import { exportsWithoutGuitar, partFinalSlots, partTakeCount } from "./partTracks.js";

const pickKeys = (from, keys) => Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]]));

// The stem sets a project already has for its unpadded audio. A listing
// carries them as `separatedStemSets`.
export function separatedStemSets(record) {
  if (Array.isArray(record?.separatedStemSets)) return [...record.separatedStemSets];
  const stemSets = new Set();
  for (const artifact of record?.sourceArtifacts?.demucs?.items || []) {
    if ((artifact?.sourceVariantKey || artifact?.sourceTransform?.key || "lead-in:0") !== "lead-in:0") continue;
    for (const id of Object.keys(artifact.stemSets || {})) stemSets.add(id);
    if (artifact.cache?.workspace || Object.values(artifact.stems || {}).some((stem) => stem?.path)) stemSets.add("htdemucs");
  }
  return [...stemSets];
}

// What the Library reads of a take's run settings: its model, lead-in and
// beat grid (src/pages/generate/takeNames.js, src/services/finalChart.js).
function generationSummary(generation) {
  if (!generation || typeof generation !== "object") return generation;
  const { generatorId, sourceTransform, controls, resolved } = generation;
  const pick = (from, keys) => (from && typeof from === "object" ? pickKeys(from, keys) : from);
  return {
    generatorId,
    ...(sourceTransform ? { sourceTransform } : {}),
    ...(controls ? { controls: pick(controls, ["timingDetector", "timingSmoothing"]) } : {}),
    ...(resolved ? { resolved: pick(resolved, ["timingDetector", "timingDetectorId", "detector", "timingRaw", "timingSmoothing"]) } : {}),
  };
}

// What the Library reads of a take's meta: its card, its name, its lead-in
// and the final chart's slots. The song's own meta fills in the rest
// (src/services/songSchema.js normalizeVersion).
const LISTED_META = ["noteCount", "durationSec", "customName", "generatorId", "sourceVariantKey", "sourceVariantLabel",
  "leadInSilenceMs", "slotVersionIds", "edited", "editedFromId"];

// A take's lead-in is in its meta; older takes have it only in provenance.
function listedProvenance(meta, provenance) {
  const transform = provenance?.sourceTransform;
  if (!transform) return null;
  const inMeta = meta?.sourceVariantKey && meta.sourceVariantLabel &&
    (Number(meta.leadInSilenceMs) > 0 || !(Number(transform.leadInSilenceMs) > 0));
  return inMeta ? null : { sourceTransform: pickKeys(transform, ["key", "label", "leadInSilenceMs"]) };
}

// The lead-in a take's meta would get anyway when nothing else names one
// (src/services/songSchema.js sourceVariantMeta).
function dropDefaultLeadIn(meta) {
  if (meta.sourceVariantKey === "lead-in:0") delete meta.sourceVariantKey;
  if (meta.sourceVariantLabel === "No lead-in") delete meta.sourceVariantLabel;
  if (!(Number(meta.leadInSilenceMs) > 0)) delete meta.leadInSilenceMs;
}

function versionSummary({ chart, provenance, editHistory, metrics, ...version }, chartTimingKey) {
  const { text, ...chartRest } = chart || {};
  const meta = version.meta && typeof version.meta === "object" ? pickKeys(version.meta, LISTED_META) : version.meta;
  const listed = listedProvenance(version.meta, provenance);
  const settings = version.settings && typeof version.settings === "object"
    ? pickKeys(version.settings, ["difficulty", "model", "generation"])
    : version.settings;
  if (settings?.generation) {
    settings.generation = generationSummary(settings.generation);
    if (settings.generation?.generatorId && settings.generation.generatorId === meta?.generatorId) delete settings.generation.generatorId;
  }
  if (meta && typeof meta === "object" && !listed && !settings?.generation?.sourceTransform) dropDefaultLeadIn(meta);
  const summary = {
    ...version,
    ...(meta ? { meta } : {}),
    ...(settings ? { settings } : {}),
    // The timing key lets the Library tell when takes can't share a final chart.
    chart: { ...chartRest, hasText: Boolean(text), timingKey: chartTimingKey(text || "") },
    ...(listed ? { provenance: listed } : {}),
  };
  // An imported chart's guitar difficulties are its takes (shared/finalSlots.js).
  if (version.source === "imported-chart") summary.chart.guitarDifficulties = difficultySectionsWithNotes(text || "");
  return summary;
}

/**
 * A project's Library listing.
 *
 * @param {object} record the project as saved
 * @param {(text: string) => string} chartTimingKey
 * @returns {object}
 */
export function librarySummary(record, chartTimingKey) {
  const { parts, otherTracks, sections, provenance, sourceArtifacts, versions, ...rest } = record;
  // A card shows the song's difficulty and style; the rest of its settings
  // (its latest run, its separation) only a project page reads.
  const settings = rest.settings && typeof rest.settings === "object"
    ? pickKeys(rest.settings, ["difficulty", "style", "activeVersionId"])
    : rest.settings;
  return {
    ...rest,
    ...(settings ? { settings } : {}),
    versions: Array.isArray(versions) ? versions.map((version) => versionSummary(version, chartTimingKey)) : versions,
    // What the parts' code (shared/partTracks.js) would read from `parts`.
    partSummary: {
      // Each part's filled difficulties.
      finalSlots: Object.fromEntries(Object.entries(partFinalSlots(record))
        .map(([part, slots]) => [part, Object.keys(slots).filter((difficulty) => slots[difficulty])])),
      takeCount: partTakeCount(record),
      exportsWithoutGuitar: exportsWithoutGuitar(record),
    },
    separatedStemSets: separatedStemSets(record),
  };
}
