// Rock Band container import coordinator (Electron renderer and browser):
// sniffs CON/LIVE/PIRS and .rba files, lists their songs, and turns one song
// into an importSongFolder result (full mix, chart/MIDI, album art, and the
// original Ogg plus stem map when stems are kept).

import { isStfsMagic, openStfs } from "../../shared/rbStfs.js";
import { isRbaMagic, openRba } from "../../shared/rbRba.js";
import { extractRbSongs } from "../../shared/rbDta.js";
import {
  FFMPEG_VORBIS_CHANNEL_MAP,
  MOGG_UNENCRYPTED,
  mixMoggAudioBuffer,
  parseMoggHeader,
  rbStemMixPlans,
} from "../../shared/rbMogg.js";
import { decodeXboxTexToPng } from "../../shared/rbTex.js";
import { dtaToSongIniText, resolveStfsSongAssets } from "../../shared/rbSong.js";
import { buildStemMap, createStemLevelMeter, keepRealStems } from "../../shared/realStems.js";
import { t } from "../i18n/index.js";
import { wavBlob } from "./stemMix.js";
import { electronFiles, electronLibrary, hasElectronLibrary } from "./runtimeBridge.js";
import { importSongFolder } from "./songImport.js";

export const RB_EXTENSIONS = ["rba", "con", "live", "pirs"];

const SKIP_EXTENSIONS = new Set([
  "ogg", "oga", "ogx", "opus", "flac", "wav", "wave", "mp3", "m4a", "aac", "aiff", "aif",
  "mp4", "m4v", "mov", "webm", "ogv", "mkv", "zip", "sng", "chart", "mid", "midi", "ini",
  "png", "jpg", "jpeg", "gif", "webp",
]);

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

function isLockedError(error) {
  return error?.code === "RB_AUDIO_LOCKED" || /audio is locked/i.test(String(error?.message || ""));
}

export function lockedAudioError() {
  const error = new Error(t("This song's audio is locked, so it can't be imported."));
  error.code = "RB_AUDIO_LOCKED";
  return error;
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

async function readContainerSongs(kind, container) {
  let bytes;
  if (kind === "stfs") {
    const entry = container.findFile("songs/songs.dta");
    if (!entry) {
      if (container.findFile("songs_updates/songs_updates.dta")) {
        throw new Error("This package only contains song updates.");
      }
      throw new Error("No songs.dta found in this Rock Band file.");
    }
    bytes = await container.readFile(entry);
  } else {
    if (!container.has("songsDta")) throw new Error("No songs.dta found in this .rba file.");
    bytes = await container.readSlot("songsDta");
  }
  const songs = extractRbSongs(bytes);
  if (!songs.length) throw new Error("No songs found in this Rock Band file.");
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
    const assets = assetsForSong(kind, container, song);
    let audioLocked = true;
    if (assets.mogg) {
      const head = await readAsset(container, assets.mogg, 0, Math.min(assets.mogg.size, 64));
      audioLocked = Boolean(parseMoggHeader(head).encrypted);
    }
    summaries.push({
      index,
      shortName: song.shortName,
      title: song.name || song.shortName,
      artist: song.artist || "",
      album: song.album || "",
      year: song.year ?? null,
      parts: partsOf(song),
      audioLocked,
      hasArt: Boolean(assets.art),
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
      const inspected = await electronLibrary().inspectRbContainer({ token: registered.token });
      return { ...inspected, file };
    }
  }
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
  throw new Error(t("{name} isn't a Rock Band song file that can be opened.", { name: file?.name || "This file" }));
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
    hasArt: Boolean(song.hasArt),
    packTitle: packTitle || inspection.title || "",
  };
}

function dtaMediaInfo(song) {
  const lengthMs = Number(song?.songLengthMs);
  return {
    meta: {
      title: song?.name || "",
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
  const meter = createStemLevelMeter(multiPlan, { ffmpegOrder: true });
  const map = FFMPEG_VORBIS_CHANNEL_MAP[channels] || null;
  const channelData = Array.from({ length: channels }, (_, index) => buffer.getChannelData(index));
  const chunkFrames = 8192;
  const scratch = new Float32Array(chunkFrames * channels);
  for (let start = 0; start < buffer.length; start += chunkFrames) {
    const frames = Math.min(chunkFrames, buffer.length - start);
    for (let frame = 0; frame < frames; frame += 1) {
      const base = frame * channels;
      for (let i = 0; i < channels; i += 1) {
        const vorbisCh = map && i < map.length ? map[i] : i;
        scratch[base + i] = channelData[vorbisCh][start + frame];
      }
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
  if (!song) throw new Error("Song not found in this Rock Band file.");
  const assets = assetsForSong(kind, container, song);
  if (!assets.midi) throw new Error("This song has no MIDI file.");
  if (!assets.mogg) throw lockedAudioError();
  let probeLength = Math.min(assets.mogg.size, 65536);
  let header = parseMoggHeader(await readAsset(container, assets.mogg, 0, probeLength));
  if (header.kind === "mogg" && header.version === MOGG_UNENCRYPTED && !header.channels && header.oggOffset + 64 > probeLength) {
    probeLength = Math.min(assets.mogg.size, header.oggOffset + 64);
    header = parseMoggHeader(await readAsset(container, assets.mogg, 0, probeLength));
  }
  if (header.encrypted || (header.kind === "mogg" && header.version !== MOGG_UNENCRYPTED)) throw lockedAudioError();

  const midiBytes = await readAssetAll(container, assets.midi);
  let artPngBytes = null;
  if (assets.art) {
    const artBytes = await readAssetAll(container, assets.art);
    artPngBytes = await decodeXboxTexToPng(artBytes, {
      swapXbox16: !assets.art.path.toLowerCase().endsWith(".png_ps3"),
    });
  }
  const iniText = dtaToSongIniText(song);
  const files = syntheticFiles(midiBytes, iniText, artPngBytes);
  const channels = header.channels || 0;
  const multiPlan = rbStemMixPlans(song, channels);
  if (multiPlan.passthrough && multiPlan.stemPlans.length === 0) {
    const oggChunks = await readAllStream(container, assets.mogg, header.oggOffset);
    const oggFile = makeFile(oggChunks, "song.ogg", "audio/ogg");
    return importSongFolder(files, {
      ...options,
      audioOverride: audioOverrideFor(oggFile, song),
    });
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
  return importSongFolder(files, {
    ...options,
    audioOverride: audioOverrideFor(mixFile, song),
    stemsOverride,
  });
}

/**
 * Imports one song described by an rbSource descriptor and returns the
 * importSongFolder result (not yet saved).
 */
export async function importRbSongEntry(rbSource, options = {}) {
  if (rbSource?.audioLocked) throw lockedAudioError();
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
        if (isLockedError(error)) throw lockedAudioError();
        throw error;
      }
      if (extracted.audioLocked) throw lockedAudioError();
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
      return imported;
    }
  }
  return importWebRbSong(rbSource, options);
}
