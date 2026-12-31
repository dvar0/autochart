"use strict";

// Rock Band 3 exporter (Electron main process): Xbox 360 CON packages and
// PS3/RPCS3 loose folders. Snapshots the project, builds the RB3 MIDI and
// metadata, encodes multichannel 0x0A MOGG audio (real stems, separated
// stems, or full-mix backing), builds album art, minimal lipsync archive and
// songs.dta, then either streams the STFS package to a sibling temp file,
// fsyncs and atomically renames it into place (CON), or stages the same song
// pieces as a folder tree and renames the folder into place (PS3).

const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { resolveFfmpegPath } = require("./ffmpegPath.cjs");
const { ffmpegOutput } = require("./ffmpegOutput.cjs");
const libraryStore = require("./libraryStore.cjs");
const { splitStemAudio } = require("./stemExport.cjs");

const RATE = 44100;
const NO_AUDIO_MESSAGE = "Add song audio before exporting to Rock Band 3.";
const BAD_DESTINATION_MESSAGE = "Choose a regular file path for the Rock Band 3 package.";
const PACK_FOLDER_EXISTS_MESSAGE = "That Rock Band 3 pack folder already exists. Choose another folder or name.";
const MAX_OWN_DTA_BYTES = 1024 * 1024;
const MISSING_LIBVORBIS_MESSAGE = "FFmpeg needs libvorbis to build Rock Band 3 multichannel audio. Repair the Autochart installation.";

let sharedPromise = null;
function sharedModules() {
  if (!sharedPromise) {
    sharedPromise = Promise.all([
      import("../shared/rbStfs.js"),
      import("../shared/rbMogg.js"),
      import("../shared/rbTex.js"),
      import("../shared/rbMilo.js"),
      import("../shared/rbSong.js"),
      import("../shared/rbMidi.js"),
      import("../shared/vocalsExport.js"),
      import("../shared/stemSplit.js"),
      import("../shared/projectFile.js"),
      import("../shared/realStems.js"),
      import("../shared/rbDta.js"),
      import("../shared/songIni.js"),
      import("../shared/exportIdentity.js"),
    ]).then(([stfs, mogg, tex, milo, song, midi, vocals, split, projectFile, realStems, dta, songIni, identity]) => ({
      ...stfs, ...mogg, ...tex, ...milo, ...song, ...midi, ...vocals, ...split, ...projectFile, ...realStems, ...dta, ...songIni, ...identity,
    }));
  }
  return sharedPromise;
}

function ffmpegUnavailable(err) {
  if (err?.code === "ENOENT") {
    return new Error("ffmpeg is required to convert Rock Band 3 audio. Install ffmpeg or repair the Autochart installation.");
  }
  return err;
}

function wavFloatHeader(sampleRate, channels) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(0xffffffff, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 4, 28);
  header.writeUInt16LE(channels * 4, 32);
  header.writeUInt16LE(32, 34);
  header.write("data", 36);
  header.writeUInt32LE(0xffffffff, 40);
  return header;
}

