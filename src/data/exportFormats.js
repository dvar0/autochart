import { msg, t } from "../i18n/index.js";

// What a Save button says, and the songs folder it saves into (settings key).
const CLONE_HERO_SAVE = {
  libraryName: "Clone Hero / YARG",
  saveLabel: msg("Save to Clone Hero / YARG"),
  savingLabel: msg("Saving to Clone Hero / YARG…"),
  savedLabel: msg("Saved to Clone Hero / YARG"),
  folderKey: "cloneHeroLibraryFolder",
};
const ROCK_BAND_3_SAVE = {
  libraryName: "Rock Band 3",
  saveLabel: msg("Save to Rock Band 3"),
  savingLabel: msg("Saving to Rock Band 3…"),
  savedLabel: msg("Saved to Rock Band 3"),
};

// Export targets offered by the Export and Save buttons.
// `ready` and `libraryReady` say which platform writes the format today; a
// format shows only where it's ready, so the rest wait here, hidden, for
// their implementation.
export const EXPORT_FORMATS = [
  {
    id: "folder",
    label: msg("Song folder"),
    ext: "",
    group: "clone-hero",
    ready: { desktop: true, web: false },
    libraryReady: { desktop: true, web: true },
    defaultable: true,
    library: true,
    web: true,
    exportTitle: msg("Export as a song folder"),
    saveTitle: msg("Save to Clone Hero / YARG as a song folder"),
    ...CLONE_HERO_SAVE,
  },
  {
    id: "sng",
    label: msg("Song file"),
    ext: ".sng",
    group: "clone-hero",
    ready: { desktop: true, web: true },
    libraryReady: { desktop: true, web: false },
    defaultable: true,
    library: true,
    web: true,
    exportTitle: msg("Export as a .sng file"),
    saveTitle: msg("Save to Clone Hero / YARG as a .sng file"),
    ...CLONE_HERO_SAVE,
  },
  {
    id: "zip",
    label: msg("Zipped folder"),
    ext: ".zip",
    group: "clone-hero",
    ready: { desktop: false, web: true },
    libraryReady: { desktop: false, web: false },
    defaultable: true,
    library: false,
    web: true,
    exportTitle: msg("Export as a zipped folder"),
  },
  {
    id: "rb3-xbox360",
    label: msg("Rock Band 3 · Xbox 360"),
    note: msg("For Xenia and modded Xbox 360"),
    experimental: true,
    ext: "CON",
    group: "rock-band",
    ready: { desktop: true, web: false },
    libraryReady: { desktop: true, web: false },
    defaultable: true,
    library: true,
    web: false,
    exportTitle: msg("Export for Rock Band 3 on Xbox 360"),
    saveTitle: msg("Save to Rock Band 3 on Xbox 360 as a CON file"),
    ...ROCK_BAND_3_SAVE,
    folderKey: "rb3XboxLibraryFolder",
    folderHint: msg("For Xenia, you can pick Xenia's own folder."),
  },
  {
    id: "rb3-ps3",
    label: msg("Rock Band 3 · PS3"),
    note: msg("For RPCS3 and modded PS3 with Rock Band 3 Deluxe"),
    ext: "folder",
    group: "rock-band",
    ready: { desktop: true, web: false },
    libraryReady: { desktop: true, web: false },
    defaultable: true,
    library: true,
    web: false,
    exportTitle: msg("Export for Rock Band 3 on PS3"),
    saveTitle: msg("Save to Rock Band 3 on PS3 as a pack folder"),
    ...ROCK_BAND_3_SAVE,
    folderKey: "rb3Ps3LibraryFolder",
    folderHint: msg("For RPCS3, you can pick its dev_hdd0 folder."),
  },
  {
    id: "rb4-ps4",
    label: msg("Rock Band 4 · PS4"),
    ext: ".pkg",
    group: "rock-band",
    ready: { desktop: false, web: false },
    libraryReady: { desktop: false, web: false },
    defaultable: true,
    library: false,
    web: false,
    exportTitle: msg("Export for Rock Band 4 on PS4"),
  },
  {
    id: "ghwtde",
    label: msg("World Tour: Definitive Edition"),
    ext: "",
    group: "guitar-hero",
    ready: { desktop: false, web: false },
    libraryReady: { desktop: false, web: false },
    defaultable: true,
    library: false,
    web: false,
    exportTitle: msg("Export for Guitar Hero World Tour: Definitive Edition"),
  },
  {
    id: "video",
    label: msg("Video"),
    ext: "",
    group: "video",
    ready: { desktop: true, web: true },
    libraryReady: { desktop: false, web: false },
    defaultable: false,
    library: false,
    web: true,
    ellipsis: true,
    film: true,
    exportTitle: msg("Export a video…"),
  },
];


