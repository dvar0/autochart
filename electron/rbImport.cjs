"use strict";

// Rock Band CON / LIVE / PIRS / .rba inspection and extraction (Electron
// main process). Reads the container through random-access STFS/RBA readers,
// never loads a whole pack, and streams one song's audio through FFmpeg with
// constant memory. Locked (encrypted) moggs are rejected without decryption.

const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { resolveFfmpegPath } = require("./ffmpegPath.cjs");

const LOCKED_ERROR_MESSAGE = "This song's audio is locked, so it can't be imported.";

let sharedModulesPromise = null;
function sharedModules() {
  if (!sharedModulesPromise) {
    sharedModulesPromise = Promise.all([
      import("../shared/rbStfs.js"),
      import("../shared/rbRba.js"),
      import("../shared/rbDta.js"),
      import("../shared/rbMogg.js"),
      import("../shared/rbTex.js"),
      import("../shared/rbSong.js"),
      import("../shared/realStems.js"),
    ]).then(([stfs, rba, dta, mogg, tex, song, realStems]) => ({
      ...stfs, ...rba, ...dta, ...mogg, ...tex, ...song, ...realStems,
    }));
  }
  return sharedModulesPromise;
}

function lockedError() {
  const error = new Error(LOCKED_ERROR_MESSAGE);
  error.code = "RB_AUDIO_LOCKED";
  return error;
}

function sourceFromHandle(handle, size) {
  return {
    size,
    async read(offset, length) {
      if (length <= 0) return new Uint8Array(0);
      if (!Number.isFinite(offset) || offset < 0 || offset + length > size) {
        throw new Error("Rock Band container read is out of bounds.");
      }
      const buffer = Buffer.alloc(length);
      let done = 0;
      while (done < length) {
        const { bytesRead } = await handle.read(buffer, done, length - done, offset + done);
        if (!bytesRead) throw new Error("Unexpected end of Rock Band container.");
        done += bytesRead;
      }
      return new Uint8Array(buffer.buffer, buffer.byteOffset, length);
    },
  };
}

async function withContainer(filePath, operation) {
  const shared = await sharedModules();
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 4) throw new Error("That isn't a Rock Band song file.");
    const source = sourceFromHandle(handle, stat.size);
    const magic = await source.read(0, 4);
    if (shared.isStfsMagic(magic)) {
      const container = await shared.openStfs(source);
      return await operation({ kind: "stfs", container });
    }
    if (shared.isRbaMagic(magic)) {
      const container = await shared.openRba(source);
      return await operation({ kind: "rba", container });
    }
    throw new Error("That isn't a Rock Band song file.");
  } finally {
    await handle.close();
  }
}

async function readSongs(kind, container) {
  const shared = await sharedModules();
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
  const songs = shared.extractRbSongs(bytes);
  if (!songs.length) throw new Error("No songs found in this Rock Band file.");
  return songs;
}

async function songAssets(kind, container, dtaSong) {
  const shared = await sharedModules();
  if (kind === "stfs") {
    const found = shared.resolveStfsSongAssets(container, dtaSong);
    const wrap = (entry) => entry ? { type: "stfs", entry, size: entry.size, path: entry.path } : null;
    return { midi: wrap(found.midiEntry), mogg: wrap(found.moggEntry), art: wrap(found.artEntry), milo: wrap(found.miloEntry) };
  }
  const slot = (name, fallback) => container.has(name)
    ? { type: "rba", slot: name, size: container.slots[name].length, path: fallback }
    : null;
  return {
    midi: slot("midi", "song.mid"),
    mogg: slot("mogg", "song.mogg"),
    art: slot("albumArt", "albumArt.png_xbox"),
    milo: slot("milo", "song.milo_xbox"),
  };
}

function readAsset(kind, container, asset, offset = 0, length = asset.size - offset) {
  if (!asset) return Promise.resolve(null);
  if (asset.type === "stfs") return container.readFileSlice(asset.entry, offset, length);
  return container.readSlotSlice(asset.slot, offset, length);
}

