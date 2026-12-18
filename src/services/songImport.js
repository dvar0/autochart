import { chartSongMetadata, provenanceFromMetadata } from "../../shared/chartProvenance.js";
import {
  PROJECT_FILE, parseProjectFile, restoreProject, restoredSeparation, songStemFiles, stemSetOfTablesFile,
} from "../../shared/projectFile.js";
// Imports a Clone Hero song from a picked folder (a <input webkitdirectory>
// FileList). Browser mode persists Blobs in IndexedDB; Electron keeps selected
// media path-backed until the main process copies it into project storage.

import { parseChart } from "../lib/chart/parseChart.js";
import { midiToChart } from "../lib/chart/midiChart.js";
import { VOCALS_TRACK, bytesToBase64 } from "../../shared/chartMidi.js";
import { chartTiming } from "../../shared/partTracks.js";
import { readMidiVocals } from "../lib/chart/vocals.js";
import { buildPlayableTrack } from "../lib/chart/tempoMap.js";
import { DIFF } from "../data/difficultyMetadata.js";
import { t, tn } from "../i18n/index.js";
import { isVideoMedia, readMediaFileMetadata } from "./mediaMetadata.js";
import { buildSourceReplacementRecord } from "../pages/generate/sourceReplacement.js";
import { seedSeparation } from "./generation.js";
import { getStoredAssetSource, recordFromImport, saveSongRecord, updateSongRecord } from "./songLibrary.js";
import { MAX_MIX_SOURCES, mixSongStems } from "./stemMix.js";
import { decodeAudioFile } from "../../engine/web/audio.mjs";
import { STEM_SILENCE_PEAK, keepRealStems } from "../../shared/realStems.js";
import { isFiveLaneDrumChart } from "../../shared/fiveLaneDrums.js";

// In preference order when a stem has multiple encodings.
const AUDIO_EXTS = [".ogg", ".oga", ".ogx", ".opus", ".flac", ".wav", ".wave", ".m4a", ".aac", ".mp3", ".aiff", ".aif"];
const ART_STEMS = ["album", "albumart", "artwork", "cover", "coverart", "folder", "front"];
const BACKGROUND_STEMS = ["background", "bg", "stage", "venue"];
const VIDEO_STEMS = ["background", "bg", "video"];
const VIDEO_EXTS = [".mp4", ".webm", ".ogv"];
const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".gif", ".webp"];

function basename(file) {
  // webkitRelativePath is like "SongFolder/notes.chart".
  const path = file.webkitRelativePath || file.name;
  return path.split("/").pop().toLowerCase();
}

function extname(name) {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot);
}

function compactStem(name) {
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  return stem.replace(/[\s_.-]+/g, "");
}

function hasExt(name, exts) {
  return exts.some((e) => name.endsWith(e));
}

function namedLike(name, stems, exts) {
  if (!hasExt(name, exts)) return false;
  const stem = compactStem(name);
  return stems.some((s) => stem === s || stem.startsWith(s));
}

// Clone Hero folders hold the song's mix as song.<ext>, often next to its
// preview clip and the band's stems (guitar.ogg, drums_1.ogg, crowd.ogg...).
// A plain folder with several standard stems (a backing song.<ext> and/or
// instrument stems) is mixed into one full song; preview, crowd and unrelated
// audio are left out. A folder with only one standard stem falls back to it.
const MIX_FAMILY_ORDER = ["backing", "guitar", "rhythm", "bass", "keys", "vocals", "drums"];

function audioFormatRank(name) {
  return AUDIO_EXTS.indexOf(extname(name));
}

function isExcludedAudio(name) {
  const compact = compactStem(name);
  return /^(?:preview|crowd)/.test(compact) || /(?:preview|crowd)$/.test(compact);
}

// The family and suffix of a standard Clone Hero / YARG stem, or null for
// audio that isn't a standard multitrack file (a custom full mix).
function stemIdentity(name) {
  const compact = compactStem(name);
  if (/^(?:song|backing)(?:track)?$/.test(compact)) return { family: "backing", suffix: 0 };
  if (/^guitar$/.test(compact)) return { family: "guitar", suffix: 0 };
  if (/^(?:rhythm|rhythmguitar)$/.test(compact)) return { family: "rhythm", suffix: 0 };
  if (/^(?:bass|bassguitar)$/.test(compact)) return { family: "bass", suffix: 0 };
  if (/^(?:keys|keyboard|keyboards)$/.test(compact)) return { family: "keys", suffix: 0 };
  const vocals = compact.match(/^(?:vocals?)(\d*)$/);
  if (vocals) return { family: "vocals", suffix: vocals[1] ? Number(vocals[1]) : 0 };
  const drums = compact.match(/^(?:drums?)(\d*)$/);
  if (drums) return { family: "drums", suffix: drums[1] ? Number(drums[1]) : 0 };
  return null;
}

