// Rock Band container import coordinator (Electron renderer and browser):
// sniffs CON/LIVE/PIRS and .rba files, lists their songs, and turns one song
// into an importSongFolder result (full mix, chart/MIDI, album art, and the
// original Ogg plus stem map when stems are kept).

import { isStfsMagic, openStfs } from "../../shared/rbStfs.js";
import { isRbaMagic, openRba } from "../../shared/rbRba.js";
import { extractRbSongs } from "../../shared/rbDta.js";
import {
  MOGG_UNENCRYPTED,
  mixMoggAudioBuffer,
  parseMoggHeader,
  parseVorbisOggHeader,
  rbStemMixPlans,
} from "../../shared/rbMogg.js";
import { decodeXboxTexToPng } from "../../shared/rbTex.js";
import { dtaToSongIniText, resolveStfsSongAssets, splitTwoXBassPedalTitle } from "../../shared/rbSong.js";
import { buildStemMap, createStemLevelMeter, keepRealStems } from "../../shared/realStems.js";
import { t } from "../i18n/index.js";
import { wavBlob } from "./stemMix.js";
import { electronFiles, electronLibrary, hasElectronLibrary } from "./runtimeBridge.js";
import { importSongFolder } from "./songImport.js";

export const RB_EXTENSIONS = ["rba", "con", "live", "pirs"];

export class RbImportError extends Error {
  constructor(message, code = "RB_IMPORT_ERROR") {
    super(message);
    this.name = "RbImportError";
    this.code = code;
  }
}

export function isRbImportError(error) {
  return error instanceof RbImportError;
}

const SKIP_EXTENSIONS = new Set([
  "ogg", "oga", "ogx", "opus", "flac", "wav", "wave", "mp3", "m4a", "aac", "aiff", "aif",
  "mp4", "m4v", "mov", "webm", "ogv", "mkv", "zip", "sng", "chart", "mid", "midi", "ini",
  "png", "jpg", "jpeg", "gif", "webp",
]);

const MAX_DTA_BYTES = 16 * 1024 * 1024;
const MAX_MIDI_BYTES = 32 * 1024 * 1024;
const MAX_ART_BYTES = 32 * 1024 * 1024;
const OGG_PROBE_BYTES = 512;
const OGG_PROBE_MAX_BYTES = 4096;

function extensionOf(name) {
  const match = /\.([a-z0-9]+)$/i.exec(String(name || ""));
  return match ? match[1].toLowerCase() : "";
}

function makeFile(parts, name, type) {
  try {
    return new File(parts, name, { type });
  } catch {
    const blob = new Blob(parts, { type });
    Object.defineProperty(blob, "name", { value: name });
    return blob;
  }
}

function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (value && typeof value === "object" && value.type === "Buffer" && Array.isArray(value.data)) {
    return Uint8Array.from(value.data);
  }
  return new Uint8Array(value || 0);
}

function fileByteSource(file) {
  return {
    size: Number(file.size) || 0,
    async read(offset, length) {
      const bytes = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
      return bytes;
    },
  };
}

export function lockedAudioError() {
  return new RbImportError(t("This song's audio is locked, so it can't be imported."), "RB_AUDIO_LOCKED");
}

export function damagedAudioError() {
  return new RbImportError(t("This song's audio file is damaged, so it can't be imported."), "RB_AUDIO_DAMAGED");
}

function updatesOnlyError() {
  return new RbImportError(t("This package only contains song updates."), "RB_UPDATES_ONLY");
}

function tooLargeError() {
  return new RbImportError(t("This Rock Band file has a file that is too large to import."), "RB_FILE_TOO_LARGE");
}

