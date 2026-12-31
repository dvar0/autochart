// Rock Band song metadata mapping: rank tiers, genre labels, songs.dta to
// song.ini fields, and locating a song's files inside an STFS package.
// Pure JavaScript, no Node APIs and no dependencies.

import { serializeDta } from "./rbDta.js";
import { planRbExportAudio } from "./rbMogg.js";

const RB_RANK_TIERS = {
  guitar: [139, 176, 221, 267, 333, 409],
  bass: [135, 181, 228, 293, 364, 436],
  drum: [124, 151, 178, 242, 345, 448],
  vocals: [132, 175, 218, 279, 353, 427],
  keys: [153, 211, 269, 327, 385, 443],
  band: [165, 215, 243, 267, 292, 345],
};

/** Maps a Rock Band rank to a Clone Hero/YARG tier 0..6, or null when unset. */
export function rbRankToTier(instrument, rank) {
  const key = String(instrument || "").trim().toLowerCase();
  const normalized = key === "drums" ? "drum" : key === "vocals" ? "vocals" : key;
  const cutoffs = RB_RANK_TIERS[normalized];
  if (!cutoffs) return null;
  const value = Number(rank);
  if (!Number.isFinite(value) || value <= 0) return null;
  let tier = 0;
  for (const cutoff of cutoffs) {
    if (value >= cutoff) tier += 1;
  }
  return tier;
}

const RB_GENRE_LABELS = {
  // Real RB3 songs.dta keys are run-together tokens; underscored aliases kept too.
  classicrock: "Classic Rock",
  classic_rock: "Classic Rock",
  popdanceelectronic: "Pop/Dance/Electronic",
  pop_dance_electronic: "Pop/Dance/Electronic",
  rbsoulfunk: "R&B/Soul/Funk",
  rbsoul_funk: "R&B/Soul/Funk",
  rb_soul_funk: "R&B/Soul/Funk",
  rbsoul: "R&B/Soul",
  rnb: "R&B/Soul",
  "r&b": "R&B/Soul",
  poprock: "Pop Rock",
  pop_rock: "Pop Rock",
  numetal: "Nu-Metal",
  nu_metal: "Nu-Metal",
  hiphoprap: "Hip-Hop/Rap",
  hip_hop_rap: "Hip-Hop/Rap",
  hiphop: "Hip-Hop/Rap",
  indierock: "Indie Rock",
  indie_rock: "Indie Rock",
  southernrock: "Southern Rock",
  southern_rock: "Southern Rock",
  reggaeska: "Reggae/Ska",
  reggae_ska: "Reggae/Ska",
  newwave: "New Wave",
  new_wave: "New Wave",
  jrock: "J-Rock",
  j_rock: "J-Rock",
  glam: "Glam Rock",
  glam_rock: "Glam Rock",
  prog: "Prog Rock",
  progressive_rock: "Prog Rock",
  fusion: "Fusion",
  latin: "Latin",
  inspirational: "Inspirational",
  novelty: "Novelty",
  classical: "Classical",
  world: "World",
  alternative: "Alternative",
  blues: "Blues",
  country: "Country",
  emo: "Emo",
  grunge: "Grunge",
  jazz: "Jazz",
  metal: "Metal",
  punk: "Punk",
  rock: "Rock",
  urban: "Urban",
  other: "Other",
};

/** Maps a Rock Band genre token to its readable display label. */
export function rbGenreLabel(genreKey) {
  const key = String(genreKey ?? "").trim().toLowerCase();
  if (!key) return "";
  if (Object.prototype.hasOwnProperty.call(RB_GENRE_LABELS, key)) return RB_GENRE_LABELS[key];
  return key
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ") || key;
}

export function splitTwoXBassPedalTitle(title) {
  const raw = String(title ?? "");
  const match = raw.match(/^(.*?)\s*\(\s*2x\s*bass\s*pedal\s*\)\s*$/i);
  if (!match) return { title: raw, twoXBassPedal: false };
  return { title: match[1].trim() || raw, twoXBassPedal: true };
}