function stemKey(identity) {
  return identity.suffix ? `${identity.family}:${identity.suffix}` : identity.family;
}

function preferredStemName(identity, name) {
  const compact = compactStem(name);
  if (identity.family === "backing") return compact === "song" ? 0 : 1;
  if (identity.family === "drums") return compact === "drums" ? 0 : 1;
  if (identity.family === "vocals") return compact === "vocals" ? 0 : 1;
  return 0;
}

// Alternate encodings of one stem (guitar.ogg and guitar.wav) collapse to the
// preferred file; numbered stems (drums_1.ogg..drums_4.ogg, vocals_1/vocals_2)
// stay separate tracks that are summed together.
function compareDuplicateStems(a, b) {
  return audioFormatRank(a.name) - audioFormatRank(b.name)
    || preferredStemName(a, a.name) - preferredStemName(b, b.name)
    || a.name.localeCompare(b.name)
    || a.order - b.order;
}

function compareStems(a, b) {
  return MIX_FAMILY_ORDER.indexOf(a.family) - MIX_FAMILY_ORDER.indexOf(b.family)
    || a.suffix - b.suffix
    || a.name.localeCompare(b.name);
}

function compareCustomMixes(a, b) {
  return audioFormatRank(a.name) - audioFormatRank(b.name)
    || a.order - b.order;
}

// How a folder's audio becomes the project's full song:
//   { kind: "single", file, metadataFile } — one full mix / lone stem
//   { kind: "mix", files, metadataFile } — standard stems summed in order
// Metadata reads from the backing (song.*) when there is one, else the first
// file. Unrelated audio isn't picked as the song when standard stems exist.
export function folderAudioPlan(fileList) {
  const files = Array.from(fileList || []);
  const audio = [];
  files.forEach((file, order) => {
    const name = basename(file);
    if (!hasExt(name, AUDIO_EXTS) || isExcludedAudio(name)) return;
    const identity = stemIdentity(name);
    audio.push(identity
      ? { file, name, order, ...identity, key: stemKey(identity) }
      : { file, name, order, custom: true });
  });
  const byKey = new Map();
  for (const entry of audio) {
    if (!entry.key) continue;
    const prior = byKey.get(entry.key);
    if (!prior || compareDuplicateStems(entry, prior) < 0) byKey.set(entry.key, entry);
  }
  const stems = [...byKey.values()].sort(compareStems);
  const custom = audio.filter((entry) => entry.custom).sort(compareCustomMixes);
  const backing = stems.find((entry) => entry.family === "backing");
  if (stems.length >= 2) {
    const stemGroups = {};
    for (const entry of stems) {
      if (!stemGroups[entry.family]) stemGroups[entry.family] = [];
      stemGroups[entry.family].push(entry.file);
    }
    return {
      kind: "mix",
      files: stems.map((entry) => entry.file),
      metadataFile: (backing || stems[0]).file,
      stemGroups,
    };
  }
  if (stems.length === 1) {
    if (!backing && custom.length) {
      return { kind: "single", file: custom[0].file, metadataFile: custom[0].file };
    }
    return { kind: "single", file: stems[0].file, metadataFile: stems[0].file };
  }
  if (custom.length) {
    return { kind: "single", file: custom[0].file, metadataFile: custom[0].file };
  }
  return null;
}

// The directory's audio as the old single-file picker reads an Autochart
// export: its manifest, not the presence of part stems, decides how the song
// audio is put back together (song.ogg or song.* first, then any custom mix,
// then the guitar stem).
function songAudioFile(files) {
  const audio = files.filter((file) => hasExt(basename(file), AUDIO_EXTS));
  const stemOf = (file) => {
    const name = basename(file);
    return name.slice(0, -extname(name).length);
  };
  const NOT_THE_MIX = /^(preview|crowd|guitar|rhythm|bass|keys|backing|harmony|vocals(_\d+)?|drums(_\d+)?)$/;
  return audio.find((file) => basename(file) === "song.ogg")
    || audio.find((file) => stemOf(file) === "song")
    || audio.find((file) => !NOT_THE_MIX.test(stemOf(file)))
    || audio.find((file) => stemOf(file) === "guitar")
    || audio.find((file) => stemOf(file) !== "preview")
    || null;
}