function mapRemoteRbError(error) {
  if (error instanceof RbImportError) return error;
  const message = String(error?.message || "");
  const code = String(error?.code || "");
  if (code === "RB_AUDIO_LOCKED" || /audio is locked/i.test(message)) return lockedAudioError();
  if (code === "RB_UPDATES_ONLY" || /only contains song updates/i.test(message)) return updatesOnlyError();
  if (code === "RB_AUDIO_DAMAGED" || /audio file is damaged|damaged|truncated|unreadable/i.test(message)) return damagedAudioError();
  if (code === "RB_FILE_TOO_LARGE" || /too large to import|is too large/i.test(message)) return tooLargeError();
  if (code.startsWith("RB_")) return new RbImportError(message, code);
  return error;
}

function isOggS(bytes, offset = 0) {
  return bytes.length >= offset + 4 &&
    bytes[offset] === 0x4f && bytes[offset + 1] === 0x67 &&
    bytes[offset + 2] === 0x67 && bytes[offset + 3] === 0x53;
}

function isPng(bytes) {
  return bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
}

/** Whether this dropped/picked file may be a Rock Band container. */
export async function sniffRbContainer(file) {
  if (!file || (Number(file.size) || 0) < 64) return null;
  if (SKIP_EXTENSIONS.has(extensionOf(file.name))) return null;
  let head;
  try {
    head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  } catch {
    return null;
  }
  if (isStfsMagic(head)) return "stfs";
  if (isRbaMagic(head)) return "rba";
  return null;
}

function partsOf(dtaSong) {
  const tracks = dtaSong.tracks || {};
  const parts = [];
  if (tracks.guitar?.length) parts.push("guitar");
  if (tracks.bass?.length) parts.push("bass");
  if (tracks.drum?.length) parts.push("drums");
  if (tracks.vocals?.length) parts.push("vocals");
  if (tracks.keys?.length) parts.push("keys");
  return parts;
}

function rbaAsset(rba, slot, fallback) {
  return rba.has(slot) ? { type: "rba", slot, size: rba.slots[slot].length, path: fallback } : null;
}

function readAsset(container, asset, offset, length) {
  if (!asset) return Promise.resolve(null);
  if (asset.type === "stfs") return container.readFileSlice(asset.entry, offset, length);
  return container.readSlotSlice(asset.slot, offset, length);
}

function readAssetAll(container, asset) {
  if (!asset) return Promise.resolve(null);
  if (asset.type === "stfs") return container.readFile(asset.entry);
  return container.readSlot(asset.slot);
}

async function* streamAsset(container, asset, start) {
  if (asset.type === "stfs") yield* container.streamFile(asset.entry, { start });
  else yield* container.streamSlot(asset.slot, { start, chunkSize: 256 * 1024 });
}

async function readVorbisProbe(container, asset, offset) {
  const available = asset.size - offset;
  let length = Math.min(available, OGG_PROBE_BYTES);
  let page = await readAsset(container, asset, offset, length);
  let sniffed = parseVorbisOggHeader(page);
  if ((!sniffed.channels || !sniffed.sampleRate) && available > length) {
    length = Math.min(available, OGG_PROBE_MAX_BYTES);
    page = await readAsset(container, asset, offset, length);
    sniffed = parseVorbisOggHeader(page);
  }
  return sniffed;
}

async function probeMoggHeader(container, asset) {
  if (!asset || asset.size < 8) throw damagedAudioError();
  const first = await readAsset(container, asset, 0, 8);
  if (isOggS(first)) {
    const sniffed = await readVorbisProbe(container, asset, 0);
    if (!sniffed.channels || !sniffed.sampleRate) throw damagedAudioError();
    return {
      kind: "raw-ogg",
      version: MOGG_UNENCRYPTED,
      encrypted: false,
      oggOffset: 0,
      ...sniffed,
    };
  }
  let header;
  try {
    header = parseMoggHeader(first);
  } catch {
    throw damagedAudioError();
  }
  if (header.encrypted || header.version !== MOGG_UNENCRYPTED) return header;
  const oggOffset = header.oggOffset;
  if (!Number.isInteger(oggOffset) || oggOffset < 8 || oggOffset >= asset.size) throw damagedAudioError();
  if (!isOggS(await readAsset(container, asset, oggOffset, Math.min(asset.size - oggOffset, 4)))) throw damagedAudioError();
  const sniffed = await readVorbisProbe(container, asset, oggOffset);
  if (!sniffed.channels || !sniffed.sampleRate) throw damagedAudioError();
  return {
    kind: "mogg",
    version: header.version,
    encrypted: false,
    oggOffset,
    ...sniffed,
  };
}