function readAssetAll(kind, container, asset) {
  if (!asset) return Promise.resolve(null);
  if (asset.type === "stfs") return container.readFile(asset.entry);
  return container.readSlot(asset.slot);
}

async function* streamAsset(kind, container, asset, start = 0) {
  if (asset.type === "stfs") {
    yield* container.streamFile(asset.entry, { start });
  } else {
    yield* container.streamSlot(asset.slot, { start, chunkSize: 256 * 1024 });
  }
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

async function inspectContainer(kind, container, fallbackTitle) {
  const shared = await sharedModules();
  const songs = await readSongs(kind, container);
  const summaries = [];
  for (let index = 0; index < songs.length; index += 1) {
    const song = songs[index];
    const assets = await songAssets(kind, container, song);
    let audioLocked = true;
    if (assets.mogg) {
      const head = await readAsset(kind, container, assets.mogg, 0, Math.min(assets.mogg.size, 64));
      const header = shared.parseMoggHeader(head);
      audioLocked = Boolean(header.encrypted);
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
  return {
    kind,
    title: kind === "stfs" ? (container.displayName || summaries[0]?.title || fallbackTitle) : (summaries[0]?.title || fallbackTitle),
    songs: summaries,
  };
}

async function inspectRbContainer(filePath) {
  return withContainer(filePath, ({ kind, container }) =>
    inspectContainer(kind, container, path.basename(String(filePath || ""))));
}

function wavFloatHeader(sampleRate) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(0xffffffff, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 8, 28);
  header.writeUInt16LE(8, 32);
  header.writeUInt16LE(32, 34);
  header.write("data", 36);
  header.writeUInt32LE(0xffffffff, 40);
  return header;
}

function ffmpegUnavailable(err) {
  if (err?.code === "ENOENT") {
    return new Error("ffmpeg is required to convert Rock Band audio. Install ffmpeg or repair the Autochart installation.");
  }
  return err;
}

async function encodeRawFlac(rawPath, dest, sampleRate, gain) {
  const encoder = spawn(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-ignore_length", "1", "-f", "wav", "-i", "pipe:0",
    "-c:a", "flac", "-sample_fmt", "s16", dest,
  ], { stdio: ["pipe", "ignore", "pipe"] });
  encoder.stdin.on("error", () => {});
  let stderr = "";
  encoder.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-8000);
  });
  const done = new Promise((resolve, reject) => {
    encoder.on("error", (err) => reject(ffmpegUnavailable(err)));
    encoder.on("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Could not encode the song audio (${code ?? signal}): ${stderr.trim()}`));
    });
  });
  done.catch(() => {});
  const write = async (buffer) => {
    if (encoder.stdin.write(buffer)) return;
    await Promise.race([new Promise((resolve) => encoder.stdin.once("drain", resolve)), done]);
  };
  try {
    await write(wavFloatHeader(sampleRate));
    const input = await fs.open(rawPath, "r");
    try {
      const chunk = Buffer.alloc(1 << 20);
      let position = 0;
      for (;;) {
        const { bytesRead } = await input.read(chunk, 0, chunk.length, position);
        if (!bytesRead) break;
        position += bytesRead;
        const usable = bytesRead - (bytesRead % 4);
        if (!usable) continue;
        const floats = new Float32Array(usable / 4);
        new Uint8Array(floats.buffer).set(chunk.subarray(0, usable));
        if (gain !== 1) {
          for (let i = 0; i < floats.length; i += 1) floats[i] *= gain;
        }
        await write(Buffer.from(floats.buffer));
        if (usable < bytesRead) throw new Error("The mixed audio ended mid-sample.");
      }
    } finally {
      await input.close();
    }
    encoder.stdin.end();
    await done;
  } catch (err) {
    encoder.stdin.destroy();
    encoder.kill("SIGKILL");
    await done.catch(() => {});
    await fs.rm(dest, { force: true });
    throw err;
  }
}

async function copyAssetToFile(kind, container, asset, start, dest) {
  const handle = await fs.open(dest, "w");
  let total = 0;
  try {
    for await (const chunk of streamAsset(kind, container, asset, start)) {
      await handle.write(chunk);
      total += chunk.length;
    }
  } finally {
    await handle.close();
  }
  return total;
}