function wavPeak(bytes) {
  if (!bytes || bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (at, length) => {
    let text = "";
    for (let i = 0; i < length; i += 1) text += String.fromCharCode(bytes[at + i]);
    return text;
  };
  if (ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") return null;
  let fmt = null;
  let dataOffset = 0;
  let dataLength = 0;
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = ascii(at, 4);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt " && body + 16 <= bytes.length) {
      fmt = {
        format: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      dataOffset = body;
      dataLength = Math.min(size, bytes.length - body);
      break;
    }
    at = body + size + (size & 1);
  }
  if (!fmt || !dataOffset || !dataLength || !fmt.channels) return null;
  let peak = 0;
  const take = (value) => {
    const abs = Math.abs(value);
    if (abs > peak) peak = abs;
  };
  if (fmt.format === 1) {
    if (fmt.bits === 8) {
      for (let i = dataOffset; i < dataOffset + dataLength; i += 1) take((bytes[i] - 128) / 128);
    } else if (fmt.bits === 16) {
      const end = dataOffset + dataLength - 1;
      for (let i = dataOffset; i < end; i += 2) take(view.getInt16(i, true) / 32768);
    } else if (fmt.bits === 24) {
      const end = dataOffset + dataLength - 2;
      for (let i = dataOffset; i < end; i += 3) {
        const value = bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16);
        take((value << 8 >> 8) / 8388608);
      }
    } else if (fmt.bits === 32) {
      const end = dataOffset + dataLength - 3;
      for (let i = dataOffset; i < end; i += 4) take(view.getInt32(i, true) / 2147483648);
    } else {
      return null;
    }
    return peak;
  }
  if (fmt.format === 3) {
    if (fmt.bits === 32) {
      const end = dataOffset + dataLength - 3;
      for (let i = dataOffset; i < end; i += 4) take(view.getFloat32(i, true));
      return peak;
    }
    if (fmt.bits === 64) {
      const end = dataOffset + dataLength - 7;
      for (let i = dataOffset; i < end; i += 8) take(view.getFloat64(i, true));
      return peak;
    }
  }
  return null;
}

async function defaultStemPeak(file) {
  try {
    const arrayBuffer = await file.arrayBuffer();
    const wav = wavPeak(new Uint8Array(arrayBuffer));
    if (wav !== null) return wav;
    if (typeof OfflineAudioContext === "undefined") return null;
    const decoded = await decodeAudioFile(arrayBuffer);
    let peak = 0;
    for (const channel of [decoded.left, decoded.right]) {
      for (let i = 0; i < channel.length; i += 1) {
        const abs = Math.abs(channel[i]);
        if (abs > peak) peak = abs;
      }
    }
    return peak;
  } catch {
    return null;
  }
}

// A text file as its byte order mark says: UTF-16 (little or big endian) or
// UTF-8, which is also what a file without one is read as.
async function fileText(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder("utf-8").decode(bytes.subarray(3));
  return new TextDecoder("utf-8").decode(bytes);
}

// A notes.chart's [Song] Offset set to the song.ini's delay (ms), as the
// games read it: a delay that isn't zero wins over the chart's own Offset.
function withIniDelay(chartText, ini) {
  const delay = Number(ini.delay);
  if (!Number.isFinite(delay) || !Math.trunc(delay)) return chartText;
  const offset = `  Offset = ${Math.trunc(delay) / 1000}`;
  const lines = chartText.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "[Song]");
  if (start < 0) return chartText;
  let open = start + 1;
  while (open < lines.length && lines[open].trim() !== "{") open += 1;
  let close = open + 1;
  while (close < lines.length && lines[close].trim() !== "}") close += 1;
  if (close >= lines.length) return chartText;
  const body = lines.slice(open + 1, close).filter((line) => !/^\s*Offset\s*=/i.test(line));
  return lines.slice(0, open + 1).concat(body, [offset], lines.slice(close)).join("\n");
}