async function artToPng(artBytes, artPath) {
  if (isPng(artBytes)) return artBytes;
  return decodeXboxTexToPng(artBytes, {
    swapXbox16: !String(artPath || "").toLowerCase().endsWith(".png_ps3"),
  });
}

async function readContainerSongs(kind, container) {
  let bytes;
  if (kind === "stfs") {
    const entry = container.findFile("songs/songs.dta");
    if (!entry) {
      if (container.findFile("songs_updates/songs_updates.dta")) throw updatesOnlyError();
      throw new RbImportError(t("No songs.dta found in this Rock Band file."), "RB_NO_DTA");
    }
    if (entry.size > MAX_DTA_BYTES) throw tooLargeError();
    bytes = await container.readFile(entry);
  } else {
    if (!container.has("songsDta")) throw new RbImportError(t("No songs.dta found in this .rba file."), "RB_NO_DTA");
    if (container.slots.songsDta.length > MAX_DTA_BYTES) throw tooLargeError();
    bytes = await container.readSlot("songsDta");
  }
  const songs = extractRbSongs(bytes);
  if (!songs.length) throw new RbImportError(t("No songs found in this Rock Band file."), "RB_NO_SONGS");
  return songs;
}

function assetsForSong(kind, container, song) {
  if (kind === "stfs") {
    const found = resolveStfsSongAssets(container, song);
    const wrap = (entry) => entry ? { type: "stfs", entry, size: entry.size, path: entry.path } : null;
    return { midi: wrap(found.midiEntry), mogg: wrap(found.moggEntry), art: wrap(found.artEntry), milo: wrap(found.miloEntry) };
  }
  return {
    midi: rbaAsset(container, "midi", "song.mid"),
    mogg: rbaAsset(container, "mogg", "song.mogg"),
    art: rbaAsset(container, "albumArt", "albumArt.png_xbox"),
    milo: rbaAsset(container, "milo", "song.milo_xbox"),
  };
}

async function inspectSourceContainer(kind, container, file) {
  const songs = await readContainerSongs(kind, container);
  const summaries = [];
  for (let index = 0; index < songs.length; index += 1) {
    const song = songs[index];
    let assets = null;
    let audioLocked = false;
    let audioUnusable = false;
    let audioIssue = null;
    try {
      assets = assetsForSong(kind, container, song);
      if (!assets.mogg) {
        audioUnusable = true;
        audioIssue = "damaged";
      } else {
        const header = await probeMoggHeader(container, assets.mogg);
        audioLocked = Boolean(header.encrypted);
      }
    } catch {
      audioUnusable = true;
      audioIssue = "damaged";
    }
    summaries.push({
      index,
      shortName: song.shortName,
      title: splitTwoXBassPedalTitle(song.name || song.shortName).title,
      artist: song.artist || "",
      album: song.album || "",
      year: song.year ?? null,
      parts: partsOf(song),
      audioLocked,
      audioUnusable,
      audioIssue,
      hasArt: Boolean(assets?.art && assets.art.size <= MAX_ART_BYTES),
    });
  }
  const fallbackTitle = String(file.name || "").replace(/\.[^.]+$/, "");
  return {
    kind,
    title: kind === "stfs" ? (container.displayName || summaries[0]?.title || fallbackTitle) : (summaries[0]?.title || fallbackTitle),
    songs: summaries,
    file,
  };
}

