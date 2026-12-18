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

// An imported song's own tiers (meta.partTiers), for the parts the export
// still carries as their charter made them. A generated part, or one the
// export leaves out, gets none: there is no honest tier for it, and the games
// read a tier as the part being there. Tracks the app keeps as they came
// (keys, pro guitar...) keep theirs; the band tier only when nothing is
// generated. `parts`: withPartTracks' parts; the guitar's come from the
// exported chart and the export's own guitar list.
function importedTiers(meta, { parts = {}, chartText = "" } = {}) {
  const tiers = meta.partTiers && typeof meta.partTiers === "object" ? meta.partTiers : {};
  const guitar = {
    difficulties: chartDifficulties(chartText),
    generatedDifficulties: String(meta.autochart_generated_difficulties || "").split(",").filter(Boolean),
  };
  const all = { ...parts, guitar };
  return Object.entries(tiers).filter(([key, tier]) => {
    if (!/^diff_[a-z_]+$/.test(key) || !Number.isInteger(tier) || tier < 0 || tier > 6) return false;
    if (key === "diff_band") return meta.autochart_ai_generated !== "true";
    const part = TIER_PART[key];
    if (!part) return true;
    const info = all[part];
    return Boolean(info?.difficulties?.length) && !info.generatedDifficulties?.length;
  });
}

export function buildSongIni(meta, resources = {}) {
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
    // YARG and Clone Hero parse diff_* as integer star tiers (0-6). A generated
    // chart has no honest tier, so only an imported song's own go out, and the
    // games fall back to their "unset" display for the rest.
    ...importedTiers(meta, resources),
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