// Batch formats for the Queue's Export all menu (one action over many songs).
export const BATCH_FORMATS = [
  {
    id: "folder",
    label: msg("Song folder"),
    note: msg("One folder per song"),
    ext: "",
    group: "clone-hero",
    ready: { desktop: true, web: true },
    web: true,
  },
  {
    id: "sng",
    label: msg("Song file"),
    note: msg("One file per song"),
    ext: ".sng",
    group: "clone-hero",
    ready: { desktop: true, web: false },
    web: false,
  },
  {
    id: "rb3-pack",
    label: msg("Rock Band 3 · one pack"),
    note: msg("All songs in one package, for Xenia and modded Xbox 360"),
    experimental: true,
    ext: "CON",
    group: "rock-band",
    ready: { desktop: true, web: false },
    web: false,
  },
  {
    id: "rb3-con-each",
    label: msg("Rock Band 3 · one per song"),
    note: msg("One package per song, for Xenia and modded Xbox 360"),
    experimental: true,
    ext: "CON",
    group: "rock-band",
    ready: { desktop: true, web: false },
    web: false,
  },
  {
    id: "rb3-ps3-pack",
    label: msg("Rock Band 3 · PS3 pack"),
    note: msg("All songs in one pack folder, for RPCS3 and modded PS3 with Rock Band 3 Deluxe"),
    ext: "folder",
    group: "rock-band",
    ready: { desktop: true, web: false },
    web: false,
  },
];

export function batchFormatsFor(platform = "desktop") {
  return BATCH_FORMATS.filter((format) => formatAvailable(format, platform, "batch"));
}

export const EXPORT_GROUPS = [
  { id: "clone-hero", label: msg("Clone Hero / YARG") },
  { id: "rock-band", label: msg("Rock Band") },
  { id: "guitar-hero", label: msg("Guitar Hero") },
];

export function formatById(id, kind = "export") {
  if (kind === "batch") return BATCH_FORMATS.find((format) => format.id === id) || null;
  return EXPORT_FORMATS.find((format) => format.id === id) || null;
}

export function defaultFormatId(kind, platform) {
  if (kind === "library" || kind === "batch") return "folder";
  return platform === "web" ? "sng" : "folder";
}

export function formatAvailable(format, platform, kind = "export") {
  if (!format) return false;
  if (platform === "web" && !format.web) return false;
  return isFormatReady(format, platform, kind);
}

// Whether the format menu has a choice to make: more than one format to run,
// or (`defaults`) more than one to make the default.
export function hasFormatChoice(kind, platform, { defaults = false } = {}) {
  const formats = formatsFor(kind, platform);
  return (defaults ? formats.filter((format) => format.defaultable) : formats).length > 1;
}

export function formatsFor(kind, platform) {
  const list = kind === "batch" ? BATCH_FORMATS : EXPORT_FORMATS;
  return list.filter((format) => formatAvailable(format, platform, kind));
}

export function isFormatReady(format, platform, kind = "export") {
  if (!format) return false;
  if (kind === "library") return Boolean(format.library) && Boolean(format.libraryReady?.[platform]);
  return Boolean(format.ready?.[platform]);
}

export function normalizeFormatId(id, kind, platform) {
  const format = formatById(id, kind);
  if (format && (kind === "batch" || format.defaultable) && formatAvailable(format, platform, kind)) return format.id;
  return defaultFormatId(kind, platform);
}

// The format a menu row names, even when it can't be a default (Video).
export function resolveFormat(id, kind, platform) {
  const format = formatById(id, kind);
  if (format && formatAvailable(format, platform, kind)) return format;
  return formatById(normalizeFormatId(id, kind, platform), kind);
}

export function formatTitle(format, kind = "export") {
  if (!format) return "";
  const key = kind === "library" ? format.saveTitle : format.exportTitle;
  return key ? t(key) : "";
}

// The library format a Save runs: `id` when it can save here, else the default.
export function libraryFormat(id, platform) {
  return resolveFormat(id || defaultFormatId("library", platform), "library", platform);
}

export function stubExportMessage(format) {
  return t("{format} export isn't ready yet.", { format: format ? t(format.label) : "" });
}