export async function inspectRbFile(file) {
  if (hasElectronLibrary() && electronFiles()?.registerRbContainer) {
    const registered = await electronFiles().registerRbContainer(file).catch(() => null);
    if (registered?.token) {
      try {
        const inspected = await electronLibrary().inspectRbContainer({ token: registered.token });
        return { ...inspected, file };
      } catch (error) {
        throw mapRemoteRbError(error);
      }
    }
  }
  try {
    const source = fileByteSource(file);
    const head = await source.read(0, 4);
    if (isStfsMagic(head)) {
      const stfs = await openStfs(source);
      return inspectSourceContainer("stfs", stfs, file);
    }
    if (isRbaMagic(head)) {
      const rba = await openRba(source);
      return inspectSourceContainer("rba", rba, file);
    }
  } catch (error) {
    if (error instanceof RbImportError) throw error;
    if (/file table|not an STFS|isn't a Magma|slot is out of bounds|version|damaged|cycle|too small|is too large|out of bounds/i.test(String(error?.message || ""))) {
      throw new RbImportError(t("{name} isn't a Rock Band song file that can be opened.", { name: file?.name || "This file" }), "RB_BAD_CONTAINER");
    }
    throw error;
  }
  throw new RbImportError(t("{name} isn't a Rock Band song file that can be opened.", { name: file?.name || "This file" }), "RB_BAD_CONTAINER");
}

export function rbSongSource(file, inspection, song, packTitle = "") {
  return {
    file,
    containerKind: inspection.kind,
    songIndex: song.index,
    shortName: song.shortName,
    title: song.title,
    artist: song.artist,
    album: song.album,
    year: song.year,
    parts: song.parts || [],
    audioLocked: Boolean(song.audioLocked),
    audioUnusable: Boolean(song.audioUnusable),
    audioIssue: song.audioIssue || null,
    hasArt: Boolean(song.hasArt),
    packTitle: packTitle || inspection.title || "",
  };
}

function dtaMediaInfo(song) {
  const lengthMs = Number(song?.songLengthMs);
  const title = splitTwoXBassPedalTitle(song?.name || "");
  return {
    meta: {
      title: title.title,
      twoXBassPedal: title.twoXBassPedal,
      artist: song?.artist || "",
      album: song?.album || "",
      year: song?.year != null ? String(song.year) : "",
      genre: song?.genre || "",
    },
    albumBlob: null,
    durationSec: Number.isFinite(lengthMs) && lengthMs > 0 ? lengthMs / 1000 : 0,
  };
}

function syntheticFiles(midiBytes, iniText, artPngBytes) {
  const files = [
    makeFile([midiBytes], "notes.mid", "audio/midi"),
    makeFile([iniText], "song.ini", "text/plain"),
  ];
  if (artPngBytes?.length) files.push(makeFile([artPngBytes], "album.png", "image/png"));
  return files;
}

function audioOverrideFor(blob, song) {
  const file = {
    name: blob.name || "song.ogg",
    type: blob.type || "audio/ogg",
    size: blob.size || 0,
  };
  return { blob, file, mediaInfo: dtaMediaInfo(song) };
}

async function readAllStream(container, asset, start) {
  const chunks = [];
  for await (const chunk of streamAsset(container, asset, start)) chunks.push(chunk);
  return chunks;
}

async function decodeWebMultichannel(chunks, channels, sampleRate) {
  const Context = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!Context) throw new Error(t("This browser can't decode this song's multitrack audio. Open it in the desktop app instead."));
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  const arrayBuffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const contextSize = Math.min(32, Math.max(2, channels));
  const context = new Context(contextSize, 1, sampleRate || 44100);
  const buffer = await context.decodeAudioData(arrayBuffer);
  if (buffer.numberOfChannels < channels) throw new Error(t("This browser can't decode this song's multitrack audio. Open it in the desktop app instead."));
  return buffer;
}