async function extractMultitrack(kind, container, assets, song, header, tempDir, shared) {
  const channels = header.channels;
  if (!channels) throw new Error("Could not read this song's audio channel layout.");
  const sampleRate = Number(header.sampleRate) > 0 ? Number(header.sampleRate) : 48000;
  const id = crypto.randomUUID();
  const rawMixPath = path.join(tempDir, `mix-${id}.f32`);
  const mixPath = path.join(tempDir, `song-${id}.flac`);
  const sourcePath = path.join(tempDir, `stem-source-${id}.ogg`);
  const multiPlan = shared.rbStemMixPlans(song, channels);
  const meter = shared.createStemLevelMeter(multiPlan, { ffmpegOrder: true });
  let success = false;
  let sourceHandle = null;
  let rawHandle = null;
  let decoder = null;
  try {
    sourceHandle = await fs.open(sourcePath, "w");
    rawHandle = await fs.open(rawMixPath, "w");
    decoder = spawn(resolveFfmpegPath(), [
      "-hide_banner", "-loglevel", "error",
      "-f", "ogg", "-i", "pipe:0", "-map", "0:a:0", "-vn", "-f", "f32le", "pipe:1",
    ], { stdio: ["pipe", "pipe", "pipe"] });
    decoder.stdin.on("error", () => {});
    let stderr = "";
    decoder.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-8000);
    });
    const decoderDone = new Promise((resolve, reject) => {
      decoder.on("error", (err) => reject(ffmpegUnavailable(err)));
      decoder.on("close", (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`Could not decode the song audio (${code ?? signal}): ${stderr.trim()}`));
      });
    });
    decoderDone.catch(() => {});
    async function* oggChunks() {
      for await (const chunk of streamAsset(kind, container, assets.mogg, header.oggOffset)) {
        await sourceHandle.write(chunk);
        yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      }
    }
    const feeding = pipeline(Readable.from(oggChunks(), { objectMode: false }), decoder.stdin);
    feeding.catch(() => {});

    const frameBytes = channels * 4;
    let leftover = Buffer.alloc(0);
    let peak = 0;
    let totalFrames = 0;
    for await (const chunk of decoder.stdout) {
      const combined = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
      const frames = Math.floor(combined.length / frameBytes);
      if (!frames) {
        leftover = Buffer.from(combined);
        continue;
      }
      const usable = frames * frameBytes;
      const sampleCount = frames * channels;
      const samples = new Float32Array(sampleCount);
      new Uint8Array(samples.buffer).set(combined.subarray(0, usable));
      leftover = Buffer.from(combined.subarray(usable));
      meter.add(samples);
      const stereo = new Float32Array(frames * 2);
      shared.mixMoggFrames(samples, channels, multiPlan.mixPlan, stereo, { ffmpegOrder: true });
      for (let i = 0; i < stereo.length; i += 1) {
        const abs = Math.abs(stereo[i]);
        if (abs > peak) peak = abs;
      }
      totalFrames += frames;
      await rawHandle.write(Buffer.from(stereo.buffer, stereo.byteOffset, stereo.byteLength));
    }
    await Promise.all([feeding, decoderDone]);
    if (leftover.length) throw new Error("The decoded audio ended mid-sample.");
    if (!totalFrames) throw new Error("The song's audio is empty.");
    await rawHandle.close();
    rawHandle = null;
    await sourceHandle.close();
    sourceHandle = null;

    const levels = meter.result();
    const kept = shared.keepRealStems(levels);
    const gain = peak > 1 ? 0.999 / peak : 1;
    await encodeRawFlac(rawMixPath, mixPath, sampleRate, gain);
    await fs.rm(rawMixPath, { force: true });

    let stemSource = null;
    let stemMap = null;
    if (kept.length) {
      stemMap = shared.buildStemMap(song, channels, kept, { gain });
      const stat = await fs.stat(sourcePath);
      stemSource = { path: sourcePath, name: "source.ogg", mime: "audio/ogg", size: stat.size };
    } else {
      await fs.rm(sourcePath, { force: true });
    }
    const mixStat = await fs.stat(mixPath);
    success = true;
    return {
      audio: { path: mixPath, name: "song.flac", mime: "audio/flac", size: mixStat.size },
      stemSource,
      stemMap,
    };
  } catch (err) {
    try { decoder?.kill("SIGKILL"); } catch { /* already gone */ }
    if (rawHandle) await rawHandle.close().catch(() => {});
    if (sourceHandle) await sourceHandle.close().catch(() => {});
    await fs.rm(rawMixPath, { force: true }).catch(() => {});
    await fs.rm(mixPath, { force: true }).catch(() => {});
    await fs.rm(sourcePath, { force: true }).catch(() => {});
    throw err;
  } finally {
    if (!success) {
      // Paths are already cleaned in catch for errors; success keeps its files.
    }
  }
}