function startEncoder(dest, channelCount) {
  const output = ffmpegOutput(dest);
  const child = spawn(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-ignore_length", "1", "-f", "wav", "-i", "pipe:0",
    "-c:a", "libvorbis", "-q:a", "5",
    // Short Ogg pages. FFmpeg's default (1 s per page) makes 50-60 KB pages for
    // 10-12 channels, which crash the PS3 game's audio decoder.
    "-page_duration", "100000",
    output.path,
  ], { stdio: ["pipe", "ignore", "pipe"] });
  child.stdin.on("error", () => {});
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-8000);
  });
  const done = output.finish(new Promise((resolve, reject) => {
    child.on("error", (err) => reject(ffmpegUnavailable(err)));
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else if (/Unknown encoder 'libvorbis'|Encoder not found/i.test(stderr)) {
        reject(Object.assign(new Error(MISSING_LIBVORBIS_MESSAGE), { code: "RB_NO_LIBVORBIS" }));
      } else {
        reject(new Error(`Could not encode Rock Band 3 audio (${code ?? signal}): ${stderr.trim()}`));
      }
    });
  }));
  done.catch(() => {});
  async function writeBuffer(buffer) {
    if (child.stdin.write(buffer)) return;
    await Promise.race([
      new Promise((resolve) => child.stdin.once("drain", resolve)),
      done,
    ]);
  }
  async function writeFloats(floats) {
    await writeBuffer(Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength));
  }
  async function writeHeader() {
    await writeBuffer(wavFloatHeader(RATE, channelCount));
  }
  async function end() {
    child.stdin.end();
    await done;
  }
  function kill() {
    try {
      child.stdin.destroy();
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
  return { done, writeHeader, writeFloats, writeBuffer, end, kill };
}

function startDecoder(args, label) {
  const child = spawn(resolveFfmpegPath(), ["-hide_banner", "-loglevel", "error", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("readable", () => {});
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-8000);
  });
  const done = new Promise((resolve, reject) => {
    child.on("error", (err) => reject(ffmpegUnavailable(err)));
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Could not decode ${label} for Rock Band 3 export (${code ?? signal}): ${stderr.trim()}`));
    });
  });
  done.catch(() => {});
  return { child, done, kill() { try { child.stdout.destroy(); child.kill("SIGKILL"); } catch { /* gone */ } } };
}

function frameReader(stream, channels) {
  const iterator = stream[Symbol.asyncIterator]();
  const frameBytes = channels * 4;
  let buffer = Buffer.alloc(0);
  let ended = false;
  async function readFrames(count) {
    const needBytes = count * frameBytes;
    while (buffer.length < needBytes && !ended) {
      const next = await iterator.next();
      if (next.done) {
        ended = true;
        break;
      }
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    }
    const availableFrames = Math.floor(buffer.length / frameBytes);
    const frames = Math.min(count, availableFrames);
    if (!frames) {
      if (buffer.length) throw new Error("Decoded audio ended mid-frame.");
      return null;
    }
    const bytes = frames * frameBytes;
    const out = new Float32Array(frames * channels);
    new Uint8Array(out.buffer).set(buffer.subarray(0, bytes));
    buffer = buffer.subarray(bytes);
    return out;
  }
  return { readFrames };
}

function openStereoDecoder(filePath, label = path.basename(String(filePath || ""))) {
  const decoder = startDecoder([
    "-i", filePath, "-map", "0:a:0", "-vn", "-ac", "2", "-ar", String(RATE), "-f", "f32le", "pipe:1",
  ], label);
  return {
    reader: frameReader(decoder.child.stdout, 2),
    async finish() { await decoder.done; },
    kill: decoder.kill,
    done: decoder.done,
  };
}

function openSumStereoDecoders(paths, label) {
  const decoders = paths.map((filePath) => openStereoDecoder(filePath, label));
  return {
    async readFrames(count) {
      const chunks = await Promise.all(decoders.map((decoder) => decoder.reader.readFrames(count).catch((err) => { throw err; })));
      const frames = Math.max(0, ...chunks.filter(Boolean).map((chunk) => chunk.length / 2));
      if (!frames) {
        const failed = decoders.find((decoder) => decoder.error);
        if (failed) throw failed.error;
        return null;
      }
      const out = new Float32Array(frames * 2);
      for (const chunk of chunks) {
        if (!chunk) continue;
        for (let i = 0; i < chunk.length; i += 1) out[i] += chunk[i];
      }
      return out;
    },
    async finish() { await Promise.all(decoders.map((decoder) => decoder.done)); },
    kill() { for (const decoder of decoders) decoder.kill(); },
  };
}

async function writeSilence(encoder, channelCount, frames) {
  if (!frames || frames <= 0) return;
  const chunkFrames = 4096;
  const silence = new Float32Array(chunkFrames * channelCount);
  let left = Math.round(frames);
  while (left > 0) {
    const take = Math.min(chunkFrames, left);
    await encoder.writeFloats(take === chunkFrames ? silence : silence.subarray(0, take * channelCount));
    left -= take;
  }
}

function copyStereoInto(stereo, frameCount, out, channelCount, channels) {
  if (!channels || !stereo) return;
  const left = channels[0];
  const right = channels[1];
  for (let frame = 0; frame < frameCount; frame += 1) {
    const at = frame * channelCount;
    out[at + left] = stereo[frame * 2] || 0;
    out[at + right] = stereo[frame * 2 + 1] || 0;
  }
}

async function encodeFullMixAudio({ audioPath, layout, totalLeadInMs, oggPath }) {
  const encoder = startEncoder(oggPath, layout.channelCount);
  const decoder = openStereoDecoder(audioPath, "the song audio");
  try {
    await encoder.writeHeader();
    await writeSilence(encoder, layout.channelCount, Math.round((totalLeadInMs / 1000) * RATE));
    for (;;) {
      const stereo = await decoder.reader.readFrames(4096);
      if (!stereo) break;
      const frames = stereo.length / 2;
      const out = new Float32Array(frames * layout.channelCount);
      copyStereoInto(stereo, frames, out, layout.channelCount, layout.pairs.backing);
      await encoder.writeFloats(out);
    }
    await decoder.finish();
    await encoder.end();
  } catch (err) {
    decoder.kill();
    encoder.kill();
    await decoder.done.catch(() => {});
    await encoder.done.catch(() => {});
    throw err;
  }
}

async function encodeFolderStemsAudio({ song, internalDir, layout, totalLeadInMs, oggPath, canonicalProjectFile }) {
  const encoder = startEncoder(oggPath, layout.channelCount);
  const readers = [];
  try {
    const groups = new Map();
    const declaration = song.assets.stems;
    for (const [key, entries] of Object.entries(declaration.stems || {})) {
      let target = key;
      if (key === "rhythm" || key === "backing" || key === "other") target = "backing";
      else if (key === "keys" && !layout.pairs.keys) target = "backing";
      else if (!["drums", "bass", "guitar", "vocals", "keys"].includes(key)) target = "backing";
      const list = Array.isArray(entries) ? entries : [];
      for (const entry of list) {
        const file = typeof entry === "string" ? entry : entry?.file;
        if (!file) continue;
        const resolved = await canonicalProjectFile(internalDir, file, "stem asset");
        if (!groups.has(target)) groups.set(target, []);
        groups.get(target).push(resolved.path);
      }
    }
    const groupReaders = [];
    for (const [target, paths] of groups.entries()) {
      if (!paths.length) continue;
      const reader = openSumStereoDecoders(paths, `${target} stem`);
      readers.push(reader);
      groupReaders.push({ target, reader });
    }
    await encoder.writeHeader();
    await writeSilence(encoder, layout.channelCount, Math.round((totalLeadInMs / 1000) * RATE));
    for (;;) {
      const chunks = await Promise.all(groupReaders.map((group) => group.reader.readFrames(4096)));
      const frames = Math.max(0, ...chunks.filter(Boolean).map((chunk) => chunk.length / 2));
      if (!frames) break;
      const out = new Float32Array(frames * layout.channelCount);
      for (let i = 0; i < groupReaders.length; i += 1) {
        const target = groupReaders[i].target;
        const channels = target === "backing" ? layout.pairs.backing : layout.pairs[target];
        copyStereoInto(chunks[i], frames, out, layout.channelCount, channels);
      }
      await encoder.writeFloats(out);
    }
    await Promise.all(groupReaders.map((group) => group.reader.finish()));
    await encoder.end();
  } catch (err) {
    for (const reader of readers) reader.kill();
    encoder.kill();
    await encoder.done.catch(() => {});
    for (const reader of readers) await reader.done?.catch?.(() => {});
    throw err;
  }
}

async function readOggHeaderChannels(filePath, shared) {
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (!bytesRead) throw new Error("The stored Rock Band audio is empty.");
    const header = shared.parseMoggHeader(new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead));
    if (!header.channels) throw new Error("The stored Rock Band audio header could not be read.");
    return { channels: header.channels, sampleRate: header.sampleRate || RATE };
  } finally {
    await handle.close();
  }
}

async function encodeRbMoggAudio({ song, internalDir, layout, totalLeadInMs, oggPath, canonicalProjectFile, mixPath, shared }) {
  const declaration = song.assets.stems;
  const sourceAsset = await canonicalProjectFile(internalDir, declaration.source, "stem source asset");
  const { channels } = await readOggHeaderChannels(sourceAsset.path, shared);
  const stemMap = declaration.map || {};
  const excluded = ["backing", "other", "rhythm", "crowd"];
  for (const id of Object.keys(stemMap.stems || {})) {
    if (!layout.pairs[id]) excluded.push(id);
  }
  const exportPlan = shared.rbStemMapMixPlan(stemMap, { exclude: excluded });
  const stemPlans = exportPlan.stemPlans;
  const trackByStem = new Map();
  for (const plan of stemPlans) {
    if (layout.pairs[plan.id]) trackByStem.set(plan.id, layout.pairs[plan.id]);
  }
  const encoder = startEncoder(oggPath, layout.channelCount);
  const sourceDecoder = startDecoder([
    "-f", "ogg", "-i", sourceAsset.path, "-map", "0:a:0", "-vn", "-ar", String(RATE), "-f", "f32le", "pipe:1",
  ], "the stored Rock Band audio");
  const mixDecoder = openStereoDecoder(mixPath, "the song audio");
  try {
    await encoder.writeHeader();
    await writeSilence(encoder, layout.channelCount, Math.round((totalLeadInMs / 1000) * RATE));
    const sourceReader = frameReader(sourceDecoder.child.stdout, channels);
    for (;;) {
      const sourceChunk = await sourceReader.readFrames(4096);
      const mixChunk = await mixDecoder.reader.readFrames(4096);
      if (!sourceChunk && !mixChunk) break;
      const sourceFrames = sourceChunk ? Math.floor(sourceChunk.length / channels) : 0;
      const mixFrames = mixChunk ? Math.floor(mixChunk.length / 2) : 0;
      const frames = Math.max(sourceFrames, mixFrames);
      const fullSource = new Float32Array(frames * channels);
      if (sourceChunk) fullSource.set(sourceChunk.subarray(0, sourceFrames * channels));
      const fullMix = new Float32Array(frames * 2);
      if (mixChunk) fullMix.set(mixChunk.subarray(0, mixFrames * 2));
      const outMix = new Float32Array(frames * 2);
      const outStems = stemPlans.map(() => new Float32Array(frames * 2));
      if (stemPlans.length) {
        shared.mixMoggFramesMulti(fullSource, channels, exportPlan, outMix, outStems, { ffmpegOrder: true });
      }
      const out = new Float32Array(frames * layout.channelCount);
      for (let i = 0; i < stemPlans.length; i += 1) {
        copyStereoInto(outStems[i], frames, out, layout.channelCount, trackByStem.get(stemPlans[i].id));
      }
      const rest = new Float32Array(frames * 2);
      for (let i = 0; i < frames * 2; i += 1) rest[i] = fullMix[i] - outMix[i];
      copyStereoInto(rest, frames, out, layout.channelCount, layout.pairs.backing);
      await encoder.writeFloats(out);
    }
    await sourceDecoder.done;
    await mixDecoder.finish();
    await encoder.end();
  } catch (err) {
    sourceDecoder.kill();
    mixDecoder.kill();
    encoder.kill();
    await encoder.done.catch(() => {});
    await mixDecoder.done.catch(() => {});
    throw err;
  }
}

async function encodeSplitStemsAudio({ split, layout, extraLeadInMs, oggPath }) {
  const encoder = startEncoder(oggPath, layout.channelCount);
  try {
    await encoder.writeHeader();
    const extraFrames = Math.max(0, Math.round((extraLeadInMs / 1000) * RATE));
    await writeSilence(encoder, layout.channelCount, extraFrames);
    const rest = split.rest;
    const totalFrames = rest.left.length;
    const block = 4096;
    for (let start = 0; start < totalFrames; start += block) {
      const frames = Math.min(block, totalFrames - start);
      const out = new Float32Array(frames * layout.channelCount);
      for (const [name, audio] of Object.entries(split.stems)) {
        const channels = layout.pairs[name];
        if (!channels) continue;
        for (let i = 0; i < frames; i += 1) {
          const frame = start + i;
          const at = i * layout.channelCount;
          out[at + channels[0]] = audio.left[frame] || 0;
          out[at + channels[1]] = audio.right[frame] || 0;
        }
      }
      for (let i = 0; i < frames; i += 1) {
        const frame = start + i;
        const at = i * layout.channelCount;
        out[at + layout.pairs.backing[0]] = rest.left[frame] || 0;
        out[at + layout.pairs.backing[1]] = rest.right[frame] || 0;
      }
      await encoder.writeFloats(out);
    }
    await encoder.end();
  } catch (err) {
    encoder.kill();
    await encoder.done.catch(() => {});
    throw err;
  }
}

async function scanOggFile(filePath, shared) {
  const handle = await fs.open(filePath, "r");
  const scanner = shared.createOggPageScanner();
  try {
    const buffer = Buffer.alloc(65536);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      scanner.add(new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return scanner.finish();
}

async function writeMoggFromOgg({ oggPath, moggPath, shared }) {
  const pages = await scanOggFile(oggPath, shared);
  const map = shared.buildOggMap(pages);
  const header = shared.buildMoggHeader(map);
  const input = await fs.open(oggPath, "r");
  const output = await fs.open(moggPath, "w");
  try {
    await output.write(header, 0, header.length);
    const buffer = Buffer.alloc(65536);
    let position = 0;
    let total = header.length;
    for (;;) {
      const { bytesRead } = await input.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      await output.write(buffer, 0, bytesRead);
      total += bytesRead;
    }
    await output.sync();
    return { size: total, seekCount: map.seekCount, totalSamples: map.totalSamples };
  } finally {
    await input.close();
    await output.close();
  }
}

function cropSquare256(width, height, rgba, shared) {
  const side = Math.min(width, height);
  const x0 = Math.floor((width - side) / 2);
  const y0 = Math.floor((height - side) / 2);
  const crop = new Uint8Array(side * side * 4);
  if (x0 === 0 && y0 === 0 && side === width) {
    crop.set(rgba.subarray(0, side * side * 4));
  } else {
    for (let y = 0; y < side; y += 1) {
      const src = ((y0 + y) * width + x0) * 4;
      crop.set(rgba.subarray(src, src + side * 4), y * side * 4);
    }
  }
  return shared.downsampleRgba(crop, side, side, 256, 256);
}

function fallbackArtRgba(title, artist) {
  const rgba = new Uint8Array(256 * 256 * 4);
  let seed = 0x811c9dc5;
  for (const ch of `${title || ""}\0${artist || ""}`) {
    seed ^= ch.charCodeAt(0);
    seed = Math.imul(seed, 0x01000193) >>> 0;
  }
  const hue = seed & 0xff;
  for (let y = 0; y < 256; y += 1) {
    for (let x = 0; x < 256; x += 1) {
      const at = (y * 256 + x) * 4;
      const t = (x + y) / 510;
      rgba[at] = Math.round(40 + hue * 0.6 + t * 80);
      rgba[at + 1] = Math.round(60 + (255 - hue) * 0.4 + t * 70);
      rgba[at + 2] = Math.round(120 + t * 90);
      rgba[at + 3] = 255;
    }
  }
  return rgba;
}

async function decodeWithNativeImage(bytes, shared) {
  let nativeImage = null;
  try {
    nativeImage = require("electron").nativeImage;
  } catch {
    nativeImage = null;
  }
  if (typeof nativeImage?.createFromBuffer !== "function") return null;
  const image = nativeImage.createFromBuffer(Buffer.from(bytes));
  if (!image || image.isEmpty()) return null;
  const size = image.getSize();
  const side = Math.min(size.width, size.height);
  if (!side) return null;
  const cropped = image.crop({
    x: Math.floor((size.width - side) / 2),
    y: Math.floor((size.height - side) / 2),
    width: side,
    height: side,
  });
  const resized = cropped.resize({ width: 256, height: 256, quality: "best" });
  const bitmap = resized.toBitmap();
  if (!bitmap || bitmap.length < 256 * 256 * 4) return null;
  const rgba = new Uint8Array(256 * 256 * 4);
  for (let i = 0; i < 256 * 256; i += 1) {
    rgba[i * 4] = bitmap[i * 4 + 2];
    rgba[i * 4 + 1] = bitmap[i * 4 + 1];
    rgba[i * 4 + 2] = bitmap[i * 4];
    rgba[i * 4 + 3] = bitmap[i * 4 + 3];
  }
  void shared;
  return rgba;
}

async function loadAlbumArtRgba({ options, song, internalDir, canonicalProjectFile, shared }) {
  const candidates = [];
  const prepared = libraryStore._exportInternals.preparedAlbumArt(options.albumArt);
  if (prepared?.data) candidates.push({ bytes: new Uint8Array(prepared.data), name: prepared.name || "" });
  if (song.assets?.albumArt) {
    try {
      const asset = await canonicalProjectFile(internalDir, song.assets.albumArt, "album asset");
      candidates.push({ bytes: new Uint8Array(await fs.readFile(asset.path)), name: asset.name });
    } catch {
      /* saved album art unavailable: use the fallback */
    }
  }
  for (const candidate of candidates) {
    const bytes = candidate.bytes;
    const isPng = bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    if (isPng) {
      try {
        const decoded = await shared.decodePngRgba(bytes);
        return cropSquare256(decoded.width, decoded.height, decoded.rgba, shared);
      } catch {
        /* try the next decoder */
      }
    }
    const native = await decodeWithNativeImage(bytes, shared);
    if (native) return native;
  }
  return fallbackArtRgba(song.meta?.title, song.meta?.artist);
}

function quantizeRgba(rgba, levels = 16) {
  const out = new Uint8Array(rgba.length);
  const step = 255 / (levels - 1);
  for (let i = 0; i < rgba.length; i += 1) {
    if (i % 4 === 3) out[i] = rgba[i];
    else out[i] = Math.round(Math.round(rgba[i] / step) * step);
  }
  return out;
}

async function makeThumbnailPng(rgba256, shared) {
  const sizes = [64, 48, 32, 16];
  for (const size of sizes) {
    const small = size === 64 ? shared.downsampleRgba(rgba256, 256, 256, 64, 64) : shared.downsampleRgba(rgba256, 256, 256, size, size);
    for (const image of [small, quantizeRgba(small, 12)]) {
      const png = await shared.encodeRgbaToPng(size, size, image);
      if (png.length <= 0x4000) return png;
    }
  }
  const tiny = shared.downsampleRgba(rgba256, 256, 256, 16, 16);
  return shared.encodeRgbaToPng(16, 16, tiny);
}

async function probeAudioDurationSec(filePath) {
  return new Promise((resolve) => {
    let stderr = "";
    const child = spawn(resolveFfmpegPath(), ["-hide_banner", "-i", filePath], { stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-8000);
    });
    child.on("error", () => resolve(null));
    child.on("close", () => {
      const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
      if (!match) return resolve(null);
      resolve(Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]));
    });
  });
}

function audioDurationFromRecord(song, exportChart) {
  for (const value of [song.meta?.durationSec, exportChart.meta?.durationSec, exportChart.songMeta?.durationSec]) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return 0;
}

function firstBpmFromChart(text) {
  const match = String(text || "").match(/^\s*\d+\s*=\s*B\s+(\d+)/m);
  const value = match ? Number(match[1]) : 120000;
  return Number.isFinite(value) && value > 0 ? value / 1000 : 120;
}

function buildRanksForSong(partTiers, midiResult, shared) {
  const ranks = {};
  const hints = midiResult.ranksHint || {};
  const parts = midiResult.parts || {};
  const keptPro = midiResult.keptPro || {};
  const present = {
    drum: Boolean(parts.drums?.present),
    guitar: Boolean(parts.guitar?.present),
    bass: Boolean(parts.bass?.present),
    vocals: Boolean(parts.vocals?.present),
    keys: Boolean(parts.keys?.present),
  };
  const tiers = {};
  for (const [rawKey, rawTier] of Object.entries(partTiers)) {
    const key = String(rawKey).replace(/^diff_/, "").toLowerCase();
    if (!/^[a-z_]+$/.test(key)) continue;
    const tier = Number(rawTier);
    if (Number.isInteger(tier) && tier >= 0 && tier <= 6) tiers[key] = tier;
  }
  const tierFor = (instrument) => {
    const candidates = [instrument];
    if (instrument === "drum") candidates.push("drums", "drums_real", "drums_real_ps");
    if (instrument === "vocals") candidates.push("vocals_harm");
    if (instrument === "drums") candidates.push("drum");
    for (const key of candidates) {
      if (tiers[key] !== undefined) return tiers[key];
    }
    return null;
  };
  for (const instrument of ["drum", "guitar", "bass", "vocals", "keys"]) {
    if (!present[instrument]) {
      ranks[instrument] = 0;
      continue;
    }
    const tier = tierFor(instrument);
    if (tier !== null) ranks[instrument] = shared.tierToRbRank(instrument === "drum" ? "drum" : instrument, tier);
    else if (hints[instrument] !== undefined) ranks[instrument] = hints[instrument];
    else ranks[instrument] = 0;
  }
  const proMap = [
    ["real_guitar", "guitar"],
    ["real_bass", "bass"],
    ["real_keys", "keys"],
  ];
  for (const [key, fallback] of proMap) {
    if (!keptPro[key]) {
      ranks[key] = 0;
      continue;
    }
    const tier = tierFor(key);
    if (tier !== null) ranks[key] = shared.tierToRbRank(key, tier);
    else ranks[key] = ranks[fallback] || shared.tierToRbRank(key, 1);
  }
  const bandTiers = [];
  for (const instrument of ["drum", "guitar", "bass", "vocals", "keys"]) {
    if (!present[instrument]) continue;
    const tier = tierFor(instrument);
    if (tier !== null) {
      bandTiers.push(tier);
      continue;
    }
    const hintTier = shared.rbRankToTier(instrument === "drum" ? "drum" : instrument, hints[instrument]);
    if (hintTier !== null) bandTiers.push(hintTier);
  }
  if (bandTiers.length) {
    ranks.band = shared.tierToRbRank("band", Math.round(bandTiers.reduce((sum, tier) => sum + tier, 0) / bandTiers.length));
  } else {
    ranks.band = Object.values(keptPro).some(Boolean) ? (hints.band || 0) : 0;
  }
  return ranks;
}

function shortDisplayName(title, artist) {
  const t = String(title || "").trim();
  const a = String(artist || "").trim();
  if (a && t) return `${a} - ${t}`;
  return t || a || "Rock Band 3 Song";
}

async function checkDestination(destPath) {
  const dir = path.dirname(destPath);
  const parent = await fs.stat(dir).catch(() => null);
  if (!parent || !parent.isDirectory()) {
    throw new Error("Choose an existing folder for the Rock Band 3 package.");
  }
  let stat = null;
  try {
    stat = await fs.lstat(destPath);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new Error(BAD_DESTINATION_MESSAGE);
  }
  return stat;
}

// A PS3 pack is a folder the game scans loose, so its destination must not
// exist yet: an export never overwrites a pack folder that is already there.
async function checkPackFolderDestination(destPath) {
  const dir = path.dirname(destPath);
  const parent = await fs.stat(dir).catch(() => null);
  if (!parent || !parent.isDirectory()) {
    throw new Error("Choose an existing folder for the Rock Band 3 PS3 pack.");
  }
  let stat = null;
  try {
    stat = await fs.lstat(destPath);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (stat) {
    throw Object.assign(new Error(PACK_FOLDER_EXISTS_MESSAGE), { code: "RB_PS3_PACK_EXISTS" });
  }
  return null;
}

// PS3 songs.dta is Latin-1 (its entries declare `(encoding latin1)`), folded
// the same way MIDI text is, instead of the CON's UTF-8.
function encodeRbDtaBytes(text, shared) {
  return Uint8Array.from(shared.rbLatin1Text(text));
}

async function copySongPayloadFiles(payloads, stageDir, { signal = null, onProgress = null, totalFiles = null } = {}) {
  let written = 0;
  let size = 0;
  for (const payload of payloads) {
    for (const file of payload.files) {
      if (signal?.aborted) throw abortError();
      const target = path.join(stageDir, ...file.path.split("/"));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(file.diskPath, target);
      written += 1;
      size += file.size;
      await onProgress?.({ phase: "packing", done: written, total: totalFiles });
    }
  }
  return { written, size };
}

async function writePackageFile({ tempPath, files, metadata, shared, onProgress = null, signal = null }) {
  let handle = null;
  try {
    handle = await fs.open(tempPath, "w+");
    const sink = {
      async prepare(totalSize) {
        await handle.truncate(totalSize);
      },
      async write(offset, bytes) {
        let done = 0;
        while (done < bytes.length) {
          const { bytesWritten } = await handle.write(bytes, done, bytes.length - done, offset + done);
          if (!bytesWritten) throw new Error("Could not write the Rock Band 3 package.");
          done += bytesWritten;
        }
      },
    };
    const result = await shared.writeStfs(sink, { files, metadata, onProgress, signal });
    await handle.sync();
    return result;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

function readFileStream(filePath, size) {
  return {
    size,
    async *stream() {
      const handle = await fs.open(filePath, "r");
      try {
        const buffer = Buffer.alloc(65536);
        let position = 0;
        for (;;) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
          if (!bytesRead) break;
          position += bytesRead;
          yield new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead);
        }
      } finally {
        await handle.close();
      }
    },
  };
}

function abortError() {
  const error = new Error("Export canceled.");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

function diskStreamFile(file) {
  return {
    path: file.path,
    diskPath: file.diskPath,
    size: file.size,
    stream: () => readFileStream(file.diskPath, file.size).stream(),
  };
}

function humanizePackDisplayName(destPath) {
  const base = path.basename(String(destPath || ""))
    .replace(/\.rb3con$|\.con$/i, "")
    .replace(/_rb3con$/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(base || "Autochart Pack").slice(0, 127).join("");
}

// How a project's Rock Band 3 saves are told apart: by song_id. New ones are
// seeded from createdAt alone, which stays when an export is opened again and
// when details are edited. Saves made before that seeded it from the project id
// and details, and are known by those.
function rbIdentity(song, { title, artist, charter }, shared) {
  const base = shared.sanitizeRbShortName(title, artist, song.id || "");
  const oldId = (name) => shared.generateRbSongId({ projectId: song.id || base, title, artist, charter: name });
  const songId = !song.createdAt ? oldId(charter) : shared.generateRbSongId({ projectId: `created:${song.createdAt}` });
  const charters = [charter, song.meta?.charter, "", "Autochart", ...(song.versions || []).map((version) => version.meta?.charter)];
  const ids = new Set([songId, ...charters.map((name) => oldId(String(name || "")))]);
  return { base, songId, isOwn: (id) => ids.has(id) };
}

// The { songId, shortName } of a CON at `file` that Autochart saved for this
// one project; null for anything else. Reads its header and songs.dta only.
async function readOwnCon(file, isOwn, shared) {
  let handle = null;
  try {
    if (!(await fs.lstat(file)).isFile()) return null;
    handle = await fs.open(file, "r");
    const { size } = await handle.stat();
    const read = async (offset, length) => {
      const buffer = Buffer.alloc(length);
      for (let done = 0; done < length;) {
        const { bytesRead } = await handle.read(buffer, done, length - done, offset + done);
        if (!bytesRead) throw new Error("Unexpected end of Rock Band container.");
        done += bytesRead;
      }
      return new Uint8Array(buffer.buffer, buffer.byteOffset, length);
    };
    // The description, UTF-16BE at 0x0d11.
    const description = Buffer.from(await read(0x0d11, 254)).swap16().toString("utf16le").split("\0")[0];
    if (!description.endsWith("Exported from Autochart")) return null;
    const container = await shared.openStfs({ size, read });
    const entry = container.findFile("songs/songs.dta");
    if (!entry || entry.size > MAX_OWN_DTA_BYTES) return null;
    const nodes = shared.parseDta(await container.readFile(entry)).filter((node) => node?.type === "list");
    if (nodes.length !== 1 || !isOwn(dtaSongId(nodes[0]))) return null;
    return { songId: dtaSongId(nodes[0]), shortName: dtaEntryName(nodes[0]) };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

// Saves that pick their own name or rewrite songs.dta run one at a time.
let librarySaveQueue = null;
function queueLibrarySave(shared, run) {
  librarySaveQueue ||= shared.createSaveQueue();
  return librarySaveQueue(run);
}

async function prepareRbSongPayload({ context, songId, snapshot, workDir, options = {}, shared }) {
  // One pipeline builds every song piece; `target` only changes how the
  // pieces are named and stamped for their platform (PS3: unswapped art,
  // rating 2, Latin-1 dta, .milo_ps3/.png_ps3 and the plain MIDI under a
  // .mid.edat name).
  const isPs3 = options.target === "ps3";
  const song = snapshot.song;
  const internalDir = snapshot.dir;
  const internals = libraryStore._exportInternals;
  await fs.mkdir(workDir, { recursive: true });
  if (!song.assets?.audio) throw Object.assign(new Error(NO_AUDIO_MESSAGE), { code: "RB_NO_AUDIO" });
  const rawAudioAsset = await internals.canonicalProjectFile(internalDir, song.assets.audio, "audio asset");
  const exportChart = await internals.chartForExport(song, options.versionId, { fillMissing: options.fillMissing === true });
  const versions = Array.isArray(song.versions) ? song.versions : [];
  const exportVersion = versions.find((version) => version.id === exportChart.versionId) || null;
  const projectFile = shared;
  const takeLeadInMs = shared.versionLeadInMs(exportVersion || { meta: exportChart.meta });
  const leadInSilenceMs = shared.audioLeadInMs(song, exportVersion || { meta: exportChart.meta });
  const chartText = shared.delayChart(exportChart.chartText, leadInSilenceMs - takeLeadInMs).chartText;
  const vocals = shared.exportedVocals(song, chartText, leadInSilenceMs, { keepLipsyncRomaji: true });
  const keptTracks = shared.keptMidiTracks(song, chartText, leadInSilenceMs, Boolean(vocals));
  let audioDurationSec = audioDurationFromRecord(song, exportChart);
  if (!(audioDurationSec > 0)) audioDurationSec = (await probeAudioDurationSec(rawAudioAsset.path)) || 0;
  const midi = shared.buildRbMidi(chartText, {
    record: song,
    vocals,
    keptTracks,
    audioDurationSec,
    leadInMs: leadInSilenceMs,
  });
  const presentParts = [];
  if (midi.parts.guitar?.present) presentParts.push("guitar");
  if (midi.parts.bass?.present) presentParts.push("bass");
  if (midi.parts.drums?.present) presentParts.push("drums");
  if (midi.parts.vocals?.present) presentParts.push("vocals");
  if (midi.parts.keys?.present) presentParts.push("keys");
  const hasKeys = Boolean(midi.parts.keys?.present);
  const hasRealStems = song.assets?.stems && ["rb-mogg", "folder-import"].includes(song.assets.stems.origin);
  const engineRoots = [
    typeof context === "object" && context?.cacheFolder ? path.join(String(context.cacheFolder), "engine") : "",
    typeof context === "object" && context?.legacyCacheFolder ? path.join(String(context.legacyCacheFolder), "engine") : "",
    internals.getUserDataPath(context) ? path.join(internals.getUserDataPath(context), "cache", "engine") : "",
  ].filter(Boolean);
  const tables = await internals.exportTables(song, exportVersion || { meta: exportChart.meta }, engineRoots, projectFile);
  let split = null;
  let splitStems = [];
  if (!hasRealStems) {
    const separation = shared.separationForVersion(song, exportVersion || { meta: exportChart.meta }, leadInSilenceMs);
    const matches = separation && shared.separationLeadInMs(separation) === leadInSilenceMs && tables.length;
    if (matches) {
      splitStems = shared.chartedStems({
        chartText,
        parts: exportChart.parts,
        sungVocals: shared.hasPitchedVocals(vocals),
      });
      if (splitStems.length) {
        const analysisPath = String(exportChart.meta?.analysisAudioPath || "");
        const canonicalAnalysis = takeLeadInMs === leadInSilenceMs
          ? await internals.canonicalCacheFile(analysisPath, engineRoots)
          : "";
        const audioSourcePath = canonicalAnalysis || rawAudioAsset.path;
        const padAudioMs = canonicalAnalysis ? 0 : leadInSilenceMs;
        split = await splitStemAudio({
          audioSourcePath,
          padAudioMs,
          tables,
          stems: splitStems,
        });
      }
    }
  }
  const availableStems = hasRealStems
    ? Object.keys(song.assets.stems.stems || song.assets.stems.map?.stems || {})
    : split
      ? ["backing", ...Object.keys(split.stems || {})]
      : ["backing"];
  const layout = shared.planRbExportAudio({
    chartedParts: presentParts,
    availableStems,
    hasKeys,
  });
  const oggPath = path.join(workDir, "audio.ogg");
  const moggPath = path.join(workDir, `song.mogg`);
  try {
    if (hasRealStems && song.assets.stems.origin === "rb-mogg") {
      await encodeRbMoggAudio({
        song,
        internalDir,
        layout,
        totalLeadInMs: midi.totalLeadInMs,
        oggPath,
        canonicalProjectFile: internals.canonicalProjectFile,
        mixPath: rawAudioAsset.path,
        shared,
      });
    } else if (hasRealStems && song.assets.stems.origin === "folder-import") {
      await encodeFolderStemsAudio({
        song,
        internalDir,
        layout,
        totalLeadInMs: midi.totalLeadInMs,
        oggPath,
        canonicalProjectFile: internals.canonicalProjectFile,
      });
    } else if (split) {
      const extraLeadInMs = Math.max(0, midi.totalLeadInMs - leadInSilenceMs);
      await encodeSplitStemsAudio({ split, layout, extraLeadInMs, oggPath });
    } else {
      await encodeFullMixAudio({
        audioPath: rawAudioAsset.path,
        layout,
        totalLeadInMs: midi.totalLeadInMs,
        oggPath,
      });
    }
    const moggInfo = await writeMoggFromOgg({ oggPath, moggPath, shared });
    await fs.rm(oggPath, { force: true }).catch(() => {});
    const rgba256 = await loadAlbumArtRgba({
      options,
      song,
      internalDir,
      canonicalProjectFile: internals.canonicalProjectFile,
      shared,
    });
    const thumbPng = await makeThumbnailPng(rgba256, shared);
    const texBytes = shared.encodeRgbaToXboxTex(256, 256, rgba256, { mipmaps: 4, swapXbox16: !isPs3 });
    const outputDurationSec = audioDurationSec + midi.totalLeadInMs / 1000;
    const lipsyncDurationSec = Math.max(outputDurationSec, Number.isFinite(midi.endMs) ? midi.endMs / 1000 : 0);
    const miloBytes = shared.buildRbMilo({
      durationSec: lipsyncDurationSec,
      vocalParts: midi.vocalParts || 0,
      lines: midi.lipsyncLines,
      lang: song.parts?.vocals?.lyricsLang || "",
    });
    const title = String(song.meta?.title || "Untitled");
    const artist = String(song.meta?.artist || "Unknown");
    const charter = String(song.meta?.charter || exportChart.meta?.charter || exportChart.songMeta?.charter || "");
    const identity = rbIdentity(song, { title, artist, charter }, shared);
    const picked = await options.pickIdentity?.(identity);
    const shortName = picked?.shortName || options.shortName || shared.sanitizeRbShortName(title, artist, song.id || "");
    const songIdValue = picked?.songIdValue ?? options.songIdValue ?? identity.songId;
    const ranks = buildRanksForSong(shared.exportedTiers(exportChart.songMeta, { ...exportChart, tiers: options.tiers }).tiers, midi, shared);
    const songLengthMs = Math.max(Math.round(midi.endMs), Math.round(outputDurationSec * 1000));
    const dtaText = shared.buildRbSongDta({
      shortName,
      title,
      artist,
      album: song.meta?.album || "",
      trackNumber: song.meta?.albumTrack,
      year: song.meta?.year,
      genre: song.meta?.genre,
      charter,
      songId: songIdValue,
      songLengthMs,
      previewStartMs: song.meta?.previewStartMs,
      previewEndMs: song.meta?.previewEndMs,
      vocalParts: midi.vocalParts,
      chartedParts: presentParts,
      hasKeys,
      layout,
      ranks,
      soloParts: midi.soloParts,
      bpm: firstBpmFromChart(chartText),
      fallbackId: song.id || "",
      ...(isPs3 ? { rating: 2, encoding: "latin1" } : {}),
    });
    const midiPath = path.join(workDir, "song.mid");
    const miloPath = path.join(workDir, isPs3 ? "song.milo_ps3" : "song.milo_xbox");
    const texPath = path.join(workDir, isPs3 ? "keep.png_ps3" : "keep.png_xbox");
    await fs.writeFile(midiPath, midi.midiBytes);
    await fs.writeFile(miloPath, miloBytes);
    await fs.writeFile(texPath, texBytes);
    return {
      target: isPs3 ? "ps3" : "xbox360",
      shortName,
      songIdValue,
      versionId: exportChart.versionId,
      title,
      artist,
      dtaText,
      thumbPng,
      midiBytes: midi.midiBytes,
      miloBytes,
      texBytes,
      filled: Array.isArray(exportChart.filled) ? exportChart.filled : [],
      warnings: midi.warnings,
      totalLeadInMs: midi.totalLeadInMs,
      endMs: midi.endMs,
      files: [
        { path: `songs/${shortName}/${shortName}.${isPs3 ? "mid.edat" : "mid"}`, diskPath: midiPath, size: midi.midiBytes.length },
        { path: `songs/${shortName}/${shortName}.mogg`, diskPath: moggPath, size: moggInfo.size },
        { path: `songs/${shortName}/gen/${shortName}.${isPs3 ? "milo_ps3" : "milo_xbox"}`, diskPath: miloPath, size: miloBytes.length },
        { path: `songs/${shortName}/gen/${shortName}_keep.${isPs3 ? "png_ps3" : "png_xbox"}`, diskPath: texPath, size: texBytes.length },
      ],
    };
  } catch (err) {
    await fs.rm(oggPath, { force: true }).catch(() => {});
    throw err;
  }
}

// `target.folder` is where the package goes; `target.pick(identity)` gives its
// { dest, shortName, songIdValue } once the song's details are known.
async function exportSnapshotToRb3Con(context, songId, snapshot, target, options, shared) {
  let resolvedDest = "";
  const pickIdentity = async (identity) => {
    const picked = await target.pick(identity);
    resolvedDest = picked.dest;
    await checkDestination(resolvedDest);
    return picked;
  };
  const workDir = path.join(target.folder, `.autochart-rb3-pack-${process.pid}-${crypto.randomUUID()}`);
  let tempDest = null;
  await fs.mkdir(workDir, { recursive: true });
  try {
    const payload = await prepareRbSongPayload({ context, songId, snapshot, workDir, options: { ...options, pickIdentity }, shared });
    const files = [
      { path: "songs/songs.dta", data: new TextEncoder().encode(payload.dtaText) },
      ...payload.files.map(diskStreamFile),
    ];
    tempDest = `${resolvedDest}.tmp-${process.pid}-${crypto.randomUUID()}`;
    const displayName = shortDisplayName(payload.title, payload.artist);
    const stfsResult = await writePackageFile({
      tempPath: tempDest,
      files,
      metadata: {
        displayName,
        displayDescription: "Exported from Autochart",
        titleName: "Rock Band 3",
        thumbnail: payload.thumbPng,
        titleThumbnail: payload.thumbPng,
        transferFlags: 0xc0,
        contentType: 1,
        titleId: shared.RB3_TITLE_ID,
      },
      shared,
    });
    await checkDestination(resolvedDest);
    await target.confirm?.(resolvedDest);
    await fs.rename(tempDest, resolvedDest);
    tempDest = null;
    return {
      path: resolvedDest,
      format: "rb3-con",
      songId,
      versionId: payload.versionId,
      shortName: payload.shortName,
      totalLeadInMs: payload.totalLeadInMs,
      endMs: payload.endMs,
      filled: payload.filled,
      warnings: payload.warnings,
      size: stfsResult.totalSize,
    };
  } finally {
    if (tempDest) await fs.rm(tempDest, { force: true }).catch(() => {});
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function withExportSnapshot(context, songId, run) {
  const snapshot = await libraryStore._exportInternals.snapshotProjectForExport(context, songId);
  try {
    return await run(snapshot);
  } finally {
    await fs.rm(snapshot.dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function exportSongToRb3Con(context, songId, destFilePath, options = {}) {
  if (!songId) throw new Error("No project selected to export.");
  if (!destFilePath) throw new Error("Choose a destination for the Rock Band 3 package.");
  const shared = await sharedModules();
  const dest = path.resolve(destFilePath);
  await checkDestination(dest);
  // Replacing this project's own package keeps its song_id, and the scores with it.
  const target = {
    folder: path.dirname(dest),
    pick: async ({ isOwn }) => ({ dest, songIdValue: (await readOwnCon(dest, isOwn, shared))?.songId }),
  };
  return withExportSnapshot(context, songId, (snapshot) => exportSnapshotToRb3Con(context, songId, snapshot, target, options, shared));
}

// Save to Rock Band 3 and Export all: this project's package in `folder` is
// replaced, otherwise the song gets a free file and short name. `taken` holds
// the file names already used in this run.
async function saveSongToRb3ConFolder(context, songId, folder, options = {}, taken = new Set()) {
  if (!songId) throw new Error("No project selected to save.");
  const shared = await sharedModules();
  const root = path.resolve(folder);
  return queueLibrarySave(shared, () => withExportSnapshot(context, songId, (snapshot) => {
    let isOwnId = () => false;
    const target = {
      folder: root,
      pick: async ({ base, songId: newId, isOwn }) => {
        isOwnId = isOwn;
        const entries = await fs.readdir(root);
        const used = new Set([...taken].map(shared.nameKey));
        // This project's package, whatever it was named when it was saved.
        for (const name of [...entries].sort()) {
          if (name.startsWith(".") || name.includes(".tmp-") || used.has(shared.nameKey(name))) continue;
          const own = await readOwnCon(path.join(root, name), isOwn, shared);
          if (!own) continue;
          taken.add(name.toLowerCase());
          return { dest: path.join(root, name), shortName: own.shortName, songIdValue: own.songId };
        }
        // A new one: the file and the short name inside are numbered alike.
        const shortNames = new Map();
        const nameFor = (n) => {
          const shortName = shared.rbShortNameAt(base, n);
          const name = shared.sanitizeRbSaveName(`${shortName}_rb3con`);
          shortNames.set(name, shortName);
          return name;
        };
        const { name } = await shared.pickExportName({ entries, nameFors: [nameFor], isOwn: () => false, taken });
        taken.add(name.toLowerCase());
        return { dest: path.join(root, name), shortName: shortNames.get(name), songIdValue: newId };
      },
      confirm: async (dest) => {
        const there = await fs.lstat(dest).catch((err) => { if (err?.code !== "ENOENT") throw err; });
        if (there && !await readOwnCon(dest, isOwnId, shared)) {
          throw new Error(`"${path.basename(dest)}" holds a different song. Try saving again.`);
        }
      },
    };
    return exportSnapshotToRb3Con(context, songId, snapshot, target, options, shared);
  }));
}

async function exportSnapshotToRb3Ps3Folder(context, songId, snapshot, destDir, options, shared) {
  const resolvedDest = path.resolve(destDir);
  await checkPackFolderDestination(resolvedDest);
  const parent = path.dirname(resolvedDest);
  const workDir = path.join(parent, `.autochart-rb3-ps3-${process.pid}-${crypto.randomUUID()}`);
  const stageDir = path.join(parent, `.autochart-rb3-ps3-stage-${process.pid}-${crypto.randomUUID()}`);
  await fs.mkdir(workDir, { recursive: true });
  let staged = false;
  try {
    const payload = await prepareRbSongPayload({
      context,
      songId,
      snapshot,
      workDir,
      options: { ...options, target: "ps3" },
      shared,
    });
    const dtaBytes = encodeRbDtaBytes(payload.dtaText, shared);
    await fs.mkdir(path.join(stageDir, "songs"), { recursive: true });
    await fs.writeFile(path.join(stageDir, "songs", "songs.dta"), dtaBytes);
    const { size } = await copySongPayloadFiles([payload], stageDir);
    await checkPackFolderDestination(resolvedDest);
    await fs.rename(stageDir, resolvedDest);
    staged = true;
    return {
      path: resolvedDest,
      format: "rb3-ps3",
      songId,
      versionId: payload.versionId,
      shortName: payload.shortName,
      totalLeadInMs: payload.totalLeadInMs,
      endMs: payload.endMs,
      filled: payload.filled,
      warnings: payload.warnings,
      size: size + dtaBytes.length,
    };
  } finally {
    if (!staged) await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function exportSongToRb3Ps3Folder(context, songId, destDirPath, options = {}) {
  if (!songId) throw new Error("No project selected to export.");
  if (!destDirPath) throw new Error("Choose a destination folder for the Rock Band 3 PS3 pack.");
  const shared = await sharedModules();
  return withExportSnapshot(context, songId, (snapshot) => exportSnapshotToRb3Ps3Folder(context, songId, snapshot, destDirPath, options, shared));
}

// Prepares every pack item's song pieces under workRoot, in order, with
// unique short names and song ids. Songs that fail are skipped (and named)
// unless the caller asked to abort on any failure; encoding and abort
// errors always stop the pack.
async function preparePackPayloads(context, items, workRoot, options, shared, target) {
  const usedShortNames = new Set();
  const usedSongIds = new Set();
  const prepared = [];
  const failed = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] || {};
    if (options.signal?.aborted) throw abortError();
    if (!item.songId) {
      failed.push({ songId: "", title: "", code: "RB_BAD_ITEM", message: "No project selected to export." });
      continue;
    }
    await options.onProgress?.({ phase: "preparing", done: index, total: items.length, songId: item.songId });
    let snapshot = null;
    let songWorkDir = null;
    try {
      snapshot = await libraryStore._exportInternals.snapshotProjectForExport(context, item.songId);
      const song = snapshot.song;
      const title = String(song.meta?.title || "Untitled");
      const artist = String(song.meta?.artist || "Unknown");
      const baseShort = shared.sanitizeRbShortName(title, artist, song.id || "");
      const shortName = shared.uniqueRbShortName(baseShort, usedShortNames);
      const pickIdentity = ({ songId }) => ({ shortName, songIdValue: shared.uniqueRbSongId(songId, usedSongIds) });
      songWorkDir = path.join(workRoot, `song-${index}-${shortName}`);
      const payload = await prepareRbSongPayload({
        context,
        songId: item.songId,
        snapshot,
        workDir: songWorkDir,
        options: { ...item, fillMissing: options.fillMissing === true, pickIdentity, target },
        shared,
      });
      prepared.push({ ...payload, projectSongId: item.songId });
    } catch (err) {
      if (options.onSongError === "abort" || err?.code === "RB_NO_LIBVORBIS" || err?.name === "AbortError") throw err;
      failed.push({
        songId: item.songId,
        title: snapshot?.song?.meta?.title || "",
        code: err?.code || "",
        message: err?.message || String(err),
      });
      if (songWorkDir) await fs.rm(songWorkDir, { recursive: true, force: true }).catch(() => {});
    } finally {
      if (snapshot?.dir) await fs.rm(snapshot.dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  return { prepared, failed };
}

function packEmptyError(failed) {
  const error = new Error(failed.length
    ? `No songs could be added to the Rock Band 3 pack (${failed.length} skipped).`
    : "No songs selected to pack.");
  error.code = "RB_PACK_EMPTY";
  error.failed = failed;
  return error;
}

async function exportSongsToRb3Pack(context, items, destFilePath, options = {}) {
  if (!Array.isArray(items) || !items.length) throw new Error("No songs selected to pack.");
  if (!destFilePath) throw new Error("Choose a destination for the Rock Band 3 pack.");
  const shared = await sharedModules();
  const resolvedDest = path.resolve(destFilePath);
  await checkDestination(resolvedDest);
  const workRoot = path.join(path.dirname(resolvedDest), `.autochart-rb3-pack-${process.pid}-${crypto.randomUUID()}`);
  await fs.mkdir(workRoot, { recursive: true });
  let tempDest = null;
  try {
    const { prepared, failed } = await preparePackPayloads(context, items, workRoot, options, shared, "xbox360");
    if (!prepared.length) throw packEmptyError(failed);
    const dtaBytes = new TextEncoder().encode(shared.mergeRbSongsDta(prepared.map((payload) => payload.dtaText)));
    const files = [
      { path: "songs/songs.dta", data: dtaBytes },
      ...prepared.flatMap((payload) => payload.files.map(diskStreamFile)),
    ];
    const layout = shared.layoutStfsBlocks(files);
    await options.onProgress?.({ phase: "packing", done: 0, total: layout.totalAllocatedBlockCount });
    tempDest = `${resolvedDest}.tmp-${process.pid}-${crypto.randomUUID()}`;
    const thumbnail = prepared[0].thumbPng;
    const stfsResult = await writePackageFile({
      tempPath: tempDest,
      files,
      metadata: {
        displayName: options.displayName || humanizePackDisplayName(destFilePath),
        displayDescription: prepared.length === 1 ? "Exported from Autochart" : `${prepared.length} songs · Exported from Autochart`,
        titleName: "Rock Band 3",
        thumbnail,
        titleThumbnail: thumbnail,
        transferFlags: 0xc0,
        contentType: 1,
        titleId: shared.RB3_TITLE_ID,
      },
      shared,
      onProgress: async ({ writtenBlocks, totalBlocks }) => {
        await options.onProgress?.({ phase: "packing", done: writtenBlocks, total: totalBlocks });
      },
      signal: options.signal || null,
    });
    await checkDestination(resolvedDest);
    await fs.rename(tempDest, resolvedDest);
    tempDest = null;
    return {
      path: resolvedDest,
      format: "rb3-pack",
      exported: prepared.map((payload) => ({
        songId: payload.projectSongId,
        versionId: payload.versionId,
        title: payload.title,
        shortName: payload.shortName,
        filled: payload.filled,
        warnings: payload.warnings,
      })),
      failed,
      size: stfsResult.totalSize,
    };
  } finally {
    if (tempDest) await fs.rm(tempDest, { force: true }).catch(() => {});
    await fs.rm(workRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function exportSongsToRb3Ps3Pack(context, items, destDirPath, options = {}) {
  if (!Array.isArray(items) || !items.length) throw new Error("No songs selected to pack.");
  if (!destDirPath) throw new Error("Choose a destination folder for the Rock Band 3 PS3 pack.");
  const shared = await sharedModules();
  const resolvedDest = path.resolve(destDirPath);
  await checkPackFolderDestination(resolvedDest);
  const parent = path.dirname(resolvedDest);
  const workRoot = path.join(parent, `.autochart-rb3-ps3-${process.pid}-${crypto.randomUUID()}`);
  const stageDir = path.join(parent, `.autochart-rb3-ps3-stage-${process.pid}-${crypto.randomUUID()}`);
  await fs.mkdir(workRoot, { recursive: true });
  let staged = false;
  try {
    const { prepared, failed } = await preparePackPayloads(context, items, workRoot, options, shared, "ps3");
    if (!prepared.length) throw packEmptyError(failed);
    const dtaBytes = encodeRbDtaBytes(shared.mergeRbSongsDta(prepared.map((payload) => payload.dtaText)), shared);
    const totalFiles = 1 + prepared.reduce((sum, payload) => sum + payload.files.length, 0);
    await options.onProgress?.({ phase: "packing", done: 0, total: totalFiles });
    if (options.signal?.aborted) throw abortError();
    await fs.mkdir(path.join(stageDir, "songs"), { recursive: true });
    await fs.writeFile(path.join(stageDir, "songs", "songs.dta"), dtaBytes);
    let copied = 1;
    const { size } = await copySongPayloadFiles(prepared, stageDir, {
      signal: options.signal || null,
      totalFiles,
      onProgress: async (event) => {
        copied = event.done + 1;
        await options.onProgress?.({ phase: "packing", done: copied, total: totalFiles });
      },
    });
    await checkPackFolderDestination(resolvedDest);
    await fs.rename(stageDir, resolvedDest);
    staged = true;
    return {
      path: resolvedDest,
      format: "rb3-ps3-pack",
      exported: prepared.map((payload) => ({
        songId: payload.projectSongId,
        versionId: payload.versionId,
        title: payload.title,
        shortName: payload.shortName,
        filled: payload.filled,
        warnings: payload.warnings,
      })),
      failed,
      size: size + dtaBytes.length,
    };
  } finally {
    if (!staged) await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(workRoot, { recursive: true, force: true }).catch(() => {});
  }
}

// Save to Rock Band 3 on PS3: every saved song lives in one "autochart" pack
// inside the game's USRDIR, and saving a project again replaces its folder and
// its songs.dta entry. Saves run one at a time so the shared songs.dta never
// loses an entry to a parallel save.
const RB3_PS3_LIBRARY_PACK = "autochart";

function dtaEntryName(node) {
  const head = node?.type === "list" ? node.items?.[0] : null;
  return head && (head.type === "symbol" || head.type === "string") ? String(head.value) : "";
}

function dtaSongId(node) {
  const prop = node.items.find((item) => item?.type === "list" && item.items[0]?.value === "song_id");
  return prop?.items[1]?.value;
}

async function readPackDtaEntries(dtaPath, shared) {
  let bytes;
  try {
    bytes = await fs.readFile(dtaPath);
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  return shared.parseDta(new Uint8Array(bytes)).filter((node) => node?.type === "list");
}

// Swaps the staged song folder in and then the new songs.dta (already written
// to `tempDta`). The old folder is deleted only once both are in place; if
// either step fails, the old folder comes back.
async function replaceSongFolderAndDta(songsDir, shortName, stagedSongDir, tempDta, dtaPath) {
  const dest = path.join(songsDir, shortName);
  const old = path.join(songsDir, `.${shortName}.old-${process.pid}-${crypto.randomUUID()}`);
  let moved = false;
  try {
    await fs.rename(dest, old);
    moved = true;
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  let placed = false;
  try {
    await fs.rename(stagedSongDir, dest);
    placed = true;
    await fs.rename(tempDta, dtaPath);
  } catch (err) {
    if (placed) await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
    if (moved) await fs.rename(old, dest).catch(() => {});
    throw err;
  }
  if (moved) await fs.rm(old, { recursive: true, force: true }).catch(() => {});
  return dest;
}

async function saveSnapshotToRb3Ps3Library(context, songId, snapshot, usrdir, options, shared) {
  const songsDir = path.join(path.resolve(usrdir), RB3_PS3_LIBRARY_PACK, "songs");
  await fs.mkdir(songsDir, { recursive: true });
  const workDir = path.join(songsDir, `.autochart-work-${process.pid}-${crypto.randomUUID()}`);
  const stageDir = path.join(songsDir, `.autochart-stage-${process.pid}-${crypto.randomUUID()}`);
  const dtaPath = path.join(songsDir, "songs.dta");
  let tempDta = null;
  let isOwnId = () => false;
  // This project's entry is found by song_id under any short name; a new one
  // takes a short name no entry or folder has.
  const pickIdentity = async ({ base, songId: newId, isOwn }) => {
    isOwnId = isOwn;
    const entries = await readPackDtaEntries(dtaPath, shared);
    const own = entries.find((node) => isOwn(dtaSongId(node)) && /^[a-z0-9_]+$/i.test(dtaEntryName(node)));
    if (own) return { shortName: dtaEntryName(own), songIdValue: dtaSongId(own) };
    const used = new Set([...entries.map(dtaEntryName), ...await fs.readdir(songsDir)].map((name) => name.toLowerCase()));
    return {
      shortName: shared.uniqueRbShortName(base, used),
      songIdValue: shared.uniqueRbSongId(newId, new Set(entries.map(dtaSongId))),
    };
  };
  try {
    const payload = await prepareRbSongPayload({
      context,
      songId,
      snapshot,
      workDir,
      options: { ...options, target: "ps3", pickIdentity },
      shared,
    });
    const { size } = await copySongPayloadFiles([payload], stageDir);
    // songs.dta may have changed while the song was built, so it's read again
    // and the short name has to be this project's still, or free.
    const current = await readPackDtaEntries(dtaPath, shared);
    const lower = payload.shortName.toLowerCase();
    const named = current.filter((node) => dtaEntryName(node).toLowerCase() === lower);
    const free = named.length || !(await fs.readdir(songsDir)).some((name) => name.toLowerCase() === lower);
    if (!free || named.some((node) => !isOwnId(dtaSongId(node)))) {
      throw new Error(`"${payload.shortName}" holds a different song. Try saving again.`);
    }
    const kept = current.filter((node) => dtaEntryName(node).toLowerCase() !== lower);
    const dtaText = shared.mergeRbSongsDta([...kept.map((node) => shared.serializeDta([node])), payload.dtaText]);
    const dtaBytes = encodeRbDtaBytes(dtaText, shared);
    tempDta = `${dtaPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    const handle = await fs.open(tempDta, "w");
    try {
      await handle.writeFile(dtaBytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const songPath = await replaceSongFolderAndDta(songsDir, payload.shortName, path.join(stageDir, "songs", payload.shortName), tempDta, dtaPath);
    tempDta = null;
    return {
      path: songPath,
      format: "rb3-ps3",
      songId,
      versionId: payload.versionId,
      shortName: payload.shortName,
      filled: payload.filled,
      warnings: payload.warnings,
      size: size + dtaBytes.length,
    };
  } finally {
    if (tempDta) await fs.rm(tempDta, { force: true }).catch(() => {});
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function saveSongToRb3Ps3Library(context, songId, usrdir, options = {}) {
  if (!songId) throw new Error("No project selected to save.");
  if (!usrdir) throw new Error("Choose a Rock Band 3 PS3 library folder in Settings first.");
  const shared = await sharedModules();
  return queueLibrarySave(shared, () => withExportSnapshot(context, songId, (snapshot) => saveSnapshotToRb3Ps3Library(context, songId, snapshot, usrdir, options, shared)));
}

async function isDir(dir) {
  return (await fs.stat(dir).catch(() => null))?.isDirectory() === true;
}

// Rock Band 3's PS3 title ids: US, then Europe.
const RB3_PS3_TITLE_IDS = ["BLUS30463", "BLES00986"];

async function firstDir(dirs) {
  for (const dir of dirs) if (await isDir(dir)) return dir;
  return "";
}

// A child folder by name, whatever its case (Wine prefixes may say "Content").
async function childDir(parent, name) {
  const entries = await fs.readdir(parent, { withFileTypes: true }).catch(() => []);
  const match = entries.find((entry) => entry.isDirectory() && entry.name.toLowerCase() === name.toLowerCase());
  return match ? path.join(parent, match.name) : "";
}

// The folder the game reads songs from, found from a folder near it: Xenia's
// own folder or its content folder resolves to Rock Band 3's songs folder,
// RPCS3's dev_hdd0 (or the game's folder) to the game's USRDIR. Any other
// folder (a modded console's drive) is used as picked.
async function resolveRb3SongsFolder(format, picked) {
  const folder = path.resolve(picked);
  const name = path.basename(folder).toLowerCase();
  if (format === "rb3-ps3") {
    if (name === "usrdir") return folder;
    const usrdirs = (gameDir) => RB3_PS3_TITLE_IDS.map((id) => path.join(gameDir, id, "USRDIR"));
    const candidates = RB3_PS3_TITLE_IDS.some((id) => id.toLowerCase() === name) ? [path.join(folder, "USRDIR")]
      : name === "game" ? usrdirs(folder)
        : name === "dev_hdd0" ? usrdirs(path.join(folder, "game"))
          : [
            ...usrdirs(path.join(folder, "dev_hdd0", "game")),
            ...usrdirs(path.join(folder, "config", "rpcs3", "dev_hdd0", "game")),
          ];
    const found = await firstDir(candidates);
    if (found) return found;
    // An emulator folder without the game would hide the songs where the game never looks.
    if (name === "game" || name === "dev_hdd0" || RB3_PS3_TITLE_IDS.some((id) => id.toLowerCase() === name)) {
      throw new Error("Couldn't find Rock Band 3 in that folder. Pick the game's USRDIR folder in Settings.");
    }
    return folder;
  }
  if (name === "00000001") return folder;
  if (name === "45410914") return path.join(folder, "00000001");
  if (/^[0-9a-f]{16}$/i.test(name)) return path.join(folder, "45410914", "00000001");
  const content = name === "content" ? folder : await childDir(folder, "content");
  if (!content) return folder;
  // The default profile first, then the others in a fixed order.
  const profiles = (await fs.readdir(content, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && /^[0-9a-f]{16}$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a === "0000000000000000" ? -1 : b === "0000000000000000" ? 1 : a.localeCompare(b)));
  let profile = "0000000000000000";
  for (const id of profiles) {
    if (await isDir(path.join(content, id, "45410914"))) {
      profile = id;
      break;
    }
  }
  return path.join(content, profile, "45410914", "00000001");
}

module.exports = {
  saveSongToRb3Ps3Library,
  saveSongToRb3ConFolder,
  resolveRb3SongsFolder,
  RB3_PS3_LIBRARY_PACK,
  exportSongToRb3Con,
  exportSongsToRb3Pack,
  exportSongToRb3Ps3Folder,
  exportSongsToRb3Ps3Pack,
  prepareRbSongPayload,
  NO_AUDIO_MESSAGE,
  BAD_DESTINATION_MESSAGE,
  PACK_FOLDER_EXISTS_MESSAGE,
  MISSING_LIBVORBIS_MESSAGE,
};