function meterDecodedBuffer(buffer, multiPlan, channels) {
  // Chromium's decoder returns decoded channels in the same order as FFmpeg
  // (checked by test-rb-import's headless Chromium check), so the meter
  // applies the single Vorbis-to-bitstream reorder itself via ffmpegOrder.
  const meter = createStemLevelMeter(multiPlan, { ffmpegOrder: true });
  const channelData = Array.from({ length: channels }, (_, index) => buffer.getChannelData(index));
  const chunkFrames = 8192;
  const scratch = new Float32Array(chunkFrames * channels);
  for (let start = 0; start < buffer.length; start += chunkFrames) {
    const frames = Math.min(chunkFrames, buffer.length - start);
    for (let frame = 0; frame < frames; frame += 1) {
      const base = frame * channels;
      for (let i = 0; i < channels; i += 1) scratch[base + i] = channelData[i][start + frame];
    }
    meter.add(scratch.subarray(0, frames * channels));
  }
  return meter.result();
}

async function importWebRbSong(source, options) {
  const file = source.file;
  const byteSource = fileByteSource(file);
  const head = await byteSource.read(0, 4);
  let kind;
  let container;
  if (isStfsMagic(head)) {
    kind = "stfs";
    container = await openStfs(byteSource);
  } else if (isRbaMagic(head)) {
    kind = "rba";
    container = await openRba(byteSource);
  } else {
    throw new Error(t("{name} isn't a Rock Band song file that can be opened.", { name: file.name || "This file" }));
  }
  const songs = await readContainerSongs(kind, container);
  const song = songs[Number(source.songIndex) || 0];
  if (!song) throw new RbImportError(t("Song not found in this Rock Band file."), "RB_NO_SONG");
  const assets = assetsForSong(kind, container, song);
  if (!assets.midi) throw new RbImportError(t("This song has no MIDI file."), "RB_NO_MIDI");
  if (assets.midi.size > MAX_MIDI_BYTES) throw tooLargeError();
  if (!assets.mogg) throw damagedAudioError();
  const header = await probeMoggHeader(container, assets.mogg);
  if (header.encrypted || (header.kind === "mogg" && header.version !== MOGG_UNENCRYPTED)) throw lockedAudioError();

  const midiBytes = await readAssetAll(container, assets.midi);
  let artPngBytes = null;
  if (assets.art && assets.art.size <= MAX_ART_BYTES) {
    const artBytes = await readAssetAll(container, assets.art);
    artPngBytes = await artToPng(artBytes, assets.art.path);
  }
  const iniText = dtaToSongIniText(song);
  const files = syntheticFiles(midiBytes, iniText, artPngBytes);
  const channels = header.channels || 0;
  const multiPlan = rbStemMixPlans(song, channels);
  if (multiPlan.passthrough && multiPlan.stemPlans.length === 0) {
    const oggChunks = await readAllStream(container, assets.mogg, header.oggOffset);
    const oggFile = makeFile(oggChunks, "song.ogg", "audio/ogg");
    const imported = await importSongFolder(files, {
      ...options,
      audioOverride: audioOverrideFor(oggFile, song),
    });
    if (splitTwoXBassPedalTitle(song.name).twoXBassPedal) imported.meta = { ...imported.meta, twoXBassPedal: true };
    return imported;
  }
  if (!channels) throw new Error(t("This browser can't decode this song's multitrack audio. Open it in the desktop app instead."));
  const oggChunks = await readAllStream(container, assets.mogg, header.oggOffset);
  let audioBuffer;
  try {
    audioBuffer = await decodeWebMultichannel(oggChunks, channels, header.sampleRate);
  } catch {
    throw new Error(t("This browser can't decode this song's multitrack audio. Open it in the desktop app instead."));
  }
  const levels = meterDecodedBuffer(audioBuffer, multiPlan, channels);
  const mix = mixMoggAudioBuffer(audioBuffer, multiPlan.mixPlan, { ffmpegOrder: true });
  let peak = 0;
  for (const channel of [mix.left, mix.right]) {
    for (let i = 0; i < channel.length; i += 1) {
      const abs = Math.abs(channel[i]);
      if (abs > peak) peak = abs;
    }
  }
  const gain = peak > 1 ? 0.999 / peak : 1;
  if (gain !== 1) {
    for (let i = 0; i < mix.left.length; i += 1) {
      mix.left[i] *= gain;
      mix.right[i] *= gain;
    }
  }
  const wav = wavBlob(mix);
  const mixFile = makeFile([wav], "song.wav", "audio/wav");
  const kept = keepRealStems(levels);
  let stemsOverride = null;
  if (kept.length) {
    const map = buildStemMap(song, channels, kept, { gain });
    const sourceFile = makeFile(oggChunks, "source.ogg", "audio/ogg");
    stemsOverride = {
      meta: { origin: "rb-mogg", source: "source.ogg", map },
      blobs: { source: sourceFile },
    };
  }
  const imported = await importSongFolder(files, {
    ...options,
    audioOverride: audioOverrideFor(mixFile, song),
    stemsOverride,
  });
  if (splitTwoXBassPedalTitle(song.name).twoXBassPedal) imported.meta = { ...imported.meta, twoXBassPedal: true };
  return imported;
}

