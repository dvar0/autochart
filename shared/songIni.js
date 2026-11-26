// song.ini for a Clone Hero / YARG export. Shared by the desktop export
// (CommonJS dynamic import) and the browser export, so both write the same
// bytes for the same chart.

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

export function buildSongIni(meta, resources = {}) {
  const lines = ["[song]"];
  const iniValue = (value) => String(value ?? "").replace(/\r\n?|[\n\u2028\u2029]/g, " ").trim();
  const fields = [
    ["name", iniValue(meta.title) || "Untitled"],
    ["artist", meta.artist],
    ["album", meta.album],
    ["year", meta.year],
    ["genre", meta.genre],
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
    ["song_length", meta.durationSec ? Math.round(meta.durationSec * 1000) : ""],
    // No diff_guitar/diff_band tier: YARG and Clone Hero parse those as integer
    // star tiers (0-6) and we have no honest tier for a generated chart, so the
    // games fall back to their "unset" display instead of garbage values.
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
