// Clone Hero / YARG export for the browser version: the same song folder the
// desktop app writes (notes.chart, song.ini, audio, art), downloaded as one
// .sng (or a .zip, per Settings) or, where the browser can write to folders,
// saved straight into one.
// There is no FFmpeg here, so audio the games can't read is written as WAV and
// media is copied as-is instead of converted.

import { exportChartMetadata } from "../../shared/chartProvenance.js";
import { buildSongIni } from "../../shared/songIni.js";
import { withPartTracks } from "../../shared/partTracks.js";
import { exportNotesFile } from "../../shared/vocalsExport.js";
import { t } from "../i18n/index.js";
import { decodeAudioFile, stereoAt } from "../../engine/web/audio.mjs";
import { loadMelTables } from "../../engine/web/stemStore.mjs";
import {
  audioLeadInMs, buildProjectFile, delayChart, exportableTables, isProjectFileName, PROJECT_FILE, separationForVersion, tablesFileName, versionLeadInMs,
} from "../../shared/projectFile.js";
import { SPLIT_RATE, chartedStems, separationLeadInMs } from "../../shared/stemSplit.js";
import { mixMoggAudioBufferMulti, parseMoggHeader, rbStemMapMixPlan } from "../../shared/rbMogg.js";
import StemSplitWorker from "./stemSplit.worker.js?worker&inline";
import { buildSng, iniToSngMetadata } from "../../shared/sng.js";
import { exportCover } from "../lib/coverArt/exportCover.js";
import { count } from "./usageCounts.js";
import { exportCounts } from "../../shared/usageFields.js";
import { getAppSettings } from "../services/appSettings.js";
import { exportTiers } from "../services/ratings.js";
import { getSongRecord } from "../services/songLibrary.js";

const GAME_AUDIO = new Set(["ogg", "mp3", "opus", "wav"]);

// One `exported` count for the song, and one `take_exported` per filled slot
// (shared/usageFields.js exportCounts reads the same slots the export writes).
function countExport(record, format) {
  const counts = exportCounts(record, { format });
  count("exported", counts.exported);
  for (const take of counts.takes) count("take_exported", take);
}
// The files an export writes under one of their names (as the desktop
// export's CLONE_HERO_ASSET_NAMES). Saving again replaces them all, so a
// file from an earlier save (song.ogg next to a new song.wav, or a part stem
// from a "Mute a part on a miss" save) can't linger.
const MANAGED_FILE = /^(?:notes\.(?:chart|mid|midi)|song\.(?:ini|ogg|mp3|opus|wav|flac|m4a|aac|aiff?|mp4)|(?:guitar|bass|drums|vocals|keys|rhythm)(?:_\d+)?\.(?:ogg|wav)|album\.(?:png|jpe?g)|background\.(?:png|jpe?g|webp|mp4)|video\.(?:mp4|webm|ogv))$/i;
const VIDEO = new Set(["webm", "mp4"]);

function extOf(name = "", mime = "") {
  const fromName = /\.([a-z0-9]+)$/i.exec(String(name))?.[1]?.toLowerCase();
  if (fromName && fromName !== "bin") return fromName;
  const sub = String(mime).split("/")[1] || "";
  return { mpeg: "mp3", "x-wav": "wav", wave: "wav", jpeg: "jpg", "x-flac": "flac" }[sub] || sub.split(";")[0];
}

