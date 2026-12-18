import { msg, t } from "../i18n/index.js";

// Export targets offered by the Export and Save to Clone Hero / YARG buttons.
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
  },
  {
    id: "sng",
    label: msg("Song file"),
    ext: ".sng",
    group: "clone-hero",
    ready: { desktop: false, web: true },
    libraryReady: { desktop: false, web: false },
    defaultable: true,
    library: true,
    web: true,
    exportTitle: msg("Export as a .sng file"),
    saveTitle: msg("Save to Clone Hero / YARG as a .sng file"),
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
    ext: "",
    group: "rock-band",
    ready: { desktop: true, web: false },
    libraryReady: { desktop: false, web: false },
    defaultable: true,
    library: false,
    web: false,
    exportTitle: msg("Export for Rock Band 3 on Xbox 360"),
  },
  {
    id: "rb3-ps3",
    label: msg("Rock Band 3 · PS3"),
    ext: ".pkg",
    group: "rock-band",
    ready: { desktop: false, web: false },
    libraryReady: { desktop: false, web: false },
    defaultable: true,
    library: false,
    web: false,
    exportTitle: msg("Export for Rock Band 3 on PS3"),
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

export const EXPORT_GROUPS = [
  { id: "clone-hero", label: msg("Clone Hero / YARG") },
  { id: "rock-band", label: msg("Rock Band") },
  { id: "guitar-hero", label: msg("Guitar Hero") },
];

export function formatById(id) {
  return EXPORT_FORMATS.find((format) => format.id === id) || null;
}

export function defaultFormatId(kind, platform) {
  if (kind === "library") return "folder";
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
  return EXPORT_FORMATS.filter((format) => formatAvailable(format, platform, kind));
}

export function isFormatReady(format, platform, kind = "export") {
  if (!format) return false;
  if (kind === "library") return Boolean(format.library) && Boolean(format.libraryReady?.[platform]);
  return Boolean(format.ready?.[platform]);
}

export function normalizeFormatId(id, kind, platform) {
  const format = formatById(id);
  if (format && format.defaultable && formatAvailable(format, platform, kind)) return format.id;
  return defaultFormatId(kind, platform);
}

// The format a menu row names, even when it can't be a default (Video).
export function resolveFormat(id, kind, platform) {
  const format = formatById(id);
  if (format && formatAvailable(format, platform, kind)) return format;
  return formatById(normalizeFormatId(id, kind, platform));
}

export function formatTitle(format, kind = "export") {
  if (!format) return "";
  const key = kind === "library" ? format.saveTitle : format.exportTitle;
  return key ? t(key) : "";
}

export function stubExportMessage(format) {
  return t("{format} export isn't ready yet.", { format: format ? t(format.label) : "" });
}
