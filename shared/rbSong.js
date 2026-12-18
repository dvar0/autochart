// Rock Band song metadata mapping: rank tiers, genre labels, songs.dta to
// song.ini fields, and locating a song's files inside an STFS package.
// Sources:
//   https://milo.ipg.pw/index.php/Songs.dta
//   https://github.com/TheNathannator/GuitarGame_ChartFormats
//   https://rock-band-customs.gitlab.io/authoring-dtas.html
// Pure JavaScript, no Node APIs and no dependencies.

// verify against real files: per-instrument rank cutoffs for tiers 1..6.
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
  put("name", song.name);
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
