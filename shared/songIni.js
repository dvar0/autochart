// song.ini for a Clone Hero / YARG export. Shared by the desktop export
// (CommonJS dynamic import) and the browser export, so both write the same
// bytes for the same chart.

import { chartDifficulties } from "./chartProvenance.js";

// Lite charts say so in the loading phrase, so they aren't taken for
// Fretformer 2's.
const LITE_GENERATOR_ID = "autochart.fretformer.v2-lite-onnx";

function generatedWith(meta) {
  const generators = String(meta.autochart_generator || "").split(",");
  return generators.includes(LITE_GENERATOR_ID) ? "Generated with Autochart (Fretformer 2 Lite)." : "Generated with Autochart.";
}

// The loading phrase of a chart with AI-generated parts. Guitar alone keeps
// the phrase exports have always had (isAutochartExportIni knows it).
function aiLoadingPhrase(meta) {
  const guitar = meta.autochart_generated_difficulties || "";
  const others = [["drums", meta.autochart_generated_drums], ["bass", meta.autochart_generated_bass], ["vocals", meta.autochart_generated_vocals]]
    .filter(([, list]) => list);
  if (!others.length) return `Contains AI-generated guitar difficulties: ${guitar}. ${generatedWith(meta)}`;
  // One vocals part serves every difficulty, so it goes without a list.
  const parts = [["guitar", guitar], ...others].filter(([, list]) => list)
    .map(([name, list]) => (name === "vocals" ? name : `${name} (${String(list).split(",").join(", ")})`));
  return `Contains AI-generated ${parts.join(", ")}. ${generatedWith(meta)}`;
}

// Difficulty tiers (song.ini key -> part) the games show per part.
const TIER_PART = {
  diff_guitar: "guitar",
  diff_drums: "drums",
  diff_drums_real: "drums",
  diff_drums_real_ps: "drums",
  diff_bass: "bass",
  diff_vocals: "vocals",
  diff_vocals_harm: "vocals",
};
const RATED_PARTS = ["guitar", "bass", "drums", "vocals"];
const isTier = (tier) => Number.isInteger(tier) && tier >= 0 && tier <= 6;

/**
 * The difficulty tiers an export carries, only for parts it has: the games
 * read a tier as the part being there. A part its charter made keeps the
 * charter's own (meta.partTiers); a generated part, or one that came without a
 * tier, gets the app's (`tiers`, src/services/ratings.js). Tracks the app keeps
 * as they came (keys, pro guitar...) keep theirs; the band's stays only when
 * nothing is generated.
 *
 * @param {object} meta the exported song's
 * @param {object} resources `parts`: withPartTracks' (the guitar's come from
 *   `chartText` and the meta); `tiers`: { guitar: 3, ... }
 * @returns {{ tiers: Record<string, number>, rated: string[] }} by song.ini key, and the parts with the app's
 */
export function exportedTiers(meta, { parts = {}, chartText = "", tiers: ours = {} } = {}) {
  const own = meta.partTiers && typeof meta.partTiers === "object" ? meta.partTiers : {};
  const guitar = {
    difficulties: chartDifficulties(chartText),
    generatedDifficulties: String(meta.autochart_generated_difficulties || "").split(",").filter(Boolean),
  };
  const all = { ...parts, guitar };
  const tiers = Object.fromEntries(Object.entries(own).filter(([key, tier]) => {
    if (!/^diff_[a-z_]+$/.test(key) || !isTier(tier)) return false;
    if (key === "diff_band") return meta.autochart_ai_generated !== "true";
    const part = TIER_PART[key];
    if (!part) return true;
    const info = all[part];
    return Boolean(info?.difficulties?.length) && !info.generatedDifficulties?.length;
  }));
  const rated = RATED_PARTS.filter((part) => all[part]?.difficulties?.length && isTier(ours?.[part])
    && !Object.keys(tiers).some((key) => TIER_PART[key] === part));
  for (const part of rated) tiers[`diff_${part}`] = ours[part];
  return { tiers, rated };
}

/** A song.ini's tiers without the ones an export wrote itself (`autochart_rated`). */
export function charterTiers(ini) {
  const rated = String(ini.autochart_rated || "").split(",").map((part) => part.trim());
  const tiers = {};
  for (const [key, value] of Object.entries(ini)) {
    if (/^diff_[a-z_]+$/.test(key) && /^\s*\d+\s*$/.test(value) && isTier(Number(value)) && !rated.includes(TIER_PART[key])) tiers[key] = Number(value);
  }
  return tiers;
}

export function buildSongIni(meta, resources = {}) {
  const { tiers, rated } = exportedTiers(meta, resources);
  const lines = ["[song]"];
  const iniValue = (value) => String(value ?? "").replace(/\r\n?|[\n\u2028\u2029]/g, " ").trim();
  const fields = [
    ["name", iniValue(meta.title) || "Untitled"],
    ["artist", meta.artist],
    ["album", meta.album],
    ["year", meta.year],
    ["genre", meta.genre],
    ["album_track", meta.albumTrack],
    ["charter", meta.charter],
    ["autochart_provenance_version", meta.autochart_provenance_version],
    ["autochart_ai_generated", meta.autochart_ai_generated],
    ["autochart_generated_difficulties", meta.autochart_generated_difficulties],
    ["autochart_generated_drums", meta.autochart_generated_drums],
    ["autochart_generated_bass", meta.autochart_generated_bass],
    ["autochart_generated_vocals", meta.autochart_generated_vocals],
    ["autochart_generator", meta.autochart_generator],
    // Marks the folder as an Autochart export so a later export may replace it.
    ["autochart_export", "1"],
    ["loading_phrase", meta.autochart_ai_generated === "true" ? aiLoadingPhrase(meta) : ""],
    // Drums are 4-lane pro: the games read the cymbal marks only with this.
    ["pro_drums", resources.proDrums ? "True" : ""],
    // Native five-lane drums stay as they came for Clone Hero / YARG.
    ["five_lane_drums", resources.fiveLane ? "True" : ""],
    ["song_length", meta.durationSec ? Math.round(meta.durationSec * 1000) : ""],
    // An imported song's preview, moved by the lead-in silence the audio got.
    ["preview_start_time", meta.previewStartMs > 0 ? Math.round(meta.previewStartMs + (resources.leadInMs || 0)) : ""],
    // YARG and Clone Hero parse diff_* as whole tiers (0-6). The parts with the
    // app's own are named, so opening the folder doesn't take them for a charter's.
    ...Object.entries(tiers),
    ["autochart_rated", rated.join(",")],
    // A notes.mid is read as its notes.chart was: the chart's Offset, and no
    // sustain cut but the one-tick notes (shared/chartMidi.js).
    ["delay", resources.delay || ""],
    ["sustain_cutoff_threshold", resources.sustainCutoff || ""],
    ["background", resources.background || ""],
    ["video", resources.video || ""],
    ["video_start_time", resources.video ? resources.videoStartTime ?? 0 : ""],
  ];
  for (const [key, val] of fields) {
    const value = iniValue(val);
    if (value) lines.push(`${key} = ${value}`);
  }
  return lines.join("\n") + "\n";
}
