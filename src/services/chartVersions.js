import { combinedProvenance, provenanceFields, updateChartMetadata } from "../../shared/chartProvenance.js";
import { parseChart } from "../lib/chart/parseChart.js";
import { generationVersionName } from "../data/generationSettings.js";
import { newVersionId } from "./songSchema.js";
import { t } from "../i18n/index.js";
import { buildGeneratedVersion } from "../../shared/generatedVersion.js";
import { chartTimingKey } from "../../shared/timingSignature.js";
import { TRACK_BY_DIFFICULTY, findSection, partBaseTake, phraseSourceDifficulty, sectionNameForDifficulty, withImportedChart, withPhrasesOf, withSongSections } from "../../shared/partTracks.js";
import { isImportedGuitarTake } from "../../shared/finalSlots.js";
import { versionLeadInMs } from "../../shared/projectFile.js";
import { sortTrackLines } from "../../shared/chartWriter.js";

function removeSection(text, sectionName) {
  const lines = text.split(/\r?\n/);
  const section = findSection(lines, sectionName);
  if (!section) return text;
  return [...lines.slice(0, section.header), ...lines.slice(section.close + 1)].join("\n");
}


// Library listings carry the key instead of the chart.
export function versionTimingSignature(version = null) {
  return version?.chart?.text ? chartTimingKey(version.chart.text) : version?.chart?.timingKey || "";
}

function versionSourceVariantKey(version = null) {
  return version?.meta?.sourceVariantKey || "lead-in:0";
}


function playableNoteCount(chartText, difficulty = "expert") {
  try {
    const chart = parseChart(chartText);
    let chosen = difficulty;
    if (!chart.tracks[chosen]) {
      const order = ["expert", "hard", "medium", "easy"];
      chosen = order.find((d) => chart.tracks[d]) || Object.keys(chart.tracks)[0] || difficulty;
    }
    return chart.tracks[chosen]?.notes?.length || 0;
  } catch {
    return 0;
  }
}

export function createGeneratedVersionFromResult(result, baseVersion, settings, index = 1) {
  const difficulty = settings.difficulty || baseVersion?.settings?.difficulty || "expert";
  const generatorLabel = result.generatorLabel || result.provenance?.generatorLabel || settings.model || "Generated";
  const effectiveGeneration = result.generation || result.provenance?.generation || settings.generation || null;
  return buildGeneratedVersion(result, baseVersion, settings, index, {
    id: newVersionId("gen"),
    name: generationVersionName(generatorLabel, effectiveGeneration, index),
    noteCount: playableNoteCount(result?.chartText, difficulty) || Number(result.report?.event_count || result.metrics?.eventCount || 0),
  });
}


function sectionBodyLines(chartText, sectionName) {
  const lines = chartText.split(/\r?\n/);
  const section = findSection(lines, sectionName);
  return section ? lines.slice(section.bodyStart, section.bodyEnd) : null;
}

function firstPlayableSectionBody(chartText, preferredDifficulty = "expert") {
  const preferred = sectionNameForDifficulty(preferredDifficulty);
  const sectionNames = [
    preferred,
    TRACK_BY_DIFFICULTY.expert,
    TRACK_BY_DIFFICULTY.hard,
    TRACK_BY_DIFFICULTY.medium,
    TRACK_BY_DIFFICULTY.easy,
  ].filter((name, index, names) => name && names.indexOf(name) === index);
  for (const sectionName of sectionNames) {
    const body = sectionBodyLines(chartText, sectionName);
    if (body) return body;
  }
  return null;
}

function replaceOrAppendSection(chartText, sectionName, body) {
  const lines = chartText.split(/\r?\n/);
  const section = findSection(lines, sectionName);
  if (section) {
    const before = lines.slice(0, section.bodyStart);
    const after = lines.slice(section.bodyEnd);
    return [...before, ...body, ...after].join("\n");
  }
  const trimmed = chartText.replace(/\s*$/, "");
  return `${trimmed}\n[${sectionName}]\n{\n${body.join("\n")}\n}\n`;
}

/**
 * Compile chosen candidate versions into one Clone Hero chart with multiple
 * difficulty sections. Candidate generators may emit only ExpertSingle; the UI
 * slot assignment is the source of truth for the target section.
 */