async function extractRbSong(filePath, songIndex, { tempDir } = {}) {
  if (!tempDir) throw new Error("A temporary folder is required to extract a Rock Band song.");
  const shared = await sharedModules();
  await fs.mkdir(tempDir, { recursive: true });
  return withContainer(filePath, async ({ kind, container }) => {
    const songs = await readSongs(kind, container);
    const index = Number(songIndex);
    if (!Number.isInteger(index) || index < 0 || index >= songs.length) throw new Error("Song not found in this Rock Band file.");
    const song = songs[index];
    const assets = await songAssets(kind, container, song);
    if (!assets.midi) throw new Error("This song has no MIDI file.");
    if (!assets.mogg) throw lockedError();
    const probeLength = Math.min(assets.mogg.size, 65536);
    let header = shared.parseMoggHeader(await readAsset(kind, container, assets.mogg, 0, probeLength));
    if (header.kind === "mogg" && header.version === shared.MOGG_UNENCRYPTED && !header.channels && header.oggOffset + 64 > probeLength) {
      const needed = Math.min(assets.mogg.size, header.oggOffset + 64);
      header = shared.parseMoggHeader(await readAsset(kind, container, assets.mogg, 0, needed));
    }
    if (header.encrypted) throw lockedError();
    if (header.kind === "mogg" && header.version !== shared.MOGG_UNENCRYPTED) throw lockedError();

    const midiBytes = await readAssetAll(kind, container, assets.midi);
    const warnings = [];
    let artPngBytes = null;
    if (assets.art) {
      const artBytes = await readAssetAll(kind, container, assets.art);
      const png = await shared.decodeXboxTexToPng(artBytes, {
        swapXbox16: !assets.art.path.toLowerCase().endsWith(".png_ps3"),
      });
      if (png) artPngBytes = png;
      else warnings.push("Album art couldn't be read.");
    }
    const iniText = shared.dtaToSongIniText(song);
    const multiPlan = shared.rbStemMixPlans(song, header.channels || 0);
    if (multiPlan.passthrough && multiPlan.stemPlans.length === 0) {
      const id = crypto.randomUUID();
      const mixPath = path.join(tempDir, `song-${id}.ogg`);
      try {
        const size = await copyAssetToFile(kind, container, assets.mogg, header.oggOffset, mixPath);
        return {
          dtaSong: song,
          iniText,
          midiBytes,
          artPngBytes,
          audio: { path: mixPath, name: "song.ogg", mime: "audio/ogg", size },
          stemSource: null,
          stemMap: null,
          warnings,
          audioLocked: false,
        };
      } catch (err) {
        await fs.rm(mixPath, { force: true }).catch(() => {});
        throw err;
      }
    }
    const extracted = await extractMultitrack(kind, container, assets, song, header, tempDir, shared);
    return {
      dtaSong: song,
      iniText,
      midiBytes,
      artPngBytes,
      audio: extracted.audio,
      stemSource: extracted.stemSource,
      stemMap: extracted.stemMap,
      warnings,
      audioLocked: false,
    };
  });
}

module.exports = { LOCKED_ERROR_MESSAGE, inspectRbContainer, extractRbSong };