export const RB_FATX_NAME_MAX = 42;

/** Sanitizes a suggested save file name for an Xbox 360 FATX drive. */
export function sanitizeRbSaveName(name) {
  let value = String(name ?? "").trim()
    .replace(/[+,<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "");
  if (!value) value = "autochart_pack_rb3con";
  if (value.length > RB_FATX_NAME_MAX) {
    const suffix = /_rb3con$/i.test(value) ? value.slice(-7) : "";
    value = suffix
      ? `${value.slice(0, RB_FATX_NAME_MAX - suffix.length)}${suffix}`
      : value.slice(0, RB_FATX_NAME_MAX);
    value = value.replace(/[. ]+$/g, "");
  }
  return value;
}

/** Problems with a chosen Xbox 360 FATX file name ("too-long", "comma-or-plus", "bad-character"). */
export function rbFatxNameProblems(name) {
  const base = String(name ?? "");
  const problems = [];
  if (base.length > RB_FATX_NAME_MAX) problems.push("too-long");
  if (/[+,]/.test(base)) problems.push("comma-or-plus");
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(base)) problems.push("bad-character");
  return problems;
}

/**
 * Produces the lowercase song.ini dictionary clone-hero import and
 * midiToChart consume from an RbDtaSong.
 */
export function dtaToSongIni(dtaSong) {
  const song = dtaSong || {};
  const ini = {};
  const put = (key, value) => {
    if (value === undefined || value === null) return;
    const text = String(value).replace(/\r?\n/g, " ").trim();
    if (text) ini[key] = text;
  };
  put("name", splitTwoXBassPedalTitle(song.name).title);
  put("artist", song.artist);
  put("album", song.album);
  put("track", song.trackNumber);
  put("year", song.year);
  put("genre", rbGenreLabel(song.genre));
  put("charter", song.author);
  put("song_length", song.songLengthMs);
  put("preview_start_time", song.previewStartMs);
  put("hopo_frequency", song.hopoThreshold);
  put("pro_drums", "True");
  const ranks = song.ranks || {};
  const tiers = [
    ["diff_band", "band", ranks.band],
    ["diff_guitar", "guitar", ranks.guitar],
    ["diff_bass", "bass", ranks.bass],
    ["diff_drums", "drum", ranks.drum],
    ["diff_vocals", "vocals", ranks.vocals],
    ["diff_keys", "keys", ranks.keys],
  ];
  for (const [key, instrument, rank] of tiers) {
    const tier = rbRankToTier(instrument, rank);
    if (tier !== null) put(key, tier);
  }
  return ini;
}