export function createFinalChartVersion({
  id = "final_chart",
  name = "Final Chart",
  baseVersion = null,
  slotVersions = {},
  versions = Object.values(slotVersions),
  previousVersion = null,
  // A song whose guitar holds nothing can still have a final chart: its
  // drums, bass or vocals fill it instead.
  partSlotsFilled = false,
  // The song (its parts and its own sections, record.sections).
  song = null,
} = {}) {
  const assigned = Object.entries(slotVersions).filter(([, version]) => version?.chart?.text);
  if (!assigned.length && !partSlotsFilled) throw new Error(t("Assign at least one difficulty before building the final chart."));

  // The base, and the sections with it, is the hardest slot's take (Expert
  // first): the take that gives the final chart its star power and solos too.
  // When it names no sections, the imported chart's come, then the song's own.
  // The timing guard below keeps its [SyncTrack] identical to every assigned
  // take's. With no guitar difficulty assigned, the song's imported chart is
  // the base its other parts export on, else a slotted part take.
  const hardestAssigned = ["expert", "hard", "medium", "easy"]
    .map((difficulty) => assigned.find(([slot]) => slot === difficulty))
    .find(Boolean);
  const baseAssigned = hardestAssigned
    || [null, versions.find((version) => version?.source === "imported-chart" && version.chart?.text)
      || partBaseTake(song)
      || versions.find((version) => version?.chart?.text)];
  const firstVersion = baseAssigned[1] || baseVersion;
  if (!firstVersion?.chart?.text) throw new Error(t("Assign at least one difficulty before building the final chart."));
  const firstSourceVariantKey = versionSourceVariantKey(firstVersion);
  const sourceMismatch = assigned.find(([, version]) => versionSourceVariantKey(version) !== firstSourceVariantKey);
  if (sourceMismatch) {
    throw new Error(t("Final chart needs one shared source audio. Assign takes generated with the same lead-in silence before exporting."));
  }
  const firstTimingSignature = chartTimingKey(firstVersion.chart.text);
  const mismatch = assigned.find(([, version]) => chartTimingKey(version.chart.text) !== firstTimingSignature);
  if (mismatch) {
    throw new Error(t("Final chart needs one shared beatmap. Assign takes with the same timing grid before exporting."));
  }

  let chartText = Object.values(TRACK_BY_DIFFICULTY).reduce((text, sectionName) => removeSection(text, sectionName), firstVersion.chart.text);
  // A base that isn't the song's imported chart still ships what that chart
  // holds and no take replaces (its other tracks, events and details; its
  // sections only when the base names none).
  const importedChart = versions.find((version) => version?.source === "imported-chart" && version.chart?.text);
  if (importedChart && firstVersion.source !== "imported-chart") {
    chartText = withImportedChart(chartText, importedChart.chart.text, versionLeadInMs(firstVersion), versionLeadInMs(importedChart));
  }
  // Still no sections: the song's own go in.
  chartText = withSongSections(chartText, song?.sections, versionLeadInMs(firstVersion));
  const assignedDifficulties = [];
  const slotVersionIds = {};

  const bodies = [];
  for (const [difficulty, version] of assigned) {
    // An imported guitar take, or an edit (which keeps its source's whole
    // chart), is the difficulty it holds; any other take its section for the
    // slot first, never its hardest.
    const own = isImportedGuitarTake(version) || version.meta?.edited;
    const body = firstPlayableSectionBody(version.chart.text, own ? version.settings?.difficulty || difficulty : difficulty);
    if (!body) continue;
    bodies.push({ difficulty, body });
    assignedDifficulties.push(difficulty);
    slotVersionIds[difficulty] = version.id;
  }
  // One take's star power and solos serve every difficulty (all takes share
  // one beat map here, so they go on as they are).
  const phrasesFrom = bodies.find((item) => item.difficulty === phraseSourceDifficulty(slotVersionIds));
  for (const { difficulty, body } of bodies) {
    const written = phrasesFrom && phrasesFrom.difficulty !== difficulty ? withPhrasesOf(body, phrasesFrom.body, "guitar") : body;
    chartText = replaceOrAppendSection(chartText, sectionNameForDifficulty(difficulty), written);
  }

  // Tracks some charts list out of tick order play in the games in order.
  chartText = sortTrackLines(chartText);

  if (assigned.length && !assignedDifficulties.length) {
    throw new Error(t("The assigned takes have no playable chart sections."));
  }

  const difficulty = ["expert", "hard", "medium", "easy"].find((d) => assignedDifficulties.includes(d)) || "expert";
  const noteCount = assignedDifficulties.reduce(
    (sum, diff) => sum + playableNoteCount(chartText, diff),
    0
  );

  const origin = combinedProvenance(slotVersions, versions);
  chartText = updateChartMetadata(chartText, provenanceFields(origin));

  return {
    id,
    name,
    source: "generated",
    status: "charted",
    parentId: baseVersion?.id || firstVersion.id || "imported",
    createdAt: previousVersion?.createdAt || Date.now(),
    updatedAt: Date.now(),
    settings: {
      difficulty,
      style: "final",
      intensity: 0.5,
      model: "Final Chart",
      arrangement: {
        kind: "difficulty-slots",
        slots: slotVersionIds,
      },
    },
    meta: {
      noteCount,
      durationSec: firstVersion.meta?.durationSec || baseVersion?.meta?.durationSec || 0,
      availableDifficulties: assignedDifficulties,
      slotVersionIds,
      chartProvenance: origin,
      sourceVariantKey: versionSourceVariantKey(firstVersion),
      sourceVariantLabel: firstVersion.meta?.sourceVariantLabel || "No lead-in",
      leadInSilenceMs: firstVersion.meta?.leadInSilenceMs || 0,
      analysisAudioSha256: firstVersion.meta?.analysisAudioSha256 || firstVersion.meta?.audioSha256 || null,
      analysisAudioPath: firstVersion.meta?.analysisAudioPath || null,
      timingDetector: firstVersion.meta?.timingDetector || firstVersion.settings?.generation?.resolved?.detector || null,
      timingRaw: Boolean(firstVersion.meta?.timingRaw || firstVersion.settings?.generation?.resolved?.timingRaw),
      timingSmoothing: Boolean(
        firstVersion.meta?.timingSmoothing ?? firstVersion.settings?.generation?.resolved?.timingSmoothing?.enabled
      ),
    },
    chart: { text: chartText },
  };
}
