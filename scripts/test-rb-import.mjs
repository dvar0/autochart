// Checks for the Rock Band import pipeline: stored original stems on desktop
// and browser projects, synthetic CON/RBA import (including locked moggs),
// Ch/YARG folder real-stem storage and silent-stem filtering, real-stem
// export, and optional real-file checks with RB_IMPORT_SAMPLE=<dir>.
//
//   node scripts/test-rb-import.mjs
//   RB_IMPORT_SAMPLE=/path/to/cons node scripts/test-rb-import.mjs

import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const libraryStore = require("../electron/libraryStore.cjs");
const rbMain = require("../electron/rbImport.cjs");
const { resolveFfmpegPath } = require("../electron/ffmpegPath.cjs");
const { FileCapabilityRegistry } = require("../electron/fileCapabilities.cjs");
const { resolveLibrarySavePayload } = require("../electron/libraryPayload.cjs");

let checks = 0;
const eq = (actual, expected, label) => {
  checks += 1;
  assert.deepEqual(actual, expected, label);
};
const ok = (value, label) => {
  checks += 1;
  assert.ok(value, label);
};
const same = (actual, expected, label) => {
  checks += 1;
  assert.strictEqual(actual, expected, label);
};
const close = (actual, expected, epsilon, label) => {
  checks += 1;
  assert.ok(Math.abs(actual - expected) <= epsilon, `${label}: expected ${expected}, got ${actual}`);
};

const CHART = [
  "[Song]", "{", "  Resolution = 192", "}",
  "[SyncTrack]", "{", "  0 = B 120000", "}",
  "[Events]", "{", '  0 = E "section Intro"', "}",
  "[ExpertSingle]", "{", "  0 = N 0 0", "  192 = N 1 0", "}",
  "[ExpertDrums]", "{", "  0 = N 0 0", "  192 = N 1 0", "}",
  "[ExpertDoubleBass]", "{", "  0 = N 0 0", "  192 = N 0 0", "}",
  "",
].join("\n");

function bytes(text) {
  return new TextEncoder().encode(text);
}

function concatBytes(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

async function exists(target) {
  try {
    await fs.lstat(target);
    return true;
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

function writeU24le(target, offset, value) {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
}

function buildRbaFile({ version = 4, slots = {} } = {}) {
  const names = ["songsDta", "midi", "mogg", "milo", "albumArt", "weights", "backend"];
  const header = new Uint8Array(0x40);
  const view = new DataView(header.buffer);
  header.set([0x52, 0x42, 0x53, 0x46], 0);
  view.setUint32(4, version, true);
  let offset = 0x40;
  const offsets = [];
  const lengths = [];
  for (const name of names) {
    const content = slots[name] || null;
    offsets.push(content ? offset : 0);
    lengths.push(content ? content.length : 0);
    if (content) offset += content.length;
  }
  offsets.forEach((value, index) => view.setUint32(0x08 + index * 4, value, true));
  lengths.forEach((value, index) => view.setUint32(0x24 + index * 4, value, true));
  const out = new Uint8Array(offset);
  out.set(header, 0);
  let at = 0x40;
  for (const name of names) {
    const content = slots[name];
    if (!content) continue;
    out.set(content, at);
    at += content.length;
  }
  return out;
}

function dataBlockToBackingBlock(blockNum, shift) {
  const mult = 1 << shift;
  let backing = blockNum + Math.floor((blockNum + 0xaa) / 0xaa) * mult;
  if (blockNum >= 0xaa) {
    backing += (Math.floor(blockNum / 0x70e4) + 1) * mult;
    if (blockNum >= 0x70e4) backing += mult;
  }
  return backing;
}

function buildStfsFile({ magic = "CON ", headerSize = 0xad0e, blockSeparation = 1, displayName = "Synthetic Pack", files = [] }) {
  const dataBase = (headerSize + 0x0fff) & ~0x0fff;
  const shift = magic === "LIVE" || magic === "PIRS" || (blockSeparation & 1) === 1 ? 0 : 1;
  const backingBlockToOffset = (backing, base) => base + backing * 4096;
  const dirs = new Map();
  const entries = [];
  const ensureDir = (dir) => {
    if (!dir || dirs.has(dir)) return dirs.get(dir) ?? -1;
    const slash = dir.lastIndexOf("/");
    const parent = ensureDir(slash === -1 ? "" : dir.slice(0, slash));
    const name = slash === -1 ? dir : dir.slice(slash + 1);
    const index = entries.length;
    entries.push({ type: "dir", name, parent });
    dirs.set(dir, index);
    return index;
  };
  let nextLogical = 0;
  for (const file of files) {
    const slash = file.path.lastIndexOf("/");
    const parent = ensureDir(slash === -1 ? "" : file.path.slice(0, slash));
    const name = slash === -1 ? file.path : file.path.slice(slash + 1);
    const blocks = Math.ceil(file.bytes.length / 4096);
    const start = nextLogical;
    for (let i = 0; i < blocks; i += 1) nextLogical += 1;
    entries.push({
      type: "file", name, parent, bytes: file.bytes, startingBlock: start, allocatedBlocks: blocks,
      consecutive: true, fileIndex: true,
    });
    entries[entries.length - 1].blocks = Array.from({ length: blocks }, (_, i) => start + i);
  }
  const tableBlocks = Math.max(1, Math.ceil(entries.length / 64));
  const tableStart = nextLogical;
  for (let i = 0; i < tableBlocks; i += 1) nextLogical += 1;
  const maxLogical = Math.max(0, nextLogical - 1);
  const backingCount = dataBlockToBackingBlock(maxLogical, shift) + 1;
  const out = new Uint8Array(dataBase + backingCount * 4096);
  const view = new DataView(out.buffer);
  out.set([...magic].map((char) => char.charCodeAt(0)), 0);
  view.setUint32(0x340, headerSize, false);
  view.setUint32(0x344, 2, false);
  view.setUint32(0x348, 0, false);
  out[0x379] = 0x24;
  out[0x37b] = blockSeparation;
  view.setUint16(0x37c, tableBlocks, true);
  writeU24le(out, 0x37e, tableStart);
  view.setUint32(0x395, maxLogical + 1, false);
  for (let i = 0; i < displayName.length; i += 1) {
    const code = displayName.charCodeAt(i);
    out[0x411 + i * 2] = code >>> 8;
    out[0x411 + i * 2 + 1] = code & 0xff;
  }
  const blockOffset = (logical) => backingBlockToOffset(dataBlockToBackingBlock(logical, shift), dataBase);
  for (const entry of entries) {
    if (entry.type !== "file") continue;
    let at = 0;
    for (const logical of entry.blocks) {
      out.set(entry.bytes.subarray(at, at + 4096), blockOffset(logical));
      at += 4096;
    }
  }
  const tables = Array.from({ length: tableBlocks }, () => new Uint8Array(4096));
  entries.forEach((entry, index) => {
    const buffer = tables[Math.floor(index / 64)];
    const base = (index % 64) * 64;
    const nameBytes = bytes(entry.name);
    buffer.set(nameBytes.subarray(0, 40), base);
    const tb = new DataView(buffer.buffer);
    if (entry.type === "dir") {
      buffer[base + 0x28] = 0x80 | nameBytes.length;
      tb.setInt16(base + 0x32, entry.parent, false);
    } else {
      buffer[base + 0x28] = 0x40 | nameBytes.length;
      writeU24le(buffer, base + 0x29, entry.allocatedBlocks);
      writeU24le(buffer, base + 0x2c, entry.allocatedBlocks);
      writeU24le(buffer, base + 0x2f, entry.startingBlock);
      tb.setInt16(base + 0x32, entry.parent, false);
      tb.setUint32(base + 0x34, entry.bytes.length, false);
    }
  });
  tables.forEach((buffer, index) => out.set(buffer, blockOffset(tableStart + index)));
  for (let i = 0; i < tableBlocks; i += 1) {
    const logical = tableStart + i;
    const tableIndex = Math.floor(logical / 0xaa);
    const baseBacking = tableIndex === 0 ? 0 : dataBlockToBackingBlock(tableIndex * 0xaa, shift) - (1 << shift);
    for (let copy = 0; copy < (1 << shift); copy += 1) {
      const target = backingBlockToOffset(baseBacking + copy, dataBase);
      const next = i + 1 < tableBlocks ? tableStart + i + 1 : 0xffffff;
      const entryBase = (logical % 0xaa) * 24;
      out[target + entryBase + 20] = 0xff;
      out[target + entryBase + 21] = (next >>> 16) & 0xff;
      out[target + entryBase + 22] = (next >>> 8) & 0xff;
      out[target + entryBase + 23] = next & 0xff;
    }
  }
  return out;
}

function swapPairs(input) {
  const out = new Uint8Array(input);
  for (let i = 0; i + 1 < out.length; i += 2) {
    const tmp = out[i];
    out[i] = out[i + 1];
    out[i + 1] = tmp;
  }
  return out;
}

function plainPngBytes() {
  return Uint8Array.from(Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ));
}

function makeDxt1Png() {
  const header = new Uint8Array(32);
  header[0] = 1;
  header[1] = 4;
  const view = new DataView(header.buffer);
  view.setUint32(2, 8, true);
  header[6] = 1;
  view.setUint16(7, 4, true);
  view.setUint16(9, 4, true);
  view.setUint16(11, 2, true);
  const block = new Uint8Array(8);
  const bv = new DataView(block.buffer);
  bv.setUint16(0, (31 << 11), true);
  bv.setUint16(2, (63 << 5), true);
  bv.setUint32(4, 0xe4e4e4e4, true);
  return concatBytes([header, swapPairs(block)]);
}

function pcmWav({ channels = 2, frameCount = 44100, rate = 44100, generator }) {
  const dataBytes = frameCount * channels * 2;
  const out = Buffer.alloc(44 + dataBytes);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write("WAVE", 8);
  out.write("fmt ", 12);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * channels * 2, 28);
  out.writeUInt16LE(channels * 2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(dataBytes, 40);
  for (let frame = 0; frame < frameCount; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const value = generator(frame, channel);
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value * 32767))), 44 + (frame * channels + channel) * 2);
    }
  }
  return new Uint8Array(out);
}