// The notes.mid tracks the app doesn't open, kept with the song for its
// export (shared/vocalsExport.js keptMidiTracks), on the tempo map of the
// chart they were converted with.
function otherMidiTracks(converted, vocalsRead) {
  // Vocals the app reads are the song's own; ones it can't (lyrics with no
  // sung notes) stay as they came.
  const kept = (converted?.kept || []).filter((track) => !(vocalsRead && VOCALS_TRACK.test(track.name)));
  if ((!kept.length && !converted?.beat) || !converted.chartText) return null;
  const timing = chartTiming(converted.chartText);
  return {
    resolution: timing.resolution,
    tempos: timing.segments.map(({ tick, value }) => ({ tick, value })),
    offsetMs: timing.offsetMs,
    leadInMs: 0,
    beat: Boolean(converted.beat),
    tracks: kept.map(({ name, body }) => ({ name, data: bytesToBase64(body) })),
  };
}

// The song.ini details an export writes back unchanged: the preview start,
// the album track and the charters' difficulty tiers (song.ini key -> tier).
// The tiers go out only for parts the app didn't generate (shared/songIni.js).
export function importedIniDetails(ini) {
  const details = {};
  const preview = Number(ini.preview_start_time);
  if (Number.isFinite(preview) && preview > 0) details.previewStartMs = Math.round(preview);
  const albumTrack = Number(ini.album_track ?? ini.track);
  if (Number.isInteger(albumTrack) && albumTrack > 0) details.albumTrack = albumTrack;
  const tiers = {};
  for (const [key, value] of Object.entries(ini)) {
    if (!/^diff_[a-z_]+$/.test(key)) continue;
    const tier = Number(value);
    if (Number.isInteger(tier) && tier >= 0 && tier <= 6) tiers[key] = tier;
  }
  if (Object.keys(tiers).length) details.partTiers = tiers;
  return details;
}

// Minimal song.ini parser — just the [song] section key/values we care about.
export function parseSongIni(text) {
  const meta = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("[") || line.startsWith(";")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    // Clone Hero allows rich-text tags in names (<color=#00b300>Green</color>);
    // the app shows the plain words.
    meta[line.slice(0, eq).trim().toLowerCase()] = line.slice(eq + 1).replace(/<\/?(?:color|b|i|u|s|size|sub|sup|mark|alpha|lowercase|uppercase|smallcaps)(?:=[^>]*)?>/gi, "").trim();
  }
  return meta;
}

// A notes.mid that holds nothing the app plays but vocals still brings its
// beat map: a chart with only [Song] and [SyncTrack], so the song opens like
// any other and its vocals have a chart to land on when they export.
function timingOnlyChart(vocals, ini) {
  const field = (name, value) => (String(value ?? "").trim() ? `  ${name} = "${String(value).replace(/"/g, "")}"` : "");
  const song = [
    field("Name", ini.name), field("Artist", ini.artist), field("Charter", ini.charter),
    field("Album", ini.album), field("Year", ini.year), field("Genre", ini.genre),
  ].filter(Boolean);
  const bpms = (vocals.sync?.bpms || []).filter((item) => Number(item.bpm) > 0);
  const tempo = (item) => `  ${Math.max(0, Math.round(item.tick))} = B ${Math.round(item.bpm * 1000)}`;
  // Readers play 120 BPM until a chart's first tempo.
  const tempoLines = bpms.length
    ? [...(bpms[0].tick > 0 ? [tempo({ ...bpms[0], tick: 0 })] : []), ...bpms.map(tempo)]
    : ["  0 = B 120000"];
  const signatures = (vocals.sync?.timeSignatures || [])
    .filter((item) => Number(item.numerator) > 0)
    .map((item) => `  ${Math.max(0, Math.round(item.tick))} = TS ${Math.round(item.numerator)} ${Math.round(Math.log2(item.denominator || 4))}`);
  return [
    "[Song]", "{", ...song, `  Offset = ${(Number(ini.delay) || 0) / 1000}`, `  Resolution = ${Number(vocals.resolution) || 192}`, "}",
    "[SyncTrack]", "{", ...tempoLines, ...signatures, "}",
    "[Events]", "{", "}",
    "",
  ].join("\n");
}