/**
 * Imports one song described by an rbSource descriptor and returns the
 * importSongFolder result (not yet saved).
 */
export async function importRbSongEntry(rbSource, options = {}) {
  const imported = await importRbSong(rbSource, options);
  // Its takes read "Imported Rock Band" (songSchema.js importedTakeName).
  imported.meta = { ...imported.meta, importedFrom: "rock-band" };
  return imported;
}

async function importRbSong(rbSource, options) {
  if (rbSource?.audioLocked) throw lockedAudioError();
  if (rbSource?.audioUnusable) throw damagedAudioError();
  const file = rbSource?.file;
  if (!file) throw new Error("Rock Band source file is missing.");
  if (hasElectronLibrary() && electronFiles()?.registerRbContainer && electronLibrary()?.extractRbSong) {
    const registered = await electronFiles().registerRbContainer(file).catch(() => null);
    if (registered?.token) {
      let extracted;
      try {
        extracted = await electronLibrary().extractRbSong({
          token: registered.token,
          songIndex: Number(rbSource.songIndex) || 0,
        });
      } catch (error) {
        throw mapRemoteRbError(error);
      }
      if (extracted.audioLocked) throw lockedAudioError();
      if (extracted.audioUnusable) throw damagedAudioError();
      const audioBlob = {
        selectedFileToken: extracted.audio.token,
        name: extracted.audio.name,
        type: extracted.audio.mime,
        size: extracted.audio.size,
      };
      const files = syntheticFiles(
        asBytes(extracted.midiBytes),
        extracted.iniText,
        extracted.artPngBytes ? asBytes(extracted.artPngBytes) : null,
      );
      let stemsOverride = null;
      if (extracted.stemMap && extracted.stemSource) {
        const stemBlob = {
          selectedFileToken: extracted.stemSource.token,
          name: extracted.stemSource.name,
          type: extracted.stemSource.mime,
          size: extracted.stemSource.size,
        };
        stemsOverride = {
          meta: {
            origin: "rb-mogg",
            source: extracted.stemSource.name || "source.ogg",
            map: extracted.stemMap,
          },
          blobs: { source: stemBlob },
        };
      }
      const imported = await importSongFolder(files, {
        ...options,
        audioOverride: {
          blob: audioBlob,
          file: { name: audioBlob.name, type: audioBlob.type, size: audioBlob.size },
          mediaInfo: dtaMediaInfo(extracted.dtaSong),
        },
        stemsOverride,
      });
      if (Array.isArray(extracted.warnings) && extracted.warnings.length) {
        imported.warnings = [...extracted.warnings, ...(imported.warnings || [])];
      }
      if (splitTwoXBassPedalTitle(extracted.dtaSong?.name).twoXBassPedal) {
        imported.meta = { ...imported.meta, twoXBassPedal: true };
      }
      return imported;
    }
  }
  return importWebRbSong(rbSource, options);
}