function tone(freq, amp, rate = 44100) {
  return (frame, channel = 0) => amp * Math.sin((2 * Math.PI * freq * frame) / rate + channel * 0.3);
}

function makeMogg(oggBytes, version = 0x0a) {
  const header = new Uint8Array(40);
  const view = new DataView(header.buffer);
  view.setUint32(0, version, true);
  view.setUint32(4, 40, true);
  return concatBytes([header, oggBytes]);
}

async function encodeOgg(wavBytes, channels, layout) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-rb-ogg-"));
  try {
    const wavPath = path.join(root, "in.wav");
    const oggPath = path.join(root, "out.ogg");
    await fs.writeFile(wavPath, wavBytes);
    const args = ["-y", "-hide_banner", "-loglevel", "error"];
    if (layout) args.push("-channel_layout", layout);
    args.push("-i", wavPath, "-c:a", "libvorbis", "-q:a", "6", oggPath);
    const result = spawnSync(resolveFfmpegPath(), args, { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`ffmpeg encode failed: ${result.stderr}`);
    return new Uint8Array(await fs.readFile(oggPath));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function decodePcm(file, { rate = 44100 } = {}) {
  const result = spawnSync(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-i", file,
    "-map", "0:a:0", "-vn", "-ac", "2", "-ar", String(rate), "-f", "f32le", "pipe:1",
  ], { maxBuffer: 1024 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`ffmpeg decode failed: ${result.stderr}`);
  return new Float32Array(result.stdout.buffer, result.stdout.byteOffset, Math.floor(result.stdout.length / 4));
}

async function* stereoFrames(filePath, framesPerChunk = 8192) {
  const child = spawn(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-i", filePath,
    "-map", "0:a:0", "-vn", "-ac", "2", "-ar", "44100", "-f", "f32le", "pipe:1",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg decode failed (${code}): ${stderr.trim()}`));
    });
  });
  done.catch(() => {});
  const iterator = child.stdout[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  let ended = false;
  try {
    for (;;) {
      const need = framesPerChunk * 8;
      while (buffer.length < need && !ended) {
        const next = await iterator.next();
        if (next.done) ended = true;
        else {
          const chunk = Buffer.from(next.value);
          buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
        }
      }
      const frames = Math.min(framesPerChunk, Math.floor(buffer.length / 8));
      if (!frames) break;
      const out = new Float32Array(frames * 2);
      new Uint8Array(out.buffer).set(buffer.subarray(0, frames * 8));
      buffer = buffer.subarray(frames * 8);
      yield out;
    }
    await done;
  } catch (err) {
    child.kill("SIGKILL");
    await done.catch(() => {});
    throw err;
  }
}

async function compareDecodedMix(mixPath, exportedPaths) {
  const mixGen = stereoFrames(mixPath);
  const outGens = exportedPaths.map((file) => stereoFrames(file));
  let mixSq = 0;
  let diffSq = 0;
  let maxDiff = 0;
  let frames = 0;
  let extra = 0;
  const mixStep = async () => mixGen.next();
  const outSteps = outGens.map((gen) => gen.next());
  for (;;) {
    const mixNext = await mixStep();
    const outs = await Promise.all(outSteps);
    if (mixNext.done && outs.every((out) => out.done)) break;
    const mix = mixNext.done ? null : mixNext.value;
    const parts = outs.map((out) => (out.done ? null : out.value));
    const maxFrames = Math.max(mix ? mix.length / 2 : 0, ...parts.map((part) => (part ? part.length / 2 : 0)));
    if (mix && mix.length / 2 !== maxFrames && parts.some((part) => part && part.length / 2 !== maxFrames)) {
      extra += 1;
    }
    for (let frame = 0; frame < maxFrames; frame += 1) {
      for (let channel = 0; channel < 2; channel += 1) {
        const mixValue = mix && frame < mix.length / 2 ? mix[frame * 2 + channel] : 0;
        let sum = 0;
        for (const part of parts) {
          if (part && frame < part.length / 2) sum += part[frame * 2 + channel];
        }
        const diff = mixValue - sum;
        mixSq += mixValue * mixValue;
        diffSq += diff * diff;
        if (Math.abs(diff) > maxDiff) maxDiff = Math.abs(diff);
      }
    }
    frames += maxFrames;
    if (mixNext.done) break;
    for (let i = 0; i < outSteps.length; i += 1) {
      if (!outs[i].done) outSteps[i] = outGens[i].next();
    }
  }
  const rmsMix = Math.sqrt(mixSq / Math.max(1, frames * 2));
  const rmsDiff = Math.sqrt(diffSq / Math.max(1, frames * 2));
  return { frames, rmsMix, rmsDiff, maxDiff, extra };
}

async function testStemStorage() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-rb-import-"));
  try {
    const context = { userDataPath: path.join(root, "user-data"), projectsFolder: path.join(root, "projects") };
    const audioData = bytes("fake audio mix");
    const sourceOgg = bytes("OggS original multichannel source");
    const rbMap = { version: 1, channelCount: 2, stems: { bass: { channels: [0], pans: [-0.5], vols: [-1] } } };
    const saved = await libraryStore.saveSong(context, {
      record: {
        id: "rb_project",
        meta: { title: "RB Song" },
        chart: { text: CHART },
        assets: { stems: { origin: "rb-mogg", source: "source.ogg", map: rbMap } },
      },
      assets: {
        audio: { name: "song.flac", mime: "audio/flac", data: audioData },
        albumArt: null,
        background: null,
        stemSources: [{
          key: "source",
          index: 0,
          name: "source.ogg",
          asset: { name: "source.ogg", mime: "audio/ogg", data: sourceOgg },
        }],
      },
    });
    ok(saved.assets.stems.source.endsWith(".ogg"), "RB stem source gets a role-scoped project file name");
    same(saved.assets.stems.map.channelCount, 2, "RB stem map stored");
    eq(await fs.readFile(path.join(context.projectsFolder, "rb_project", saved.assets.stems.source)), Buffer.from(sourceOgg), "RB stem source stored verbatim");
    const source = await libraryStore.getMediaAssetSource(context, "rb_project", saved.assets.stems.source, "audio");
    same(source.size, sourceOgg.length, "stem source is a readable project audio asset");
    const before = await fs.stat(path.join(context.projectsFolder, "rb_project", saved.assets.stems.source));

    await libraryStore.patchSong(context, { record: { id: "rb_project", meta: { title: "Renamed" } } });
    const reloaded = await libraryStore.getSong(context, "rb_project");
    same(reloaded.meta.title, "Renamed", "project metadata patch applied");
    same(reloaded.assets.stems.source, saved.assets.stems.source, "stem declaration survives a metadata patch");
    const after = await fs.stat(path.join(context.projectsFolder, "rb_project", saved.assets.stems.source));
    same(after.ino, before.ino, "stem source is hard-linked across saves");

    // A stem declaration can't point at a source file that wasn't uploaded.
    await assert.rejects(
      () => libraryStore.patchSong(context, {
        record: {
          id: "rb_project",
          assets: { stems: { origin: "rb-mogg", source: "renamed.ogg", map: rbMap } },
        },
      }),
      /can't change without uploading/i,
      "RB stem source file name can't change without uploading",
    );
    await assert.rejects(
      () => libraryStore.saveSong(context, {
        record: {
          id: "rb_missing_source",
          meta: { title: "Missing Source" },
          chart: { text: CHART },
          assets: { stems: { origin: "rb-mogg", source: "source.ogg", map: rbMap } },
        },
        assets: {},
      }),
      /stem source asset is missing/i,
      "RB stem declaration without its source asset is rejected",
    );

    // Folder-import originals (single and split files).
    const guitar = bytes("guitar file");
    const drum1 = bytes("drum 1");
    const drum2 = bytes("drum 2");
    const folderSaved = await libraryStore.saveSong(context, {
      record: {
        id: "folder_project",
        meta: { title: "Folder Song" },
        chart: { text: CHART },
        assets: {
          stems: {
            origin: "folder-import",
            stems: {
              guitar: [{ name: "guitar.ogg" }],
              drums: [{ name: "drums_1.ogg" }, { name: "drums_2.ogg" }],
            },
          },
        },
      },
      assets: {
        audio: { name: "song.flac", mime: "audio/flac", data: audioData },
        albumArt: null,
        background: null,
        stemSources: [
          { key: "guitar", index: 0, name: "guitar.ogg", asset: { name: "guitar.ogg", mime: "audio/ogg", data: guitar } },
          { key: "drums", index: 0, name: "drums_1.ogg", asset: { name: "drums_1.ogg", mime: "audio/ogg", data: drum1 } },
          { key: "drums", index: 1, name: "drums_2.ogg", asset: { name: "drums_2.ogg", mime: "audio/ogg", data: drum2 } },
        ],
      },
    });
    eq(folderSaved.assets.stems.stems.guitar.map((entry) => entry.name), ["guitar.ogg"], "folder stem original name kept");
    same(folderSaved.assets.stems.stems.drums.length, 2, "split folder stem keeps both originals");
    for (const [key, expected] of [["guitar", guitar], ["drums", drum1]]) {
      const entry = folderSaved.assets.stems.stems[key][0];
      eq(await fs.readFile(path.join(context.projectsFolder, "folder_project", entry.file)), Buffer.from(expected), `${key} original stored verbatim`);
    }
    eq(await fs.readFile(path.join(context.projectsFolder, "folder_project", folderSaved.assets.stems.stems.drums[1].file)), Buffer.from(drum2), "second split original stored verbatim");
    await assert.rejects(
      () => libraryStore.patchSong(context, {
        record: {
          id: "folder_project",
          assets: {
            stems: {
              origin: "folder-import",
              stems: {
                guitar: [{ file: "different.ogg", name: "guitar.ogg" }],
                drums: folderSaved.assets.stems.stems.drums,
              },
            },
          },
        },
      }),
      /Stem guitar can't change without uploading/i,
      "folder stem file name can't change without uploading",
    );
    await assert.rejects(
      () => libraryStore.saveSong(context, {
        record: {
          id: "folder_missing_stem",
          meta: { title: "Missing Stem" },
          chart: { text: CHART },
          assets: { stems: { origin: "folder-import", stems: { guitar: [{ name: "guitar.ogg" }] } } },
        },
        assets: {},
      }),
      /Stem guitar is missing its file/i,
      "folder stem declaration without its uploaded file is rejected",
    );

    // Replacing the audio without new stems clears the stored stem files.
    const oldFiles = Object.values(folderSaved.assets.stems.stems).flat().map((entry) => entry.file);
    const replaced = await libraryStore.patchSong(context, {
      record: { id: "folder_project", meta: { title: "Folder Song" } },
      assets: { audio: { name: "new.flac", mime: "audio/flac", data: bytes("new audio") } },
    });
    same(replaced.assets.stems, undefined, "audio replacement clears the stem declaration");
    for (const file of oldFiles) {
      same(await exists(path.join(context.projectsFolder, "folder_project", file)), false, "stale stem file removed after audio replacement");
    }

    // Old schema-v2 projects without stems open unchanged.
    const plain = await libraryStore.saveSong(context, {
      record: { id: "plain_project", meta: { title: "Plain" }, chart: { text: CHART }, assets: {} },
      assets: { audio: { name: "song.ogg", mime: "audio/ogg", data: bytes("plain audio") }, albumArt: null, background: null },
    });
    ok(!plain.assets.stems, "plain project has no stem declaration");
    const plainReloaded = await libraryStore.getSong(context, "plain_project");
    same(plainReloaded.meta.title, "Plain", "old project reloads unchanged");

    // Invalid stem declarations are rejected.
    await assert.rejects(
      libraryStore.saveSong(context, {
        record: {
          id: "bad_stems",
          meta: { title: "Bad" },
          chart: { text: CHART },
          assets: { stems: { origin: "rb-mogg", source: "source.ogg", map: { version: 1, channelCount: 2, stems: { bass: { channels: [5], pans: [0], vols: [0] } } } } },
        },
        assets: {
          stemSources: [{ key: "source", index: 0, name: "source.ogg", asset: { name: "source.ogg", mime: "audio/ogg", data: sourceOgg } }],
        },
      }),
      /channel|out-of-range/i,
      "invalid RB stem map is rejected"
    );
    await assert.rejects(
      libraryStore.saveSong(context, {
        record: {
          id: "bad_folder",
          meta: { title: "Bad" },
          chart: { text: CHART },
          assets: { stems: { origin: "folder-import", stems: { bogus: [{ name: "x.ogg" }] } } },
        },
        assets: {},
      }),
      /Unknown stem key/,
      "unknown folder stem key is rejected"
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function makeSyntheticRbFixture() {
  const { chartToMidi } = await import("../shared/chartMidi.js");
  const midiBytes = new Uint8Array(chartToMidi(CHART).bytes);
  // Six-channel Ogg: Vorbis channels 0=bass, 1=backing, 2=guitar (silent),
  // 3=drums, 4=vocals (silent), 5=crowd. FFmpeg's 5.1 input layout maps
  // WAV channels [0..5] to Vorbis channels [0,2,1,5,3,4].
  const vorbisAmps = [0.5, 0.4, 0, 0.3, 0, 0.2];
  const vorbisFreqs = [220, 330, 0, 440, 0, 80];
  const wavChannels = [0, 2, 1, 5, 3, 4];
  const wav = pcmWav({
    channels: 6,
    frameCount: 44100,
    generator: (frame, ch) => {
      const vorbisCh = wavChannels[ch];
      const amp = vorbisAmps[vorbisCh];
      return amp ? tone(vorbisFreqs[vorbisCh], amp)(frame) : 0;
    },
  });
  const ogg = await encodeOgg(wav, 6, "5.1");
  const mogg = makeMogg(ogg);
  const dta = `(encoding utf8)
(songs
  (synthsong
    (name "Synth Song")
    (artist "Test Artist")
    (album_name "Test Album")
    (year_released 2024)
    (genre classicrock)
    (author "Tester")
    (song_length 1000)
    (song
      (name "songs/synthsong/synthsong")
      (tracks
        ((drum 3)
         (bass 0)
         (guitar 2)
         (vocals 4)))
      (pans (0 -1 0 0 0 0))
      (vols (0 -2 0 0 0 0))
      (crowd_channels 5)
    )
  )
)
`;
  const dtaBytes = bytes(dta);
  const artBytes = makeDxt1Png();
  const rba = buildRbaFile({
    slots: { songsDta: dtaBytes, midi: midiBytes, mogg, albumArt: artBytes },
  });
  const con = buildStfsFile({
    files: [
      { path: "songs/songs.dta", bytes: dtaBytes },
      { path: "songs/synthsong/synthsong.mid", bytes: midiBytes },
      { path: "songs/synthsong/synthsong.mogg", bytes: mogg },
      { path: "songs/synthsong/gen/synthsong_keep.png_xbox", bytes: artBytes },
    ],
  });
  const lockedMogg = makeMogg(bytes("not real encrypted audio but version says locked"), 0x0b);
  const lockedRba = buildRbaFile({
    slots: { songsDta: dtaBytes, midi: midiBytes, mogg: lockedMogg, albumArt: artBytes },
  });
  return { rba, con, lockedRba, ogg, midiBytes, artBytes };
}

async function testRbImportExport() {
  const { importSongFolder } = await import("../src/services/songImport.js");
  const { sniffRbContainer, inspectRbFile, importRbSongEntry } = await import("../src/services/rbImport.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-rb-e2e-"));
  try {
    const fixture = await makeSyntheticRbFixture();
    const rbaPath = path.join(root, "synth.rba");
    const conPath = path.join(root, "extensionless_con");
    const lockedPath = path.join(root, "locked.rba");
    await fs.writeFile(rbaPath, fixture.rba);
    await fs.writeFile(conPath, fixture.con);
    await fs.writeFile(lockedPath, fixture.lockedRba);

    const rbaInspect = await rbMain.inspectRbContainer(rbaPath);
    same(rbaInspect.kind, "rba", "RBA container kind");
    same(rbaInspect.songs.length, 1, "RBA lists one song");
    same(rbaInspect.songs[0].audioLocked, false, "open RBA song is unlocked");
    eq(rbaInspect.songs[0].parts, ["guitar", "bass", "drums", "vocals"], "RBA song parts listed");
    const conInspect = await rbMain.inspectRbContainer(conPath);
    same(conInspect.kind, "stfs", "STFS container kind");
    same(conInspect.songs[0].title, "Synth Song", "STFS song title");
    same(conInspect.songs[0].hasArt, true, "STFS song art flagged");
    const lockedInspect = await rbMain.inspectRbContainer(lockedPath);
    same(lockedInspect.songs[0].audioLocked, true, "locked mogg flagged by inspection");

    const tempDir = path.join(root, "extract");
    await fs.mkdir(tempDir);
    const extracted = await rbMain.extractRbSong(rbaPath, 0, { tempDir });
    same(extracted.audioLocked, false, "extraction reports unlocked");
    ok(extracted.audio.path.endsWith(".flac"), "multitrack RB audio becomes FLAC");
    ok(extracted.stemMap, "RB extraction returns a stem map");
    eq(Object.keys(extracted.stemMap.stems), ["drums", "bass", "backing"], "audible stems kept; silent guitar/vocals dropped");
    same(extracted.stemMap.channelCount, 6, "stem map channel count");
    same(extracted.stemMap.gain, 1, "no over-1.0 gain without overs");
    ok(extracted.stemSource?.path, "original Ogg source stored for kept stems");
    eq(await fs.readFile(extracted.stemSource.path), Buffer.from(fixture.ogg), "stored stem source is the raw Ogg stream");
    eq(extracted.midiBytes, fixture.midiBytes, "extracted MIDI bytes");
    ok(extracted.artPngBytes?.length > 8 && extracted.artPngBytes[0] === 0x89 && extracted.artPngBytes[1] === 0x50, "extracted art is a PNG");

    // Plain PNG album art passes through without Xbox texture decoding (RBA
    // slot and STFS .png fallback).
    const plainPng = plainPngBytes();
    const dtaText = `(encoding utf8)
(songs
  (synthsong
    (name "Synth Song")
    (artist "Test Artist")
    (song
      (name "songs/synthsong/synthsong")
      (tracks ((guitar 0)))
    )
  )
)
`;
    const pngRbaPath = path.join(root, "plain-png.rba");
    await fs.writeFile(pngRbaPath, buildRbaFile({
      slots: { songsDta: bytes(dtaText), midi: fixture.midiBytes, mogg: makeMogg(fixture.ogg), albumArt: plainPng },
    }));
    const pngRbaInspect = await rbMain.inspectRbContainer(pngRbaPath);
    same(pngRbaInspect.songs[0].hasArt, true, "plain PNG RBA art flagged");
    const pngRbaTemp = path.join(root, "png-rba-extract");
    await fs.mkdir(pngRbaTemp);
    const pngRbaExtract = await rbMain.extractRbSong(pngRbaPath, 0, { tempDir: pngRbaTemp });
    eq(pngRbaExtract.artPngBytes, plainPng, "plain PNG RBA art is kept byte-for-byte");
    const pngConPath = path.join(root, "plain-png.con");
    await fs.writeFile(pngConPath, buildStfsFile({
      files: [
        { path: "songs/songs.dta", bytes: bytes(dtaText) },
        { path: "songs/synthsong/synthsong.mid", bytes: fixture.midiBytes },
        { path: "songs/synthsong/synthsong.mogg", bytes: makeMogg(fixture.ogg) },
        { path: "songs/synthsong/gen/synthsong_keep.png", bytes: plainPng },
      ],
    }));
    const pngConTemp = path.join(root, "png-con-extract");
    await fs.mkdir(pngConTemp);
    const pngConExtract = await rbMain.extractRbSong(pngConPath, 0, { tempDir: pngConTemp });
    eq(pngConExtract.artPngBytes, plainPng, "plain PNG STFS art is kept byte-for-byte");

    // Locked mogg is rejected before creating any files.
    const lockedTemp = path.join(root, "locked-extract");
    await fs.mkdir(lockedTemp);
    await assert.rejects(
      () => rbMain.extractRbSong(lockedPath, 0, { tempDir: lockedTemp }),
      (error) => error.code === "RB_AUDIO_LOCKED" && /audio is locked/i.test(error.message),
      "locked mogg extraction is rejected with the plain locked error"
    );
    eq(await fs.readdir(lockedTemp), [], "locked mogg extraction writes no temp files");

    // Renderer sniff/inspect over File works without Electron; a 2-ch neutral
    // passthrough imports without decoding audio.
    const sniffed = await sniffRbContainer(new File([fixture.rba], "synth.rba"));
    same(sniffed, "rba", "renderer sniffs RBA magic");
    const webInspect = await inspectRbFile(new File([fixture.rba], "synth.rba"));
    same(webInspect.title, "Synth Song", "renderer inspects RBA over a File");
    const extensionlessCon = new File([fixture.con], "rb3con_extensionless");
    same(await sniffRbContainer(extensionlessCon), "stfs", "renderer sniffs an extensionless CON by its magic");
    const extensionlessInspect = await inspectRbFile(extensionlessCon);
    same(extensionlessInspect.kind, "stfs", "extensionless CON inspects as STFS");
    same(extensionlessInspect.songs[0].title, "Synth Song", "extensionless CON lists its song");
    const { songFoldersFromFolderPick, songFoldersFromPickedFiles } = await import("../src/services/droppedItems.js");
    const extensionlessFolders = await songFoldersFromPickedFiles([extensionlessCon]);
    same(extensionlessFolders.length, 1, "picked extensionless CON becomes one song entry");
    same(extensionlessFolders[0].rbSource?.file, extensionlessCon, "picked extensionless CON carries its file");
    same(extensionlessFolders[0].rbSource?.songIndex, 0, "picked extensionless CON points at song 0");
    const extensionlessFolderPick = await songFoldersFromFolderPick([extensionlessCon]);
    same(extensionlessFolderPick.length, 1, "folder pick of an extensionless CON opens one song entry");
    same(extensionlessFolderPick[0].rbSource?.file, extensionlessCon, "folder pick keeps the extensionless CON file");
    const twoChWav = pcmWav({ channels: 2, frameCount: 4410, generator: (frame, ch) => tone(ch ? 440 : 330, 0.4)(frame) });
    const twoChOgg = await encodeOgg(twoChWav, 2, "stereo");
    const twoChDta = bytes(`(encoding utf8)
(songs
  (stereo
    (name "Stereo Song")
    (artist "A")
    (song (name "songs/stereo/stereo"))
  )
)
`);
    const twoChRba = buildRbaFile({
      slots: { songsDta: twoChDta, midi: fixture.midiBytes, mogg: makeMogg(twoChOgg), albumArt: fixture.artBytes },
    });
    const twoChFile = new File([twoChRba], "stereo.rba");
    const twoChSource = { file: twoChFile, songIndex: 0, audioLocked: false };
    const twoChResult = await importRbSongEntry(twoChSource);
    same(twoChResult.audioBlob.name, "song.ogg", "2ch neutral RB song passes the raw Ogg through");
    ok(twoChResult.audioBlob.size === twoChOgg.length, "passthrough Ogg is exact length");
    ok(!twoChResult.stems, "2ch neutral passthrough stores no stems");
    const twoXDta = bytes(`(encoding utf8)
(songs
  (stereo
    (name "Stereo Song (2x Bass Pedal)")
    (artist "A")
    (song (name "songs/stereo/stereo"))
  )
)
`);
    const twoXRba = buildRbaFile({
      slots: { songsDta: twoXDta, midi: fixture.midiBytes, mogg: makeMogg(twoChOgg), albumArt: fixture.artBytes },
    });
    const twoXPath = path.join(root, "twox.rba");
    await fs.writeFile(twoXPath, twoXRba);
    const twoXInspect = await rbMain.inspectRbContainer(twoXPath);
    same(twoXInspect.songs[0].title, "Stereo Song", "import strips (2x Bass Pedal) from listed titles");
    const twoXTemp = path.join(root, "twox-extract");
    await fs.mkdir(twoXTemp);
    const twoXExtract = await rbMain.extractRbSong(twoXPath, 0, { tempDir: twoXTemp });
    ok(twoXExtract.iniText.includes("name = Stereo Song\n"), "import strips (2x Bass Pedal) from song.ini title");
    const twoXResult = await importRbSongEntry({ file: new File([twoXRba], "twox.rba"), songIndex: 0, audioLocked: false });
    same(twoXResult.meta.title, "Stereo Song", "imported song title drops (2x Bass Pedal)");
    same(twoXResult.meta.importedFrom, "rock-band", "imported song remembers Rock Band source");
    same(twoXResult.meta.twoXBassPedal, true, "imported song notes 2x bass pedal");
    const { importedTakeName } = await import("../src/services/songSchema.js");
    same(importedTakeName(twoXResult.meta), "Imported Rock Band (2x Kick)", "imported take name notes 2x kick");

    // Renderer helper imports a synthetic MIDI file result directly too.
    const files = [
      new File([fixture.midiBytes], "notes.mid"),
      new File([extracted.iniText], "song.ini"),
      new File([extracted.artPngBytes], "album.png"),
    ];
    const audioBytes = new Uint8Array(await fs.readFile(extracted.audio.path));
    const audioFile = new File([audioBytes], "song.flac", { type: "audio/flac" });
    const sourceBytes = new Uint8Array(await fs.readFile(extracted.stemSource.path));
    const result = await importSongFolder(files, {
      audioOverride: { blob: audioFile, file: audioFile, mediaInfo: { meta: {}, albumBlob: null, durationSec: 0 } },
      stemsOverride: {
        meta: { origin: "rb-mogg", source: "source.ogg", map: extracted.stemMap },
        blobs: { source: new File([sourceBytes], "source.ogg", { type: "audio/ogg" }) },
      },
    });
    same(result.meta.title, "Synth Song", "synthetic RB import metadata from songs.dta");
    same(result.meta.artist, "Test Artist", "synthetic RB import artist");
    same(result.stems.origin, "rb-mogg", "synthetic RB import carries stem metadata");
    same(result.stemBlobs.source.name, "source.ogg", "synthetic RB import carries stem source blob");

    // Save, export and decode: exported stems + song.ogg match the stored mix.
    const context = { userDataPath: path.join(root, "user-data"), projectsFolder: path.join(root, "projects") };
    const saved = await libraryStore.saveSong(context, {
      record: {
        id: "synth_project",
        meta: { title: "Synth Song", artist: "Test Artist", durationSec: 1 },
        chart: { text: CHART },
        assets: { stems: { origin: "rb-mogg", source: "source.ogg", map: extracted.stemMap } },
      },
      assets: {
        audio: { name: "song.flac", mime: "audio/flac", data: audioBytes },
        albumArt: { name: "album.png", mime: "image/png", data: fixture.artBytes },
        background: null,
        stemSources: [{ key: "source", index: 0, name: "source.ogg", asset: { name: "source.ogg", mime: "audio/ogg", data: sourceBytes } }],
      },
    });
    ok(saved.assets.stems.source, "saved RB project keeps the stem source");
    const dest = path.join(root, "export-rb");
    await libraryStore.exportSongToFolder(context, "synth_project", dest);
    const written = (await fs.readdir(dest)).sort();
    ok(written.includes("bass.ogg") && written.includes("drums.ogg") && written.includes("song.ogg"), "real stems export bass/drums plus song.ogg");
    ok(!written.includes("guitar.ogg") && !written.includes("vocals.ogg"), "silent/dropped stems are not exported");
    const comparison = await compareDecodedMix(extracted.audio.path, [
      path.join(dest, "bass.ogg"),
      path.join(dest, "drums.ogg"),
      path.join(dest, "song.ogg"),
    ]);
    ok(comparison.rmsDiff < 0.03, `exported stems plus song.ogg match the stored mix (RMS diff ${comparison.rmsDiff.toFixed(4)})`);
    same(comparison.extra, 0, "exported stem and mix frame counts align");

    // Re-exporting over the folder removes stale managed audio files
    // (including numbered/rhythm stem names) and keeps unrelated files.
    await fs.writeFile(path.join(dest, "rhythm_2.ogg"), "stale");
    await fs.writeFile(path.join(dest, "drums_9.ogg"), "stale");
    await fs.writeFile(path.join(dest, "notes.txt"), "keep me");
    const bassOnlyMap = { ...extracted.stemMap, stems: { bass: extracted.stemMap.stems.bass } };
    await libraryStore.patchSong(context, {
      record: {
        id: "synth_project",
        assets: { stems: { origin: "rb-mogg", source: saved.assets.stems.source, map: bassOnlyMap } },
      },
    });
    await libraryStore.exportSongToFolder(context, "synth_project", dest);
    const reexported = (await fs.readdir(dest)).sort();
    ok(reexported.includes("bass.ogg") && reexported.includes("song.ogg"), "re-export keeps current stems and song.ogg");
    ok(!reexported.includes("drums.ogg"), "re-export removes a stale real stem");
    ok(!reexported.includes("rhythm_2.ogg") && !reexported.includes("drums_9.ogg"), "re-export removes stale numbered/rhythm stem files");
    ok(reexported.includes("notes.txt"), "re-export keeps unrelated user files");

    // Export decodes the stored mix as stereo at the source Ogg's sample rate
    // even when the project audio is mono at another rate.
    const { writeRbRealStems } = require("../electron/realStemExport.cjs");
    const oddMixPath = path.join(root, "mono-lowrate.wav");
    await fs.writeFile(oddMixPath, pcmWav({
      channels: 1,
      frameCount: 22050,
      rate: 22050,
      generator: (frame) => tone(220, 0.3, 22050)(frame),
    }));
    const oddStage = path.join(root, "odd-export");
    await fs.mkdir(oddStage);
    const oddResult = await writeRbRealStems({
      sourceOggPath: extracted.stemSource.path,
      mixPath: oddMixPath,
      stemMap: extracted.stemMap,
      stageDir: oddStage,
    });
    ok(
      oddResult.files.includes("bass.ogg") && oddResult.files.includes("drums.ogg") && oddResult.files.includes("song.ogg"),
      "stereo-resampled mix export writes all real stems",
    );
    const oddFrames = decodePcm(path.join(oddStage, "song.ogg")).length / 2;
    ok(Math.abs(oddFrames - 44100) < 2000, `stereo-resampled song.ogg keeps the source duration (${oddFrames} frames)`);

    // Native Vorbis fallback when the bundled encoder lacks libvorbis.
    const childProcess = require("child_process");
    const originalSpawn = childProcess.spawn;
    let rejectedLibvorbis = 0;
    childProcess.spawn = function patchedSpawn(command, args, options) {
      if (Array.isArray(args) && args.includes("libvorbis")) {
        rejectedLibvorbis += 1;
        return originalSpawn(
          process.execPath,
          ["-e", "process.stderr.write(\"Unknown encoder 'libvorbis'\\n\"); process.exit(1);"],
          options,
        );
      }
      return originalSpawn(command, args, options);
    };
    const realStemModulePath = require.resolve("../electron/realStemExport.cjs");
    delete require.cache[realStemModulePath];
    try {
      const fallbackModule = require(realStemModulePath);
      const fallbackStage = path.join(root, "fallback-export");
      await fs.mkdir(fallbackStage);
      const fallbackExported = await fallbackModule.writeRbRealStems({
        sourceOggPath: extracted.stemSource.path,
        mixPath: extracted.audio.path,
        stemMap: extracted.stemMap,
        stageDir: fallbackStage,
      });
      ok(
        fallbackExported.files.includes("bass.ogg") && fallbackExported.files.includes("drums.ogg") && fallbackExported.files.includes("song.ogg"),
        "codec fallback writes all real stems",
      );
      for (const name of fallbackExported.files) {
        ok((await fs.stat(path.join(fallbackStage, name))).size > 0, `codec fallback ${name} is non-empty`);
      }
      const silentDest = path.join(root, "fallback-silent.ogg");
      await fallbackModule.writeSilentOgg({ dest: silentDest, frames: 4410, sampleRate: 44100, leadInFrames: 0 });
      ok((await fs.stat(silentDest)).size > 0, "silent Ogg codec fallback writes a file");
      ok(rejectedLibvorbis >= 2, "codec fallback first attempted the libvorbis encoder");
    } finally {
      delete require.cache[realStemModulePath];
      childProcess.spawn = originalSpawn;
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testFolderRealStems() {
  const { importSongFolder } = await import("../src/services/songImport.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-rb-folder-"));
  try {
    const audible = pcmWav({ channels: 2, frameCount: 4410, generator: (frame, ch) => tone(ch ? 440 : 330, 0.4)(frame) });
    const silent = pcmWav({ channels: 2, frameCount: 4410, generator: () => 0 });
    const mixedWav = pcmWav({ channels: 2, frameCount: 4410, generator: (frame, ch) => tone(ch ? 440 : 330, 0.8)(frame) });
    const files = [
      new File([CHART], "notes.chart"),
      new File([audible], "song.wav"),
      new File([audible], "bass.wav"),
      new File([silent], "guitar.wav"),
      new File([audible], "drums_1.wav"),
      new File([silent], "drums_2.wav"),
      new File([silent], "vocals.wav"),
    ];
    const mixer = async () => new File([mixedWav], "mixed.flac");
    const imported = await importSongFolder(files, { mixStems: mixer });
    same(imported.stems?.origin, "folder-import", "folder import stores original stems");
    eq(Object.keys(imported.stems.stems), ["backing", "bass", "drums"], "audible folder stems kept; silent ones dropped");
    eq(imported.stems.stems.drums.map((entry) => entry.name), ["drums_1.wav"], "silent split drum file dropped, audible kept as original");
    same(imported.stemBlobs.bass[0].name, "bass.wav", "folder stem blob is the original file");
    const allSilentMixer = async () => new File([mixedWav], "mixed.flac");
    const backingOnly = await importSongFolder([
      new File([CHART], "notes.chart"),
      new File([audible], "song.wav"),
      new File([silent], "guitar.wav"),
    ], { mixStems: allSilentMixer });
    ok(!backingOnly.stems, "backing alone keeps no real stems");
    const rhythmOnly = await importSongFolder([
      new File([CHART], "notes.chart"),
      new File([audible], "song.wav"),
      new File([audible], "rhythm.wav"),
    ], { mixStems: async () => new File([mixedWav], "mixed.flac") });
    same(rhythmOnly.stems?.origin, "folder-import", "rhythm-only folder keeps real stems");
    eq(Object.keys(rhythmOnly.stems.stems).sort(), ["backing", "rhythm"], "rhythm stem is kept as an instrument stem");
    same(rhythmOnly.stemBlobs.rhythm?.[0]?.name, "rhythm.wav", "rhythm stem keeps its original file");

    const context = { userDataPath: path.join(root, "ud"), projectsFolder: path.join(root, "projects") };
    const audioData = new Uint8Array(await new File([mixedWav], "mixed.flac").arrayBuffer());
    const saved = await libraryStore.saveSong(context, {
      record: {
        id: "folder_export",
        meta: { title: "Folder Export", durationSec: 1 },
        chart: { text: CHART },
        assets: { stems: imported.stems },
      },
      assets: {
        audio: { name: "mixed.flac", mime: "audio/flac", data: audioData },
        albumArt: null,
        background: null,
        stemSources: [
          { key: "backing", index: 0, name: "song.wav", asset: { name: "song.wav", mime: "audio/wav", data: new Uint8Array(await files[1].arrayBuffer()) } },
          { key: "bass", index: 0, name: "bass.wav", asset: { name: "bass.wav", mime: "audio/wav", data: new Uint8Array(await files[2].arrayBuffer()) } },
          { key: "drums", index: 0, name: "drums_1.wav", asset: { name: "drums_1.wav", mime: "audio/wav", data: new Uint8Array(await files[4].arrayBuffer()) } },
        ],
      },
    });
    ok(saved.assets.stems, "saved folder project keeps stem declaration");
    const dest = path.join(root, "export-folder");
    await libraryStore.exportSongToFolder(context, "folder_export", dest);
    const written = (await fs.readdir(dest)).sort();
    ok(written.includes("song.ogg") && written.includes("bass.ogg") && written.includes("drums_1.ogg"), "folder export writes backing+stem files");
    ok(!written.includes("guitar.ogg") && !written.includes("vocals.ogg"), "silent folder stems are not exported");

    // Originals in Ogg copy byte-for-byte when there is no lead-in.
    const rawBytes = bytes("OggS synthetic original ogg copy test");
    const copySaved = await libraryStore.saveSong(context, {
      record: {
        id: "folder_ogg_copy",
        meta: { title: "Copy Test", durationSec: 1 },
        chart: { text: CHART },
        assets: { stems: { origin: "folder-import", stems: { guitar: [{ name: "guitar.ogg" }], backing: [{ name: "song.ogg" }] } } },
      },
      assets: {
        audio: { name: "song.ogg", mime: "audio/ogg", data: rawBytes },
        albumArt: null,
        background: null,
        stemSources: [
          { key: "guitar", index: 0, name: "guitar.ogg", asset: { name: "guitar.ogg", mime: "audio/ogg", data: rawBytes } },
          { key: "backing", index: 0, name: "song.ogg", asset: { name: "song.ogg", mime: "audio/ogg", data: rawBytes } },
        ],
      },
    });
    ok(copySaved.assets.stems, "folder-import ogg copy project saved");
    const copyDest = path.join(root, "export-copy");
    await libraryStore.exportSongToFolder(context, "folder_ogg_copy", copyDest);
    eq(await fs.readFile(path.join(copyDest, "guitar.ogg")), Buffer.from(rawBytes), "folder original Ogg copied byte-for-byte");
    eq(await fs.readFile(path.join(copyDest, "song.ogg")), Buffer.from(rawBytes), "folder backing Ogg copied byte-for-byte");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testSplitStemReopen() {
  const { importSongFolder } = await import("../src/services/songImport.js");
  const projectFile = await import("../shared/projectFile.js");
  const record = {
    source: "generated",
    meta: { title: "Split Export", artist: "Test" },
    settings: { difficulty: "expert" },
    versions: [{ id: "take", source: "generated", settings: { difficulty: "expert" }, chart: { text: CHART } }],
  };
  const projectJson = JSON.parse(await projectFile.buildProjectFile(record, {
    version: record.versions[0],
    chartText: CHART,
    songStems: ["drums"],
  }));
  const calls = [];
  const files = [
    new File([CHART], "notes.chart"),
    new File([JSON.stringify(projectJson)], projectFile.PROJECT_FILE),
    new File(["OggS"], "song.ogg"),
    new File(["d10"], "drums_10.mp3"),
    new File(["d2"], "drums_2.ogg"),
    new File(["d1"], "drums_1.wav"),
    new File(["d11"], "drums_11.opus"),
  ];
  const result = await importSongFolder(files, {
    mixStems: async (song, stems) => {
      calls.push([song.name, stems.map((stem) => stem.name)]);
      return new File(["mixed"], "song.flac");
    },
  });
  eq(
    calls,
    [["song.ogg", ["drums_1.wav", "drums_2.ogg", "drums_10.mp3", "drums_11.opus"]]],
    "reopened export mixes every split non-Ogg drum stem in numeric order",
  );
  same(result.audioBlob.name, "song.flac", "split stem reopen uses the full mixed audio");
}

async function testRbPackRobustness() {
  const {
    inspectRbFile,
    isRbImportError,
    importRbSongEntry,
    rbSongSource,
  } = await import("../src/services/rbImport.js");
  const { songFoldersFromFolderPick, songFoldersFromPickedFiles } = await import("../src/services/droppedItems.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-rb-pack-"));
  try {
    const fixture = await makeSyntheticRbFixture();
    const packDta = bytes(`(encoding utf8)
(songs
  (goodsong
    (name "Good Song")
    (artist "A")
    (song
      (name "songs/goodsong/goodsong")
      (tracks ((guitar 0)))
    )
  )
  (truncsong
    (name "Truncated")
    (artist "A")
    (song
      (name "songs/truncsong/truncsong")
      (tracks ((guitar 0)))
    )
  )
  (hugesong
    (name "Huge Offset")
    (artist "A")
    (song
      (name "songs/hugesong/hugesong")
      (tracks ((guitar 0)))
    )
  )
)
`);
    const hugeHeader = new Uint8Array(40);
    const hugeView = new DataView(hugeHeader.buffer);
    hugeView.setUint32(0, 0x0a, true);
    hugeView.setUint32(4, 0x7fffffff, true);
    const truncatedMogg = makeMogg(fixture.ogg).slice(0, 40 + 20);
    const packBytes = buildStfsFile({
      files: [
        { path: "songs/songs.dta", bytes: packDta },
        { path: "songs/goodsong/goodsong.mid", bytes: fixture.midiBytes },
        { path: "songs/goodsong/goodsong.mogg", bytes: makeMogg(fixture.ogg) },
        { path: "songs/truncsong/truncsong.mid", bytes: fixture.midiBytes },
        { path: "songs/truncsong/truncsong.mogg", bytes: truncatedMogg },
        { path: "songs/hugesong/hugesong.mid", bytes: fixture.midiBytes },
        { path: "songs/hugesong/hugesong.mogg", bytes: hugeHeader },
      ],
    });
    const packPath = path.join(root, "mixed-pack.con");
    await fs.writeFile(packPath, packBytes);
    const packInspect = await rbMain.inspectRbContainer(packPath);
    same(packInspect.songs.length, 3, "pack with damaged songs still lists every song");
    const byTitle = Object.fromEntries(packInspect.songs.map((song) => [song.title, song]));
    same(byTitle["Good Song"]?.audioUnusable, false, "good song in damaged pack stays usable");
    same(byTitle["Good Song"]?.audioLocked, false, "good song in damaged pack stays unlocked");
    same(byTitle["Truncated"]?.audioUnusable, true, "truncated mogg song is flagged unusable");
    same(byTitle["Truncated"]?.audioIssue, "damaged", "truncated mogg issue is damaged");
    same(byTitle["Huge Offset"]?.audioUnusable, true, "huge mogg offset song is flagged unusable");
    same(byTitle["Huge Offset"]?.audioIssue, "damaged", "huge mogg offset issue is damaged");
    for (const title of ["Truncated", "Huge Offset"]) {
      const badTemp = path.join(root, `extract-${title.replace(/\s+/g, "-").toLowerCase()}`);
      await fs.mkdir(badTemp);
      await assert.rejects(
        () => rbMain.extractRbSong(packPath, byTitle[title].index, { tempDir: badTemp }),
        (error) => error.code === "RB_AUDIO_DAMAGED" && /damaged/i.test(error.message),
        `${title}: extraction rejects a damaged mogg`,
      );
      eq(await fs.readdir(badTemp), [], `${title}: damaged mogg extraction writes no temp files`);
    }

    // The same flags cross from Electron inspection into the renderer picker
    // state and typed import errors.
    const packFile = new File([packBytes], "mixed-pack.con");
    const webPack = await inspectRbFile(packFile);
    same(webPack.songs.length, 3, "renderer inspects a pack with damaged songs");
    const webBad = webPack.songs.find((song) => song.title === "Huge Offset");
    same(webBad?.audioUnusable, true, "renderer flags huge mogg offset song unusable");
    const badSource = rbSongSource(packFile, webPack, webBad, "Pack");
    same(badSource.audioUnusable, true, "rbSource carries audioUnusable");
    same(badSource.audioIssue, "damaged", "rbSource carries audioIssue");
    await assert.rejects(
      () => importRbSongEntry(badSource),
      (error) => error.code === "RB_AUDIO_DAMAGED" && isRbImportError(error) && /damaged/i.test(error.message),
      "unusable rbSource import throws a typed damaged error",
    );
    const restoredGood = rbSongSource(packFile, webPack, webPack.songs.find((song) => song.title === "Good Song"), "Pack");
    same(restoredGood.audioUnusable, false, "rbSource good song is usable");

    // Picking a multi-song pack with a loose chart keeps both for the sheet
    // and the bulk importer.
    const picked = await songFoldersFromPickedFiles([packFile, new File([CHART], "notes.chart")]);
    same(picked.packs?.length, 1, "picked multi-song pack is collected as a pack");
    same(picked.length, 1, "picked loose song stays alongside the pack");
    const folderPicked = await songFoldersFromFolderPick([packFile, new File([CHART], "notes.chart")]);
    same(folderPicked.packs?.length, 1, "folder pick collects the multi-song pack");
    same(folderPicked.length, 1, "folder pick keeps the loose song folder");

    // Oversized asset caps reject before loading the file.
    const oversizeRba = buildRbaFile({ slots: { songsDta: new Uint8Array(16 * 1024 * 1024 + 1) } });
    const oversizePath = path.join(root, "oversize.rba");
    await fs.writeFile(oversizePath, oversizeRba);
    await assert.rejects(
      () => rbMain.inspectRbContainer(oversizePath),
      (error) => error.code === "RB_FILE_TOO_LARGE" && /too large/i.test(error.message),
      "oversized songs.dta RBA is rejected",
    );
    await assert.rejects(
      () => inspectRbFile(new File([oversizeRba], "oversize.rba")),
      (error) => error.code === "RB_FILE_TOO_LARGE" && isRbImportError(error) && /too large/i.test(error.message),
      "web import rejects an oversized songs.dta RBA",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function dominantFrequency(samples, channels, channelIndex, frames, freqs, rate) {
  let bestMag = -1;
  let bestFreq = freqs[0];
  for (const freq of freqs) {
    let re = 0;
    let im = 0;
    for (let n = 0; n < frames; n += 1) {
      const value = samples[n * channels + channelIndex];
      const angle = (2 * Math.PI * freq * n) / rate;
      re += value * Math.cos(angle);
      im -= value * Math.sin(angle);
    }
    const mag = Math.hypot(re, im);
    if (mag > bestMag) {
      bestMag = mag;
      bestFreq = freq;
    }
  }
  return bestFreq;
}

function ffmpegDecodedChannelOrder(oggPath, channels, freqs, rate = 44100) {
  const result = spawnSync(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-i", oggPath, "-f", "f32le", "pipe:1",
  ], { maxBuffer: 128 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`ffmpeg channel order decode failed: ${result.stderr}`);
  const samples = new Float32Array(result.stdout.buffer, result.stdout.byteOffset, Math.floor(result.stdout.length / 4));
  const frames = Math.min(4096, Math.floor(samples.length / channels));
  return Array.from({ length: channels }, (_, index) =>
    dominantFrequency(samples, channels, index, frames, freqs, rate));
}

async function testChromiumChannelOrder() {
  let electronBinary = "";
  try {
    const candidate = require("electron");
    if (typeof candidate === "string") electronBinary = candidate;
  } catch {
    electronBinary = "";
  }
  if (!electronBinary || !(await exists(electronBinary))) {
    console.log("rb import chromium: skipped (Electron binary not available)");
    return;
  }
  const isLinux = process.platform === "linux";
  const xvfbRun = isLinux ? ["/usr/bin/xvfb-run", "/bin/xvfb-run"].find((file) => fsSync.existsSync(file)) : "";
  if (isLinux && !process.env.DISPLAY && !xvfbRun) {
    console.log("rb import chromium: skipped (no display or xvfb-run)");
    return;
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-rb-chromium-"));
  try {
    const baseFreqs = [200, 300, 400, 500, 600, 700, 800, 900];
    const cases = [];
    for (const [channels, layout] of [[6, "5.1"], [8, "7.1"]]) {
      const freqs = baseFreqs.slice(0, channels);
      const wav = pcmWav({
        channels,
        frameCount: 12000,
        rate: 44100,
        generator: (frame, ch) => tone(freqs[ch], 0.4, 44100)(frame),
      });
      const ogg = await encodeOgg(wav, channels, layout);
      const oggPath = path.join(root, `ch${channels}.ogg`);
      await fs.writeFile(oggPath, ogg);
      const ffmpegOrder = ffmpegDecodedChannelOrder(oggPath, channels, freqs);
      eq(ffmpegOrder, freqs, `${channels}ch FFmpeg decoded channel order follows the WAV layout`);
      cases.push({ channels, oggPath, freqs, ffmpegOrder });
    }
    const scriptPath = path.join(root, "chromium-order.cjs");
    const script = [
      "const { app, BrowserWindow } = require('electron');",
      "const fs = require('fs');",
      `const cases = ${JSON.stringify(cases.map(({ channels, oggPath, freqs }) => ({ channels, oggPath, freqs })))};`,
      "app.whenReady().then(async () => {",
      "  try {",
      "    const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false, contextIsolation: true } });",
      "    await win.loadURL('data:text/html,<meta charset=\"utf-8\">');",
      "    const results = [];",
      "    for (const item of cases) {",
      "      const b64 = fs.readFileSync(item.oggPath).toString('base64');",
      "      const pageCode = '(async () => {'",
      "        + 'const b64 = ' + JSON.stringify(b64) + ';'",
      "        + 'const channels = ' + item.channels + ';'",
      "        + 'const freqs = ' + JSON.stringify(item.freqs) + ';'",
      "        + 'const bin = atob(b64); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);'",
      "        + 'const rate = 44100; const ctx = new OfflineAudioContext(channels, 1, rate);'",
      "        + 'const buf = await ctx.decodeAudioData(bytes.buffer);'",
      "        + 'const frames = Math.min(4096, buf.length); const out = [];'",
      "        + 'for (let ch = 0; ch < buf.numberOfChannels; ch++) {'",
      "        + '  const data = buf.getChannelData(ch); let best = -1, bestF = 0;'",
      "        + '  for (const f of freqs) { let re = 0, im = 0; for (let n = 0; n < frames; n++) { const a = 2 * Math.PI * f * n / rate; const v = data[n]; re += v * Math.cos(a); im -= v * Math.sin(a); } const mag = Math.hypot(re, im); if (mag > best) { best = mag; bestF = f; } }'",
      "        + '  out.push(bestF);'",
      "        + '}'",
      "        + 'return { channels: buf.numberOfChannels, order: out };'",
      "        + '})()';",
      "      const decoded = await win.webContents.executeJavaScript(pageCode);",
      "      results.push({ channels: item.channels, decodedChannels: decoded.channels, order: decoded.order });",
      "    }",
      "    console.log('RB_CHROMIUM_ORDER:' + JSON.stringify(results));",
      "    app.exit(0);",
      "  } catch (error) {",
      "    console.error('RB_CHROMIUM_ERROR:' + (error && error.stack || error));",
      "    app.exit(1);",
      "  }",
      "});",
    ].join("\n");
    await fs.writeFile(scriptPath, script);
    const command = isLinux && !process.env.DISPLAY ? xvfbRun : electronBinary;
    const args = isLinux && !process.env.DISPLAY
      ? ["-a", electronBinary, scriptPath, "--no-sandbox", "--disable-gpu"]
      : [scriptPath, "--no-sandbox", "--disable-gpu"];
    const result = spawnSync(command, args, { encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
    if (result.error) {
      if (result.error.code === "ENOENT") {
        console.log("rb import chromium: skipped (could not start Chromium)");
        return;
      }
      throw result.error;
    }
    const line = String(result.stdout || "").split(/\r?\n/).find((entry) => entry.startsWith("RB_CHROMIUM_ORDER:"));
    if (!line) {
      throw new Error(`Chromium decode probe failed (code ${result.status}): ${String(result.stderr || "").slice(-2000)}`);
    }
    const orders = JSON.parse(line.slice("RB_CHROMIUM_ORDER:".length));
    for (const testCase of cases) {
      const got = orders.find((entry) => entry.channels === testCase.channels);
      ok(got, `${testCase.channels}ch Chromium result present`);
      same(got.decodedChannels, testCase.channels, `${testCase.channels}ch Chromium decoded channel count`);
      eq(got.order, testCase.ffmpegOrder, `${testCase.channels}ch Chromium decode order matches FFmpeg order`);
    }
    console.log("rb import chromium: 6ch and 8ch decode order matches FFmpeg order");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function runSampleMode() {
  const requested = process.env.RB_IMPORT_SAMPLE || "";
  const dir = requested.startsWith("~") ? path.join(os.homedir(), requested.slice(1)) : requested;
  const names = (await fs.readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  if (!names.length) throw new Error(`No files found in RB_IMPORT_SAMPLE directory: ${dir}`);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-rb-sample-"));
  let lockedCount = 0;
  let openCount = 0;
  const summary = [];
  try {
    const context = { userDataPath: path.join(root, "ud"), projectsFolder: path.join(root, "projects") };
    const registry = new FileCapabilityRegistry();
    const sender = { once() {} };
    let index = 0;
    for (const name of names) {
      const filePath = path.join(dir, name);
      const inspection = await rbMain.inspectRbContainer(filePath);
      for (const song of inspection.songs) {
        if (song.audioLocked) {
          lockedCount += 1;
          const lockedTemp = path.join(root, `locked-${index}`);
          await fs.mkdir(lockedTemp);
          await assert.rejects(
            () => rbMain.extractRbSong(filePath, song.index, { tempDir: lockedTemp }),
            (error) => error.code === "RB_AUDIO_LOCKED",
            `${name}: locked song is rejected`
          );
          eq(await fs.readdir(lockedTemp), [], `${name}: locked song writes no temp files`);
          console.log(`rb import sample: ${name}: locked mogg skipped`);
          index += 1;
          continue;
        }
        openCount += 1;
        const tempDir = path.join(root, `extract-${index}`);
        await fs.mkdir(tempDir);
        const extracted = await rbMain.extractRbSong(filePath, song.index, { tempDir });
        const mapKeys = extracted.stemMap ? Object.keys(extracted.stemMap.stems || {}) : [];
        console.log(`rb import sample: ${name}: open mogg, kept stems: ${mapKeys.length ? mapKeys.join(", ") : "(none)"}${extracted.stemMap ? `, gain ${Number(extracted.stemMap.gain).toFixed(4)}` : ""}`);
        const projectId = `sample_${index}`;
        const record = {
          id: projectId,
          meta: {
            title: extracted.dtaSong?.name || song.title || name,
            artist: extracted.dtaSong?.artist || song.artist || "",
            durationSec: Number(extracted.dtaSong?.songLengthMs || 0) / 1000,
          },
          chart: { text: CHART },
          assets: extracted.stemMap
            ? { stems: { origin: "rb-mogg", source: "source.ogg", map: extracted.stemMap } }
            : {},
        };
        const audioCap = await registry.register(sender, extracted.audio.path, { mime: "audio/flac", purpose: "library:audio" });
        const payloadAssets = {
          audio: { name: "song.flac", mime: "audio/flac", source: { kind: "selected-file", token: audioCap.token } },
          albumArt: extracted.artPngBytes
            ? { name: "album.png", mime: "image/png", data: extracted.artPngBytes }
            : null,
          background: null,
        };
        if (extracted.stemMap && extracted.stemSource) {
          const sourceCap = await registry.register(sender, extracted.stemSource.path, { mime: "audio/ogg", purpose: "library:audio" });
          payloadAssets.stemSources = [{
            key: "source",
            index: 0,
            name: "source.ogg",
            asset: { name: "source.ogg", mime: "audio/ogg", source: { kind: "selected-file", token: sourceCap.token } },
          }];
        }
        const resolvedPayload = await resolveLibrarySavePayload(registry, sender, { record, assets: payloadAssets });
        const saved = await libraryStore.saveSong(context, resolvedPayload);
        if (extracted.stemMap) {
          ok(saved.assets.stems?.origin === "rb-mogg", `${name}: project stores the stem map`);
        } else {
          ok(!saved.assets.stems, `${name}: project stores no stems`);
        }
        const dest = path.join(root, `export-${index}`);
        await libraryStore.exportSongToFolder(context, projectId, dest);
        const written = (await fs.readdir(dest)).sort();
        const stemFiles = written.filter((entry) => entry.endsWith(".ogg") && entry !== "song.ogg");
        const expectedStemFiles = mapKeys.filter((key) => key !== "backing" && key !== "other").map((key) => `${key}.ogg`).sort();
        eq(stemFiles, expectedStemFiles, `${name}: exported stems match the stored map`);
        const exportedAudio = [...stemFiles, "song.ogg"].map((entry) => path.join(dest, entry));
        ok(written.includes("song.ogg"), `${name}: song.ogg exported`);
        const comparison = await compareDecodedMix(extracted.audio.path, exportedAudio);
        console.log(`rb import sample: ${name}: exported ${written.filter((entry) => entry.endsWith(".ogg")).join(", ")}; stems+song.ogg vs mix RMS ${comparison.rmsDiff.toFixed(5)} (mix ${comparison.rmsMix.toFixed(5)}, max ${comparison.maxDiff.toFixed(4)})`);
        ok(comparison.rmsDiff <= 0.05, `${name}: exported stems plus song.ogg match the stored mix`);
        summary.push({ name, kept: mapKeys, rmsDiff: comparison.rmsDiff });
        index += 1;
      }
    }
    console.log(`rb import sample: ${names.length} files, ${openCount} open imported and exported, ${lockedCount} locked skipped`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
  return summary;
}

async function main() {
  await testStemStorage();
  await testRbImportExport();
  await testFolderRealStems();
  await testSplitStemReopen();
  await testRbPackRobustness();
  await testChromiumChannelOrder();
  console.log(`rb import: ${checks} checks passed`);
  if (process.env.RB_IMPORT_SAMPLE) await runSampleMode();
}

main().catch((error) => {
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
});