/** The same dictionary as a [song] song.ini text file. */
export function dtaToSongIniText(dtaSong) {
  const ini = dtaToSongIni(dtaSong);
  const lines = ["[song]"];
  for (const [key, value] of Object.entries(ini)) {
    lines.push(`${key} = ${value}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Locates a dtaSong's .mid, .mogg, album art and .milo inside an STFS
 * package. Missing entries are null.
 */
export function resolveStfsSongAssets(stfs, dtaSong) {
  const find = (path) => (stfs && typeof stfs.findFile === "function" ? stfs.findFile(path) : null);
  const rawPath = String(dtaSong && dtaSong.songPath || "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!rawPath) return { midiEntry: null, moggEntry: null, artEntry: null, miloEntry: null };
  const slash = rawPath.lastIndexOf("/");
  const dir = slash >= 0 ? rawPath.slice(0, slash) : "";
  const base = slash >= 0 ? rawPath.slice(slash + 1) : rawPath;
  const join = (...parts) => parts.filter((part) => part !== "").join("/");

  const firstFound = (paths) => {
    for (const path of paths) {
      const entry = find(path);
      if (entry) return entry;
    }
    return null;
  };

  const midiEntry = firstFound([`${rawPath}.mid`, `${rawPath}.midi`]);
  const moggEntry = firstFound([`${rawPath}.mogg`]);

  let artEntry = firstFound([
    join(dir, "gen", `${base}_keep.png_xbox`),
    `${rawPath}.png_xbox`,
    join(dir, "gen", `${base}_keep.png_ps3`),
    `${rawPath}.png_ps3`,
  ]);
  if (!artEntry) {
    const files = Array.isArray(stfs && stfs.files) ? stfs.files : [];
    const prefix = dir ? `${dir.toLowerCase()}/` : "";
    const inDir = files.filter((entry) => {
      if (!entry || entry.isDir) return false;
      const path = String(entry.path || "").toLowerCase();
      return !prefix || path.startsWith(prefix);
    });
    for (const ext of [".png_xbox", ".png_ps3", ".png"]) {
      artEntry = inDir.find((entry) => String(entry.path).toLowerCase().endsWith(ext)) || null;
      if (artEntry) break;
    }
  }

  const miloEntry = firstFound([
    join(dir, "gen", `${base}.milo_xbox`),
    `${rawPath}.milo_xbox`,
    join(dir, "gen", `${base}_keep.milo_xbox`),
  ]);

  return { midiEntry, moggEntry, artEntry, miloEntry };
}


// ---------- Rock Band 3 export metadata ----------

// Representative ranks (the plan's tier midpoints) whose rbRankToTier is
// exactly the tier, one row per instrument (tier 0..6).
const RB_TIER_RANKS = {
  guitar: [1, 155, 195, 240, 300, 370, 450],
  bass: [1, 155, 200, 260, 325, 400, 475],
  drum: [1, 135, 165, 210, 295, 395, 485],
  vocals: [1, 150, 195, 245, 315, 390, 465],
  keys: [1, 180, 240, 295, 355, 415, 480],
  band: [1, 185, 228, 255, 280, 320, 380],
};

function rankInstrumentName(instrument) {
  const key = String(instrument || "").trim().toLowerCase();
  if (key === "drums" || key === "drum") return "drum";
  if (key === "bass" || key === "real_bass") return "bass";
  if (key === "guitar" || key === "real_guitar") return "guitar";
  if (key === "vocals") return "vocals";
  if (key === "keys" || key === "real_keys") return "keys";
  if (key === "band") return "band";
  return "";
}

/** Maps a Clone Hero / YARG tier 0..6 to a Rock Band rank (inverse of rbRankToTier). */
export function tierToRbRank(instrument, tier) {
  const key = rankInstrumentName(instrument);
  if (!key) return 0;
  if (tier === null || tier === undefined || tier === "") return 0;
  const value = Number(tier);
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.max(0, Math.min(6, Math.round(value)));
  return RB_TIER_RANKS[key][clamped];
}

const DENSITY_THRESHOLDS = {
  guitar: [1.5, 2.5, 3.5, 4.8, 6.2, 8.0],
  bass: [1.5, 2.5, 3.5, 4.8, 6.2, 8.0],
  keys: [1.5, 2.5, 3.5, 4.8, 6.2, 8.0],
  drum: [2.0, 3.2, 4.5, 6.0, 7.8, 10.0],
  vocals: [1.0, 1.8, 2.6, 3.5, 4.5, 6.0],
  band: [1.5, 2.5, 3.5, 4.8, 6.2, 8.0],
};

/** Estimates a Rock Band difficulty tier 0..6 from Expert notes per second. */
export function estimateRbTierFromDensity(instrument, notesPerSec) {
  const key = rankInstrumentName(instrument) || "guitar";
  const nps = Number(notesPerSec);
  if (!Number.isFinite(nps) || nps <= 0) return key === "vocals" ? 2 : 0;
  const thresholds = DENSITY_THRESHOLDS[key] || DENSITY_THRESHOLDS.guitar;
  let tier = 0;
  for (const threshold of thresholds) {
    if (nps >= threshold) tier += 1;
    else break;
  }
  return tier;
}

let genreReverseMap = null;
function genreMaps() {
  if (genreReverseMap) return genreReverseMap;
  const byLabel = new Map();
  const byCompact = new Map();
  for (const [token, label] of Object.entries(RB_GENRE_LABELS)) {
    const lower = label.toLowerCase();
    if (!byLabel.has(lower)) byLabel.set(lower, token);
    const compact = lower.replace(/[^a-z0-9]/g, "");
    if (!byCompact.has(compact)) byCompact.set(compact, token);
  }
  genreReverseMap = { byLabel, byCompact };
  return genreReverseMap;
}

/** Maps a readable genre label (or token) back to a Rock Band songs.dta token. */
export function genreLabelToRbToken(label) {
  const raw = String(label ?? "").trim().toLowerCase();
  if (!raw) return "other";
  if (Object.prototype.hasOwnProperty.call(RB_GENRE_LABELS, raw)) {
    const mapped = genreMaps().byLabel.get(RB_GENRE_LABELS[raw].toLowerCase());
    return mapped || "other";
  }
  const maps = genreMaps();
  if (maps.byLabel.has(raw)) return maps.byLabel.get(raw);
  const compact = raw.replace(/[^a-z0-9]/g, "");
  if (compact && maps.byCompact.has(compact)) return maps.byCompact.get(compact);
  return "other";
}

function fnv1a32(text) {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(String(text))) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function fnv1a64(text) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(String(text))) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash;
}

/**
 * Sanitizes a title into a Rock Band short name: lowercase ASCII [a-z0-9_],
 * starting with a letter, max 26 characters. Truncated or generic names get
 * a deterministic 4-character hash suffix.
 */
export function sanitizeRbShortName(title, artist = "", fallbackId = "") {
  const rawTitle = String(title ?? "");
  const rawArtist = String(artist ?? "");
  let source = rawTitle.trim() || rawArtist.trim() || "song";
  let base;
  try {
    base = source.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  } catch {
    base = source;
  }
  base = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!base) base = "song";
  if (!/^[a-z]/.test(base)) base = `ac_${base}`;
  base = base.replace(/_+/g, "_").replace(/_+$/g, "");
  const generic = ["song", "untitled", "audio", "track"].includes(base);
  if (generic || base.length > 26) {
    const hash = fnv1a32(`${rawTitle}\0${rawArtist}\0${String(fallbackId ?? "")}`)
      .toString(16)
      .padStart(8, "0")
      .slice(0, 4);
    let stem = base.slice(0, 26 - 1 - hash.length).replace(/_+$/g, "");
    if (!/^[a-z]/.test(stem)) stem = "ac";
    base = `${stem}_${hash}`;
  }
  return base.slice(0, 26).replace(/_+$/g, "") || "ac";
}

/**
 * Deterministic community-range numeric song_id (31-bit, 1670000000..2147483646)
 * from project/title/artist/charter seed parts.
 */
export function generateRbSongId(seedParts) {
  const text = Array.isArray(seedParts)
    ? seedParts.map((part) => String(part ?? "")).join("|")
    : seedParts && typeof seedParts === "object"
      ? [seedParts.projectId ?? seedParts.id, seedParts.title, seedParts.artist, seedParts.charter]
        .map((part) => String(part ?? "")).join("|")
      : String(seedParts ?? "");
  const min = 1670000000;
  const size = 2147483646 - min + 1;
  const value = Number(fnv1a64(text) % BigInt(size));
  return min + value;
}

/** The nth of a short name: `base`, then `base_2`, `base_3`, at most 26 chars. */
export function rbShortNameAt(base, n) {
  if (n < 2) return base;
  const suffix = `_${n}`;
  let stem = base.slice(0, 26 - suffix.length).replace(/_+$/g, "");
  if (!/^[a-z]/.test(stem)) stem = "ac";
  return `${stem}${suffix}`;
}

/**
 * A short name that doesn't collide with `usedSet` (case-insensitive). A
 * collision appends _2, _3, ... while keeping the name at most 26 chars.
 */
export function uniqueRbShortName(baseShortName, usedSet = new Set()) {
  const used = usedSet instanceof Set ? usedSet : new Set(usedSet || []);
  const base = String(baseShortName || "song").toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "").slice(0, 26) || "song";
  const validBase = /^[a-z]/.test(base) ? base : `ac_${base}`.slice(0, 26);
  let candidate = validBase;
  for (let n = 2; used.has(candidate.toLowerCase()); n += 1) candidate = rbShortNameAt(validBase, n);
  used.add(candidate.toLowerCase());
  return candidate;
}

/**
 * A 31-bit community-range song id in [1670000000, 2147483646] that isn't in
 * `usedIds`; collisions increment (wrapping in the range).
 */
export function uniqueRbSongId(candidateId, usedIds = new Set()) {
  const used = usedIds instanceof Set ? usedIds : new Set(usedIds || []);
  const min = 1670000000;
  const max = 2147483646;
  let value = Math.round(Number(candidateId));
  if (!Number.isFinite(value)) value = min;
  value = Math.min(max, Math.max(min, value));
  while (used.has(value)) value = value >= max ? min : value + 1;
  used.add(value);
  return value;
}

/** One songs.dta for a pack: the songs' serialized entries, blank-line separated. */
export function mergeRbSongsDta(entries = []) {
  const texts = (Array.isArray(entries) ? entries : []).map((entry) => String(entry ?? "").trim()).filter(Boolean);
  return texts.length ? `${texts.join("\n\n")}\n` : "";
}

const DTA_SOLO_PARTS = ["guitar", "bass", "drum", "keys", "vocal_percussion"];

function dtaSymbol(value) {
  return { type: "symbol", value: String(value) };
}

function dtaString(value) {
  return { type: "string", value: String(value) };
}

function dtaNumber(value, raw) {
  const number = Number(value);
  if (!Number.isFinite(number)) return { type: "number", value: 0 };
  return raw !== undefined ? { type: "number", value: number, raw } : { type: "number", value: number };
}

function dtaList(...items) {
  return { type: "list", items };
}

function dtaProp(key, ...values) {
  return dtaList(dtaSymbol(key), ...values);
}

function parseRbYear(value) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1000 && value <= 9999) return value;
  const match = String(value ?? "").match(/(?:^|\D)(\d{4})(?:\D|$)/);
  if (match) {
    const year = Number(match[1]);
    if (year >= 1000 && year <= 9999) return year;
  }
  return 2020;
}

function previewWindow(songLengthMs, previewStartMs, previewEndMs) {
  const length = Math.max(0, Math.round(Number(songLengthMs) || 0));
  const startValue = Number(previewStartMs);
  if (Number.isFinite(startValue) && startValue >= 0 && startValue < length - 5000) {
    const start = Math.round(startValue);
    return [start, Math.min(length, start + 30000)];
  }
  if (Number.isFinite(Number(previewEndMs)) && Number(previewEndMs) > 0 && Number(previewStartMs) >= 0) {
    const start = Math.max(0, Math.round(Number(previewStartMs) || 0));
    const end = Math.max(start, Math.min(length, Math.round(Number(previewEndMs))));
    if (end > start) return [start, end];
  }
  const start = Math.max(0, Math.min(Math.round(length * 0.25), Math.max(0, length - 30000)));
  return [start, Math.min(length, start + 30000)];
}

function sanitizeToken(value, fallback) {
  const token = String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
  return token || fallback;
}

/**
 * Builds the songs.dta text for a Rock Band 3 song.
 * songSpec: { shortName, title, artist, album, trackNumber, year, genre,
 *   charter, songId, songLengthMs, previewStartMs, vocalParts, chartedParts,
 *   availableStems, hasKeys, layout, ranks, tiers, soloParts, ... }.
 */
export function buildRbSongDta(songSpec = {}) {
  const spec = songSpec && typeof songSpec === "object" ? songSpec : {};
  const shortName = sanitizeRbShortName(
    spec.shortName || spec.title || spec.name || "song",
    spec.artist || "",
    spec.fallbackId || spec.id || spec.songId || ""
  );
  const title = String(spec.title ?? spec.name ?? shortName);
  const artist = String(spec.artist ?? "");
  const album = String(spec.album ?? "");
  const charter = String(spec.charter ?? spec.author ?? "");
  const songLengthMs = Math.max(0, Math.round(Number(spec.songLengthMs ?? (Number(spec.durationSec) > 0 ? Number(spec.durationSec) * 1000 : 0)) || 0));
  const layout = spec.layout || planRbExportAudio({
    chartedParts: spec.chartedParts ?? spec.parts ?? [],
    availableStems: spec.availableStems ?? [],
    hasKeys: spec.hasKeys ?? null,
  });
  const tracksObject = layout.tracks && typeof layout.tracks === "object" ? layout.tracks : {};
  const trackOrder = [["drum", "drum"], ["bass", "bass"], ["guitar", "guitar"], ["vocals", "vocals"], ["keys", "keys"]];
  const tracks = [];
  const tracksCount = { drum: 0, bass: 0, guitar: 0, vocals: 0, keys: 0 };
  let assignedChannels = 0;
  for (const [trackName] of trackOrder) {
    const channels = Array.isArray(tracksObject[trackName]) ? tracksObject[trackName].map(Number).filter((ch) => Number.isInteger(ch) && ch >= 0) : [];
    if (!channels.length) continue;
    tracks.push(dtaProp(trackName, dtaList(...channels.map((ch) => dtaNumber(ch)))));
    tracksCount[trackName] = channels.length;
    assignedChannels += channels.length;
  }
  const channelCount = Number.isInteger(layout.channelCount) && layout.channelCount > 0
    ? layout.channelCount
    : (Array.isArray(layout.pans) && layout.pans.length ? layout.pans.length : (layout.hasKeys ? 12 : 10));
  tracksCount.backing = Math.max(0, channelCount - assignedChannels);
  const tracksCountNode = dtaList(...["drum", "bass", "guitar", "vocals", "keys", "backing"].map((key) => dtaNumber(tracksCount[key] || 0)));

  const pans = Array.isArray(layout.pans) && layout.pans.length === channelCount
    ? layout.pans
    : Array.from({ length: channelCount }, (_, i) => (i % 2 === 0 ? -1 : 1));
  const vols = Array.isArray(layout.vols) && layout.vols.length === channelCount
    ? layout.vols
    : new Array(channelCount).fill(0);
  const cores = Array.isArray(layout.cores) && layout.cores.length === channelCount
    ? layout.cores
    : new Array(channelCount).fill(-1);
  const chartedFromLayout = layout.charted && typeof layout.charted === "object"
    ? layout.charted
    : {
        drums: tracksCount.drum > 0,
        bass: tracksCount.bass > 0,
        guitar: tracksCount.guitar > 0,
        vocals: tracksCount.vocals > 0,
        keys: tracksCount.keys > 0,
      };
  const charted = {
    drum: Boolean(chartedFromLayout.drums ?? chartedFromLayout.drum),
    guitar: Boolean(chartedFromLayout.guitar),
    bass: Boolean(chartedFromLayout.bass),
    vocals: Boolean(chartedFromLayout.vocals),
    keys: Boolean(chartedFromLayout.keys),
  };
  const sourceRanks = spec.ranks && typeof spec.ranks === "object" ? spec.ranks : {};
  const sourceTiers = spec.tiers && typeof spec.tiers === "object" ? spec.tiers : {};
  const rankKeys = ["drum", "guitar", "bass", "vocals", "keys", "real_guitar", "real_bass", "real_keys", "band"];
  const tierKeyFor = (key) => (key === "drum" || key === "drums" ? "drums" : key === "real_guitar" ? "real_guitar" : key === "real_bass" ? "real_bass" : key === "real_keys" ? "real_keys" : key);
  const getTier = (key) => {
    for (const candidate of [key, tierKeyFor(key), key === "drum" ? "drum" : ""]) {
      if (!candidate) continue;
      if (sourceTiers[candidate] !== undefined && sourceTiers[candidate] !== null && sourceTiers[candidate] !== "") {
        const value = Number(sourceTiers[candidate]);
        if (Number.isFinite(value)) return Math.max(0, Math.min(6, Math.round(value)));
      }
    }
    return null;
  };
  const ranks = {};
  for (const key of rankKeys) {
    if (key === "band") continue;
    const baseKey = key.startsWith("real_") ? key.slice(5) : key;
    if (!key.startsWith("real_") && charted[key] === false) {
      ranks[key] = 0;
      continue;
    }
    const sourceValue = Number(sourceRanks[key]);
    if (sourceRanks[key] !== undefined && sourceRanks[key] !== null && Number.isFinite(sourceValue)) {
      ranks[key] = Math.max(0, Math.round(sourceValue));
      continue;
    }
    const tier = getTier(key);
    if (tier !== null) {
      ranks[key] = tierToRbRank(key, tier);
      continue;
    }
    ranks[key] = key.startsWith("real_") ? 0 : (charted[baseKey] ? tierToRbRank(key, 2) : 0);
  }
  if (sourceRanks.band !== undefined && sourceRanks.band !== null && Number.isFinite(Number(sourceRanks.band))) {
    ranks.band = Math.max(0, Math.round(Number(sourceRanks.band)));
  } else {
    const bandTier = getTier("band");
    if (bandTier !== null) {
      ranks.band = tierToRbRank("band", bandTier);
    } else {
      const tiers = [];
      for (const key of ["drum", "guitar", "bass", "vocals", "keys"]) {
        if (!charted[key] || !ranks[key]) continue;
        const tier = rbRankToTier(key, ranks[key]);
        if (tier !== null) tiers.push(tier);
      }
      if (tiers.length) {
        const avg = Math.round(tiers.reduce((sum, value) => sum + value, 0) / tiers.length);
        ranks.band = tierToRbRank("band", avg);
      } else {
        ranks.band = 0;
      }
    }
  }

  const genreToken = sanitizeToken(
    spec.genreToken || genreLabelToRbToken(spec.genre ?? spec.genreLabel ?? ""),
    "other"
  );
  const subGenre = sanitizeToken(
    spec.subGenre || (genreToken === "other" ? "subgenre_other" : `subgenre_${genreToken}`),
    "subgenre_other"
  );
  const vocalParts = Math.max(0, Math.min(3, Math.round(Number(spec.vocalParts ?? (charted.vocals ? 1 : 0)) || 0)));
  const preview = previewWindow(songLengthMs, spec.previewStartMs ?? spec.preview?.[0], spec.previewEndMs ?? spec.preview?.[1]);
  let animTempo = Number(spec.animTempo);
  if (!Number.isFinite(animTempo) || animTempo <= 0) {
    const bpm = Number(spec.bpm);
    animTempo = Number.isFinite(bpm) && bpm > 0 ? (bpm < 100 ? 16 : bpm < 160 ? 32 : 64) : 32;
  }
  const year = parseRbYear(spec.year);
  const songIdValue = spec.songId ?? spec.song_id ??
    generateRbSongId({
      projectId: spec.projectId ?? spec.id ?? shortName,
      title,
      artist,
      charter,
    });
  const songId = Math.max(0, Math.min(4294967295, Math.round(Number(songIdValue) || 0)));
  const trackNumber = Number(spec.trackNumber ?? spec.albumTrack);
  const albumTrack = Number.isInteger(trackNumber) && trackNumber > 0 ? trackNumber : null;
  const soloParts = [];
  const rawSolos = Array.isArray(spec.soloParts) ? spec.soloParts
    : Array.isArray(spec.solos) ? spec.solos
      : Array.isArray(spec.solo) ? spec.solo : [];
  for (const raw of rawSolos) {
    let part = String(raw ?? "").trim().toLowerCase();
    if (part === "drums") part = "drum";
    else if (part === "vocals") part = "vocal_percussion";
    else if (part === "real_guitar" || part === "real_bass" || part === "real_keys") part = part.slice(5);
    if (DTA_SOLO_PARTS.includes(part) && !soloParts.includes(part)) soloParts.push(part);
  }

  const rootItems = [
    dtaSymbol(shortName),
    dtaProp("name", dtaString(title)),
    dtaProp("artist", dtaString(artist)),
    dtaProp("master", dtaNumber(spec.master ?? 1)),
    dtaProp("song_id", dtaNumber(songId)),
    dtaProp("song_length", dtaNumber(songLengthMs)),
    dtaProp(
      "song",
      dtaProp("name", dtaString(spec.songPath || `songs/${shortName}/${shortName}`)),
      dtaProp("tracks_count", tracksCountNode),
      dtaProp("tracks", dtaList(...tracks)),
      dtaProp("pans", dtaList(...pans.map((value) => dtaNumber(value, Number(value).toFixed(2))))),
      dtaProp("vols", dtaList(...vols.map((value) => dtaNumber(value, Number(value).toFixed(2))))),
      dtaProp("cores", dtaList(...cores.map((value) => dtaNumber(value)))),
      dtaProp("vocal_parts", dtaNumber(vocalParts)),
      dtaProp("drum_solo", dtaList(dtaSymbol("seqs"), dtaList(...["kick.cue", "snare.cue", "tom1.cue", "tom2.cue", "crash.cue"].map((name) => dtaSymbol(name))))),
      dtaProp("drum_freestyle", dtaList(dtaSymbol("seqs"), dtaList(...["kick.cue", "snare.cue", "hat.cue", "ride.cue", "crash.cue"].map((name) => dtaSymbol(name))))),
      dtaProp("mute_volume", dtaNumber(spec.muteVolume ?? -96)),
      dtaProp("mute_volume_vocals", dtaNumber(spec.muteVolumeVocals ?? -12)),
      dtaProp("hopo_threshold", dtaNumber(spec.hopoThreshold ?? 170))
    ),
    dtaProp("bank", dtaString(spec.bank || "sfx/tambourine_bank.milo")),
    dtaProp("drum_bank", dtaSymbol(spec.drumBank || "sfx/kit01_bank.milo")),
    dtaProp("anim_tempo", dtaNumber(animTempo)),
    dtaProp("song_scroll_speed", dtaNumber(spec.songScrollSpeed ?? 2300)),
    dtaProp("preview", dtaNumber(preview[0]), dtaNumber(preview[1])),
    dtaProp("rank", ...rankKeys.map((key) => dtaProp(key, dtaNumber(ranks[key] || 0)))),
    dtaProp("genre", dtaSymbol(genreToken)),
    dtaProp("sub_genre", dtaSymbol(subGenre)),
    dtaProp("vocal_gender", dtaSymbol(String(spec.vocalGender || "male").toLowerCase() === "female" ? "female" : "male")),
    dtaProp("version", dtaNumber(spec.version ?? 30)),
    dtaProp("format", dtaNumber(spec.format ?? 10)),
    dtaProp("album_art", dtaNumber(spec.albumArt ?? 1)),
    dtaProp("year_released", dtaNumber(year)),
    dtaProp("rating", dtaNumber(spec.rating ?? 4)),
    dtaProp("tuning_offset_cents", dtaNumber(spec.tuningOffsetCents ?? 0)),
    dtaProp("guide_pitch_volume", dtaNumber(spec.guidePitchVolume ?? -3, Number(spec.guidePitchVolume ?? -3).toFixed(2))),
    dtaProp("game_origin", dtaSymbol(sanitizeToken(spec.gameOrigin || "ugc_plus", "ugc_plus"))),
    dtaProp("encoding", dtaSymbol(spec.encoding === "latin1" ? "latin1" : "utf8")),
  ];
  if (album) rootItems.push(dtaProp("album_name", dtaString(album)));
  if (albumTrack !== null) rootItems.push(dtaProp("album_track_number", dtaNumber(albumTrack)));
  if (charter) rootItems.push(dtaProp("author", dtaString(charter)));
  if (soloParts.length) rootItems.push(dtaProp("solo", dtaList(...soloParts.map((part) => dtaSymbol(part)))));
  return serializeDta([dtaList(...rootItems)]);
}