function safeFolderName(value) {
  // eslint-disable-next-line no-control-regex
  return String(value).replace(/[<>:"/\\|?*\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 120) || "song";
}

export function cloneHeroFolderName(meta = {}, { copy = false } = {}) {
  const title = String(meta.title || "song").trim();
  const artist = String(meta.artist || "").trim();
  const base = artist && title ? `${artist} - ${title}` : title;
  return safeFolderName(copy ? `${base} (Autochart)` : base);
}

function wavFromDecoded({ left, right, sampleRate }) {
  const frames = left.length;
  const buffer = new ArrayBuffer(44 + frames * 4);
  const view = new DataView(buffer);
  const text = (at, s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(at + i, s.charCodeAt(i)); };
  text(0, "RIFF"); view.setUint32(4, 36 + frames * 4, true); text(8, "WAVE");
  text(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 2, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 4, true); view.setUint16(32, 4, true); view.setUint16(34, 16, true);
  text(36, "data"); view.setUint32(40, frames * 4, true);
  const pcm = new Int16Array(buffer, 44, frames * 2);
  for (let i = 0; i < frames; i += 1) {
    pcm[2 * i] = Math.max(-1, Math.min(1, left[i])) * 0x7fff;
    pcm[2 * i + 1] = Math.max(-1, Math.min(1, right[i])) * 0x7fff;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

// Lead-in silence goes in front of the song's own audio, so the padded copy a
// run stored in this browser isn't needed (it may have been cleared).
function withLeadIn({ left, right, sampleRate }, leadInMs) {
  const pad = Math.round((leadInMs / 1000) * sampleRate);
  const padded = (channel) => {
    const out = new Float32Array(pad + channel.length);
    out.set(channel, pad);
    return out;
  };
  return { left: padded(left), right: right === left ? padded(left) : padded(right), sampleRate };
}

async function songAudio(record, leadInMs) {
  const blob = record._blobs?.audio;
  if (!blob) throw new Error(t("Add song audio before exporting to Clone Hero / YARG."));
  const ext = extOf(record.assets?.audio || blob.name, blob.type);
  if (!leadInMs && GAME_AUDIO.has(ext)) return { name: `song.${ext}`, data: blob };
  const decoded = await decodeAudioFile(await blob.arrayBuffer());
  return { name: "song.wav", data: wavFromDecoded(leadInMs ? withLeadIn(decoded, leadInMs) : decoded) };
}

async function decodeOggChannels(bytes, channels, sampleRate) {
  const Context = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!Context) throw new Error("No OfflineAudioContext");
  const arrayBuffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const context = new Context(Math.min(32, Math.max(2, channels)), 1, sampleRate || 44100);
  const buffer = await context.decodeAudioData(arrayBuffer);
  if (buffer.numberOfChannels < channels) throw new Error("Multichannel decode failed");
  return buffer;
}

function stemDestBase(key, entries, index, entry) {
  if (key === "backing" || key === "other") return entries.length === 1 ? "song" : `song_${index + 1}`;
  const originalBase = String(entry?.name || "").replace(/\.[^.]+$/, "").split("/").pop().toLowerCase();
  if (/^(?:drums|vocals)_\d+$/.test(originalBase)) return originalBase;
  if (entries.length === 1) return key;
  return `${key}_${index + 1}`;
}

function paddedAndPanned(left, right, leadInMs, sampleRate) {
  return withLeadIn({ left, right, sampleRate }, leadInMs);
}

async function realFolderStemAudio(record, leadInMs) {
  const declaration = record.assets.stems;
  const blobs = record._blobs?.stems || {};
  const files = [];
  const stems = [];
  let wroteSong = false;
  const usedNames = new Set();
  for (const [key, entries] of Object.entries(declaration.stems || {})) {
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const blob = Array.isArray(blobs[key]) ? blobs[key][index] : null;
      if (!blob) throw new Error(`Missing stored stem ${key}`);
      let destBase = stemDestBase(key, entries, index, entry);
      if (usedNames.has(destBase)) destBase = `${destBase}_${index + 1}`;
      usedNames.add(destBase);
      const ext = extOf(entry.name || blob.name, blob.type);
      if (!leadInMs && GAME_AUDIO.has(ext)) {
        files.push({ name: `${destBase}.${ext}`, data: blob });
      } else {
        const decoded = await decodeAudioFile(await blob.arrayBuffer());
        const audio = leadInMs ? withLeadIn(decoded, leadInMs) : decoded;
        files.push({ name: `${destBase}.wav`, data: wavFromDecoded(audio) });
      }
      if (destBase === "song") wroteSong = true;
    }
    if (!["backing", "other"].includes(key)) stems.push(key);
  }
  if (!wroteSong) {
    const mixBlob = record._blobs?.audio;
    if (!mixBlob) throw new Error("Missing song audio");
    const decoded = await decodeAudioFile(await mixBlob.arrayBuffer());
    const zero = { left: new Float32Array(decoded.left.length), right: new Float32Array(decoded.left.length), sampleRate: decoded.sampleRate };
    const audio = leadInMs ? withLeadIn(zero, leadInMs) : zero;
    files.push({ name: "song.wav", data: wavFromDecoded(audio) });
  }
  return { files, stems, realStems: Object.keys(declaration.stems || {}) };
}

async function realMoggStemAudio(record, leadInMs) {
  const declaration = record.assets.stems;
  const sourceBlob = record._blobs?.stems?.source;
  if (!sourceBlob) throw new Error("Missing stored Rock Band audio");
  const headBytes = new Uint8Array(await sourceBlob.slice(0, 4096).arrayBuffer());
  const header = parseMoggHeader(headBytes);
  const channels = header.channels || declaration.map?.channelCount || 0;
  const sampleRate = header.sampleRate || 44100;
  if (!channels) throw new Error("Unknown channel count");
  const sourceBytes = new Uint8Array(await sourceBlob.arrayBuffer());
  const audioBuffer = await decodeOggChannels(sourceBytes, channels, sampleRate);
  const exportPlan = rbStemMapMixPlan(declaration.map);
  const built = mixMoggAudioBufferMulti(audioBuffer, exportPlan, { ffmpegOrder: true });
  const mixBlob = record._blobs?.audio;
  if (!mixBlob) throw new Error("Missing song audio");
  const decodedMix = await decodeAudioFile(await mixBlob.arrayBuffer());
  const fullMix = decodedMix.sampleRate === built.mix.sampleRate
    ? decodedMix
    : { ...stereoAt(decodedMix, built.mix.sampleRate), sampleRate: built.mix.sampleRate };
  const frames = Math.max(fullMix.left.length, built.mix.left.length);
  const restLeft = new Float32Array(frames);
  const restRight = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    const fmL = i < fullMix.left.length ? fullMix.left[i] : 0;
    const fmR = i < fullMix.right.length ? fullMix.right[i] : 0;
    restLeft[i] = fmL - (i < built.mix.left.length ? built.mix.left[i] : 0);
    restRight[i] = fmR - (i < built.mix.right.length ? built.mix.right[i] : 0);
  }
  const files = [];
  const stemIds = [];
  for (const [id, stem] of Object.entries(built.stems)) {
    const audio = paddedAndPanned(stem.left, stem.right, leadInMs, built.mix.sampleRate);
    files.push({ name: `${id}.wav`, data: wavFromDecoded(audio) });
    stemIds.push(id);
  }
  const rest = paddedAndPanned(restLeft, restRight, leadInMs, built.mix.sampleRate);
  files.push({ name: "song.wav", data: wavFromDecoded(rest) });
  return { files, stems: stemIds, realStems: Object.keys(declaration.map?.stems || {}) };
}

async function realStemAudioFiles(record, leadInMs) {
  const declaration = record.assets?.stems;
  if (!declaration) return null;
  if (declaration.origin === "folder-import") return realFolderStemAudio(record, leadInMs);
  if (declaration.origin === "rb-mogg") return realMoggStemAudio(record, leadInMs);
  return null;
}

// ----- part stems ("Mute a part on a miss") -----

// The split runs off the main thread (stemSplit.worker.js). Where workers
// can't start (test bundles), the caller falls back to plain song audio.
let splitWorker = null;
let splitNextId = 1;
const splitPending = new Map();

function stemSplitWorker() {
  if (!splitWorker) {
    splitWorker = new StemSplitWorker();
    splitWorker.onmessage = ({ data }) => {
      const job = splitPending.get(data.id);
      if (!job) return;
      splitPending.delete(data.id);
      if (data.error) job.reject(new Error(data.error));
      else job.resolve(data);
    };
    splitWorker.onerror = (event) => {
      event.preventDefault?.();
      splitWorker.terminate();
      splitWorker = null;
      for (const job of splitPending.values()) job.reject(new Error(event.message || "The stem split stopped."));
      splitPending.clear();
    };
  }
  return splitWorker;
}

// The song decoded at the split's rate with the export's lead-in in front —
// as the tables saw it — split into the charted parts' stems and the rest.
// Null when the setting has nothing to work with: no sung vocals or part in
// the chart, no separation at the audio's lead-in, no tables in this browser.
async function splitExportAudio(record, version, leadInMs, { chartText, parts, sungVocals }) {
  const stems = chartedStems({ chartText, parts, sungVocals });
  const separation = separationForVersion(record, version, leadInMs);
  if (!stems.length || !separation || separationLeadInMs(separation) !== leadInMs) return null;
  const tables = [];
  for (const { stemSet, path } of exportableTables(record, version)) {
    const bytes = path.startsWith("opfs:") ? await loadMelTables(path.slice("opfs:".length)) : null;
    if (bytes) tables.push([stemSet, bytes]);
  }
  if (!tables.length) return null;
  const blob = record._blobs?.audio;
  if (!blob) return null;
  const decoded = await decodeAudioFile(await blob.arrayBuffer());
  const { left, right } = withLeadIn({ ...stereoAt(decoded, SPLIT_RATE), sampleRate: SPLIT_RATE }, leadInMs);
  const id = splitNextId++;
  const worker = stemSplitWorker();
  return new Promise((resolve, reject) => {
    splitPending.set(id, { resolve, reject });
    worker.postMessage(
      { type: "split", id, left, right, tables, stems },
      [left.buffer, right.buffer, ...tables.map(([, bytes]) => bytes.buffer)]
    );
  });
}

// The files of a stem export: the song minus its stems, then one file per
// part. Games play every file at once and turn a part's own down on a miss.
function stemAudioFiles(split) {
  const files = [{ name: "song.wav", data: wavFromDecoded({ ...split.rest, sampleRate: SPLIT_RATE }) }];
  for (const [name, audio] of Object.entries(split.stems)) {
    files.push({ name: `${name}.wav`, data: wavFromDecoded({ ...audio, sampleRate: SPLIT_RATE }) });
  }
  return files;
}

// The files of a song's Clone Hero folder for one chart version.
export async function cloneHeroFiles(songId, versionId = null) {
  const record = await getSongRecord(songId);
  if (!record) throw new Error(t("This project is gone from the library."));
  const versions = Array.isArray(record.versions) ? record.versions : [];
  const requested = versionId ? versions.find((v) => v.id === versionId) : null;
  const active = versions.find((v) => v.id === record.settings?.activeVersionId);
  const version = requested || active || versions.find((v) => v.chart?.text) || null;
  const chartText = version?.chart?.text || record.chart?.text || "";
  if (!chartText) throw new Error(t("This take has no chart data."));
  // The audio holds the longest lead-in any take was charted with, so the
  // project file can bring every take back; this take moves later by the rest.
  const takeLeadInMs = versionLeadInMs(version);
  // The drums and bass in their final slots join the chart.
  const merged = withPartTracks(chartText, record, takeLeadInMs);
  const exported = exportChartMetadata(
    version ? { ...version, chart: { ...version.chart, text: merged.chartText } } : { ...record, chart: { text: merged.chartText } },
    record.meta, versions, merged.parts
  );
  const versionMeta = version?.meta || {};
  const leadInMs = audioLeadInMs(record, version);
  const exportedChartText = delayChart(exported.chartText, leadInMs - takeLeadInMs).chartText;

  // Sung vocals make the chart a notes.mid; otherwise the words go in the .chart.
  const notesFile = exportNotesFile(exportedChartText, record, leadInMs);
  const files = [{ name: notesFile.name, data: new Blob([notesFile.data], { type: notesFile.name.endsWith(".mid") ? "audio/midi" : "text/plain" }) }];
  // Real stems (stored originals): export them whenever the project has them,
  // whatever the "Mute a part on a miss" setting says. A browser that can't
  // decode a stored multichannel Ogg falls back to the full mix alone.
  const hasStoredStems = Boolean(record.assets?.stems);
  let storedStems = null;
  if (hasStoredStems) {
    storedStems = await realStemAudioFiles(record, leadInMs).catch(() => null);
  }
  let songStems = [];
  let realStems = [];
  if (storedStems) {
    files.push(...storedStems.files);
    songStems = storedStems.stems || [];
    realStems = storedStems.realStems || [];
  } else {
    // "Mute a part on a miss": each charted part's sound as its own file and
    // the song as itself minus them; anything that can't line up (the setting,
    // the separation, a decode the browser can't do) exports song audio alone.
    let stemAudio = null;
    if (!hasStoredStems && (await getAppSettings().catch(() => ({}))).exportStems === true) {
      stemAudio = await splitExportAudio(record, version, leadInMs, {
        chartText: exportedChartText,
        parts: merged.parts,
        sungVocals: notesFile.sungVocals === true,
      }).catch(() => null);
    }
    if (stemAudio) {
      files.push(...stemAudioFiles(stemAudio));
      songStems = Object.keys(stemAudio.stems);
    } else {
      files.push(await songAudio(record, leadInMs));
    }
  }
  // Square art for the games: wide covers cropped, missing ones generated.
  const album = record._blobs?.albumArt;
  const cover = await exportCover(album, record.meta).catch(() => null);
  if (cover) {
    files.push({ name: cover.name, data: cover.blob });
  } else if (album) {
    const ext = extOf(record.assets?.albumArt || album.name, album.type);
    files.push({ name: /^(jpe?g|webp|gif)$/.test(ext) ? "album.jpg" : "album.png", data: album });
  }
  const resources = {
    proDrums: merged.parts.drums.difficulties.length > 0 && !merged.parts.drums.orange && !merged.parts.drums.fiveLane,
    fiveLane: Boolean(merged.parts.drums.fiveLane),
    // An imported song's preview start and tiers (shared/songIni.js).
    leadInMs,
    parts: merged.parts,
    chartText: exported.chartText,
    tiers: await exportTiers(songId, versionId),
    ...notesFile.ini,
  };
  const bg = record._blobs?.background;
  const bgBlob = bg?.blob || bg;
  if (bgBlob instanceof Blob) {
    const type = bg.type === "video" || String(bgBlob.type).startsWith("video/") ? "video" : "image";
    const ext = extOf(record.assets?.background?.file || bgBlob.name, bgBlob.type);
    if (type === "video" && VIDEO.has(ext)) {
      resources.video = `video.${ext}`;
      // The exported audio has the lead-in silence; the video doesn't.
      resources.videoStartTime = leadInMs > 0 ? -leadInMs : 0;
      files.push({ name: resources.video, data: bgBlob });
    } else if (type === "image") {
      resources.background = /^(jpe?g|webp|gif)$/.test(ext) ? "background.jpg" : "background.png";
      files.push({ name: resources.background, data: bgBlob });
    }
  }
  const durationSec = Number(versionMeta.durationSec) > 0
    ? Number(versionMeta.durationSec) + (leadInMs - takeLeadInMs) / 1000
    : Number(record.meta?.durationSec || 0) + leadInMs / 1000;
  files.push({ name: "song.ini", data: new Blob([buildSongIni({ ...exported.meta, durationSec }, resources)], { type: "text/plain" }) });
  // The project, and its separation as mel tables, so opening the folder
  // brings every take back without separating the song again.
  const stemSets = [];
  for (const { stemSet, path } of exportableTables(record, version)) {
    const bytes = path.startsWith("opfs:") ? await loadMelTables(path.slice("opfs:".length)) : null;
    if (!bytes) continue;
    stemSets.push(stemSet);
    files.push({ name: tablesFileName(stemSet), data: new Blob([bytes], { type: "application/octet-stream" }) });
  }
  const projectJson = await buildProjectFile(record, {
    version,
    chartText: notesFile.name === "notes.chart" ? notesFile.data : exportedChartText,
    stemSets,
    songStems,
    realStems,
  });
  files.push({ name: PROJECT_FILE, data: new Blob([projectJson], { type: "application/json" }) });
  return { record, versionId: version?.id || null, files };
}

// ----- a store-only zip (the media is already compressed) -----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function zipBlob(folder, files) {
  const encoder = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const file of files) {
    const name = encoder.encode(`${folder}/${file.name}`);
    const data = new Uint8Array(await file.data.arrayBuffer());
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, 0, true); // stored
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    parts.push(local.buffer, name, data);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint16(12, dosTime, true);
    entry.setUint16(14, dosDate, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, data.length, true);
    entry.setUint32(24, data.length, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    central.push(entry.buffer, name);
    offset += 30 + name.length + data.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// The folder as one .sng: song.ini becomes its metadata, the rest its files.
async function sngBlob(files) {
  const ini = files.find((file) => file.name === "song.ini");
  const packed = [];
  for (const file of files) {
    if (file !== ini) packed.push({ name: file.name, bytes: new Uint8Array(await file.data.arrayBuffer()) });
  }
  return new Blob(buildSng(iniToSngMetadata(ini ? await ini.data.text() : ""), packed), { type: "application/octet-stream" });
}

// Export: one .sng to drop into the songs folder, or a .zip of the folder
// (Settings > Export). `formatOverride` runs one export in a picked format
// without changing the saved default.
export async function downloadCloneHeroSong(songId, versionId = null, formatOverride = null) {
  const { record, versionId: exportedId, files } = await cloneHeroFiles(songId, versionId);
  const folder = cloneHeroFolderName(record.meta);
  const requested = formatOverride === "zip" || formatOverride === "sng"
    ? formatOverride
    : (await getAppSettings().catch(() => ({}))).exportFormat;
  const zip = requested === "zip";
  const name = `${folder}.${zip ? "zip" : "sng"}`;
  download(zip ? await zipBlob(folder, files) : await sngBlob(files), name);
  countExport(record, zip ? "zip" : "sng");
  return {
    path: name,
    format: "clone-hero",
    songId,
    versionId: exportedId,
    message: zip
      ? t("Downloaded {file}. Unzip it into your Clone Hero or YARG songs folder.", { file: name })
      : t("Downloaded {file}. Put it in your Clone Hero or YARG songs folder.", { file: name }),
  };
}

// ----- saving into the game's songs folder (Chrome and Edge) -----

export function canSaveToFolder() {
  return typeof window !== "undefined" && typeof window.showDirectoryPicker === "function";
}

const HANDLE_DB = "autochart-web";
const HANDLE_STORE = "handles";

function handleDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(HANDLE_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(HANDLE_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function storedHandle(op, value) {
  const db = await handleDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(HANDLE_STORE, op === "get" ? "readonly" : "readwrite");
    const store = tx.objectStore(HANDLE_STORE);
    const request = op === "get" ? store.get("songsFolder") : store.put(value, "songsFolder");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// The songs folder picked before (asking again for write access), or a new pick.
async function songsFolder({ pick = false } = {}) {
  let handle = pick ? null : await storedHandle("get").catch(() => null);
  if (handle) {
    const permission = await handle.requestPermission({ mode: "readwrite" }).catch(() => "denied");
    if (permission !== "granted") handle = null;
  }
  if (!handle) {
    handle = await window.showDirectoryPicker({ id: "clone-hero-songs", mode: "readwrite" });
    await storedHandle("put", handle).catch(() => {});
  }
  return handle;
}

// An earlier save's files this one doesn't write again. Only in a folder an
// Autochart export made (its song.ini says so), never another song's.
async function removeEarlierSave(dir, files) {
  const writing = new Set(files.map((file) => file.name.toLowerCase()));
  let ini = "";
  try {
    ini = await (await (await dir.getFileHandle("song.ini")).getFile()).text();
  } catch {
    return;
  }
  if (!/^\s*autochart_(?:export|provenance_version)\s*=\s*1\s*$/im.test(ini)) return;
  const stale = [];
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind !== "file" || writing.has(name.toLowerCase())) continue;
    if (MANAGED_FILE.test(name) || isProjectFileName(name)) stale.push(name);
  }
  for (const name of stale) await dir.removeEntry(name).catch(() => {});
}

export async function saveToSongsFolder(songId, versionId = null) {
  if (!canSaveToFolder()) throw new Error(t("This browser can't save into folders. Use Export to download the song instead."));
  const { record, versionId: exportedId, files } = await cloneHeroFiles(songId, versionId);
  let root;
  try {
    root = await songsFolder();
  } catch (err) {
    if (err?.name === "AbortError") return { canceled: true, message: t("Save canceled.") };
    throw err;
  }
  const folder = cloneHeroFolderName(record.meta, { copy: true });
  const dir = await root.getDirectoryHandle(folder, { create: true });
  await removeEarlierSave(dir, files);
  for (const file of files) {
    const handle = await dir.getFileHandle(file.name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(file.data);
    await writable.close();
  }
  countExport(record, "folder");
  return {
    path: `${root.name}/${folder}`,
    format: "clone-hero",
    songId,
    versionId: exportedId,
    message: t("Saved to {path}", { path: `${root.name}/${folder}` }),
  };
}