// Extracts the playable pieces from a picked folder.
// Persistence stays path-backed in Electron. Playback bytes are loaded once,
// after the project is saved, by recordToImported(). mixStems: how a reopened
// export's part stems go back into its song audio (stemMix.js).
export async function importSongFolder(fileList, {
  difficulty = "expert",
  mixStems = mixSongStems,
  audioOverride = null,
  stemsOverride = null,
  measureStem = defaultStemPeak,
} = {}) {
  const files = Array.from(fileList);
  const warnings = [];

  const find = (pred) => files.find((f) => pred(basename(f)));

  const chartFile = find((n) => n === "notes.chart");
  const midFile = find((n) => n === "notes.mid" || n === "notes.midi");
  const iniFile = find((n) => n === "song.ini");
  const folderPlan = folderAudioPlan(files);
  const artFile = find((n) => namedLike(n, ART_STEMS, IMAGE_EXTS));

  // Background: Clone Hero songs may ship a video (video.mp4 / video.webm)
  // or a still image (background.png / bg.jpg). Video wins if both exist.
  const bgVideoFile = find((n) => namedLike(n, VIDEO_STEMS, VIDEO_EXTS));
  const bgImageFile = find((n) => namedLike(n, BACKGROUND_STEMS, IMAGE_EXTS));

  if (!chartFile && !midFile) throw new Error(t("No notes.chart or notes.mid found in the selected folder."));
  if (!folderPlan && !audioOverride) throw new Error(t("No audio file found in the selected folder."));

  const ini = iniFile ? parseSongIni(await fileText(iniFile)) : {};
  // A notes.mid holds pitched vocals (a .chart only holds lyrics), kept with
  // the song as its vocals part, and may be the song's only chart.
  const midBytes = midFile ? new Uint8Array(await midFile.arrayBuffer()) : null;
  let vocals = null;
  if (midBytes) {
    try {
      vocals = readMidiVocals(midBytes, { offset: (Number(ini.delay) || 0) / 1000 });
    } catch {
      vocals = null;
    }
  }
  // An Autochart export carries its project: every take comes back. One
  // whose vocals are sung ships a notes.mid, and the project holds its chart.
  const projectFile = find((n) => n === PROJECT_FILE);
  const project = projectFile ? parseProjectFile(await projectFile.text()) : null;
  if (projectFile && !project) warnings.push(t("{file} couldn't be read, so only the chart was opened.", { file: PROJECT_FILE }));
  // An Autochart export's manifest is authoritative: it alone decides whether
  // its audio is whole or needs its part stems put back. Plain folders use
  // the standard multitrack plan above.
  let audioPlan = folderPlan;
  let audioFile = folderPlan
    ? folderPlan.kind === "single" ? folderPlan.file : folderPlan.metadataFile
    : audioOverride?.file || audioOverride?.blob || null;
  if (audioOverride) {
    audioFile = audioOverride.file || audioOverride.blob;
    audioPlan = folderPlan || { kind: "override", file: audioFile, metadataFile: audioFile };
  }
  if (project) {
    audioFile = songAudioFile(files);
    audioPlan = { kind: "single", file: audioFile, metadataFile: audioFile };
  }
  let restore = null;
  let chartText = chartFile ? withIniDelay(await fileText(chartFile), ini) : "";
  if (project) {
    restore = await restoreProject(project, chartFile ? chartText : null);
    if (!chartFile) {
      chartText = restore.project.versions.find((v) => v.id === restore.activeVersionId)?.chart?.text || restore.project.chart?.text || "";
    }
  }

  // A notes.mid comes in as the .chart it would have been. Clone Hero and
  // YARG read a folder's notes.mid over its notes.chart, and so does this
  // (an Autochart export's project brings its own chart back instead). Tracks
  // the app can't open are kept with the song for its export.
  let otherTracks = null;
  if (midBytes && !project) {
    let converted = { chartText: "", skipped: [], kept: [] };
    try {
      converted = midiToChart(midBytes, { ini });
    } catch {
      /* not a notes.mid it can read: its notes.chart, else the check below refuses it */
    }
    // A notes.mid with nothing but its vocals still opens, on the timing its
    // vocals carry.
    const midText = converted.chartText || (vocals ? timingOnlyChart(vocals, ini) : "");
    if (midText || !chartText) {
      chartText = midText;
      otherTracks = otherMidiTracks({ ...converted, chartText: midText }, Boolean(vocals));
      if (converted.skipped.length) {
        warnings.push(t("The notes.mid has {parts}, which Autochart can't open yet. They stay in the song and go back into its export.", { parts: converted.skipped.join(", ") }));
      }
    }
  }

  // The song opens on its guitar chart, empty when it has none: a chart of
  // drums, bass or vocals alone is as playable as one with guitar.
  const fiveLaneHint = /^(?:1|true|yes|on)$/i.test(String(ini.five_lane_drums ?? "").trim());
  const chart = chartText ? parseChart(chartText, { fiveLaneDrums: fiveLaneHint ? true : null }) : null;
  const partCount = chart
    ? Object.keys(chart.tracks).length + Object.keys(chart.drumTracks).length + Object.keys(chart.bassTracks).length
    : 0;
  // A reopened export's drums, bass and vocals takes come back from its
  // project (its final chart has only the timing when it has no guitar).
  const restoredParts = Object.values(restore?.project.parts || {})
    .some((part) => (Array.isArray(part?.takes) && part.takes.length > 0) || part?.imported?.lines?.length > 0);
  if (!chart || (!partCount && !vocals && !restoredParts)) {
    throw new Error(midBytes && !chartFile
      ? t("The notes.mid in this folder has no notes Autochart can open.")
      : t("This song has no part Autochart can open."));
  }

  // Pick the requested difficulty, else the hardest available. Charts often
  // keep an empty section for a difficulty nobody charted. A chart with no
  // guitar part keeps the requested one: its guitar track is empty either way.
  const charted = Object.keys(chart.tracks).filter((d) => chart.tracks[d].notes.length);
  const available = charted.length ? charted : Object.keys(chart.tracks);
  let chosen = difficulty;
  if (available.length && !available.includes(chosen)) {
    chosen = ["expert", "hard", "medium", "easy"].find((d) => available.includes(d)) || available[0];
    warnings.push(t("No {missing} chart, so {used} is shown.", { missing: DIFF[difficulty]?.name || difficulty, used: DIFF[chosen]?.name || chosen }));
  }
  const track = buildPlayableTrack(chart, chosen);

  const mediaInfo = audioOverride?.mediaInfo || await readMediaFileMetadata(audioFile);
  const albumBlob = artFile || mediaInfo.albumBlob || null;
  if (!albumBlob) warnings.push(t("No album art found."));

  let background = null;
  if (bgVideoFile) {
    background = { type: "video" };
  } else if (bgImageFile) {
    background = { type: "image" };
  }

  if (restore) {
    restore.tables = files
      .map((f) => ({ stemSet: stemSetOfTablesFile(basename(f)), file: f }))
      .filter(({ stemSet }) => stemSet && project.tables?.[stemSet]);
    if (restore.dropped) {
      warnings.push(tn(
        restore.dropped,
        "{count} take was made with more lead-in than this export's audio holds and couldn't be brought back. Exports from this version keep every take.",
        "{count} takes were made with more lead-in than this export's audio holds and couldn't be brought back. Exports from this version keep every take.",
      ));
    }
  }

  // A plain standard multitrack folder (Clone Hero / YARG stems, with or
  // without a backing song.<ext>) is summed into the project's full song.
  // Never silently keep one instrument when the mix fails.
  let audioBlob = audioOverride?.blob || (audioPlan.kind === "mix" ? null : audioFile);
  if (audioPlan.kind === "mix" && !audioOverride?.blob) {
    const names = audioPlan.files.map(basename);
    if (audioPlan.files.length > MAX_MIX_SOURCES) {
      throw new Error(t(
        "This song folder has too many audio tracks to mix ({count}). Autochart can mix up to {max} tracks at once. Remove or merge extra tracks and try again.",
        { count: audioPlan.files.length, max: MAX_MIX_SOURCES },
      ));
    }
    let mixed = null;
    let mixFailure = null;
    try {
      mixed = await mixStems(audioPlan.files[0], audioPlan.files.slice(1));
    } catch (error) {
      mixFailure = error;
    }
    if (!mixed) {
      if (mixFailure) console.warn("[import] Could not mix the song's audio tracks:", mixFailure);
      const error = new Error(t(
        "Couldn't mix this song folder's audio tracks ({files}) into one song. Check that each file is valid audio, then try again.",
        { files: names.join(", ") },
      ));
      if (mixFailure) error.cause = mixFailure;
      throw error;
    }
    audioBlob = mixed;
  }

  // An export made with part stems holds the song minus them as its song
  // audio: they go back in, and the separation it carries fits again. If they
  // can't, the project keeps what's there and separates on its next run.
  const songStems = project ? songStemFiles(project, files.map(basename)) : null;
  if (songStems) {
    let mixed = null;
    if (!songStems.missing.length) {
      try {
        mixed = await mixStems(audioFile, songStems.stems.map((name) => files.find((file) => basename(file) === name)));
      } catch (error) {
        console.warn("[import] Could not put the part stems back into the song:", error);
      }
    }
    if (mixed) {
      audioBlob = mixed;
    } else {
      restore.tables = [];
      warnings.push(t("The parts this export saved as their own files couldn't be put back into the song, so its audio is missing them."));
    }
  }

  // Real stems stay as the original files import brought; for a standard
  // multitrack folder the originals are kept (silent ones dropped) alongside
  // the mixed song.
  let stemsMeta = stemsOverride?.meta || null;
  let stemBlobs = stemsOverride?.blobs || null;
  if (!stemsOverride && audioPlan.kind === "mix" && !project && folderPlan?.stemGroups) {
    const levels = [];
    const keptFiles = {};
    for (const [key, groupFiles] of Object.entries(folderPlan.stemGroups)) {
      const audible = [];
      let peak = 0;
      for (const file of groupFiles) {
        const measured = await measureStem(file);
        const isAudible = measured === null || measured >= STEM_SILENCE_PEAK;
        if (!isAudible) continue;
        audible.push(file);
        if (measured === null) peak = Math.max(peak, 1);
        else peak = Math.max(peak, measured);
      }
      if (audible.length) {
        keptFiles[key] = audible;
        levels.push({ id: key, peak });
      }
    }
    const keptKeys = keepRealStems(levels);
    if (keptKeys.length) {
      const filesMeta = {};
      const groups = {};
      for (const key of keptKeys) {
        groups[key] = keptFiles[key];
        filesMeta[key] = keptFiles[key].map((file) => ({ name: file.name || `${key}.ogg` }));
      }
      stemsMeta = { origin: "folder-import", stems: filesMeta };
      stemBlobs = groups;
    }
  }

  if (!stemsMeta && project?.realStems?.length && Array.isArray(project.realStems)) {
    const stemFilesMeta = {};
    const stemFileBlobs = {};
    const audioFiles = files.filter((file) => hasExt(basename(file), AUDIO_EXTS));
    for (const key of project.realStems) {
      const pattern = key === "backing" || key === "other"
        ? /^(?:song|backing)(?:_\d+)?\.(?:ogg|wav|flac|mp3|opus)$/
        : new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:_\\d+)?\\.(?:ogg|wav|flac|mp3|opus)$`);
      const matches = audioFiles.filter((file) => pattern.test(basename(file)));
      if (!matches.length) continue;
      stemFilesMeta[key] = matches.map((file) => ({ name: file.name }));
      stemFileBlobs[key] = matches;
    }
    if (Object.keys(stemFilesMeta).length) {
      stemsMeta = { origin: "folder-import", stems: stemFilesMeta };
      stemBlobs = stemFileBlobs;
    }
  }

  // The song's length is its audio's (read with the file's tags above), as
  // for a generated song, then its song.ini song_length. Without either, the
  // chart's end: the guitar's last note, else whatever part charts the most
  // of it, then the vocals' last note (a vocals-only notes.mid has neither
  // guitar nor drums). A zero here becomes no song.ini song_length.
  const lastPartTick = (chart) => {
    let end = 0;
    for (const tracks of [chart.drumTracks, chart.bassTracks]) {
      for (const partTrack of Object.values(tracks || {})) {
        const last = partTrack.notes[partTrack.notes.length - 1];
        if (last) end = Math.max(end, last.tick + last.sustain);
      }
    }
    return end;
  };
  const lastVocalTick = (vocals) => {
    let end = 0;
    for (const line of vocals?.lines || []) {
      for (const note of line.notes || []) {
        end = Math.max(end, (Number(note[0]) || 0) + Math.max(0, Number(note[1]) || 0));
      }
    }
    return end;
  };
  const iniLengthSec = Number(ini.song_length) > 0 ? Number(ini.song_length) / 1000 : 0;
  const durationSec = (Number(mediaInfo.durationSec) > 0 ? Number(mediaInfo.durationSec) : 0)
    || iniLengthSec
    || (track.notes.length
      ? track.notes[track.notes.length - 1].endTime
      : track.tempoMap.tickToSeconds(Math.max(lastPartTick(chart), lastVocalTick(vocals))));

  const meta = {
    title: ini.name || chart.song.name || mediaInfo.meta.title || "Unknown",
    artist: ini.artist || chart.song.artist || mediaInfo.meta.artist || "Unknown",
    album: ini.album || mediaInfo.meta.album || "",
    year: ini.year || mediaInfo.meta.year || "",
    genre: ini.genre || chart.song.genre || mediaInfo.meta.genre || "",
    chartProvenance: provenanceFromMetadata({ ...chartSongMetadata(chartText), ...ini }, chartText),
    charter: ini.charter || chart.song.charter || "",
    difficulty: chosen,
    availableDifficulties: available,
    noteCount: track.notes.length,
    durationSec,
    ...importedIniDetails(ini),
    fiveLaneDrums: fiveLaneHint || isFiveLaneDrumChart(chartText),
  };

  return {
    track,
    meta,
    audioBuffer: null,
    background,
    warnings,
    restore,
    // Raw, structured-cloneable pieces for persisting to the song library.
    // (File objects are Blobs, so they store directly in IndexedDB.)
    chartText,
    vocals,
    otherTracks,
    audioBlob,
    albumBlob,
    backgroundBlob: bgVideoFile || bgImageFile || null,
    ...(stemsMeta ? { stems: stemsMeta, stemBlobs } : {}),
  };
}

// Saves an imported folder as a project. A restored Autochart project also
// gets its separation back from the mel tables it carried; without them (or
// when they don't fit the models here) the song separates on its next run.
export async function saveImportedSong(result) {
  const saved = await saveSongRecord(recordFromImport(result));
  const tables = result.restore?.tables || [];
  if (!tables.length) return saved;
  try {
    const separation = await seedSeparation({
      audioFile: result.audioBlob,
      audioSource: await getStoredAssetSource(saved.id, saved.assets?.audio),
      tables: await Promise.all(tables.map(async ({ stemSet, file }) => ({
        stemSet,
        bytes: new Uint8Array(await file.arrayBuffer()),
      }))),
    });
    if (separation && Object.keys(separation.stemSets || {}).length) {
      return await updateSongRecord(saved.id, { sourceArtifacts: { demucs: restoredSeparation(separation) } });
    }
  } catch {
    /* separates on the next run */
  }
  return saved;
}

// Saves a song's audio or video as a project with no chart yet, ready to
// generate from the Library.
export async function saveMediaSong(file) {
  const mediaInfo = await readMediaFileMetadata(file, { skipVideoThumbnail: true });
  return saveSongRecord(buildSourceReplacementRecord({
    file,
    mediaInfo,
    backgroundType: isVideoMedia(file) ? "video" : null,
  }));
}

// Imports songs (from droppedItems.js: song folders, or { name, file } for a
// loose audio or video file) one at a time, saving each as it lands, so a
// stopped or failed run keeps what it finished. Returns the saved projects'
// ids and titles and why any song failed. onImported also gets the song it
// came from.
export async function importSongFolders(folders, { onProgress, onImported, shouldStop } = {}) {
  const imported = [];
  const failed = [];
  for (const [index, folder] of folders.entries()) {
    if (shouldStop?.()) break;
    onProgress?.({ done: index, total: folders.length, name: folder.name });
    try {
      let saved;
      if (folder.rbSource) {
        const { importRbSongEntry } = await import("./rbImport.js");
        saved = await saveImportedSong(await importRbSongEntry(folder.rbSource));
      } else if (folder.file) {
        saved = await saveMediaSong(folder.file);
      } else {
        saved = await saveImportedSong(await importSongFolder(folder.files));
      }
      const project = { id: saved.id, title: saved.meta?.title || folder.name };
      imported.push(project);
      onImported?.(project, folder, saved);
    } catch (error) {
      failed.push({ name: folder.name || "Song", message: error?.message || String(error) });
    }
  }
  return { imported, failed, stopped: imported.length + failed.length < folders.length };
}
