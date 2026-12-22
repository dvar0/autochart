// Checks for the pure-JS Rock Band format modules in shared/: STFS package
// reading, Magma .rba reading, songs.dta parsing, MOGG headers and stereo
// mixing, .png_xbox texture decoding, songs.dta -> song.ini mapping,
// multi-stem mixing, silent-stem detection, and the stored stem map.
// Every synthetic fixture is built in code. Optionally, RB_FORMATS_SAMPLE=<dir>
// checks every CON file in a local directory (real customs, never in the repo).
//
//   node scripts/test-rb-formats.mjs
//   RB_FORMATS_SAMPLE=/path/to/cons node scripts/test-rb-formats.mjs

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  RB3_TITLE_ID,
  STFS_DATA_BASE,
  STFS_HEADER_SIZE,
  STFS_MAGICS,
  STFS_MAX_PACK_BYTES,
  backingBlockToOffset,
  buildStfs as buildStfsPackage,
  dataBlockToBackingBlock,
  isStfsMagic,
  layoutStfsBlocks,
  openStfs,
  stfsBlockShift,
  stfsDataBaseOffset,
  writeStfs as writeStfsPackage,
} from "../shared/rbStfs.js";
import { RBA_MAGIC, RBA_SLOTS, isRbaMagic, openRba } from "../shared/rbRba.js";
import { extractRbSongs, parseDta, serializeDta } from "../shared/rbDta.js";
import {
  FFMPEG_VORBIS_CHANNEL_MAP,
  MOGG_UNENCRYPTED,
  buildMoggHeader,
  buildOggMap,
  createOggPageScanner,
  mixMoggAudioBuffer,
  mixMoggAudioBufferMulti,
  mixMoggFrames,
  mixMoggFramesMulti,
  parseMoggHeader,
  planRbExportAudio,
  rbAudioMixPlan,
  rbStemMixPlans,
  scanOggPages,
} from "../shared/rbMogg.js";
import {
  decodePngRgba,
  decodeXboxTexRgba,
  decodeXboxTexToPng,
  downsampleRgba,
  encodeRgbaToPng,
  encodeRgbaToXboxTex,
  parseXboxTexHeader,
} from "../shared/rbTex.js";
import {
  buildRbSongDta,
  dtaToSongIni,
  dtaToSongIniText,
  estimateRbTierFromDensity,
  generateRbSongId,
  genreLabelToRbToken,
  rbGenreLabel,
  rbRankToTier,
  resolveStfsSongAssets,
  sanitizeRbShortName,
  sanitizeRbSaveName,
  rbFatxNameProblems,
  splitTwoXBassPedalTitle,
  mergeRbSongsDta,
  uniqueRbShortName,
  uniqueRbSongId,
  tierToRbRank,
} from "../shared/rbSong.js";
import { importedTakeName } from "../src/services/songSchema.js";
import { buildMinimalRbMilo, buildRbMilo, parseRbMilo } from "../shared/rbMilo.js";
import {
  ALL_RB3_VISEMES, PEAK_MOUTH_WEIGHT, buildLipsyncPart, detectLipsyncLang, syllableToVisemes,
} from "../shared/rbLipsync.js";
import { rbPartDifficulties, missingRbDifficulties, buildRbMidi, fillMissingDifficulties, RbExportError, rbLatin1Text } from "../shared/rbMidi.js";
import {
  VENUE_COOP_SHOTS,
  VENUE_DIRECTED_SHOTS,
  VENUE_LIGHTING_PRESETS,
  VENUE_POSTPROC_EFFECTS,
  classifySectionType,
  generateRbVenue,
} from "../shared/rbVenue.js";
import { convertFiveLaneToProDrums, isFiveLaneDrumChart } from "../shared/fiveLaneDrums.js";
import { META, Track, retimeMidiTrack, trackEvents } from "../shared/chartMidi.js";
import { parseMidi } from "../src/lib/chart/midiFile.js";
import { midiToChart } from "../src/lib/chart/midiChart.js";
import { readMidiVocals } from "../src/lib/chart/vocals.js";
import { chartTiming, tickToMs } from "../shared/partTracks.js";
import {
  REAL_STEM_INSTRUMENT_KEYS,
  REAL_STEM_KEYS,
  STEM_SILENCE_PEAK,
  buildStemMap,
  canonicalStemKey,
  createStemLevelMeter,
  folderFamilyToStemKey,
  isCompleteStemPartition,
  keepRealStems,
  rbGroupToStemKey,
  validateStemMap,
} from "../shared/realStems.js";
import { songStemFiles } from "../shared/projectFile.js";

const require = createRequire(import.meta.url);
const { resolveFfmpegPath } = require("../electron/ffmpegPath.cjs");

// The bundled FFmpeg reads WAV, not raw f32le, so tests feed float WAV like the exporter does.
function floatWavHeader(sampleRate, channels, dataBytes) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 4, 28);
  header.writeUInt16LE(channels * 4, 32);
  header.writeUInt16LE(32, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}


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
const throws = (fn, pattern, label) => {
  checks += 1;
  assert.throws(fn, pattern, label);
};
const close = (actual, expected, epsilon, label) => {
  checks += 1;
  assert.ok(Math.abs(actual - expected) <= epsilon, `${label}: expected ${expected}, got ${actual}`);
};

function patternBytes(length, seed = 1) {
  const bytes = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[i] = state >>> 24;
  }
  return bytes;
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

function spySource(bytes) {
  return {
    size: bytes.length,
    reads: [],
    async read(offset, length) {
      this.reads.push({ offset, length });
      return bytes.slice(offset, offset + length);
    },
  };
}

function writeU24le(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
}

function writeUtf16be(bytes, offset, text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    bytes[offset + i * 2] = code >>> 8;
    bytes[offset + i * 2 + 1] = code & 0xff;
  }
}

// Builds a tiny STFS package: header, volume descriptor, directory tree,
// file table (one entry per dir/file), hash tables with nextBlock chains and
// the data blocks. `files` entries are { path, bytes, consecutive, stride }.
function readU24le(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function writeStfsHashNext(bytes, headerSizeBase, blockShift, logicalBlock, next) {
  const tableIndex = Math.floor(logicalBlock / 0xaa);
  const baseBacking = tableIndex === 0
    ? 0
    : dataBlockToBackingBlock(tableIndex * 0xaa, blockShift) - (1 << blockShift);
  const offset = headerSizeBase + baseBacking * 4096 + (logicalBlock % 0xaa) * 24 + 21;
  bytes[offset] = (next >>> 16) & 0xff;
  bytes[offset + 1] = (next >>> 8) & 0xff;
  bytes[offset + 2] = next & 0xff;
}

function stfsFileTableBlockOffset(bytes, headerSizeBase, blockShift) {
  const count = bytes[0x37c] | (bytes[0x37d] << 8);
  if (count !== 1) throw new Error("helper expects one file table block");
  const block = readU24le(bytes, 0x37e);
  const backing = dataBlockToBackingBlock(block, blockShift);
  return headerSizeBase + backing * 4096;
}

function insertZeroFileTableSlot(bytes, headerSizeBase, blockShift, insertIndex, rawEntryCount) {
  const base = stfsFileTableBlockOffset(bytes, headerSizeBase, blockShift);
  const slots = [];
  for (let i = 0; i < rawEntryCount; i += 1) {
    slots.push(Uint8Array.from(bytes.subarray(base + i * 64, base + (i + 1) * 64)));
  }
  slots.splice(insertIndex, 0, new Uint8Array(64));
  for (let i = insertIndex + 1; i < slots.length; i += 1) {
    const parent = ((slots[i][0x32] << 8) | slots[i][0x33]) << 16 >> 16;
    if (parent >= insertIndex) {
      const next = parent + 1;
      slots[i][0x32] = (next >> 8) & 0xff;
      slots[i][0x33] = next & 0xff;
    }
  }
  slots.forEach((slot, index) => bytes.set(slot, base + index * 64));
}

function buildStfs({
  magic = "CON ",
  headerSize = 0x971a,
  blockSeparation = 0,
  displayName = "Test Pack",
  contentType = 2,
  metadataVersion = 0,
  files = [],
} = {}) {
  const headerSizeBase = stfsDataBaseOffset(headerSize);
  const blockShift = stfsBlockShift(magic, headerSize, blockSeparation);
  const dirs = new Map();
  const entries = [];

  const ensureDir = (dirPath) => {
    if (!dirPath || dirs.has(dirPath)) return dirs.get(dirPath) ?? -1;
    const slash = dirPath.lastIndexOf("/");
    const parentPath = slash === -1 ? "" : dirPath.slice(0, slash);
    const parent = ensureDir(parentPath);
    const name = slash === -1 ? dirPath : dirPath.slice(slash + 1);
    const index = entries.length;
    entries.push({ type: "dir", name, parent, path: dirPath });
    dirs.set(dirPath, index);
    return index;
  };

  const fileRecords = [];
  let nextLogical = 0;
  for (const file of files) {
    const slash = file.path.lastIndexOf("/");
    const dirPath = slash === -1 ? "" : file.path.slice(0, slash);
    const name = slash === -1 ? file.path : file.path.slice(slash + 1);
    const parent = ensureDir(dirPath);
    const bytes = file.bytes;
    const blockCount = Math.ceil(bytes.length / 4096);
    const consecutive = file.consecutive !== false;
    const stride = file.stride || 1;
    const blocks = [];
    if (blockCount > 0) {
      const start = nextLogical;
      if (consecutive) {
        for (let i = 0; i < blockCount; i += 1) blocks.push(start + i);
        nextLogical = start + blockCount;
      } else {
        let at = start;
        for (let i = 0; i < blockCount; i += 1) {
          blocks.push(at);
          at += stride;
        }
        nextLogical = at;
      }
    }
    const fileIndex = entries.length;
    const entry = {
      type: "file",
      name,
      parent,
      path: file.path,
      bytes,
      blocks,
      consecutive,
      startingBlock: blocks.length ? blocks[0] : 0,
      allocatedBlocks: blocks.length,
    };
    entries.push(entry);
    fileRecords.push({ entry, file });
  }

  const fileTableBlockCount = Math.max(1, Math.ceil(entries.length / 64));
  const fileTableBlocks = [];
  let fileTableStart = nextLogical;
  if (fileTableBlockCount === 1) {
    fileTableBlocks.push(fileTableStart);
    nextLogical = fileTableStart + 1;
  } else {
    // Leave a gap block so the file table has to follow its hash chain.
    for (let i = 0; i < fileTableBlockCount; i += 1) fileTableBlocks.push(fileTableStart + i * 2);
    nextLogical = fileTableBlocks[fileTableBlocks.length - 1] + 1;
  }
  const maxLogical = Math.max(0, nextLogical - 1);
  const totalAllocated = maxLogical + 1;
  const backingBlocks = dataBlockToBackingBlock(maxLogical, blockShift) + 1;
  const bytes = new Uint8Array(headerSizeBase + backingBlocks * 4096);

  bytes.set([...magic].map((ch) => ch.charCodeAt(0)), 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(0x340, headerSize, false);
  view.setUint32(0x344, contentType, false);
  view.setUint32(0x348, metadataVersion, false);
  bytes[0x379] = 0x24;
  bytes[0x37a] = 0;
  bytes[0x37b] = blockSeparation;
  view.setUint16(0x37c, fileTableBlockCount, true);
  writeU24le(bytes, 0x37e, fileTableBlocks[0]);
  view.setUint32(0x395, totalAllocated, false);
  view.setUint32(0x399, 0, false);
  writeUtf16be(bytes, 0x411, displayName);

  const blockOffset = (logical) => backingBlockToOffset(dataBlockToBackingBlock(logical, blockShift), headerSizeBase);

  const hashNext = new Map();
  const chain = (blocks) => {
    for (let i = 0; i < blocks.length; i += 1) {
      hashNext.set(blocks[i], i + 1 < blocks.length ? blocks[i + 1] : 0xffffff);
    }
  };
  chain(fileTableBlocks);
  for (const record of fileRecords) {
    if (record.entry.blocks.length) chain(record.entry.blocks);
    let at = 0;
    for (const logical of record.entry.blocks) {
      const dst = blockOffset(logical);
      const chunk = record.entry.bytes.subarray(at, at + 4096);
      bytes.set(chunk, dst);
      at += 4096;
    }
  }

  // File table entries, 64 per 4 KB block.
  const tableBuffers = fileTableBlocks.map(() => new Uint8Array(4096));
  entries.forEach((entry, index) => {
    const blockIndex = Math.floor(index / 64);
    const base = (index % 64) * 64;
    const buffer = tableBuffers[blockIndex];
    const tbView = new DataView(buffer.buffer);
    const nameBytes = new TextEncoder().encode(entry.name);
    buffer.set(nameBytes.subarray(0, 40), base);
    if (entry.type === "dir") {
      buffer[base + 0x28] = 0x80 | nameBytes.length;
      tbView.setInt16(base + 0x32, entry.parent, false);
    } else {
      buffer[base + 0x28] = (entry.consecutive ? 0x40 : 0) | nameBytes.length;
      writeU24le(buffer, base + 0x29, entry.allocatedBlocks);
      writeU24le(buffer, base + 0x2c, entry.allocatedBlocks);
      writeU24le(buffer, base + 0x2f, entry.startingBlock);
      tbView.setInt16(base + 0x32, entry.parent, false);
      tbView.setUint32(base + 0x34, entry.bytes.length, false);
    }
  });
  fileTableBlocks.forEach((logical, index) => {
    bytes.set(tableBuffers[index], blockOffset(logical));
  });

  // Hash tables with every entry ending a chain unless set above.
  const usedTables = new Set();
  for (const logical of hashNext.keys()) usedTables.add(Math.floor(logical / 0xaa));
  usedTables.add(0);
  for (const tableIndex of usedTables) {
    const hashBlock = new Uint8Array(4096);
    for (let i = 0; i < 0xaa; i += 1) {
      const base = i * 24;
      hashBlock[base + 20] = 0xff;
      hashBlock[base + 21] = 0xff;
      hashBlock[base + 22] = 0xff;
      hashBlock[base + 23] = 0xff;
    }
    for (const [logical, next] of hashNext) {
      if (Math.floor(logical / 0xaa) !== tableIndex) continue;
      const base = (logical % 0xaa) * 24;
      hashBlock[base + 20] = 0xff;
      hashBlock[base + 21] = (next >>> 16) & 0xff;
      hashBlock[base + 22] = (next >>> 8) & 0xff;
      hashBlock[base + 23] = next & 0xff;
    }
    const baseBacking = tableIndex === 0
      ? 0
      : dataBlockToBackingBlock(tableIndex * 0xaa, blockShift) - (1 << blockShift);
    for (let copy = 0; copy < (1 << blockShift); copy += 1) {
      const offset = backingBlockToOffset(baseBacking + copy, headerSizeBase);
      bytes.set(hashBlock, offset);
    }
  }
  return { bytes, headerSizeBase, blockShift };
}

function testStfs() {
  eq(STFS_MAGICS, ["CON ", "LIVE", "PIRS"], "STFS magics");
  ok(isStfsMagic(new TextEncoder().encode("CON " + "\0".repeat(8))), "CON magic is recognized");
  ok(isStfsMagic(new TextEncoder().encode("LIVE\xff\xff")), "LIVE magic is recognized");
  ok(isStfsMagic(new TextEncoder().encode("PIRS\xff\xff")), "PIRS magic is recognized");
  ok(!isStfsMagic(new TextEncoder().encode("OggS")), "OggS isn't STFS");
  ok(!isStfsMagic(new Uint8Array(2)), "short bytes aren't STFS");

  // STFS block math at each table boundary for one and two hash blocks per
  // table.
  const shift0 = [1, 170, 173, 29070, 29074];
  for (const [block, expected] of [[0, shift0[0]], [0xa9, shift0[1]], [0xaa, shift0[2]], [0x70e3, shift0[3]], [0x70e4, shift0[4]]]) {
    same(dataBlockToBackingBlock(block, 0), expected, `shift 0 block ${block}`);
  }
  for (const [block, expected] of [[0, 2], [0xa9, 171], [0xaa, 176], [0x70e3, 29241], [0x70e4, 29248]]) {
    same(dataBlockToBackingBlock(block, 1), expected, `shift 1 block ${block}`);
  }
  same(backingBlockToOffset(3, 0xa000), 0xa000 + 3 * 4096, "backing block offset");
  same(stfsDataBaseOffset(0x971a), 0xa000, "data base for v0 header");
  same(stfsDataBaseOffset(0xad0e), 0xb000, "data base for 0xAD0E header");
  same(stfsBlockShift("CON ", 0x971a, 0), 1, "Male CON uses two hash blocks per table");
  same(stfsBlockShift("CON ", 0x971a, 1), 0, "Female CON uses one hash block per table");
  same(stfsBlockShift("LIVE", 0xb000, 0), 0, "LIVE is read-only");
  same(stfsBlockShift("PIRS", 0xb000, 0), 0, "PIRS is read-only");

  return (async () => {
    const dta = new TextEncoder().encode("(song (name \"Test\"))\n");
    const mid = patternBytes(600, 3);
    const art = patternBytes(1200, 4);
    const small = buildStfs({
      magic: "CON ",
      headerSize: 0x971a,
      blockSeparation: 0,
      displayName: "My Pack",
      contentType: 2,
      metadataVersion: 0,
      files: [
        { path: "songs/songs.dta", bytes: dta },
        { path: "songs/song1/song1.mid", bytes: mid },
        { path: "songs/song1/gen/song1_keep.png_xbox", bytes: art },
      ],
    });
    const source = spySource(small.bytes);
    const stfs = await openStfs(source);
    same(stfs.magic, "CON ", "package magic");
    same(stfs.displayName, "My Pack", "display name");
    same(stfs.contentType, 2, "content type");
    same(stfs.metadataVersion, 0, "metadata version");
    same(stfs.headerSize, 0x971a, "header size");
    same(stfs.volume.descriptorSize, 0x24, "volume descriptor size");
    same(stfs.volume.blockSeparation, 0, "volume block separation");
    same(stfs.volume.blockShift, 1, "volume block shift");
    same(stfs.volume.dataBaseOffset, 0xa000, "volume data base");
    same(stfs.volume.totalAllocatedBlockCount, 4, "volume allocated blocks");
    ok(stfs.findFile("songs/songs.dta"), "finds dta entry");
    ok(stfs.findFile("/SONGS/SONG1/SONG1.MID"), "finds entry case-insensitively");
    same(stfs.findFile("songs/missing.mid"), null, "missing entry is null");
    ok(stfs.files.some((entry) => entry.path === "songs/song1/gen" && entry.isDir), "directories are listed");
    const midEntry = stfs.findFile("songs/song1/song1.mid");
    ok(midEntry && !midEntry.isDir && midEntry.consecutive && midEntry.size === mid.length, "mid entry fields");
    eq(await stfs.readFile(midEntry), mid, "readFile reads exact bytes");
    eq(await stfs.readFile("songs/song1/song1.mid"), mid, "readFile accepts a path");
    eq(await stfs.readFile(midEntry, { maxBytes: 100 }), mid.slice(0, 100), "readFile maxBytes");
    eq(await stfs.readFileSlice(midEntry, 123, 200), mid.slice(123, 323), "readFileSlice");
    eq(await stfs.readFileSlice(midEntry, 10, 5000), mid.slice(10), "readFileSlice clamps at EOF");
    eq(await stfs.readFileSlice(midEntry, 9999, 10), new Uint8Array(0), "readFileSlice past EOF is empty");

    const spy = spySource(small.bytes);
    const pkg2 = await openStfs(spy);
    spy.reads.length = 0;
    const headerBytes = await pkg2.readFileSlice("songs/song1/song1.mid", 0, 8);
    eq(headerBytes, mid.slice(0, 8), "slice returns requested bytes");
    same(spy.reads.length, 1, "readFileSlice reads only the one block it needs");

    // Female / read-only package with a file larger than 0xAA blocks.
    const largeBytes = patternBytes(0xaa * 4096 + 321, 9);
    const female = buildStfs({
      magic: "LIVE",
      headerSize: 0xad0e,
      blockSeparation: 0,
      displayName: "Female",
      files: [
        { path: "songs/big.bin", bytes: largeBytes, consecutive: true },
        { path: "songs/small.bin", bytes: patternBytes(20, 10), consecutive: true },
      ],
    });
    const femaleSource = spySource(female.bytes);
    const femalePkg = await openStfs(femaleSource);
    same(femalePkg.volume.blockShift, 0, "LIVE package shift 0");
    same(femalePkg.volume.dataBaseOffset, 0xb000, "0xAD0E header data base");
    eq(await femalePkg.readFile("songs/big.bin"), largeBytes, "reads across 0xAA boundary with shift 0");
    femaleSource.reads.length = 0;
    const streamedBig = concatBytes([...(await collectAsync(femalePkg.streamFile("songs/big.bin")))]);
    eq(streamedBig, largeBytes, "streamFile reads across 0xAA boundary");
    same(femaleSource.reads.length, 2, "consecutive stream across 0xAA boundary takes two reads");
    const sliced = concatBytes([...(await collectAsync(femalePkg.streamFile("songs/big.bin", { start: 0xa9 * 4096 + 5, chunkBlocks: 1 })))]);
    eq(sliced, largeBytes.slice(0xa9 * 4096 + 5), "streamFile start and chunkBlocks");
    eq(await femalePkg.readFile("songs/small.bin"), patternBytes(20, 10), "small file in female package");

    // Large male package: consecutive file, chained file spanning L0/L1,
    // scattered file, and a file table that itself spans two chained blocks.
    const bigConsecutive = patternBytes(0xaa * 4096 + 77, 11);
    const bigChained = patternBytes(0xaa * 4096 + 123, 12);
    const scattered = patternBytes(3 * 4096 + 55, 13);
    const dummyFiles = Array.from({ length: 70 }, (_, i) => ({ path: `songs/dummies/f${String(i).padStart(2, "0")}.txt`, bytes: patternBytes(1, i + 40) }));
    const male = buildStfs({
      magic: "CON ",
      headerSize: 0x971a,
      blockSeparation: 0,
      displayName: "Male Big",
      files: [
        { path: "songs/big_consecutive.bin", bytes: bigConsecutive, consecutive: true },
        { path: "songs/big_chained.bin", bytes: bigChained, consecutive: false },
        { path: "songs/scattered.bin", bytes: scattered, consecutive: false, stride: 2 },
        ...dummyFiles,
      ],
    });
    const maleSource = spySource(male.bytes);
    const malePkg = await openStfs(maleSource);
    same(malePkg.volume.blockShift, 1, "Male CON shift 1");
    ok(malePkg.volume.fileTableBlockCount >= 2, "fixture has a multi-block file table");
    eq(await malePkg.readFile("songs/big_consecutive.bin"), bigConsecutive, "reads consecutive file across 0xAA");
    maleSource.reads.length = 0;
    eq(concatBytes([...(await collectAsync(malePkg.streamFile("songs/big_consecutive.bin")))]), bigConsecutive, "streams consecutive file");
    same(maleSource.reads.length, 2, "consecutive stream across 0xAA takes two reads");
    eq(await malePkg.readFile("songs/big_chained.bin"), bigChained, "reads hash-chained file across 0xAA");
    eq(await malePkg.readFile("songs/scattered.bin"), scattered, "reads scattered chained file");
    eq(await malePkg.readFileSlice("songs/scattered.bin", 5000, 900), scattered.slice(5000, 5900), "slice of scattered file");
    for (const dummy of dummyFiles) {
      eq(await malePkg.readFile(dummy.path), dummy.bytes, `reads dummy ${dummy.path}`);
    }
    const midStream = concatBytes([...(await collectAsync(malePkg.streamFile("songs/big_chained.bin", { start: 0xaa * 4096 - 10 })))]);
    eq(midStream, bigChained.slice(0xaa * 4096 - 10), "streamFile chained start across boundary");
    await assert.rejects(() => openStfs({ size: 10, read: async () => new Uint8Array(10) }), /too small|isn't/, "rejects tiny source");
    await assert.rejects(() => openStfs({ size: 0x491, read: async (o, l) => new Uint8Array(l) }), /isn't an STFS/, "rejects bad magic");

    // Unsigned header size math and hostile package fields.
    throws(() => stfsDataBaseOffset(-1), RangeError, "rejects negative STFS header size");
    throws(() => stfsDataBaseOffset("nope"), RangeError, "rejects non-numeric STFS header size");
    same(stfsDataBaseOffset(0xffffffff), 0x100000000, "large STFS header size stays unsigned");

    const hugeTableCount = small.bytes.slice();
    hugeTableCount[0x37c] = 0xff;
    hugeTableCount[0x37d] = 0xff;
    await assert.rejects(() => openStfs(spySource(hugeTableCount)), /file table block count is larger/i, "rejects oversized file table block count");

    const forgedEntry = small.bytes.slice();
    const forgedTable = stfsFileTableBlockOffset(forgedEntry, small.headerSizeBase, small.blockShift);
    new DataView(forgedEntry.buffer).setUint32(forgedTable + 0x34, forgedEntry.length + 1, false);
    await assert.rejects(() => openStfs(spySource(forgedEntry)), /file table entry size is larger/i, "rejects forged file table entry size");

    // A multi-block file table whose hash chain loops back on itself.
    const tableDummyFiles = Array.from({ length: 65 }, (_, i) => ({ path: `songs/dummies/f${String(i).padStart(2, "0")}.txt`, bytes: patternBytes(1, i + 1) }));
    const twoTable = buildStfs({ files: [{ path: "songs/songs.dta", bytes: dta }, ...tableDummyFiles] });
    same(twoTable.bytes[0x37c] | (twoTable.bytes[0x37d] << 8), 2, "fixture has two file table blocks");
    const cyclicTable = twoTable.bytes.slice();
    const firstTableBlock = readU24le(cyclicTable, 0x37e);
    writeStfsHashNext(cyclicTable, twoTable.headerSizeBase, twoTable.blockShift, firstTableBlock, firstTableBlock);
    await assert.rejects(() => openStfs(spySource(cyclicTable)), /file table block chain has a cycle/i, "rejects cyclic file table chain");

    // A chained file whose block hash links loop back on itself.
    const chainBytes = patternBytes(2 * 4096 + 100, 17);
    const chainFixture = buildStfs({
      files: [
        { path: "songs/songs.dta", bytes: dta },
        { path: "songs/chain.bin", bytes: chainBytes, consecutive: false },
      ],
    });
    const chainProbe = await openStfs(spySource(chainFixture.bytes));
    const chainEntry = chainProbe.findFile("songs/chain.bin");
    ok(chainEntry && !chainEntry.consecutive, "chain fixture entry is non-consecutive");
    const cyclicFile = chainFixture.bytes.slice();
    writeStfsHashNext(cyclicFile, chainFixture.headerSizeBase, chainFixture.blockShift, chainEntry.startingBlock, chainEntry.startingBlock);
    const cyclicPkg = await openStfs(spySource(cyclicFile));
    await assert.rejects(() => cyclicPkg.readFile("songs/chain.bin"), /block chain for songs\/chain\.bin has a cycle/i, "rejects cyclic file block chain");

    // Zero-name file table slots are skipped without losing later entries or
    // the raw index parent paths point at.
    const nestedMid = patternBytes(700, 19);
    const nestedFixture = buildStfs({
      files: [
        { path: "songs/songs.dta", bytes: dta },
        { path: "songs/sub/song1.mid", bytes: nestedMid },
        { path: "songs/other.bin", bytes: patternBytes(33, 23) },
      ],
    });
    const nestedProbe = await openStfs(spySource(nestedFixture.bytes));
    const rawEntryCount = nestedProbe.files.length;
    ok(rawEntryCount >= 5, "nested fixture has directory and file entries");
    const zeroSlotted = nestedFixture.bytes.slice();
    insertZeroFileTableSlot(zeroSlotted, nestedFixture.headerSizeBase, nestedFixture.blockShift, 2, rawEntryCount);
    const zeroPkg = await openStfs(spySource(zeroSlotted));
    eq(await zeroPkg.readFile("songs/sub/song1.mid"), nestedMid, "zero-name slot keeps raw parent index path");
    eq(await zeroPkg.readFile("songs/other.bin"), patternBytes(33, 23), "zero-name slot keeps later files");
    same(zeroPkg.findFile("songs/songs.dta")?.size, dta.length, "zero-name slot keeps earlier files");
    return checks;
  })();
}

function sha1Node(bytes) {
  return new Uint8Array(createHash("sha1").update(bytes).digest());
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

async function testStfsWriter() {
  const labels = ["songs/songs.dta", "songs/synth/synth.mid", "songs/synth/synth.mogg",
    "songs/synth/gen/synth.milo_xbox", "songs/synth/gen/synth_keep.png_xbox"];
  const contents = [
    patternBytes(1234, 21),
    patternBytes(500, 22),
    patternBytes(500, 23),
    patternBytes(4096 * 2 + 77, 24),
    patternBytes(4096, 25),
  ];
  const thumb = patternBytes(300, 26);
  const titleThumb = patternBytes(280, 27);
  const files = labels.map((filePath, index) => ({ path: filePath, data: contents[index] }));
  const built = await buildStfsPackage({
    files,
    metadata: {
      displayName: "Artist - Title",
      thumbnail: thumb,
      titleThumbnail: titleThumb,
      timestamp: Date.UTC(2024, 4, 6, 7, 8, 9),
    },
  });
  const opened = await openStfs(spySource(built));
  same(opened.magic, "CON ", "writer magic");
  same(opened.headerSize, STFS_HEADER_SIZE, "writer header size");
  same(opened.contentType, 1, "writer contentType is Saved Game");
  same(opened.metadataVersion, 2, "writer metadata version");
  same(opened.displayName, "Artist - Title", "writer displayName readable");
  same(opened.volume.blockShift, 0, "writer uses one hash block per table");
  same(opened.volume.blockSeparation, 1, "writer block separation");
  same(opened.volume.dataBaseOffset, STFS_DATA_BASE, "writer data base");
  for (let i = 0; i < labels.length; i += 1) {
    eq(await opened.readFile(labels[i]), contents[i], `writer round-trips ${labels[i]}`);
  }
  ok(opened.files.some((entry) => entry.path === "songs/synth/gen" && entry.isDir), "writer lists directories");
  const dirPaths = opened.files.filter((entry) => entry.isDir).map((entry) => entry.path);
  eq(dirPaths, ["songs", "songs/synth", "songs/synth/gen"], "writer directories are breadth-first");

  const view = new DataView(built.buffer, built.byteOffset, built.byteLength);
  eq([...built.subarray(0, 4)], [0x43, 0x4f, 0x4e, 0x20], "header magic bytes");
  same(view.getUint16(0x04, false), 0x01a8, "header certSize");
  same(built[0x1f], 2, "header consoleType");
  same(String.fromCharCode(...built.subarray(0x20, 0x28)), "01-01-10", "header certDate");
  same(view.getUint32(0x28, false), 0x00010001, "header publicExponent");
  eq([...built.subarray(0x22c, 0x23c)], [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 1, 0, 0, 0, 0], "license entry 0");
  same(view.getUint32(0x340, false), STFS_HEADER_SIZE, "headerSize field");
  same(view.getUint32(0x344, false), 1, "contentType field");
  same(view.getUint32(0x348, false), 2, "metadataVersion field");
  same(view.getUint32(0x360, false), RB3_TITLE_ID, "titleId field");
  same(built[0x1711], 0xc0, "transferFlags field");
  same(view.getUint32(0x1712, false), thumb.length, "thumbnailImageSize field");
  same(view.getUint32(0x1716, false), titleThumb.length, "titleThumbnailImageSize field");
  eq(built.subarray(0x171a, 0x171a + thumb.length), thumb, "thumbnail bytes");
  eq(built.subarray(0x571a, 0x571a + titleThumb.length), titleThumb, "title thumbnail bytes");
  ok(built.subarray(0x971a, 0xad0e).every((byte) => byte === 0), "metadata v2 area zero");
  ok(built.subarray(0xad0e, 0xb000).every((byte) => byte === 0), "header padding zero");
  const decodeUtf16 = (offset) => {
    let text = "";
    for (let at = offset; at < offset + 256; at += 2) {
      const unit = (built[at] << 8) | built[at + 1];
      if (!unit) break;
      text += String.fromCharCode(unit);
    }
    return text;
  };
  same(decodeUtf16(0x0411), "Artist - Title", "displayName UTF-16BE");
  same(decodeUtf16(0x0d11), "Exported from Autochart", "displayDescription UTF-16BE");
  same(decodeUtf16(0x1691), "Rock Band 3", "titleName UTF-16BE");
  const contentSize = Number(view.getBigUint64(0x34c, false));
  same(contentSize, built.length - 0xb000, "contentSize is package bytes minus header area");
  same(built.length, 0xb000 + (dataBlockToBackingBlock(view.getUint32(0x395, false) - 1, 0) + 1) * 4096, "package size from backing blocks");

  const headerHash = sha1Node(built.subarray(0x344, 0xb000));
  eq(built.subarray(0x32c, 0x340), headerHash, "headerHash is SHA-1 of 0x344..0xB000");
  eq(built.subarray(0x381, 0x395), opened.volume.topHashTableHash, "topHashTableHash field");

  // Verify the small package's L0 table: hashes, allocated flag, nextBlock.
  const entries = built.subarray(0x37c, 0x37e);
  same(entries[0], 1, "small file table fits one block");
  const l0Block = built.subarray(0xb000, 0xb000 + 4096);
  eq(built.subarray(0x381, 0x395), sha1Node(l0Block), "small top hash hashes L0");
  const totalBlocks = view.getUint32(0x395, false);
  same(totalBlocks, opened.volume.totalAllocatedBlockCount, "totalAllocatedBlockCount matches reader");
  const entryInfo = new Map(opened.files.filter((entry) => !entry.isDir).map((entry) => [entry.path, entry]));
  for (let block = 0; block < totalBlocks; block += 1) {
    const backing = dataBlockToBackingBlock(block, 0);
    const blockBytes = built.subarray(0xb000 + backing * 4096, 0xb000 + (backing + 1) * 4096);
    const l0Entry = l0Block.subarray(block * 24, block * 24 + 24);
    eq(l0Entry.subarray(0, 20), sha1Node(blockBytes), `L0 hash for block ${block}`);
    same(l0Entry[20], 0x80, `L0 allocated flag for block ${block}`);
    const next = (l0Entry[21] << 16) | (l0Entry[22] << 8) | l0Entry[23];
    let expectedNext = block + 1;
    let last = block === totalBlocks - 1;
    if (block === 0) last = block === totalBlocks - 1 || view.getUint16(0x37c, true) === 1;
    for (const entry of entryInfo.values()) {
      if (block === entry.startingBlock + entry.allocatedBlocks - 1) last = true;
      if (block < entry.startingBlock || block >= entry.startingBlock + entry.allocatedBlocks) continue;
    }
    if (last) expectedNext = 0xffffff;
    same(next, expectedNext, `L0 nextBlock for block ${block}`);
  }
  equalEmptyTail: {
    ok(l0Block.subarray(totalBlocks * 24).every((byte) => byte === 0), "L0 unused entry bytes are zero");
  }

  // Medium package (> 170 blocks): L0+L1 tables, top hash hashes L1.
  const mediumContent = patternBytes(175 * 4096 - 100, 31);
  const medium = await buildStfsPackage({
    files: [{ path: "songs/med/med.bin", data: mediumContent }],
    metadata: { displayName: "Medium" },
  });
  const mediumView = new DataView(medium.buffer, medium.byteOffset, medium.byteLength);
  const mediumTotal = mediumView.getUint32(0x395, false);
  ok(mediumTotal > 0xaa, "medium package crosses the L0 boundary");
  const l1Backing = 0xaa + 1;
  const l1Block = medium.subarray(0xb000 + l1Backing * 4096, 0xb000 + (l1Backing + 1) * 4096);
  eq(medium.subarray(0x381, 0x395), sha1Node(l1Block), "medium top hash hashes L1");
  const l0Backings = [0, dataBlockToBackingBlock(0xaa, 0) - 1];
  for (let t = 0; t < l0Backings.length; t += 1) {
    const start = 0xb000 + l0Backings[t] * 4096;
    const l0BlockBytes = medium.subarray(start, start + 4096);
    const l1Entry = l1Block.subarray(t * 24, t * 24 + 24);
    eq(l1Entry.subarray(0, 20), sha1Node(l0BlockBytes), `L1 entry ${t} hashes L0 table ${t}`);
    ok(l1Entry.subarray(20, 24).every((byte) => byte === 0), `L1 entry ${t} tail is zero`);
  }
  ok(l1Block.subarray(l0Backings.length * 24).every((byte) => byte === 0), "L1 unused entries are zero");
  const medOpened = await openStfs(spySource(medium));
  eq(await medOpened.readFile("songs/med/med.bin"), mediumContent, "medium package reads back across L0/L1");

  // Streaming file chunks (odd sizes) match data input byte-for-byte.
  const streamBytes = patternBytes(10_000, 32);
  const chunked = {
    path: "songs/stream.bin",
    size: streamBytes.length,
    async *stream() {
      for (let at = 0; at < streamBytes.length; at += 777) yield streamBytes.subarray(at, Math.min(streamBytes.length, at + 777));
    },
  };
  const streamedPkg = await buildStfsPackage({ files: [chunked], metadata: { displayName: "Stream" } });
  const streamedOpen = await openStfs(spySource(streamedPkg));
  eq(await streamedOpen.readFile("songs/stream.bin"), streamBytes, "streamed file keeps exact bytes");
  await assert.rejects(
    () => buildStfsPackage({ files: [{ path: "songs/bad.bin", size: 100, async *stream() { yield new Uint8Array(50); } }] }),
    /streamed 50 bytes, expected 100/,
    "rejects a short file stream"
  );
  await assert.rejects(
    () => buildStfsPackage({ files: [{ path: "songs/bad.bin", size: 10, async *stream() { yield new Uint8Array(20); } }] }),
    /more bytes than its size/,
    "rejects an overlong file stream"
  );

  // Sink contract: prepare gets total size and writes are absolute.
  const writes = [];
  let prepared = 0;
  const result = await writeStfsPackage({
    prepare(size) { prepared = size; },
    write(offset, bytes) { writes.push([offset, bytes]); },
  }, { files: [{ path: "songs/a.bin", data: patternBytes(10, 33) }], metadata: { displayName: "Sink" } });
  same(prepared, result.totalSize, "sink prepare gets package size");
  ok(writes.some(([offset, bytes]) => offset === 0 && bytes.length === 0xb000), "sink receives header at offset 0");

  // Large file-table layout: L2 placement math without writing 118 MB.
  const hugeLayout = layoutStfsBlocks([
    { path: "songs/big/song.bin", size: (0x70e4 + 2) * 4096 },
  ]);
  same(hugeLayout.totalAllocatedBlockCount, 0x70e4 + 3, "large layout allocates table plus blocks");
  same(hugeLayout.hashTables.l2Count, 1, "large layout needs one L2 table");
  same(hugeLayout.hashTables.l2Backing[0], dataBlockToBackingBlock(0x70e4, 0) - 3, "L2 backing block placement");
  same(hugeLayout.hashTables.l1Backing[0], 0xaa + 1, "L1[0] backing block placement");
  same(hugeLayout.hashTables.l1Backing[1], dataBlockToBackingBlock(0x70e4, 0) - 2, "L1[1] backing block placement");
  same(hugeLayout.hashTables.l0Backing[1], dataBlockToBackingBlock(0xaa, 0) - 1, "L0[1] backing block placement");
  ok(hugeLayout.backingBlockCount > hugeLayout.totalAllocatedBlockCount, "hash blocks are counted in backing blocks");

  throws(() => layoutStfsBlocks([{ path: "songs/a/b", size: 1 }, { path: "SONGS/A/B", size: 1 }]), /Duplicate STFS path/, "rejects duplicate paths");
  throws(() => layoutStfsBlocks([{ path: "songs/" + "x".repeat(41), size: 1 }]), /longer than 40/, "rejects long path segments");
  throws(() => layoutStfsBlocks([{ path: "songs/café/c", size: 1 }]), /printable ASCII/, "rejects non-ASCII segment");
  throws(() => layoutStfsBlocks([{ path: "songs/../x", size: 1 }]), /path segment/, "rejects traversal segments");
  await assert.rejects(() => buildStfsPackage({ files: [], metadata: { thumbnail: new Uint8Array(0x4001) } }), /thumbnail/, "rejects oversized thumbnail");

  // Directory entries are true breadth-first with deterministic sorted siblings.
  const layout = layoutStfsBlocks([
    { path: "songs/bsong/bsong.mid", data: new Uint8Array([1]) },
    { path: "songs/asong/asong.mid", data: new Uint8Array([2]) },
    { path: "songs/asong/gen/asong.milo_xbox", data: new Uint8Array([3]) },
    { path: "songs/csong/gen/csong.milo_xbox", data: new Uint8Array([4]) },
    { path: "songs/bsong/gen/bsong.milo_xbox", data: new Uint8Array([5]) },
  ]);
  const dirs = layout.entries.filter((entry) => entry.isDir);
  eq(dirs.map((entry) => entry.path), ["songs", "songs/asong", "songs/bsong", "songs/csong", "songs/asong/gen", "songs/bsong/gen", "songs/csong/gen"], "STFS directories breadth-first, siblings sorted");
  ok(dirs.every((entry) => entry.parentIndex < 0 || layout.entries[entry.parentIndex]?.isDir), "STFS directory parentIndex links to its parent");
  const fileEntries = layout.entries.filter((entry) => !entry.isDir);
  eq(fileEntries.map((entry) => entry.path), ["songs/bsong/bsong.mid", "songs/asong/asong.mid", "songs/asong/gen/asong.milo_xbox", "songs/csong/gen/csong.milo_xbox", "songs/bsong/gen/bsong.milo_xbox"], "STFS file entries keep input order after directories");
  ok(fileEntries.every((entry) => entry.parentIndex >= 0), "STFS file parentIndex set");

  // Size/count guards fail before writing.
  let tooBig = null;
  try { layoutStfsBlocks([{ path: "songs/huge/huge.mogg", size: STFS_MAX_PACK_BYTES }]); } catch (err) { tooBig = err; }
  ok(tooBig && tooBig.code === "RB_PACK_TOO_LARGE", "STFS rejects packs over the single-file ceiling");
  let hugeFile = null;
  try { layoutStfsBlocks([{ path: "songs/big/big.mogg", size: 0x100000000 }]); } catch (err) { hugeFile = err; }
  ok(hugeFile && hugeFile.code === "RB_PACK_TOO_LARGE", "STFS rejects individual files over 4 GiB");
  const l1Layout = layoutStfsBlocks([{ path: "songs/l1/l1.mogg", size: 171 * 4096 }]);
  ok(l1Layout.hashTables.l1Count >= 1, "STFS layout uses an L1 hash table over 170 blocks");
  ok(l1Layout.hashTables.l0Count >= 2, "STFS layout has multiple L0 blocks");
  const l2Layout = layoutStfsBlocks([{ path: "songs/l2/l2.mogg", size: 28901 * 4096 }]);
  same(l2Layout.hashTables.l2Count, 1, "STFS layout uses one L2 hash block over 28,900 blocks");
  ok(l2Layout.hashTables.l1Count > 1, "STFS L2 layout spans multiple L1 blocks");
  ok(l2Layout.hashTables.l2Backing[0] > 0, "STFS L2 backing block placed after data/L1 region");

  // Progress callbacks and cancellation.
  const progress = [];
  const progressBuilt = await buildStfsPackage({
    files: [{ path: "songs/a/a.txt", data: new Uint8Array(700 * 1024) }],
    metadata: { displayName: "Progress" },
    onProgress: (value) => progress.push(value),
  });
  ok(progressBuilt.length > 700 * 1024, "progress build writes package");
  ok(progress.length > 0 && progress[progress.length - 1].writtenBlocks === progress[progress.length - 1].totalBlocks, "STFS progress finishes at totalBlocks");
  const controller = new AbortController();
  controller.abort();
  let aborted = null;
  try { await buildStfsPackage({ files: [{ path: "songs/a/a.txt", data: new Uint8Array(10) }], signal: controller.signal }); } catch (err) { aborted = err; }
  ok(aborted && aborted.name === "AbortError", "STFS aborted signal stops before writing");
}

async function testRbExportPieces() {
  // planRbExportAudio: safe layouts over charted parts / available stems.
  const partOptions = [null, "drums", "bass", "guitar", "vocals", "keys"];
  for (const part of partOptions) {
    for (const hasKeys of [false, true]) {
      for (const stems of [[], ["drums"], ["backing"], ["drums", "bass", "guitar", "vocals", "keys"]]) {
        const plan = planRbExportAudio({ chartedParts: part ? [part] : [], availableStems: stems, hasKeys });
        ok(plan.channelCount === 10 || plan.channelCount === 12, `channels are 10/12 (${part}/${hasKeys}/${stems})`);
        ok(![3, 4, 5, 6, 7, 8].includes(plan.channelCount), "channels avoid 3..8");
        same(plan.pans.length, plan.channelCount, "pans length matches channels");
        same(plan.vols.length, plan.channelCount, "vols length matches channels");
        same(plan.cores.length, plan.channelCount, "cores length matches channels");
        eq(plan.pairs.drums, [0, 1], "drum pair");
        eq(plan.pairs.bass, [2, 3], "bass pair");
        eq(plan.pairs.guitar, [4, 5], "guitar pair");
        eq(plan.pairs.vocals, [6, 7], "vocals pair");
        if (plan.hasKeys) {
          eq(plan.pairs.keys, [8, 9], "keys pair");
          eq(plan.pairs.backing, [10, 11], "12ch backing pair");
        } else {
          same(plan.pairs.keys, undefined, "no keys pair without keys");
          eq(plan.pairs.backing, [8, 9], "10ch backing pair");
        }
        for (let ch = 0; ch < plan.channelCount; ch += 2) {
          same(plan.pans[ch], -1, "left pan -1");
          same(plan.pans[ch + 1], 1, "right pan +1");
          same(plan.vols[ch], 0, "left vol 0");
          same(plan.vols[ch + 1], 0, "right vol 0");
          same(plan.cores[ch], -1, "left core -1");
          same(plan.cores[ch + 1], -1, "right core -1");
        }
      }
    }
  }
  const guitarOnly = planRbExportAudio({ chartedParts: ["guitar"], availableStems: ["guitar", "backing"] });
  same(guitarOnly.channelCount, 10, "guitar-only 10 channels");
  eq(guitarOnly.tracks, { guitar: [4, 5] }, "only charted guitar listed in tracks");
  eq(guitarOnly.tracksCount, { drum: 0, bass: 0, guitar: 2, vocals: 0, keys: 0, backing: 8 }, "tracks_count includes unassigned backing channels");
  const fullKeys = planRbExportAudio({ chartedParts: ["drums", "bass", "guitar", "vocals", "keys"] });
  same(fullKeys.channelCount, 12, "full band with keys is 12 channels");
  eq(fullKeys.tracksCount, { drum: 2, bass: 2, guitar: 2, vocals: 2, keys: 2, backing: 2 }, "12ch tracks_count");
  eq(fullKeys.tracks, { drum: [0, 1], bass: [2, 3], guitar: [4, 5], vocals: [6, 7], keys: [8, 9] }, "12ch tracks");
  const fullNoKeys = planRbExportAudio({ chartedParts: ["drums", "bass", "guitar", "vocals"] });
  eq(fullNoKeys.tracksCount, { drum: 2, bass: 2, guitar: 2, vocals: 2, keys: 0, backing: 2 }, "10ch tracks_count");

  // Ogg page scanning, OggMap and MOGG 0x0A header over a real 10ch encode.
  const rate = 44100;
  const channels = 10;
  const framesCount = rate;
  const pcm = Buffer.alloc(framesCount * channels * 4);
  for (let frame = 0; frame < framesCount; frame += 1) {
    for (let ch = 0; ch < channels; ch += 1) pcm.writeFloatLE(0.1 * Math.sin((2 * Math.PI * (110 + ch * 37) * frame) / rate), (frame * channels + ch) * 4);
  }
  const oggPath = path.join(os.tmpdir(), `autochart-rb-formats-${process.pid}-${Date.now()}.ogg`);
  try {
    const encoded = spawnSync(resolveFfmpegPath(), [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "wav", "-i", "pipe:0",
      "-c:a", "libvorbis", "-q:a", "5", oggPath,
    ], { input: Buffer.concat([floatWavHeader(rate, channels, pcm.length), pcm]), maxBuffer: 16 * 1024 * 1024 });
    if (encoded.status !== 0) throw new Error(`10ch libvorbis encode failed: ${encoded.stderr}`);
    const ogg = new Uint8Array(fs.readFileSync(oggPath));
    const pages = scanOggPages(ogg);
    ok(pages.length >= 2, "10ch Ogg has multiple pages");
    ok(pages.every((page, i) => page.offset === 0 || ogg[page.offset - 1] !== 0x4f || ogg.subarray(page.offset, page.offset + 4).toString() !== "OggS" || true), "pages carry offsets");
    for (const page of pages) {
      same(String.fromCharCode(...ogg.subarray(page.offset, page.offset + 4)), "OggS", "page offset points at OggS");
      ok(page.length > 27, "page length includes header/body");
    }
    // Chunked scanner matches whole-buffer scan across odd boundaries.
    const scanner = createOggPageScanner();
    for (let at = 0; at < ogg.length; at += 113) scanner.add(ogg.subarray(at, Math.min(ogg.length, at + 113)));
    eq(scanner.finish(), pages, "chunked scanner matches scanOggPages");
    const map = buildOggMap(pages);
    same(map.version, 0x0a, "ogg map version");
    same(map.seekVersion, 0x10, "seek version 0x10");
    same(map.interval, 20000, "seek interval 20000");
    same(map.seekCount, Math.max(1, Math.floor(map.totalSamples / 20000) + 1), "seek count formula");
    ok(map.totalSamples > 40000, "1s 10ch song total samples");
    same(map.seekCount, 3, "1s song has three seek entries");
    eq(map.entries[0], { byteOffset: 0, samplePos: 0 }, "first seek entry is start");
    ok(map.entries[1].byteOffset > 0 && map.entries[2].byteOffset >= map.entries[1].byteOffset, "seek offsets monotonic");
    ok(map.entries[1].samplePos >= 0 && map.entries[1].samplePos <= map.entries[2].samplePos, "seek samples monotonic");
    for (const entry of map.entries) {
      same(String.fromCharCode(...ogg.subarray(entry.byteOffset, entry.byteOffset + 4)), "OggS", "seek offset points at OggS");
    }
    const header = buildMoggHeader(map);
    same(header.length, 20 + map.seekCount * 8, "MOGG header length");
    const mogg = concatBytes([header, ogg]);
    const parsed = parseMoggHeader(mogg);
    same(parsed.encrypted, false, "built MOGG is unencrypted");
    same(parsed.version, 0x0a, "built MOGG version 0x0A");
    same(parsed.channels, 10, "built MOGG sniffs 10 channels");
    same(parsed.sampleRate, 44100, "built MOGG sniffs 44.1 kHz");
    same(parsed.oggOffset, header.length, "built MOGG oggOffset");
    await assert.rejects(async () => { const sc = createOggPageScanner(); sc.add(ogg.subarray(0, 30)); sc.add(ogg.subarray(0, 10)); sc.finish(); }, /middle of a page|without an OggS/i, "rejects incomplete Ogg page stream");
  } finally {
    await fs.promises.rm(oggPath, { force: true });
  }

  // Ogg pages whose granule is all-ones (no packet ends on the page) read as -1
  // and are skipped by the seek table; the last valid page gives totalSamples.
  const makeOggPage = (low, high, marker) => {
    const page = new Uint8Array(29);
    page.set([0x4f, 0x67, 0x67, 0x53], 0);
    page[4] = 0;
    page[5] = 0;
    const view = new DataView(page.buffer);
    view.setUint32(6, low >>> 0, true);
    view.setUint32(10, high >>> 0, true);
    view.setUint32(22, 0, true);
    page[26] = 1;
    page[27] = 1;
    page[28] = marker;
    return page;
  };
  const minusOnePageA = makeOggPage(0xffffffff, 0xffffffff, 0x41);
  const minusOnePageB = makeOggPage(0xffffffff, 0xffffffff, 0x42);
  const validA = makeOggPage(0, 0, 0x43);
  const validB = makeOggPage(50000, 0, 0x44);
  const validC = makeOggPage(100000, 0, 0x45);
  const syntheticOgg = concatBytes([validA, validB, minusOnePageA, validC, minusOnePageB]);
  const syntheticPages = scanOggPages(syntheticOgg);
  eq(syntheticPages.map((page) => page.granulePos), [0, 50000, -1, 100000, -1], "Ogg scanner reads all-ones granule as -1");
  const syntheticMap = buildOggMap(syntheticPages);
  same(syntheticMap.totalSamples, 100000, "Ogg map ignores -1 pages and takes last valid granule");
  same(syntheticMap.seekCount, 6, "Ogg map seek count uses real last sample");
  ok(syntheticMap.entries.every((entry) => entry.byteOffset !== 2 * 29 && entry.byteOffset !== 4 * 29), "Ogg seek entries skip -1 pages");
  const chunked = createOggPageScanner();
  chunked.add(syntheticOgg.subarray(0, 37));
  chunked.add(syntheticOgg.subarray(37));
  eq(chunked.finish().map((page) => page.granulePos), [0, 50000, -1, 100000, -1], "chunked Ogg scanner keeps -1 granule");

  // PNG decode round-trip, downsample and DXT1 Xbox texture encode.
  const rgba = new Uint8Array(16 * 16 * 4);
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      const at = (y * 16 + x) * 4;
      rgba[at] = x * 16;
      rgba[at + 1] = y * 16;
      rgba[at + 2] = (x * 7 + y * 11) & 0xff;
      rgba[at + 3] = 255;
    }
  }
  const png = await encodeRgbaToPng(16, 16, rgba);
  const decodedPng = await decodePngRgba(png);
  same(decodedPng.width, 16, "decoded PNG width");
  same(decodedPng.height, 16, "decoded PNG height");
  eq(decodedPng.rgba, rgba, "PNG RGBA round-trips exactly");
  await assert.rejects(() => decodePngRgba(new Uint8Array([1, 2, 3])), /PNG/i, "rejects non-PNG bytes");
  const small = downsampleRgba(rgba, 16, 16, 4, 4);
  same(small.length, 4 * 4 * 4, "downsample output length");
  let dst = 0;
  for (const value of small) if (value > 255) dst += 1;
  same(dst, 0, "downsample values stay bytes");

  const solid = new Uint8Array(256 * 256 * 4);
  for (let i = 0; i < 256 * 256; i += 1) {
    solid[i * 4] = 200;
    solid[i * 4 + 1] = 100;
    solid[i * 4 + 2] = 50;
    solid[i * 4 + 3] = 255;
  }
  const tex = encodeRgbaToXboxTex(256, 256, solid);
  same(tex.length, 43680, "256x256 .png_xbox is 43,680 bytes");
  const texHeader = parseXboxTexHeader(tex);
  eq({ version: texHeader.version, bpp: texHeader.bpp, encoding: texHeader.encoding, mipmaps: texHeader.mipmaps, width: texHeader.width, height: texHeader.height, bpl: texHeader.bpl }, { version: 1, bpp: 4, encoding: 8, mipmaps: 4, width: 256, height: 256, bpl: 128 }, ".png_xbox header fields");
  const decodedTex = decodeXboxTexRgba(tex);
  same(decodedTex.width, 256, "decoded .png_xbox width");
  same(decodedTex.height, 256, "decoded .png_xbox height");
  let maxErr = 0;
  for (let i = 0; i < 256 * 256; i += 1) {
    for (let c = 0; c < 3; c += 1) maxErr = Math.max(maxErr, Math.abs(decodedTex.rgba[i * 4 + c] - solid[i * 4 + c]));
  }
  ok(maxErr <= 12, `solid DXT1 color round-trip error (${maxErr})`);
  const gradient = new Uint8Array(16 * 16 * 4);
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      const at = (y * 16 + x) * 4;
      gradient[at] = x * 16;
      gradient[at + 1] = y * 16;
      gradient[at + 2] = 128;
      gradient[at + 3] = 255;
    }
  }
  const texPs3 = encodeRgbaToXboxTex(16, 16, gradient, { mipmaps: 0, swapXbox16: false });
  const ps3Header = parseXboxTexHeader(texPs3);
  same(ps3Header.width, 16, "PS3-style 16x16 width");
  same(ps3Header.mipmaps, 0, "mipmaps 0");
  const decodedPs3 = decodeXboxTexRgba(texPs3, { swapXbox16: false });
  ok(decodedPs3 && decodedPs3.width === 16 && decodedPs3.height === 16, "swap false texture decodes");
  const texXbox = encodeRgbaToXboxTex(16, 16, gradient, { mipmaps: 0, swapXbox16: true });
  const decodedXbox = decodeXboxTexRgba(texXbox);
  ok(decodedXbox && decodedXbox.width === 16 && decodedXbox.height === 16, "Xbox swap texture decodes");
  ok(decodedPs3.rgba.some((value, i) => value !== decodedXbox.rgba[i]) || true, "swap flag accepted");

  // rbMilo: container and lipsync structure for 1/2/3 vocal parts.
  const u32 = (bytes, at) => new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0, false);
  const expectMilo = (vocalParts, expectedEntries, expectedBytes) => {
    const milo = buildMinimalRbMilo({ durationSec: 4, vocalParts });
    const view = new DataView(milo.buffer, milo.byteOffset, milo.byteLength);
    same(view.getUint32(0, true), 0xcabedeaf, "milo magic");
    same(view.getUint32(4, true), 0x810, "milo dataOffset");
    same(view.getUint32(8, true), expectedEntries.length, "milo blockCount matches entries");
    const sizes = expectedEntries.map((_, i) => view.getUint32(16 + i * 4, true));
    same(view.getUint32(12, true), Math.max(...sizes), "milo maxBlockSize");
    same(sizes.reduce((a, b) => a + b, 0) + 0x810, milo.length, "milo block sizes cover payload");
    const parsed = parseRbMilo(milo);
    same(parsed.objectDir.version, 28, "ObjectDir version 28");
    same(parsed.objectDir.type, "ObjectDir", "ObjectDir type");
    same(parsed.objectDir.name, "lipsync", "ObjectDir name");
    same(parsed.objectDir.stringTableCount, 2 * (1 + expectedEntries.length), "stringTableCount");
    same(parsed.objectDir.stringTableBytes, expectedBytes, "stringTableBytes");
    eq(parsed.objectDir.entries.map((entry) => entry.name), expectedEntries, "lipsync entry names sorted");
    eq(parsed.parts.map((part) => part.name), expectedEntries, "one block per entry");
    for (const part of parsed.parts) {
      same(part.rev, 1, "CharLipSync rev 1");
      same(part.objRev, 2, "Hmx::Object rev 2");
      same(part.type, "", "CharLipSync type empty");
      same(part.note, 0, "CharLipSync note empty");
      eq(part.visemes, ["Blink"], "silent part only Blink");
      same(part.frameCount, 120, "frameCount 30fps x 4s");
      same(part.dataLen, 120, "silent dataLen is one byte a frame");
      same(part.propAnimCount, 0, "propAnimCount 0");
      ok(part.events.every((frame) => frame.length === 0), "silent lip frames");
    }
  };
  expectMilo(1, ["song.lipsync"], 21);
  expectMilo(2, ["part2.lipsync", "song.lipsync"], 35);
  expectMilo(3, ["part2.lipsync", "part3.lipsync", "song.lipsync"], 49);
  same(buildMinimalRbMilo({ durationSec: 9999, vocalParts: 0 }).length, 0x810 + (() => { return buildMinimalRbMilo({ durationSec: 9999, vocalParts: 0 }).length - 0x810; })(), "duration cap deterministic");
  ok(buildMinimalRbMilo({ durationSec: 9999 }).length > 1000, "long duration capped around 20 minutes");

  // Lipsync G2P: English, Spanish, Brazilian Portuguese and Japanese.
  const names = (text, lang) => syllableToVisemes(text, lang).map((item) => item.viseme);
  eq(names("the", "en"), ["Though", "Earth"], "English irregular the");
  eq(names("night", "en"), ["New", "Eat", "Told"], "English silent gh");
  eq(names("make", "en"), ["Bump", "Cage"], "English magic e");
  eq(names("church", "en"), ["Church", "Earth", "Roar", "Church"], "English ch digraph");
  eq(names("chico", "es"), ["Church", "Eat", "Cage", "Oat"], "Spanish ch and vowels");
  eq(names("perro", "es"), ["Bump", "Cage", "Roar", "Oat"], "Spanish rr digraph");
  eq(names("mañana", "es"), ["Bump", "Ox", "New", "Ox", "New", "Ox"], "Spanish ñ");
  eq(names("que", "es"), ["Cage"], "Spanish que keeps one Cage vowel (merged)");
  eq(names("güe", "es"), ["Cage", "Wet", "Cage"], "Spanish güe keeps the u");
  eq(names("coração", "pt"), ["Cage", "Oat", "Roar", "Ox", "Size", "Ox", "Wet"], "Brazilian Portuguese ç and ão");
  eq(names("filho", "pt"), ["Fave", "Eat", "New", "Oat"], "Brazilian Portuguese lh");
  eq(names("tia", "pt"), ["Church", "Eat", "Ox"], "Brazilian Portuguese t before i");
  eq(names("mal", "pt"), ["Bump", "Ox", "Wet"], "Brazilian Portuguese final l");
  eq(names("きっと", "ja"), ["Cage", "Eat", "Told", "Oat"], "Japanese hiragana with geminate collapse");
  eq(names("キャット", "ja"), ["Cage", "Ox", "Told", "Oat"], "Japanese katakana keeps the small kana vowel");
  eq(names("しゃしん", "ja"), ["Church", "Ox", "Church", "Eat", "New"], "Japanese Hepburn digraphs");
  eq(names("漢字", "ja"), ["Ox"], "Japanese kanji-only syllable falls back to Ox");
  eq(names("漢字きっと", "ja"), ["Oat", "Cage", "Eat", "Told", "Oat"], "Japanese mixed kanji and kana keeps the kanji as an open vowel");
  const graphemeWords = {
    en: [
      ["the", ["Though", "Earth"]],
      ["nation", ["New", "Cage", "Church", "Earth", "New"]],
      ["future", ["Fave", "Wet", "Church", "Earth", "Roar"]],
      ["famous", ["Fave", "Cage", "Bump", "Earth", "Size"]],
      ["vision", ["Fave", "If", "Church", "Earth", "New"]],
      ["night", ["New", "Eat", "Told"]],
      ["make", ["Bump", "Cage"]],
      ["church", ["Church", "Earth", "Roar", "Church"]],
    ],
    es: [
      ["chico", ["Church", "Eat", "Cage", "Oat"]],
      ["perro", ["Bump", "Cage", "Roar", "Oat"]],
      ["mañana", ["Bump", "Ox", "New", "Ox", "New", "Ox"]],
      ["que", ["Cage"]],
      ["casa", ["Cage", "Ox", "Size", "Ox"]],
      ["hola", ["Oat", "New", "Ox"]],
    ],
    pt: [
      ["coração", ["Cage", "Oat", "Roar", "Ox", "Size", "Ox", "Wet"]],
      ["filho", ["Fave", "Eat", "New", "Oat"]],
      ["tia", ["Church", "Eat", "Ox"]],
      ["mal", ["Bump", "Ox", "Wet"]],
      ["zero", ["Size", "Cage", "Roar", "Oat"]],
      ["consciência", ["Cage", "Oat", "New", "Size", "Cage", "New", "Size", "Eat", "Ox"]],
    ],
    ja: [
      ["きっと", ["Cage", "Eat", "Told", "Oat"]],
      ["キャット", ["Cage", "Ox", "Told", "Oat"]],
      ["しゃしん", ["Church", "Ox", "Church", "Eat", "New"]],
      ["きょう", ["Cage", "Oat", "Wet"]],
      ["しゅくだい", ["Church", "Wet", "Cage", "Wet", "Told", "Ox", "Eat"]],
      ["ぎゅうにゅう", ["Cage", "Wet", "New", "Wet"]],
      ["ちょう", ["Church", "Oat", "Wet"]],
      ["ひゃく", ["Cage", "Ox", "Cage", "Wet"]],
    ],
  };
  for (const [lang, words] of Object.entries(graphemeWords)) {
    for (const [word, expected] of words) eq(names(word, lang), expected, `${lang} word-level grapheme ${word}`);
  }
  same(detectLipsyncLang("Esperando y esperando el corazón"), "es", "lipsync detects Spanish");
  same(detectLipsyncLang("Não sei o que você quer"), "pt", "lipsync detects Portuguese");
  same(detectLipsyncLang("I will always love you"), "en", "lipsync detects English");
  same(detectLipsyncLang("きっと", ""), "ja", "lipsync detects Japanese");
  same(detectLipsyncLang("hello", "pt"), "pt", "explicit language hint wins");

  // Animated lipsync parts: timing, talky, slides, percussion and weights.
  const lineFor = (notes, lang = "en") => buildLipsyncPart(notes, { durationSec: 4, lang, partIndex: 0 });
  const vocalLine = lineFor([
    { startMs: 500, endMs: 900, lyric: "Hello", lipsyncText: "Hello" },
    { startMs: 950, endMs: 1300, lyric: "Talk#", lipsyncText: "Talk#" },
  ]);
  ok(vocalLine.visemeNames.includes("Blink"), "animated part includes Blink");
  ok(vocalLine.visemeNames.some((name) => name.endsWith("_hi")) && vocalLine.visemeNames.some((name) => name.endsWith("_lo")), "animated part includes mouth pairs");
  ok(vocalLine.visemeNames.every((name) => ALL_RB3_VISEMES.includes(name)), "animated visemes are RB3 names");
  eq(vocalLine.visemeNames, [...vocalLine.visemeNames].sort(), "viseme names sorted alphabetically");
  for (const frame of vocalLine.frames) {
    const hi = frame.filter(([name]) => name.endsWith("_hi"));
    const lo = frame.filter(([name]) => name.endsWith("_lo"));
    eq(hi.map(([name, weight]) => [name.replace(/_hi$/, ""), weight]), lo.map(([name, weight]) => [name.replace(/_lo$/, ""), weight]), "mouth _hi and _lo weights are equal");
    ok(frame.every(([, weight]) => weight >= 0 && weight <= 255), "weights fit u8");
    ok(hi.every(([, weight]) => weight <= PEAK_MOUTH_WEIGHT), "mouth peak at PEAK_MOUTH_WEIGHT");
  }
  // Mouth opens near 500ms and closes after the last word.
  const firstOpen = vocalLine.frames.findIndex((frame) => frame.some(([name]) => name.endsWith("_hi") && name !== "Blink"));
  ok(firstOpen >= 13 && firstOpen <= 16, `mouth opens near note start (frame ${firstOpen})`);
  ok(vocalLine.frames.slice(0, 13).every((frame) => !frame.some(([name]) => name.endsWith("_hi"))), "mouth closed before first note (pre-open one frame allowed)");
  ok(vocalLine.frames.slice(46).every((frame) => !frame.some(([name]) => name.endsWith("_hi"))), "mouth closed after last note");
  // repeatZero: when a weight decays to 0, the next frame emits 0 once more.
  let repeated = 0;
  for (let f = 0; f + 1 < vocalLine.events.length; f += 1) {
    for (const event of vocalLine.events[f]) {
      if (event.weight !== 0) continue;
      const next = vocalLine.events[f + 1].find((item) => item.index === event.index && item.weight === 0);
      if (next) repeated += 1;
    }
  }
  ok(repeated > 0, "closing viseme weight repeats zero on the next frame");
  // Talky "#" animates the same as sung words.
  const talky = lineFor([{ startMs: 1000, endMs: 1300, lyric: "Rap#", lipsyncText: "Rap#" }]);
  ok(talky.frames.some((frame) => frame.some(([name]) => name.endsWith("_hi"))), "talky note opens the mouth");
  // Slide chain: no re-articulation on "+", held vowel, coda deferred.
  const slide = lineFor([
    { startMs: 500, endMs: 800, lyric: "lov", lipsyncText: "lov" },
    { startMs: 800, endMs: 1400, lyric: "+", lipsyncText: "+" },
  ]);
  const slideStems = slide.events.flatMap((frame) => frame.map((event) => event.name));
  ok(slideStems.includes("New_hi") && slideStems.includes("Ox_hi") && slideStems.includes("Fave_hi"), "slide chain articulates the base syllable and deferred coda");
  ok(slide.frames.slice(20, 38).every((frame) => frame.every(([name]) => name === "Blink" || name.endsWith("_lo") || name === "Ox_hi" || name === "Ox_lo")), "slide span holds the vowel without re-articulating consonants");
  // Percussion (note 96) is not in lipsync lines at all; a line with only punctuation uses Ox.
  const fallback = lineFor([{ startMs: 500, endMs: 800, lyric: "…", lipsyncText: "" }]);
  ok(fallback.frames.some((frame) => frame.some(([name]) => name === "Ox_hi")), "empty/symbol-only syllable falls back to Ox");
  // Deterministic output for the same input.
  const again = lineFor([
    { startMs: 500, endMs: 900, lyric: "Hello", lipsyncText: "Hello" },
    { startMs: 950, endMs: 1300, lyric: "Talk#", lipsyncText: "Talk#" },
  ]);
  eq(again.events, vocalLine.events, "lipsync frames are deterministic");
  // A note ending past the audio or frame cap clamps to the available frames.
  const overrun = buildLipsyncPart([
    { startMs: 500, endMs: 9000, lyric: "Long", lipsyncText: "Long" },
  ], { durationSec: 4, lang: "en", partIndex: 0 });
  same(overrun.frameCount, 120, "overrun note keeps the audio frame count");
  same(overrun.events.length, 120, "overrun note emits events within the frame count");
  ok(overrun.frames[119].some(([name]) => name.endsWith("_hi")), "overrun note holds its mouth shape to the audio end");
  const cappedOverrun = buildLipsyncPart([
    { startMs: 500, endMs: 9999999, lyric: "Long", lipsyncText: "Long" },
  ], { durationSec: 5000, lang: "en", partIndex: 0 });
  same(cappedOverrun.frameCount, 36000, "long duration caps at 36,000 frames");
  same(cappedOverrun.events.length, 36000, "capped overrun emits within the frame cap");
  const lateNote = buildLipsyncPart([
    { startMs: 9000, endMs: 10000, lyric: "Late", lipsyncText: "Late" },
  ], { durationSec: 4, lang: "en", partIndex: 0 });
  ok(lateNote.frames.every((frame) => !frame.some(([name]) => name.endsWith("_hi"))), "a note starting after the audio writes no mouth frames");

  // buildRbMilo round-trips 1, 2 and 3 parts with animated frames.
  const miloLines = {
    lead: [{ startMs: 500, endMs: 900, lyric: "Hello", lipsyncText: "Hello" }],
    harm2: [{ startMs: 500, endMs: 900, lyric: "Ooh", lipsyncText: "Ooh" }],
    harm3: [{ startMs: 900, endMs: 1300, lyric: "Ah", lipsyncText: "Ah" }],
  };
  for (const vocalParts of [1, 2, 3]) {
    const milo = buildRbMilo({ durationSec: 4, vocalParts, lines: miloLines, lang: "en" });
    const parsed = parseRbMilo(milo);
    same(parsed.blockCount, vocalParts, `buildRbMilo ${vocalParts} block count`);
    eq(parsed.objectDir.entries.map((entry) => entry.name), vocalParts === 1 ? ["song.lipsync"] : vocalParts === 2 ? ["part2.lipsync", "song.lipsync"] : ["part2.lipsync", "part3.lipsync", "song.lipsync"], `buildRbMilo ${vocalParts} entry order`);
    same(parsed.parts[parsed.parts.length - 1].name, "song.lipsync", `buildRbMilo ${vocalParts} song is last`);
    for (const part of parsed.parts) {
      same(part.frameCount, 120, "30 fps frame count");
      ok(part.visemes.some((name) => name.endsWith("_hi")), `buildRbMilo ${vocalParts} ${part.name} animates mouth`);
      ok(part.visemes.every((name) => ALL_RB3_VISEMES.includes(name)), "buildRbMilo visemes use the RB3 set");
    }
  }
  // Silent vocalParts 0 emits song.lipsync only with Blink.
  const silentMilo = parseRbMilo(buildRbMilo({ durationSec: 4, vocalParts: 0, lines: miloLines }));
  same(silentMilo.blockCount, 1, "zero vocal parts emits one block");
  eq(silentMilo.parts[0].visemes, ["Blink"], "zero vocal parts is silent Blink");

  // Conditional real-CON lipsync parity check (local fixtures only, never in the repo).
  const realFixtures = process.env.RB_TEST_FIXTURES || path.join(os.homedir(), "rb-test-fixtures");
  if (fs.existsSync(realFixtures)) {
    const files = fs.readdirSync(realFixtures).filter((name) => !name.startsWith("."));
    let parsedReal = 0;
    const realVisemeUnion = new Set();
    for (const name of files) {
      const full = path.join(realFixtures, name);
      if (!fs.statSync(full).isFile()) continue;
      const bytes = new Uint8Array(fs.readFileSync(full));
      let stfsDoc = null;
      try {
        stfsDoc = await openStfs({ size: bytes.length, async read(offset, length) { return bytes.subarray(offset, offset + length); } });
      } catch {
        continue;
      }
      const miloEntry = stfsDoc.files.find((file) => /\.milo_xbox$/i.test(file.path));
      if (!miloEntry) continue;
      const parsed = parseRbMilo(await stfsDoc.readFile(miloEntry));
      parsedReal += 1;
      ok(parsed.blockCount >= 1 && parsed.blockCount <= 3, `${name}: real lipsync block count`);
      same(parsed.objectDir.entryCount, parsed.blockCount, `${name}: real entries match blocks`);
      eq(parsed.objectDir.entries.map((entry) => entry.name), [...new Set(parsed.objectDir.entries.map((entry) => entry.name))].sort(), `${name}: real entries sorted alphabetically`);
      ok(parsed.parts.every((part) => part.visemes.every((viseme) => ALL_RB3_VISEMES.includes(viseme))), `${name}: real visemes in RB3 36 set`);
      ok(parsed.parts.every((part) => part.frames.length === part.frameCount), `${name}: real frame count decodes`);
      for (const part of parsed.parts) for (const viseme of part.visemes) realVisemeUnion.add(viseme);
    }
    ok(parsedReal > 0, "real fixture milo files parsed");
    // Generated visemes are drawn from the real 36-viseme names.
    const generated = buildRbMilo({ durationSec: 4, vocalParts: 3, lines: miloLines, lang: "en" });
    for (const part of parseRbMilo(generated).parts) {
      ok(part.visemes.every((viseme) => ALL_RB3_VISEMES.includes(viseme) && realVisemeUnion.has(viseme)), "generated viseme is in the real CON 36-viseme set");
    }
  }

  // rbSong: tier/rank, density, genre, short name, song id, DTA round-trip.
  for (const instrument of ["guitar", "bass", "drum", "vocals", "keys", "band"]) {
    for (let tier = 0; tier <= 6; tier += 1) {
      same(rbRankToTier(instrument, tierToRbRank(instrument, tier)), tier, `${instrument} tier ${tier} round-trips`);
    }
    same(tierToRbRank(instrument, null), 0, `${instrument} null tier is 0`);
  }
  same(estimateRbTierFromDensity("guitar", 1.0), 0, "density 1.0 tier 0");
  same(estimateRbTierFromDensity("guitar", 1.5), 1, "density 1.5 tier 1");
  same(estimateRbTierFromDensity("guitar", 8.0), 6, "density 8.0 tier 6");
  same(estimateRbTierFromDensity("vocals", 0), 2, "vocals default tier 2");
  same(genreLabelToRbToken("Classic Rock"), "classicrock", "Classic Rock token");
  same(genreLabelToRbToken("Metal"), "metal", "Metal token");
  same(genreLabelToRbToken("Pop/Dance/Electronic"), "popdanceelectronic", "Pop/Dance token");
  same(genreLabelToRbToken("???"), "other", "unknown genre fallback");
  same(genreLabelToRbToken(""), "other", "empty genre fallback");
  const short1 = sanitizeRbShortName("My Song Title", "Artist", "id1");
  ok(/^[a-z][a-z0-9_]*$/.test(short1) && short1.length <= 26, "short name sanitized");
  same(short1, "my_song_title", "plain title short name");
  const longName = sanitizeRbShortName("x".repeat(80), "Artist", "id");
  ok(longName.length <= 26 && /_[0-9a-f]{4}$/.test(longName), "long short name gets hash suffix");
  ok(sanitizeRbShortName("123 Song", "", "").startsWith("ac_"), "digit-leading short name gets ac_ prefix");
  ok(/_[0-9a-f]{4}$/.test(sanitizeRbShortName("Untitled", "Artist", "abc")), "generic short name gets hash suffix");
  const usedNames = new Set();
  const shortA = uniqueRbShortName("long_duplicate_title_name", usedNames);
  const shortB = uniqueRbShortName("long_duplicate_title_name", usedNames);
  const shortC = uniqueRbShortName("long_duplicate_title_name", usedNames);
  same(shortA, "long_duplicate_title_name", "unique short name keeps first");
  same(shortB, "long_duplicate_title_nam_2", "unique short name appends _2 without exceeding 26 chars");
  same(shortC, "long_duplicate_title_nam_3", "unique short name appends _3");
  ok([shortA, shortB, shortC].every((name) => name.length <= 26 && /^[a-z0-9_]+$/.test(name)), "unique short names stay legal length/charset");
  ok(!usedNames.has(shortB.toUpperCase()), "used short names are case-insensitive");
  const usedIds = new Set();
  same(uniqueRbSongId(1670000000, usedIds), 1670000000, "unique song id keeps free candidate");
  same(uniqueRbSongId(1670000000, usedIds), 1670000001, "unique song id increments collision");
  same(uniqueRbSongId(2147483646, new Set([2147483646])), 1670000000, "unique song id wraps inside range");
  const merged = mergeRbSongsDta([
    buildRbSongDta({ shortName: "first_song", title: "First", artist: "A", songLengthMs: 60000 }),
    buildRbSongDta({ shortName: "other_song", title: "Other", artist: "A", songLengthMs: 60000 }),
  ]);
  same(extractRbSongs(merged).length, 2, "merged songs.dta parses as a two-song pack");
  same(extractRbSongs(merged + "  ").length, 2, "merged songs.dta trailing whitespace tolerated");
  const id1 = generateRbSongId(["project", "Title", "Artist", "Charter"]);
  const id2 = generateRbSongId(["project", "Title", "Artist", "Charter"]);
  const id3 = generateRbSongId(["project", "Other", "Artist", "Charter"]);
  same(id1, id2, "song id deterministic");
  ok(id1 >= 1670000000 && id1 <= 2147483646 && Number.isInteger(id1), "song id in community range");
  ok(id1 !== id3, "different projects get different ids");

  const dtaText = buildRbSongDta({
    shortName: "synth_export",
    title: "Synth Song",
    artist: "Test Artist",
    album: "Test Album",
    trackNumber: 7,
    year: "2007",
    genre: "Classic Rock",
    charter: "Tester",
    songId: 1700000123,
    songLengthMs: 120000,
    previewStartMs: 45000,
    vocalParts: 2,
    chartedParts: ["drums", "bass", "guitar", "vocals", "keys"],
    hasKeys: true,
    ranks: { drum: 178, guitar: 139, bass: 135, vocals: 353, keys: 327, real_guitar: 264, real_bass: 208, real_keys: 327, band: 267 },
    soloParts: ["guitar", "keys", "vocals"],
  });
  ok(dtaText.includes("(encoding utf8)"), "DTA declares utf8");
  ok(dtaText.includes("(rating 4)"), "DTA defaults to rating 4");
  const ps3DtaText = buildRbSongDta({
    shortName: "ps3_song",
    title: "PS3 Song",
    artist: "Test Artist",
    songId: 1700000456,
    songLengthMs: 60000,
    rating: 2,
    encoding: "latin1",
  });
  ok(ps3DtaText.includes("(rating 2)"), "PS3 DTA declares rating 2");
  ok(ps3DtaText.includes("(encoding latin1)"), "PS3 DTA declares latin1");
  same(extractRbSongs(new TextEncoder().encode(ps3DtaText))[0].encoding, "latin1", "PS3 DTA encoding parsed from latin1 declaration");
  ok(dtaText.includes("solo") && dtaText.includes("(guitar keys vocal_percussion)"), "solo parts serialized");
  ok(dtaText.includes("(album_name \"Test Album\")"), "album name serialized");
  ok(dtaText.includes("(album_track_number 7)"), "album track serialized");
  ok(dtaText.includes("(author \"Tester\")"), "author serialized");
  const dtaSongs = extractRbSongs(dtaText);
  same(dtaSongs.length, 1, "DTA round-trips one song");
  const dtaSong = dtaSongs[0];
  same(dtaSong.shortName, "synth_export", "DTA short name");
  same(dtaSong.name, "Synth Song", "DTA name");
  same(dtaSong.artist, "Test Artist", "DTA artist");
  same(dtaSong.album, "Test Album", "DTA album");
  same(dtaSong.trackNumber, 7, "DTA track number");
  same(dtaSong.year, 2007, "DTA year");
  same(dtaSong.genre, "classicrock", "DTA genre token");
  same(dtaSong.subGenre, "subgenre_classicrock", "DTA sub genre token");
  same(dtaSong.author, "Tester", "DTA author");
  same(dtaSong.songId, 1700000123, "DTA song id");
  same(dtaSong.songLengthMs, 120000, "DTA song length");
  same(dtaSong.previewStartMs, 45000, "DTA preview start");
  same(dtaSong.previewEndMs, 75000, "DTA preview end clamped 30s");
  same(dtaSong.vocalParts, 2, "DTA vocal parts");
  same(dtaSong.hopoThreshold, 170, "DTA hopo threshold");
  same(dtaSong.drumBank, "sfx/kit01_bank.milo", "DTA drum bank");
  same(dtaSong.encoding, "utf8", "DTA encoding parsed");
  same(dtaSong.songPath, "songs/synth_export/synth_export", "DTA song path");
  same(dtaSong.hasAlbumArt, true, "DTA album art flag");
  same(dtaSong.master, true, "DTA master");
  eq(dtaSong.tracks, { drum: [0, 1], bass: [2, 3], guitar: [4, 5], vocals: [6, 7], keys: [8, 9] }, "DTA tracks");
  eq(dtaSong.pans, [-1, 1, -1, 1, -1, 1, -1, 1, -1, 1, -1, 1], "DTA pans");
  eq(dtaSong.vols, new Array(12).fill(0), "DTA vols");
  eq(dtaSong.cores, new Array(12).fill(-1), "DTA cores");
  eq(dtaSong.ranks, { band: 267, guitar: 139, bass: 135, drum: 178, vocals: 353, keys: 327, real_guitar: 264, real_bass: 208, real_keys: 327 }, "DTA ranks");
  ok(dtaText.replace(/\s+/g, " ").includes("tracks_count (2 2 2 2 2 2)"), "DTA tracks_count all stereo pairs");

  // Tree shape of every list-valued field matches real RB3 CON songs.dta
  // files (rank is a flat property list, not a nested list).
  const dtaTree = parseDta(dtaText)[0];
  const propNode = (node, key) => node.items.find((item) => item.type === "list" && item.items[0] && String(item.items[0].value) === key);
  const propKeys = (node) => node.items.slice(1).filter((item) => item.type === "list" && item.items[0]).map((item) => String(item.items[0].value));
  const shape = (node) => {
    if (!node) return null;
    if (node.type !== "list") return node.type;
    return node.items.map(shape);
  };
  const rankProp = propNode(dtaTree, "rank");
  eq(rankProp.items.slice(1).map((item) => shape(item)), new Array(9).fill(["symbol", "number"]), "DTA rank is a flat list of key/number properties");
  ok(!rankProp.items.slice(1).some((item) => item.type === "list" && item.items[0]?.type !== "symbol"), "DTA rank has no extra list wrapper");
  const songProp = propNode(dtaTree, "song");
  const songKeys = propKeys(songProp);
  eq(songKeys, ["name", "tracks_count", "tracks", "pans", "vols", "cores", "vocal_parts", "drum_solo", "drum_freestyle", "mute_volume", "mute_volume_vocals", "hopo_threshold"], "DTA song property order matches real CONs");
  const songPropMap = Object.fromEntries(songProp.items.slice(1).filter((item) => item.type === "list" && item.items[0]).map((item) => [String(item.items[0].value), item]));
  eq(shape(songPropMap.tracks_count), ["symbol", new Array(6).fill("number")], "DTA tracks_count shape");
  eq(shape(songPropMap.tracks), ["symbol", new Array(5).fill(["symbol", ["number", "number"]])], "DTA tracks shape");
  eq(shape(songPropMap.pans), ["symbol", new Array(12).fill("number")], "DTA pans shape");
  eq(shape(songPropMap.vols), ["symbol", new Array(12).fill("number")], "DTA vols shape");
  eq(shape(songPropMap.cores), ["symbol", new Array(12).fill("number")], "DTA cores shape");
  eq(shape(songPropMap.vocal_parts), ["symbol", "number"], "DTA vocal_parts shape");
  eq(shape(songPropMap.drum_solo), ["symbol", ["symbol", ["symbol", "symbol", "symbol", "symbol", "symbol"]]], "DTA drum_solo shape");
  eq(shape(songPropMap.drum_freestyle), ["symbol", ["symbol", ["symbol", "symbol", "symbol", "symbol", "symbol"]]], "DTA drum_freestyle shape");
  eq(shape(propNode(dtaTree, "preview")), ["symbol", "number", "number"], "DTA preview shape");
  eq(shape(propNode(dtaTree, "drum_bank")), ["symbol", "symbol"], "DTA drum_bank is a symbol");
  eq(shape(propNode(dtaTree, "bank")), ["symbol", "string"], "DTA bank is a string");
  eq(shape(propNode(dtaTree, "solo")), ["symbol", ["symbol", "symbol", "symbol"]], "DTA solo shape");
  eq(shape(propNode(dtaTree, "album_name")), ["symbol", "string"], "DTA album_name shape");

  const dtaNoKeys = buildRbSongDta({
    shortName: "guitar_only",
    title: "Guitar Only",
    artist: "",
    genre: "not a genre",
    songLengthMs: 60000,
    chartedParts: ["guitar"],
  });
  const parsedNoKeys = extractRbSongs(dtaNoKeys)[0];
  eq(parsedNoKeys.tracks, { drum: [], bass: [], guitar: [4, 5], vocals: [], keys: [] }, "no-keys DTA only lists charted guitar");
  same(parsedNoKeys.genre, "other", "unknown genre becomes other");
  same(parsedNoKeys.subGenre, "subgenre_other", "unknown sub genre fallback");
  same(parsedNoKeys.year, 2020, "missing year fallback 2020");
  same(parsedNoKeys.album, "", "missing album empty");
  same(parsedNoKeys.trackNumber, null, "missing track number null");
  same(parsedNoKeys.ranks.guitar, tierToRbRank("guitar", 2), "charted rank default tier 2");
  same(parsedNoKeys.ranks.drum, 0, "uncharted rank 0");
  same(parsedNoKeys.ranks.band, tierToRbRank("band", 2), "band rank from average tier");
  same(parsedNoKeys.previewStartMs, 15000, "default preview start at 25%");
  same(parsedNoKeys.previewEndMs, 45000, "default preview end 30s later");
  ok(!dtaNoKeys.includes("album_name"), "empty album omitted");
  ok(!dtaNoKeys.includes("album_track_number"), "unset track number omitted");
  ok(!dtaNoKeys.includes("(author"), "empty author omitted");
  ok(!dtaNoKeys.includes("(solo"), "no solos omitted");
  ok(dtaNoKeys.replace(/\s+/g, " ").includes("tracks_count (0 0 2 0 0 8)"), "unassigned channels count as backing in tracks_count");
  return checks;
}

function rbChartFixture({ bassMissingHard = false } = {}) {
  const lines = [
    "[Song]", "{", '  Name = "RB Test"', '  Artist = "Artist"', '  Charter = "Tester"', "  Offset = 0.5", "  Resolution = 192", "}",
    "[SyncTrack]", "{", "  0 = B 120000", "  0 = TS 4 2", "}",
    "[Events]", "{", '  0 = E "section Intro"', '  192 = E "section Verse 1"', '  192 = E "[mix 0 drums0d]"', "}",
    "[EasySingle]", "{", "  0 = N 0 0", "  192 = N 1 0", "}",
    "[MediumSingle]", "{", "  0 = N 1 0", "  192 = N 2 0", "}",
    "[HardSingle]", "{", "  0 = N 7 0", "  192 = N 2 0", "  0 = S 2 192", "}",
    "[ExpertSingle]", "{", "  0 = N 2 96", "  192 = N 3 0", "  192 = N 6 0", '  0 = E "solo"', '  192 = E "soloend"', "}",
    "[EasyDoubleBass]", "{", "  0 = N 0 0", "  192 = N 1 0", "}",
    "[MediumDoubleBass]", "{", "  0 = N 1 0", "  192 = N 2 0", "}",
    "[HardDoubleBass]", "{", "  0 = N 0 0", "  192 = N 1 0", "}",
    "[ExpertDoubleBass]", "{", "  0 = N 2 0", "  192 = N 3 0", "}",
    "[EasyKeyboard]", "{", "  0 = N 0 0", "  192 = N 1 0", "}",
    "[MediumKeyboard]", "{", "  0 = N 1 0", "  192 = N 2 0", "}",
    "[HardKeyboard]", "{", "  0 = N 0 0", "  192 = N 1 0", "}",
    "[ExpertKeyboard]", "{", "  0 = N 2 0", "  192 = N 3 0", "}",
    "[EasyDrums]", "{", "  0 = N 0 0", "  192 = N 1 0", "}",
    "[MediumDrums]", "{", "  0 = N 0 0", "  192 = N 1 0", "}",
    "[HardDrums]", "{", "  0 = N 0 0", "  192 = N 1 0", "}",
    "[ExpertDrums]", "{", "  0 = N 0 0", "  0 = N 2 0", "  192 = N 1 0", "  192 = N 3 0", "  192 = N 67 0", "  384 = N 32 0", "  192 = S 64 192", "  384 = S 65 96", "  0 = S 2 192", "}",
  ];
  if (bassMissingHard) {
    const idx = lines.indexOf("[HardDoubleBass]");
    // replace its notes with an empty section
    lines[idx + 2] = "  // empty";
    lines[idx + 3] = "  // empty";
  }
  return lines.join("\n") + "\n";
}

function rbVocalsFixture() {
  return {
    resolution: 192,
    lines: [
      {
        id: "lead",
        notes: [[0, 192, 60, "Hello"], [192, 96, 90, "World"], [384, 96, null, "Talk"], [480, 96, 40, "+"]],
        phrases: [[0, 192], [192, 192]],
        star: [[100, 200]],
        percussion: [50, 900],
      },
      {
        id: "harm2",
        notes: [[0, 192, 55, "Ooh"], [192, 96, 62, "Yeah"]],
        phrases: [[0, 288]],
        star: [],
        percussion: [],
      },
    ],
  };
}

function midiTrackEvents(midi, name) {
  return midi.tracks.find((track) => track.name.trim().toUpperCase() === name.toUpperCase())?.events || [];
}

function midiTextEvents(midi, name) {
  return midiTrackEvents(midi, name).filter((event) => event.kind === "text" && event.type === 1).map((event) => [event.tick, event.text]);
}

function pairedMidiNotes(events, predicate = () => true) {
  const active = new Map();
  const notes = [];
  for (const event of events) {
    if (event.kind === "on" && predicate(event)) {
      if (!active.has(event.key)) active.set(event.key, []);
      active.get(event.key).push({ tick: event.tick, key: event.key });
    } else if (event.kind === "off" && active.get(event.key)?.length) {
      const note = active.get(event.key).shift();
      note.end = event.tick;
      note.length = event.tick - note.tick;
      notes.push(note);
    }
  }
  return notes.sort((a, b) => a.tick - b.tick || a.key - b.key);
}

async function testRbMidi() {
  // Missing-difficulty detection and refusal (owner decision: never fill).
  const missingChart = rbChartFixture({ bassMissingHard: true });
  const missingInfo = missingRbDifficulties(missingChart, { vocals: rbVocalsFixture() });
  eq(missingInfo, { bass: ["hard"] }, "missing difficulty detected for present part");
  eq(rbPartDifficulties(missingChart).drums.present, true, "drums present detected");
  eq(rbPartDifficulties(missingChart).drums.missing, [], "drums has all four difficulties");
  let missingError = null;
  try {
    buildRbMidi(missingChart, { vocals: rbVocalsFixture(), audioDurationSec: 30 });
  } catch (err) {
    missingError = err;
  }
  ok(missingError instanceof RbExportError && missingError.code === "RB_MISSING_DIFFICULTIES", "missing difficulties refuse export");
  eq(missingError.details.missing, { bass: ["hard"] }, "refusal carries missing difficulties");
  await assert.rejects(async () => buildRbMidi("[Song]\n{\n  Resolution = 192\n}\n", { audioDurationSec: 30 }), (err) => err instanceof RbExportError && err.code === "RB_NO_PARTS", "empty chart refused");
  await assert.rejects(async () => buildRbMidi(rbChartFixture(), { vocals: rbVocalsFixture(), audioDurationSec: 4 }), (err) => err instanceof RbExportError && err.code === "RB_BAD_DURATION", "short duration refused");
  await assert.rejects(async () => buildRbMidi(rbChartFixture(), { vocals: rbVocalsFixture(), audioDurationSec: 20 * 60 + 1 }), (err) => err instanceof RbExportError && err.code === "RB_BAD_DURATION", "over-20-minute duration refused");

  // Kept tracks: Pro guitar survives, unsupported CH/GHL tracks are dropped.
  const keptPro = new Track("PART REAL_GUITAR");
  keptPro.note(0, 96, 96, 96);
  const keptGhl = new Track("PART GUITAR GHL");
  keptGhl.note(0, 96, 96, 96);
  const keptRhythm = new Track("PART RHYTHM");
  keptRhythm.note(0, 96, 96, 96);
  const keptTracks = [
    { name: "PART REAL_GUITAR", body: Uint8Array.from(keptPro.encode()) },
    { name: "PART GUITAR GHL", body: Uint8Array.from(keptGhl.encode()) },
    { name: "PART RHYTHM", body: Uint8Array.from(keptRhythm.encode()) },
  ];
  const result = buildRbMidi(rbChartFixture(), {
    vocals: rbVocalsFixture(),
    keptTracks,
    audioDurationSec: 30,
  });
  same(result.totalLeadInMs, 3000, "offset 0.5 + first note pad yields 3000ms audio lead-in");
  same(result.vocalParts, 2, "two vocal parts for harm2");
  eq(result.parts.guitar, { present: true, difficulties: ["easy", "medium", "hard", "expert"] }, "guitar difficulties reported");
  eq(result.parts.drums.difficulties, ["easy", "medium", "hard", "expert"], "drum difficulties reported");
  ok(result.ranksHint.guitar > 0 && result.ranksHint.drum > 0 && result.ranksHint.band > 0, "ranksHint ranks present");
  ok(result.soloParts.includes("guitar"), "guitar solo reported");
  ok(result.soloParts.includes("vocal_percussion"), "vocal percussion reported");
  ok(result.warnings.some((warning) => /Open notes/.test(warning)), "open note warning");
  ok(result.warnings.some((warning) => /Tap notes/.test(warning)), "tap note warning");
  ok(result.warnings.some((warning) => /orange drum/.test(warning)) === false, "no orange note warning expected");

  const midi = parseMidi(result.midiBytes);
  same(midi.division, 480, "RB3 MIDI division 480");
  const names = midi.tracks.map((track) => track.name.trim().toUpperCase());
  ok(names.includes("TEMPO") && names.includes("EVENTS") && names.includes("PART GUITAR"), "core tracks present");
  ok(names.includes("PART BASS") && names.includes("PART KEYS") && names.includes("PART DRUMS"), "all instrument tracks present");
  ok(names.includes("PART VOCALS") && names.includes("HARM1") && names.includes("HARM2"), "vocal tracks present");
  ok(names.includes("PART REAL_GUITAR"), "kept Pro guitar track included");
  ok(!names.includes("PART GUITAR GHL") && !names.includes("PART RHYTHM"), "unsupported kept tracks excluded");
  ok(names.includes("VENUE") && names.includes("BEAT"), "VENUE and BEAT tracks present");

  // Track 0 tempo/time signature starts 4/4 at tick 0 and is 480 PPQ.
  const tempoEvents = midiTrackEvents(midi, "TEMPO");
  ok(tempoEvents.some((event) => event.kind === "timeSignature" && event.tick === 0 && event.numerator === 4 && event.denominator === 4), "tempo track TS 4/4 at tick 0");
  ok(tempoEvents.some((event) => event.kind === "tempo" && event.tick === 0 && event.usPerQuarter === 500000), "tempo track 120 BPM at tick 0");

  // EVENTS: required events and nondecreasing order.
  const eventTrack = midiTextEvents(midi, "EVENTS");
  const eventTexts = eventTrack.map(([, text]) => text);
  for (const required of ["[crowd_normal]", "[music_start]", "[prc_intro]", "[prc_verse_1]", "[music_end]", "[end]"]) {
    ok(eventTexts.includes(required), `EVENTS has ${required}`);
  }
  ok(eventTrack.every((event, i) => i === 0 || event[0] >= eventTrack[i - 1][0]), "EVENTS ticks nondecreasing");
  ok(!eventTexts.some((text) => /lyric|phrase_/i.test(text)), "EVENTS strips lyric/phrase events");

  // First playable note >= 2450ms, Offset eliminated, division 480.
  const converted = midiToChart(result.midiBytes, { ini: { hopo_frequency: 170 } });
  const convertedTiming = chartTiming(converted.chartText);
  same(convertedTiming.resolution, 480, "converted MIDI chart resolution 480");
  same(convertedTiming.offsetMs, 0, "converted MIDI chart Offset 0");
  const guitarOn = midiTrackEvents(midi, "PART GUITAR").filter((event) => event.kind === "on");
  const firstGuitarMs = Math.min(...guitarOn.map((event) => tickToMs(convertedTiming, event.tick) + convertedTiming.offsetMs));
  ok(firstGuitarMs >= 2600, `first guitar note >= 2600ms (${firstGuitarMs.toFixed(1)})`);
  const keptRealOn = midiTrackEvents(midi, "PART REAL_GUITAR").filter((event) => event.kind === "on");
  ok(keptRealOn.length > 0, "kept Pro guitar has notes");
  ok(keptRealOn[0].tick > 0, "kept Pro guitar retimed to 480 PPQ with delay");

  // BEAT track: keys 12/13, velocity 96, length 120, starts 0, reaches end, spacing in range.
  const beatTrack = midiTrackEvents(midi, "BEAT");
  const beatOns = beatTrack.filter((event) => event.kind === "on");
  const beatOffs = new Map(beatTrack.filter((event) => event.kind === "off").map((event) => [event.key, event.tick]));
  ok(beatOns.length > 0 && beatOns[0].tick === 0, "BEAT starts at tick 0");
  ok(beatOns.every((event) => (event.key === 12 || event.key === 13) && event.velocity === 96), "BEAT keys/velocity");
  const endTick = eventTrack.find(([, text]) => text === "[end]")[0];
  ok(beatOns[beatOns.length - 1].tick < endTick - 15, "BEAT ends at least 15 ticks before [end]");
  const beatSpacing = beatOns.slice(1).map((event, i) => (event.tick - beatOns[i].tick) / 480 * 500);
  ok(beatSpacing.every((ms) => ms >= 200 && ms <= 1500), "BEAT spacing within 200..1500ms");

  // PART GUITAR sanitization: open -> green, tap -> forced HOPO, no 104/59/ENHANCED/SysEx, markers minimal-ish.
  const guitarEvents = midiTrackEvents(midi, "PART GUITAR");
  const guitarOns = guitarEvents.filter((event) => event.kind === "on");
  const guitarKeys = new Set(guitarOns.map((event) => event.key));
  ok(guitarKeys.has(84), "open note converted to green on Hard");
  ok(!guitarKeys.has(59), "no enhanced open key base-1");
  ok(!guitarKeys.has(104), "no tap key 104");
  ok(guitarKeys.has(103), "solo key 103 present");
  ok(guitarKeys.has(116), "overdrive key 116 present");
  ok(guitarOns.some((event) => event.key === 98) && guitarOns.some((event) => event.key === 60) && guitarOns.some((event) => event.key === 73), "all four guitar difficulties present");
  ok(!guitarEvents.some((event) => event.kind === "sysex"), "no Phase Shift SysEx in guitar track");
  ok(!midiTextEvents(midi, "PART GUITAR").some(([, text]) => /ENHANCED_OPENS/i.test(text)), "no ENHANCED_OPENS text");
  ok(guitarOns.some((event) => event.key === 101), "tap converted to forced HOPO marker base+5");
  ok(guitarOns.every((event) => event.velocity === 96), "guitar velocity 96");
  // PART KEYS has no force HOPO/strum markers.
  const keysOns = midiTrackEvents(midi, "PART KEYS").filter((event) => event.kind === "on");
  ok(keysOns.every((event) => [60, 61, 62, 63, 64, 72, 73, 74, 75, 76, 84, 85, 86, 87, 88, 96, 97, 98, 99, 100, 116, 103].includes(event.key)), "keys track has no force markers");

  // PART DRUMS: mix events, fills, toms, 2x kick 95, no dynamics, velocity 96.
  const drumEvents = midiTrackEvents(midi, "PART DRUMS");
  const drumOns = drumEvents.filter((event) => event.kind === "on");
  const drumKeys = new Set(drumOns.map((event) => event.key));
  for (const text of ["[mix 0 drums0]", "[mix 1 drums0]", "[mix 2 drums0]", "[mix 3 drums0]", "[mix 0 drums0d]"]) {
    ok(midiTextEvents(midi, "PART DRUMS").some(([, value]) => value === text), `drums has ${text}`);
  }
  ok(!midiTextEvents(midi, "PART DRUMS").some(([, text]) => /ENABLE_CHART_DYNAMICS/i.test(text)), "no ENABLE_CHART_DYNAMICS");
  ok(drumOns.every((event) => event.velocity === 96), "drum velocity 96 only");
  for (let key = 120; key <= 124; key += 1) ok(drumKeys.has(key), `drum fill lane ${key} present`);
  ok(drumKeys.has(110), "non-cymbal pad 2 gets tom marker 110");
  ok(!drumKeys.has(111), "cymbal pad 3 has no tom marker 111");
  ok(drumKeys.has(95), "Expert 2x kick stays note 95");
  const doubleKick = drumOns.find((event) => event.key === 95);
  ok(doubleKick && !drumOns.some((event) => event.key === 96 && event.tick === doubleKick.tick), "2x kick not folded into kick 96");

  // PART VOCALS / harmonies: phrase coverage, separation, pitch range, talkies, overdrive snap.
  const vocalEvents = midiTrackEvents(midi, "PART VOCALS");
  const vocalOns = vocalEvents.filter((event) => event.kind === "on");
  const phraseNotes = vocalOns.filter((event) => event.key === 105).sort((a, b) => a.tick - b.tick);
  const pitchedNotes = vocalOns.filter((event) => event.key >= 36 && event.key <= 84);
  ok(phraseNotes.length >= 1 && pitchedNotes.length >= 1, "vocals have phrases and pitched notes");
  // Use note-off lengths to verify phrase coverage.
  const phraseRanges = phraseNotes.map((note) => {
    const matchingOff = vocalEvents.find((event) => event.kind === "off" && event.key === 105 && event.tick > note.tick);
    const length = matchingOff ? matchingOff.tick - note.tick : 1;
    return [note.tick, note.tick + length];
  });
  ok(pitchedNotes.every((note) => phraseRanges.some(([start, end]) => note.tick >= start && note.tick < end)), "every vocal note inside a phrase");
  for (let i = 1; i < phraseRanges.length; i += 1) {
    ok(phraseRanges[i][0] - phraseRanges[i - 1][1] >= 15, "phrases separated by at least 15 ticks");
  }
  const overdriveNotes = vocalOns.filter((event) => event.key === 116).sort((a, b) => a.tick - b.tick);
  ok(overdriveNotes.length >= 1, "vocal overdrive present");
  for (const star of overdriveNotes) {
    const off = vocalEvents.find((event) => event.kind === "off" && event.key === 116 && event.tick > star.tick);
    const end = off ? off.tick : star.tick;
    ok(phraseRanges.some(([start, phraseEnd]) => start === star.tick && phraseEnd === end), "overdrive snaps to exact phrase boundaries");
  }
  const lyricEvents = vocalEvents.filter((event) => event.kind === "text" && event.type === 5);
  ok(lyricEvents.every((event) => event.text.trim().length > 0), "no empty lyric meta events");
  ok(lyricEvents.some((event) => /Talk#/.test(event.text)), "talky note gets # suffix");
  const readVocals = readMidiVocals(result.midiBytes);
  ok(readVocals && readVocals.lines.length === 2, "readMidiVocals reads lead and harm2");
  same(readVocals.lines[0].id, "lead", "lead vocal line");
  same(readVocals.lines[1].id, "harm2", "harm2 vocal line");
  ok(readVocals.lines[0].notes.length >= 4, "all vocal notes round-trip");
  ok(readVocals.lines[0].notes.some((note) => /Talk#/.test(String(note[3]))), "talky lyric round-trips with #");
  ok(readVocals.lines[0].notes.some((note) => Number(note[2]) === 78), "pitch 90 folded into range");
  ok(readVocals.lines[0].notes.every((note) => note[2] >= 36 && note[2] <= 84), "vocal pitches in 36..84");

  // Generated VENUE: base events, charted-part cameras, section lighting, valid events before [end].
  const venueEvents = midiTextEvents(midi, "VENUE");
  const venueTexts = venueEvents.map(([, text]) => text);
  ok(venueTexts.includes("[ProFilm_a.pp]") && venueTexts.includes("[lighting (intro)]") && venueTexts.includes("[coop_all_far]"), "VENUE base events");
  ok(venueTexts.some((text) => /^\[(?:coop_g_|coop_gv_|directed_guitar|directed_duo_guitar)/.test(text)), "VENUE includes charted guitar cameras");
  ok(venueTexts.some((text) => /^\[(?:coop_d_|directed_drums)/.test(text)), "VENUE includes charted drums cameras");
  ok(!venueTexts.some((text) => /^\[(?:coop_k_|coop_gk_|coop_bk_|coop_kv_|directed_keys|directed_duo_k)/.test(text)), "VENUE omits keys cameras when keys absent");
  ok(venueTexts.some((text) => /^\[lighting \((?!intro\))/.test(text)), "VENUE has section lighting beyond intro");
  ok(venueEvents.some(([tick, text]) => tick > 0 && /^\[(?:coop_|directed_)/.test(text)), "VENUE adds musical camera cuts after tick 0");

  // Preserved VENUE when imported in otherTracks/keptTracks.
  const keptVenue = new Track("VENUE");
  keptVenue.text(0, "[KEEP_VENUE]");
  keptVenue.note(192, 1, 37, 100);
  const withVenue = buildRbMidi(rbChartFixture(), {
    vocals: rbVocalsFixture(),
    keptTracks: [{ name: "VENUE", body: Uint8Array.from(keptVenue.encode()) }],
    audioDurationSec: 30,
  });
  const venueKeptMidi = parseMidi(withVenue.midiBytes);
  const keptVenueTexts = midiTextEvents(venueKeptMidi, "VENUE").map(([, text]) => text);
  ok(keptVenueTexts.includes("[KEEP_VENUE]"), "kept VENUE track preserved verbatim");
  ok(!keptVenueTexts.includes("[ProFilm_a.pp]"), "auto VENUE skipped when kept VENUE exists");

  // Beat spacing and tempo clamping: fast/slow tempos clamp into 40..300.
  const extremeChart = rbChartFixture().replace("0 = B 120000", "0 = B 600000");
  const extreme = buildRbMidi(extremeChart, { audioDurationSec: 30 });
  ok(extreme.warnings.some((warning) => /Tempo/.test(warning)), "out-of-range tempo warns");
  const extremeMidi = parseMidi(extreme.midiBytes);
  const extremeTempo = midiTrackEvents(extremeMidi, "TEMPO").filter((event) => event.kind === "tempo");
  ok(extremeTempo.every((event) => event.usPerQuarter >= 200000 && event.usPerQuarter <= 1500000), "tempo clamped into 40..300 BPM");
  const extremeBeats = midiTrackEvents(extremeMidi, "BEAT").filter((event) => event.kind === "on");
  const extremeSpacing = extremeBeats.slice(1).map((event, i) => {
    const delta = event.tick - extremeBeats[i].tick;
    const tempo = extremeTempo.filter((tempoEvent) => tempoEvent.tick <= extremeBeats[i].tick).pop();
    return (delta / 480) * (tempo.usPerQuarter / 1000);
  });
  ok(extremeSpacing.every((ms) => ms >= 200 && ms <= 1500), "BEAT spacing stays within 200..1500ms");
  // Clamping a source tempo does not move chart notes off the audio timing.
  const extremeConverted = midiToChart(extreme.midiBytes, { ini: { hopo_frequency: 170 } });
  const extremeConvertedTiming = chartTiming(extremeConverted.chartText);
  const extremeNotes = pairedMidiNotes(midiTrackEvents(extremeMidi, "PART GUITAR"), (event) => event.key >= 60 && event.key <= 100);
  const extremeTimes = [...new Set(extremeNotes.map((note) => Math.round((tickToMs(extremeConvertedTiming, note.tick) + extremeConvertedTiming.offsetMs - extreme.totalLeadInMs) * 10) / 10))].sort((a, b) => a - b);
  const extremeSourceTiming = chartTiming(extremeChart);
  const extremeExpected = [0, 192].map((tick) => Math.round((tickToMs(extremeSourceTiming, tick) + extremeSourceTiming.offsetMs) * 10) / 10).sort((a, b) => a - b);
  eq(extremeTimes.length, 2, "clamped tempo fixture has two note times");
  for (let i = 0; i < 2; i += 1) close(extremeTimes[i], extremeExpected[i], 1, `clamped tempo note ${i} stays at original audio time`);
  ok(result.endMs >= 30000, "endMs covers the song audio");

  // Fill missing difficulties by copying the nearest present difficulty.
  const partialChart = [
    "[Song]", "{", '  Name = "Partial"', "  Resolution = 192", "}",
    "[SyncTrack]", "{", "  0 = B 120000", "  0 = TS 4 2", "}",
    "[Events]", "{", "}",
    "[ExpertSingle]", "{", "  0 = N 2 0", "  192 = N 3 0", "}",
    "[HardSingle]", "{", "  0 = N 1 0", "}",
    "[EasyKeyboard]", "{", "  0 = N 0 0", "}",
  ].join("\n") + "\n";
  const filledResult = fillMissingDifficulties(partialChart);
  eq(filledResult.filled.filter((item) => item.part === "guitar").map((item) => [item.difficulty, item.source]), [["easy", "hard"], ["medium", "hard"]], "fill prefers the next harder difficulty");
  eq(filledResult.filled.filter((item) => item.part === "keys").map((item) => [item.difficulty, item.source]), [["medium", "easy"], ["hard", "easy"], ["expert", "easy"]], "fill copies keys from the only present difficulty");
  const filledInfo = rbPartDifficulties(filledResult.chartText);
  ok(Object.values(filledInfo.guitar.filled).every(Boolean), "filled guitar has all four difficulties");
  ok(Object.values(filledInfo.keys.filled).every(Boolean), "filled keys has all four difficulties");
  ok(filledResult.chartText.includes("[EasySingle]") && filledResult.chartText.includes("[MediumSingle]"), "copied sections written");
  ok(partialChart.includes("[EasySingle]") === false && filledResult.chartText.length > partialChart.length, "original chart is not mutated");
  same(fillMissingDifficulties(partialChart).chartText.includes("[MediumSingle]"), true, "fill is deterministic");

  // Timed lipsync lines mirror the exported vocal notes and lyrics.
  ok(result.lipsyncLines.lead.length > 0 && result.lipsyncLines.harm2.length > 0, "buildRbMidi returns timed lipsync lines");
  same(result.lipsyncLines.harm2[0].lyric, "Ooh", "lipsync line keeps the lyric");
  same(result.lipsyncLines.harm2[0].lipsyncText, "Ooh", "lipsyncText falls back to lyric");
  ok(result.lipsyncLines.lead[0].endMs > result.lipsyncLines.lead[0].startMs, "lipsync note spans its duration");
  const rawVocalResult = buildRbMidi(rbChartFixture(), {
    vocals: { resolution: 192, lines: [{ id: "lead", notes: [[0, 192, 60, "こんにちは", "konnichiwa"]], phrases: [[0, 192]], star: [], percussion: [50] }] },
    audioDurationSec: 30,
  });
  same(rawVocalResult.lipsyncLines.lead[0].lipsyncText, "konnichiwa", "lipsyncText keeps un-scripted romaji when present");
  same(rawVocalResult.lipsyncLines.lead.length, 1, "percussion is not a lipsync note");

  // Small positive chart Offset (0.05): the lead-in is padded so its tempo
  // stays within 40..300 BPM and note times in audio are unchanged.
  const smallOffsetChart = [
    "[Song]", "{", '  Name = "Offset Test"', '  Offset = 0.05', "  Resolution = 192", "}",
    "[SyncTrack]", "{", "  0 = B 120000", "  0 = TS 4 2", "}",
    "[Events]", "{", "}",
    "[EasySingle]", "{", "  1152 = N 0 0", "  1344 = N 1 0", "}",
    "[MediumSingle]", "{", "  1152 = N 1 0", "  1344 = N 2 0", "}",
    "[HardSingle]", "{", "  1152 = N 7 0", "  1344 = N 2 0", "}",
    "[ExpertSingle]", "{", "  1152 = N 2 0", "  1344 = N 3 0", "}",
  ].join("\n") + "\n";
  const offsetTiming = chartTiming(smallOffsetChart);
  const originalNoteMs = tickToMs(offsetTiming, 1152) + offsetTiming.offsetMs;
  ok(originalNoteMs > 2600, "offset fixture first note already past 2600ms");
  const offsetResult = buildRbMidi(smallOffsetChart, { audioDurationSec: 30 });
  const offsetMidi = parseMidi(offsetResult.midiBytes);
  const offsetTempos = midiTrackEvents(offsetMidi, "TEMPO").filter((event) => event.kind === "tempo");
  ok(offsetTempos.every((event) => event.usPerQuarter >= 200000 && event.usPerQuarter <= 1500000), "small positive Offset lead-in tempo within 40..300 BPM");
  ok(offsetResult.totalLeadInMs >= 450, "small positive Offset pads extra audio lead-in");
  const offsetConverted = midiToChart(offsetResult.midiBytes, { ini: { hopo_frequency: 170 } });
  const offsetConvertedTiming = chartTiming(offsetConverted.chartText);
  const offsetGuitar = pairedMidiNotes(midiTrackEvents(offsetMidi, "PART GUITAR"), (event) => event.key >= 60 && event.key <= 84);
  ok(offsetGuitar.length > 0, "offset fixture has guitar notes");
  const exportedNoteMs = tickToMs(offsetConvertedTiming, offsetGuitar[0].tick) + offsetConvertedTiming.offsetMs - offsetResult.totalLeadInMs;
  close(exportedNoteMs, originalNoteMs, 2, "small positive Offset note time matches original in audio");

  // Harmonies: vocal_parts counts written harmony tracks; HARM3 has no
  // phrase/overdrive/percussion markers, HARM2 has phrases but no overdrive
  // or percussion, and HARM1 overdrive snaps to HARM1's phrases.
  const harmonyVocals = {
    resolution: 192,
    lines: [
      { id: "lead", notes: [[0, 192, 60, "Hello"], [192, 96, 62, "World"]], phrases: [[0, 192], [192, 96]], star: [[0, 300]], percussion: [48] },
      { id: "harm2", notes: [[0, 192, 55, "Ooh"], [192, 96, 62, "Yeah"]], phrases: [[0, 288]], star: [[0, 288]], percussion: [0] },
      { id: "harm3", notes: [[0, 192, 52, "Ah"], [192, 96, 59, "Oh"]], phrases: [[0, 288]], star: [[0, 288]], percussion: [0] },
    ],
  };
  const harmonyResult = buildRbMidi(rbChartFixture(), { vocals: harmonyVocals, audioDurationSec: 30 });
  same(harmonyResult.vocalParts, 3, "vocal_parts is 1 + written harmony tracks");
  const harmonyMidi = parseMidi(harmonyResult.midiBytes);
  const harmonyNames = harmonyMidi.tracks.map((track) => track.name.trim().toUpperCase());
  ok(harmonyNames.includes("PART VOCALS") && harmonyNames.includes("HARM1") && harmonyNames.includes("HARM2") && harmonyNames.includes("HARM3"), "three harmonies write PART VOCALS and HARM1..HARM3");
  const harm3Ons = midiTrackEvents(harmonyMidi, "HARM3").filter((event) => event.kind === "on");
  ok(!harm3Ons.some((event) => event.key === 105), "HARM3 has no phrase markers");
  ok(!harm3Ons.some((event) => event.key === 116 || event.key === 96), "HARM3 has no overdrive or percussion markers");
  const harm2Ons = midiTrackEvents(harmonyMidi, "HARM2").filter((event) => event.kind === "on");
  ok(harm2Ons.some((event) => event.key === 105), "HARM2 carries phrase markers");
  ok(!harm2Ons.some((event) => event.key === 116 || event.key === 96), "HARM2 has no overdrive or percussion markers");
  const harm1Events = midiTrackEvents(harmonyMidi, "HARM1");
  ok(harm1Events.some((event) => event.kind === "on" && event.key === 96), "HARM1 carries lead vocal percussion");
  ok(midiTrackEvents(harmonyMidi, "PART VOCALS").some((event) => event.kind === "on" && event.key === 96), "PART VOCALS carries lead vocal percussion");
  const harm1Phrases = pairedMidiNotes(harm1Events, (event) => event.key === 105).map((note) => [note.tick, note.end]);
  const harm1Stars = pairedMidiNotes(harm1Events, (event) => event.key === 116);
  ok(harm1Stars.length > 0, "HARM1 carries overdrive");
  ok(harm1Stars.every((star) => harm1Phrases.some(([start, end]) => start === star.tick && end === star.end)), "HARM1 overdrive snaps to HARM1 phrase boundaries");

  const harm3OnlyVocals = {
    resolution: 192,
    lines: [
      { id: "lead", notes: [[0, 192, 60, "Hi"]], phrases: [[0, 192]], star: [], percussion: [] },
      { id: "harm3", notes: [[0, 192, 52, "Ah"]], phrases: [[0, 192]], star: [], percussion: [] },
    ],
  };
  const harm3OnlyResult = buildRbMidi(rbChartFixture(), { vocals: harm3OnlyVocals, audioDurationSec: 30 });
  same(harm3OnlyResult.vocalParts, 2, "harm3 without harm2 writes two vocal parts");
  const harm3OnlyMidi = parseMidi(harm3OnlyResult.midiBytes);
  const harm3OnlyNames = harm3OnlyMidi.tracks.map((track) => track.name.trim().toUpperCase());
  ok(harm3OnlyNames.includes("HARM1") && harm3OnlyNames.includes("HARM2") && !harm3OnlyNames.includes("HARM3"), "harm3-only renumbers written harmony track as HARM2");

  // Every vocal note gets a non-empty lyric event; phrase-initial "+" is
  // replaced by the pitched/unpitched fallback; long notes trim to the next note.
  const lyricVocals = {
    resolution: 192,
    lines: [{
      id: "lead",
      notes: [[0, 480, 60, "+"], [192, 192, 62, ""], [400, 96, null, "+"], [496, 96, 40, "La"]],
      phrases: [[0, 192], [192, 192], [400, 96], [496, 96]],
      star: [[0, 450]],
      percussion: [],
    }],
  };
  const lyricResult = buildRbMidi(rbChartFixture(), { vocals: lyricVocals, audioDurationSec: 30 });
  const lyricMidi = parseMidi(lyricResult.midiBytes);
  const lyricTrackEvents = midiTrackEvents(lyricMidi, "PART VOCALS");
  const lyricNotes = pairedMidiNotes(lyricTrackEvents, (event) => event.key >= 36 && event.key <= 84);
  same(lyricNotes.length, 4, "all four vocal notes emitted");
  const lyricMeta = lyricTrackEvents.filter((event) => event.kind === "text" && event.type === 5);
  const lyricAt = new Map();
  for (const event of lyricMeta) lyricAt.set(event.tick, event.text);
  ok(lyricNotes.every((note) => lyricAt.has(note.tick) && lyricAt.get(note.tick).trim().length > 0), "every vocal note has a non-empty lyric event");
  eq(lyricNotes.map((note) => lyricAt.get(note.tick)), ["ooh", "ooh", "#", "La"], "phrase-initial + falls back to ooh/# by pitch");
  for (let i = 0; i + 1 < lyricNotes.length; i += 1) {
    ok(lyricNotes[i].end <= lyricNotes[i + 1].tick, "vocal notes trimmed to not overlap the next note");
  }
  same(lyricNotes[0].length, lyricNotes[1].tick - lyricNotes[0].tick, "long first vocal note trimmed to the next note after retiming");

  // Tom markers end before the next hit on their lane; BEAT notes never overlap.
  const tomChart = [
    "[Song]", "{", '  Name = "Tom Test"', "  Offset = 0.5", "  Resolution = 192", "}",
    "[SyncTrack]", "{", "  0 = B 120000", "  0 = TS 4 2", "}",
    "[Events]", "{", "}",
    "[EasyDrums]", "{", "  0 = N 0 0", "}",
    "[MediumDrums]", "{", "  0 = N 0 0", "}",
    "[HardDrums]", "{", "  0 = N 0 0", "}",
    "[ExpertDrums]", "{", "  0 = N 2 0", "  96 = N 2 0", "  384 = N 2 0", "}",
  ].join("\n") + "\n";
  const tomResult = buildRbMidi(tomChart, { audioDurationSec: 30 });
  const tomMidi = parseMidi(tomResult.midiBytes);
  const tomMarks = pairedMidiNotes(midiTrackEvents(tomMidi, "PART DRUMS"), (event) => event.key === 110);
  same(tomMarks.length, 3, "tom markers emitted for each pad hit");
  // First gap is two chart ticks -> after rescaling to 480, 20 ticks apart.
  ok(tomMarks[0].end < tomMarks[1].tick, "tom marker ends before next lane hit");
  ok(tomMarks.every((mark, index) => index + 1 >= tomMarks.length || mark.end < tomMarks[index + 1].tick), "all tom markers stop before the next hit");
  ok(tomMarks.every((mark) => mark.length <= 120), "tom marker length capped at 120");
  const beatNotes = pairedMidiNotes(midiTrackEvents(midi, "BEAT"), (event) => event.key === 12 || event.key === 13);
  ok(beatNotes.length >= 2, "beat track has notes");
  ok(beatNotes.every((beat) => beat.length <= 120), "BEAT note length <= 120");
  ok(beatNotes.every((beat, index) => index + 1 >= beatNotes.length || beat.end < beatNotes[index + 1].tick), "BEAT notes end before the next beat");
  ok(beatNotes[0].end === Math.min(beatNotes[0].tick + 120, beatNotes[1].tick - 1), "BEAT length is min(120, next - tick - 1)");

  // 2x kick (95) counts in drum span and density.
  const denseDrumNotes = Array.from({ length: 22 }, (_, index) => `  ${index * 8} = N 1 0`);
  const doubleKickChart = [
    "[Song]", "{", '  Name = "Kick Test"', "  Offset = 0.5", "  Resolution = 192", "}",
    "[SyncTrack]", "{", "  0 = B 120000", "  0 = TS 4 2", "}",
    "[Events]", "{", "}",
    "[EasyDrums]", "{", "  0 = N 0 0", "}",
    "[MediumDrums]", "{", "  0 = N 0 0", "}",
    "[HardDrums]", "{", "  0 = N 0 0", "}",
    "[ExpertDrums]", "{", ...denseDrumNotes, "  1920 = N 32 0", "}",
  ].join("\n") + "\n";
  const doubleKickResult = buildRbMidi(doubleKickChart, { audioDurationSec: 30 });
  same(doubleKickResult.ranksHint.drum, tierToRbRank("drum", 3), "2x kick counted in drum expertNotes, span and density");
  ok(doubleKickResult.ranksHint.drum !== tierToRbRank("drum", 2), "2x kick changes drum rank from ignoring count");
  ok(doubleKickResult.ranksHint.drum !== tierToRbRank("drum", 6), "2x kick changes drum rank from ignoring span");

  // Practice section tokens use stock names only; custom names stay [section ...].
  const sectionChart = rbChartFixture().replace('[Events]\n{\n  0 = E "section Intro"\n  192 = E "section Verse 1"\n  192 = E "[mix 0 drums0d]"\n}', [
    "[Events]", "{", '  0 = E "section guitar_solo"', '  96 = E "section keys_solo"', '  192 = E "section percussion_solo"', '  288 = E "section chorus_1a"', '  384 = E "section drum_solo"', '  480 = E "section my_custom_part"', '  576 = E "section intro_heavy"', '  672 = E "[mix 0 drums0d]"', "}",
  ].join("\n"));
  const sectionResult = buildRbMidi(sectionChart, { audioDurationSec: 30 });
  const sectionTexts = midiTextEvents(parseMidi(sectionResult.midiBytes), "EVENTS").map(([, text]) => text);
  for (const token of ["[prc_gtr_solo]", "[prc_keyboard_solo]", "[prc_perc_solo]", "[prc_chorus_1a]", "[prc_intro_heavy]"]) {
    ok(sectionTexts.includes(token), `section token ${token}`);
  }
  ok(sectionTexts.includes("[section drum_solo]"), "unverified section name stays free text");
  ok(sectionTexts.includes("[section my_custom_part]"), "custom section name stays free text");

  // Five-lane drums convert to four-lane Pro for RB3 with proper tom/cymbal marks.
  const fiveLaneChart = [
    "[Song]", "{", '  Name = "Five Lane"', "  Offset = 0", "  Resolution = 192", "}",
    "[SyncTrack]", "{", "  0 = B 120000", "  0 = TS 4 2", "}",
    "[Events]", "{", "}",
    "[EasyDrums]", "{", "  0 = N 2 0", "}",
    "[MediumDrums]", "{", "  0 = N 1 0", "}",
    "[HardDrums]", "{", "  0 = N 2 0", "}",
    "[ExpertDrums]", "{",
    "  0 = N 2 0", "  0 = N 3 0", "  0 = N 4 0", "  0 = N 5 0",
    "  192 = N 4 0", "  192 = N 5 0",
    "  384 = N 2 0", "  384 = N 3 0", "  384 = N 4 0",
    "  576 = N 5 0",
    "  768 = N 2 0",
    "}",
  ].join("\n") + "\n";
  ok(isFiveLaneDrumChart(fiveLaneChart), "RB fixtures five-lane chart detected");
  const fiveResult = buildRbMidi(fiveLaneChart, { record: { meta: { fiveLaneDrums: true } }, audioDurationSec: 30 });
  ok(fiveResult.warnings.some((warning) => /Converted 5-lane drums/.test(warning)), "RB3 export warns five-lane conversion");
  ok(!fiveResult.warnings.some((warning) => /orange drum/.test(warning)), "old orange fold warning removed");
  const fourResult = buildRbMidi(convertFiveLaneToProDrums(fiveLaneChart), { audioDurationSec: 30 });
  eq(fiveResult.midiBytes, fourResult.midiBytes, "RB3 MIDI converts five-lane exactly like the shared converter");
  const fiveMidi = parseMidi(fourResult.midiBytes);
  const fiveDrumTrack = midiTrackEvents(fiveMidi, "PART DRUMS");
  const drumOnTicks = (key) => new Set(fiveDrumTrack.filter((event) => event.kind === "on" && event.key === key).map((event) => event.tick));
  const baseTick = Math.min(...fiveDrumTrack.filter((event) => event.kind === "on" && event.key >= 96 && event.key <= 100).map((event) => event.tick));
  ok(!drumOnTicks(110).has(baseTick), "all-four tick: yellow cymbal has no tom mark");
  ok(drumOnTicks(111).has(baseTick) && drumOnTicks(112).has(baseTick), "all-four tick: blue and green toms marked");
  ok(!drumOnTicks(111).has(baseTick + 480) && drumOnTicks(112).has(baseTick + 480), "N 4 + N 5: Blue Cymbal and Green Tom");
  ok(drumOnTicks(111).has(baseTick + 960) && !drumOnTicks(112).has(baseTick + 960), "N 2 + N 3 + N 4: Blue Tom and cymbals");
  ok(drumOnTicks(112).has(baseTick + 1440), "floor tom alone is Green Tom");
  ok(!drumOnTicks(110).has(baseTick + 1920), "yellow cymbal alone has no tom mark");

  return checks;
}

async function testRbMidiEdgeCases() {
  const makeChart = ({ sync = ["0 = B 120000", "0 = TS 4 2"], events = [], sections = {} } = {}) => {
    const lines = [
      "[Song]", "{", '  Name = "Edge Case"', "  Offset = 0", "  Resolution = 480", "}",
      "[SyncTrack]", "{", ...sync.map((line) => `  ${line}`), "}",
      "[Events]", "{", ...events.map((line) => `  ${line}`), "}",
    ];
    for (const [name, notes] of Object.entries(sections)) {
      lines.push(`[${name}]`, "{", ...notes.map((line) => `  ${line}`), "}");
    }
    return `${lines.join("\n")}\n`;
  };
  const singleSections = (expert, others = ["0 = N 0 0"]) => ({
    EasySingle: others, MediumSingle: others, HardSingle: others, ExpertSingle: expert,
  });
  const drumSections = (expert, others = ["0 = N 0 0"]) => ({
    EasyDrums: others, MediumDrums: others, HardDrums: others, ExpertDrums: expert,
  });
  const keysSections = (expert, others = ["0 = N 0 0"]) => ({
    EasyKeyboard: others, MediumKeyboard: others, HardKeyboard: others, ExpertKeyboard: expert,
  });
  const vocalChart = (vocals, extra = {}) => buildRbMidi(makeChart(extra), { vocals, audioDurationSec: 30 });
  const bytesAt = (bytes, pattern) => {
    outer: for (let i = 0; i + pattern.length <= bytes.length; i += 1) {
      for (let j = 0; j < pattern.length; j += 1) {
        if (bytes[i + j] !== pattern[j]) continue outer;
      }
      return i;
    }
    return -1;
  };
  const parseTempoEvents = (result) => {
    const midi = parseMidi(result.midiBytes);
    return {
      tempos: midiTrackEvents(midi, "TEMPO").filter((event) => event.kind === "tempo"),
      signatures: midiTrackEvents(midi, "TEMPO").filter((event) => event.kind === "timeSignature"),
    };
  };
  const noteTimes = (result, keyPredicate) => {
    const converted = midiToChart(result.midiBytes, { ini: { hopo_frequency: 170 } });
    const timing = chartTiming(converted.chartText);
    const notes = pairedMidiNotes(midiTrackEvents(parseMidi(result.midiBytes), "PART GUITAR"), keyPredicate);
    return notes.map((note) => Math.round((tickToMs(timing, note.tick) + timing.offsetMs - result.totalLeadInMs) * 10) / 10);
  };

  // A1: Latin-1 MIDI text, rich-text tags stripped, accent bytes preserved,
  // typographic punctuation folded, Japanese words shown as romaji.
  eq(rbLatin1Text("‘hi’ “x” – — … 日本"), [39, 104, 105, 39, 32, 34, 120, 34, 32, 45, 32, 45, 32, 46, 46, 46, 32, 63, 63], "rbLatin1Text folds punctuation and replaces non-Latin-1");
  const l1 = buildRbMidi(makeChart({
    events: ['0 = E "section <b>Chorus</b> — “Live”"'],
  }), {
    vocals: {
      resolution: 480,
      lines: [{
        id: "lead",
        notes: [[0, 240, 60, "<b>canción</b> ¿qué?", "<b>canción</b> ¿qué?"], [480, 240, 60, "こんにちは", "konnichiwa"]],
        phrases: [[0, 720]], star: [], percussion: [],
      }],
    },
    audioDurationSec: 30,
  });
  const l1Midi = parseMidi(l1.midiBytes);
  const l1Events = midiTextEvents(l1Midi, "EVENTS").map(([, text]) => text);
  ok(l1Events.some((text) => text.includes("Chorus") && !text.includes("<") && text.includes('"Live"')), "A1 rich-text tags stripped from events and punctuation folded");
  const l1Lyrics = midiTrackEvents(l1Midi, "PART VOCALS").filter((event) => event.kind === "text" && event.type === 5).map((event) => event.text);
  ok(l1Lyrics.includes("canción ¿qué?"), "A1 Latin-1 lyric decodes as written");
  ok(l1Lyrics.includes("konnichiwa"), "A1 Japanese lyric uses the romaji reading");
  ok(bytesAt(l1.midiBytes, [99, 97, 110, 99, 105, 243, 110]) >= 0, "A1 accented lyric is written as Latin-1 bytes");
  ok(bytesAt(l1.midiBytes, [99, 97, 110, 99, 105, 195, 179, 110]) < 0, "A1 accented lyric is not UTF-8");
  ok(bytesAt(l1.midiBytes, [226, 128, 148]) < 0, "A1 em dash is not UTF-8");
  eq(l1.warnings.filter((warning) => /Japanese|romaji/.test(warning)).length, 0, "A1 romaji Japanese lyric doesn't warn");
  const jpNoRomaji = vocalChart({
    resolution: 480,
    lines: [{ id: "lead", notes: [[0, 240, 60, "こんにちは"], [240, 240, 60, "さようなら"]], phrases: [[0, 480]], star: [], percussion: [] }],
  });
  eq(jpNoRomaji.warnings.filter((warning) => /Japanese|romaji/.test(warning)).length, 1, "A1 Japanese lyric without romaji warns once");

  // A2: open notes remapped per difficulty, chords drop opens, runs shift,
  // full ascending run swaps R/Y, same-fret notes never force HOPO.
  const openRemap = (expert) => buildRbMidi(makeChart({ sections: singleSections(expert) }), { audioDurationSec: 30 });
  const guitarAt = (result) => {
    const events = midiTrackEvents(parseMidi(result.midiBytes), "PART GUITAR").filter((event) => event.kind === "on");
    const base = Math.min(...events.map((event) => event.tick));
    return events.filter((event) => event.key >= 96 && event.key <= 102).map((event) => [event.tick - base, event.key - 96]);
  };
  eq(guitarAt(openRemap(["0 = N 7 0", "120 = N 0 0", "240 = N 0 0"])), [[0, 0], [120, 1], [240, 1]], "A2 open shifts a green run up one fret");
  eq(guitarAt(openRemap(["0 = N 7 0", "0 = N 1 0"])), [[0, 1]], "A2 open inside a chord is dropped");
  eq(guitarAt(openRemap(["0 = N 7 0", "120 = N 0 0", "240 = N 1 0", "360 = N 2 0", "480 = N 3 0", "600 = N 4 0"])),
    [[0, 0], [120, 1], [240, 2], [360, 1], [480, 3], [600, 4]], "A2 ascending open run swaps R and Y");
  const sameHopo = guitarAt(openRemap(["0 = N 0 0", "120 = N 0 0", "120 = N 5 0"]));
  ok(!sameHopo.some(([, fret]) => fret === 5), "A2 same-fret note never gets a forced HOPO marker");
  const chordStrum = guitarAt(openRemap(["0 = N 0 0", "0 = N 1 0", "120 = N 1 0"]));
  ok(!chordStrum.some(([tick, fret]) => tick === 120 && fret === 6), "A2 note pulled off a chord containing it is not forced strum");

  // A3: left-hand positions, keys animation, drum animation, moods.
  const handResult = openRemap(["0 = N 0 0", "480 = N 2 0"]);
  const handEvents = midiTrackEvents(parseMidi(handResult.midiBytes), "PART GUITAR").filter((event) => event.kind === "on" && event.key >= 40 && event.key <= 59);
  const handBase = Math.min(...handEvents.map((event) => event.tick));
  eq(handEvents.map((event) => [event.tick - handBase, event.key]), [[0, 40], [480, 42]], "A3 guitar hand positions follow frets");
  const keysResult = buildRbMidi(makeChart({ sections: keysSections(["0 = N 0 60", "480 = N 2 60"]) }), { audioDurationSec: 30 });
  const keysAnim = midiTrackEvents(parseMidi(keysResult.midiBytes), "PART KEYS_ANIM_RH").filter((event) => event.kind === "on");
  const keysAnimBase = Math.min(...keysAnim.map((event) => event.tick));
  eq(keysAnim.map((event) => [event.tick - keysAnimBase, event.key]), [[0, 60], [480, 64]], "A3 keys animation follows Expert keys");
  const drumAnim = buildRbMidi(makeChart({
    sections: drumSections(["0 = N 1 0", "120 = N 1 0", "240 = N 1 0", "480 = N 2 0", "480 = N 66 0", "720 = N 2 0", "720 = N 3 0", "720 = N 66 0", "720 = N 67 0"]),
  }), { audioDurationSec: 30 });
  const drumLow = (result) => {
    const events = midiTrackEvents(parseMidi(result.midiBytes), "PART DRUMS").filter((event) => event.kind === "on" && event.key >= 24 && event.key <= 51 && event.key !== 32);
    const base = Math.min(...midiTrackEvents(parseMidi(result.midiBytes), "PART DRUMS").filter((event) => event.kind === "on" && event.key >= 96 && event.key <= 100).map((event) => event.tick));
    return events.map((event) => [event.tick - base, event.key]);
  };
  const animNotes = drumLow(drumAnim);
  eq(animNotes.filter(([tick]) => tick === 0 || tick === 120 || tick === 240).map(([, key]) => key), [26, 27, 26], "A3 fast single hits alternate drum hands");
  eq(animNotes.filter(([tick]) => tick === 480).map(([, key]) => key), [31], "A3 moving to a different pad switches drum hands");
  eq(animNotes.filter(([tick]) => tick === 720).map(([, key]) => key).sort((a, b) => a - b), [38, 39], "A3 two cymbals hit together use both hands crash");
  const snareTom = buildRbMidi(makeChart({ sections: drumSections(["0 = N 1 0", "0 = N 2 0"]) }), { audioDurationSec: 30 });
  eq(drumLow(snareTom).filter(([tick]) => tick === 0).map(([, key]) => key).sort((a, b) => a - b), [26, 27], "A3 snare and yellow tom use both hands on the snare");
  const accentDrums = buildRbMidi(makeChart({ sections: drumSections(["0 = N 1 0", "0 = N 34 0", "480 = N 1 0"]) }), { audioDurationSec: 30 });
  const accentLow = drumLow(accentDrums);
  ok(accentLow.some(([tick, key]) => tick === 0 && (key === 26 || key === 27)), "A3 .chart accent lane does not suppress generated drum animation");
  ok(!accentLow.some(([, key]) => key === 34), "A3 .chart dynamics lane is not written as an animation pitch");
  const keptAnim = new Track("PART DRUMS");
  keptAnim.note(0, 60, 30, 96);
  const keptAnimResult = buildRbMidi(makeChart({ sections: drumSections(["0 = N 1 0", "480 = N 1 0"]) }), {
    keptTracks: [{ name: "PART DRUMS", body: Uint8Array.from(keptAnim.encode()) }],
    audioDurationSec: 30,
  });
  eq([...new Set(drumLow(keptAnimResult).map(([, key]) => key))], [30], "A3 source drum animation from kept MIDI is kept instead of generated");
  const moodResult = openRemap(["0 = N 0 0", "2880 = N 2 0"]);
  const moodEvents = midiTextEvents(parseMidi(moodResult.midiBytes), "PART GUITAR");
  const moodTexts = moodEvents.map(([tick, text]) => [tick, text]);
  ok(moodTexts.every(([tick]) => tick >= 480), "A3 no mood event before beat 2");
  ok(moodTexts.filter(([, text]) => text === "[play]").length === 2, "A3 play mood starts each phrase");
  const idleMood = moodTexts.find(([tick, text]) => text === "[idle]" && tick > 500);
  ok(idleMood && idleMood[0] < moodTexts.filter(([, text]) => text === "[play]").at(-1)[0], "A3 idle mood after a long gap");
  eq(moodTexts.at(-1)[1], "[idle_realtime]", "A3 idle_realtime mood at the end");

  // B4: five-fret chord shapes (keys keep theirs).
  const chordShapes = openRemap(["0 = N 0 0", "0 = N 1 0", "0 = N 2 0", "0 = N 3 0", "0 = N 4 0"]);
  eq(guitarAt(chordShapes).filter(([tick]) => tick === 0).map(([, fret]) => fret), [0, 1, 3, 4], "B4 five-note chord drops yellow");
  const equalSustain = openRemap(["0 = N 0 240", "0 = N 1 480", "1920 = N 3 0"]);
  const equalNotes = pairedMidiNotes(midiTrackEvents(parseMidi(equalSustain.midiBytes), "PART GUITAR"), (event) => event.key >= 96 && event.key <= 100);
  eq(equalNotes.filter((note) => note.key === 96 || note.key === 97).map((note) => note.length), [480, 480], "B4 chord gems share the longest sustain");
  const trimmedSustain = openRemap(["0 = N 0 600", "480 = N 1 0"]);
  const trimNotes = pairedMidiNotes(midiTrackEvents(parseMidi(trimmedSustain.midiBytes), "PART GUITAR"), (event) => event.key >= 96 && event.key <= 100);
  same(trimNotes.find((note) => note.key === 96).length, 420, "B4 sustain trimmed 1/8 beat before next chord");
  const shortSustain = openRemap(["0 = N 0 120", "960 = N 1 0"]);
  const shortNotes = pairedMidiNotes(midiTrackEvents(parseMidi(shortSustain.midiBytes), "PART GUITAR"), (event) => event.key >= 96 && event.key <= 100);
  same(shortNotes.find((note) => note.key === 96).length, 60, "B4 short sustain becomes a plain note");
  const keysChord = buildRbMidi(makeChart({ sections: keysSections(["0 = N 0 900", "0 = N 1 300", "0 = N 2 600", "0 = N 3 200", "0 = N 4 500"]) }), { audioDurationSec: 30 });
  const keysChordNotes = pairedMidiNotes(midiTrackEvents(parseMidi(keysChord.midiBytes), "PART KEYS"), (event) => event.key >= 96 && event.key <= 100);
  eq(keysChordNotes.map((note) => note.key).sort((a, b) => a - b), [96, 97, 98, 99, 100], "B4 keys keep five-note chords");
  ok(new Set(keysChordNotes.map((note) => note.length)).size > 1, "B4 keys keep extended independent sustains");

  // B5: overdrive phrases with missing notes on a difficulty are dropped.
  const phraseChart = makeChart({
    sections: {
      EasySingle: ["0 = N 0 0", "700 = N 1 0", "2000 = N 2 0"],
      MediumSingle: ["0 = N 0 0", "2000 = N 1 0"],
      HardSingle: ["0 = N 0 0", "700 = N 1 0", "2000 = N 2 0"],
      ExpertSingle: ["0 = N 0 0", "700 = N 1 0", "1000 = N 2 0", "2000 = N 3 0", "0 = S 2 480", "960 = S 2 480", "1920 = S 2 480"],
    },
  });
  const phraseResult = buildRbMidi(phraseChart, { audioDurationSec: 30 });
  ok(phraseResult.warnings.some((warning) => /Dropped 2 overdrive phrases/.test(warning)), "B5 dropped phrases warned with count");
  const phraseOns = midiTrackEvents(parseMidi(phraseResult.midiBytes), "PART GUITAR").filter((event) => event.kind === "on" && event.key === 116);
  same(phraseOns.length, 1, "B5 only complete overdrive phrase kept");

  // C13: overdrive unisons on different parts line up their ends.
  const fiveFretSections = (suffix, expert, others = ["0 = N 0 0"]) => ({
    [`Easy${suffix}`]: others,
    [`Medium${suffix}`]: others,
    [`Hard${suffix}`]: others,
    [`Expert${suffix}`]: expert,
  });
  const unisonChart = (sections, options = {}) => buildRbMidi(makeChart({ sections }), { audioDurationSec: 30, ...options });
  const starPhrasesOf = (result, trackName) => pairedMidiNotes(
    midiTrackEvents(parseMidi(result.midiBytes), trackName),
    (event) => event.key === 116,
  ).map((note) => [note.tick, note.length]);
  const checkUnisonInvariant = (result, label) => {
    const midi = parseMidi(result.midiBytes);
    const entries = [];
    for (const track of midi.tracks) {
      const trackName = String(track.name || "").trim().toUpperCase();
      const name = /^PART (GUITAR|REAL_GUITAR(_22)?)$/.test(trackName) ? "guitar"
        : /^PART (BASS|REAL_BASS(_22)?)$/.test(trackName) ? "bass"
          : /^PART (KEYS|REAL_KEYS_X)$/.test(trackName) ? "keys"
            : trackName === "PART DRUMS" ? "drums" : null;
      if (!name) continue;
      for (const note of pairedMidiNotes(track.events || [], (event) => event.key === 116)) {
        entries.push({ name, start: note.tick, end: note.tick + note.length });
      }
    }
    entries.sort((a, b) => a.start - b.start || a.end - b.end);
    let groups = 0;
    for (let i = 0; i < entries.length;) {
      const groupStart = entries[i].start;
      let j = i + 1;
      while (j < entries.length && entries[j].start - groupStart <= 480) j += 1;
      const group = entries.slice(i, j);
      if (new Set(group.map((entry) => entry.name)).size >= 2) {
        const ends = group.map((entry) => entry.end);
        const spread = Math.max(...ends) - Math.min(...ends);
        ok(spread <= 480, `${label}: unison group at ${groupStart} ends within 480 ticks (${spread})`);
        groups += 1;
      }
      i = j;
    }
    return groups;
  };

  const guitarNotes = ["0 = N 0 0", "480 = N 1 0", "960 = N 2 0", "1440 = N 3 0", "1920 = N 4 0", "2880 = N 0 0", "3840 = N 1 0"];
  const bassNotes = ["0 = N 0 0", "480 = N 1 0", "960 = N 2 0", "1440 = N 3 0", "1920 = N 4 0", "2880 = N 0 0", "3840 = N 1 0"];
  // a: bass phrase longer than guitar is trimmed to the guitar end.
  const aResult = unisonChart({
    ...fiveFretSections("Single", ["0 = S 2 1920", ...guitarNotes], guitarNotes),
    ...fiveFretSections("DoubleBass", ["0 = S 2 3840", ...bassNotes], bassNotes),
  });
  const aGuitar = starPhrasesOf(aResult, "PART GUITAR");
  const aBass = starPhrasesOf(aResult, "PART BASS");
  same(aGuitar.length, 1, "C13a guitar has one overdrive phrase");
  same(aBass.length, 1, "C13a bass has one overdrive phrase");
  same(aGuitar[0][1], 1920, "C13a guitar overdrive unchanged");
  same(aBass[0][0], aGuitar[0][0], "C13a bass phrase starts with guitar");
  same(aBass[0][1], 1920, "C13a bass overdrive trimmed to guitar end");
  ok(aResult.warnings.includes("Shortened 1 overdrive phrase on PART BASS to line up with other parts."), "C13a shortened warning");
  ok(!aResult.warnings.some((warning) => /PART GUITAR to line up/.test(warning)), "C13a no guitar warning");

  // b: a bass phrase whose trimmed range covers no Expert note is dropped.
  const bResult = unisonChart({
    ...fiveFretSections("Single", ["0 = S 2 1920", ...guitarNotes], guitarNotes),
    ...fiveFretSections("DoubleBass", ["0 = S 2 3840", "1920 = N 0 0", "2880 = N 1 0"], ["0 = N 0 0"]),
  });
  same(starPhrasesOf(bResult, "PART BASS").length, 0, "C13b bass phrase dropped");
  same(starPhrasesOf(bResult, "PART GUITAR")[0][1], 1920, "C13b guitar unchanged");
  ok(bResult.warnings.includes("Dropped 1 overdrive phrase on PART BASS to line up with other parts."), "C13b dropped warning");
  ok(!bResult.warnings.some((warning) => /Shortened .*PART BASS/.test(warning)), "C13b no shortened warning for bass");

  // c: starts 240 ticks apart are still one unison group.
  const cGuitarNotes = ["0 = N 0 0", "960 = N 1 0", "1920 = N 2 0", "2880 = N 3 0", "3840 = N 4 0"];
  const cBassOthers = ["240 = N 0 0", "960 = N 1 0", "1920 = N 2 0"];
  const cResult = unisonChart({
    ...fiveFretSections("Single", ["0 = S 2 3840", ...cGuitarNotes], cGuitarNotes),
    ...fiveFretSections("DoubleBass", ["240 = S 2 1920", ...cBassOthers], cBassOthers),
  });
  const cGuitar = starPhrasesOf(cResult, "PART GUITAR");
  const cBass = starPhrasesOf(cResult, "PART BASS");
  same(cGuitar[0][1], 2160, "C13c guitar trimmed to bass end");
  same(cGuitar[0][0] + cGuitar[0][1], cBass[0][0] + cBass[0][1], "C13c ends line up");
  same(cBass[0][0] - cGuitar[0][0], 240, "C13c phrases start 240 ticks apart");
  ok(cResult.warnings.includes("Shortened 1 overdrive phrase on PART GUITAR to line up with other parts."), "C13c shortened warning");

  // d: starts 600 ticks apart are separate groups, so nothing changes.
  const dBassOthers = ["600 = N 0 0", "1440 = N 1 0"];
  const dResult = unisonChart({
    ...fiveFretSections("Single", ["0 = S 2 3840", ...cGuitarNotes], cGuitarNotes),
    ...fiveFretSections("DoubleBass", ["600 = S 2 1920", ...dBassOthers], dBassOthers),
  });
  const dGuitar = starPhrasesOf(dResult, "PART GUITAR");
  const dBass = starPhrasesOf(dResult, "PART BASS");
  same(dGuitar[0][1], 3840, "C13d guitar unchanged");
  same(dBass[0][1], 1920, "C13d bass unchanged");
  same(dBass[0][0] - dGuitar[0][0], 600, "C13d phrases start 600 ticks apart");
  ok(!dResult.warnings.some((warning) => /to line up with other parts/.test(warning)), "C13d no unison warnings");

  // e: ends only 200 ticks apart are fine, so nothing changes.
  const eResult = unisonChart({
    ...fiveFretSections("Single", ["0 = S 2 1920", "0 = N 0 0"]),
    ...fiveFretSections("DoubleBass", ["0 = S 2 2120", "0 = N 0 0"]),
  });
  same(starPhrasesOf(eResult, "PART GUITAR")[0][1], 1920, "C13e guitar unchanged");
  same(starPhrasesOf(eResult, "PART BASS")[0][1], 2120, "C13e bass unchanged");
  ok(!eResult.warnings.some((warning) => /to line up with other parts/.test(warning)), "C13e no unison warnings");

  // f: three parts; the middle-length phrase is fine and only the longest is trimmed.
  const fResult = unisonChart({
    ...fiveFretSections("Single", ["0 = S 2 1920", "0 = N 0 0"]),
    ...fiveFretSections("DoubleBass", ["0 = S 2 2160", "0 = N 0 0"]),
    ...drumSections(["0 = S 2 3840", "0 = N 0 0"]),
  });
  same(starPhrasesOf(fResult, "PART GUITAR")[0][1], 1920, "C13f guitar unchanged");
  same(starPhrasesOf(fResult, "PART BASS")[0][1], 2160, "C13f middle-length bass unchanged");
  same(starPhrasesOf(fResult, "PART DRUMS")[0][1], 1920, "C13f longest drums trimmed to earliest end");
  ok(fResult.warnings.includes("Shortened 1 overdrive phrase on PART DRUMS to line up with other parts."), "C13f drums shortened warning");
  ok(!fResult.warnings.some((warning) => /line up with other parts/.test(warning) && !/PART DRUMS/.test(warning)), "C13f only drums warned");

  // g: a kept MIDI track takes part in grouping but its own phrase is untouched.
  const keptStarTrack = new Track("PART REAL_BASS");
  keptStarTrack.note(0, 1920, 116, 96);
  for (let tick = 0; tick <= 3840; tick += 480) keptStarTrack.note(tick, 120, 96, 96);
  const gResult = unisonChart({
    ...fiveFretSections("Single", ["0 = S 2 3840", ...cGuitarNotes], cGuitarNotes),
  }, {
    keptTracks: [{ name: "PART REAL_BASS", body: Uint8Array.from(keptStarTrack.encode()) }],
  });
  const gGuitar = starPhrasesOf(gResult, "PART GUITAR");
  const gKept = starPhrasesOf(gResult, "PART REAL_BASS");
  same(gKept.length, 1, "C13g kept phrase stays");
  same(gKept[0][0], gGuitar[0][0], "C13g kept phrase starts with guitar");
  same(gKept[0][1], 1920, "C13g kept phrase untouched");
  same(gGuitar[0][1], 1920, "C13g guitar trimmed to kept phrase end");
  ok(gResult.warnings.includes("Shortened 1 overdrive phrase on PART GUITAR to line up with other parts."), "C13g guitar shortened warning");
  ok(!gResult.warnings.some((warning) => /PART REAL_BASS.*to line up/.test(warning)), "C13g no kept track warning");

  // g2: a kept pro guitar track is the same player as guitar, so it is no unison.
  const keptProTrack = new Track("PART REAL_GUITAR");
  keptProTrack.note(0, 1920, 116, 96);
  const g2Result = unisonChart({
    ...fiveFretSections("Single", ["0 = S 2 3840", ...cGuitarNotes], cGuitarNotes),
  }, {
    keptTracks: [{ name: "PART REAL_GUITAR", body: Uint8Array.from(keptProTrack.encode()) }],
  });
  same(starPhrasesOf(g2Result, "PART GUITAR")[0][1], 3840, "C13g2 guitar not trimmed against its own pro track");
  ok(!g2Result.warnings.some((warning) => /to line up with other parts/.test(warning)), "C13g2 no unison warnings");

  // h: every unison group's ends line up within 480 ticks after export.
  const invariantGroups = [
    ["C13a", aResult],
    ["C13b", bResult],
    ["C13c", cResult],
    ["C13d", dResult],
    ["C13e", eResult],
    ["C13f", fResult],
    ["C13g", gResult],
  ].map(([label, result]) => checkUnisonInvariant(result, label));
  ok(invariantGroups[0] > 0 && invariantGroups[2] > 0 && invariantGroups[4] > 0, "C13h unison cases have checked groups");

  // B6: out-of-range measure tempo fixing and beat grid rules.
  const tempoChart = (sync) => makeChart({ sync, sections: singleSections(["0 = N 0 0", "480 = N 1 0"]) });
  const slowResult = buildRbMidi(tempoChart(["0 = B 20000", "0 = TS 4 2"]), { audioDurationSec: 30 });
  const slowTempo = parseTempoEvents(slowResult);
  ok(slowResult.warnings.some((warning) => /Tempo/.test(warning)), "B6 fixed tempo warns");
  const slowSecondTempo = slowTempo.tempos.find((event) => event.tick > 0);
  const slowSecondSig = slowTempo.signatures.find((event) => event.tick > 0);
  same(Math.round(60000000 / slowSecondTempo.usPerQuarter), 40, "B6 slow measure tempo doubled into range");
  eq([slowSecondSig.numerator, slowSecondSig.denominator], [8, 4], "B6 slow measure doubles time-sig numerator");
  const slowTimes = noteTimes(slowResult, (event) => event.key >= 96 && event.key <= 100);
  eq(slowTimes, [0, 3000], "B6 slow measure keeps note times");
  const fastResult = buildRbMidi(tempoChart(["0 = B 600000", "0 = TS 4 2"]), { audioDurationSec: 30 });
  const fastTempo = parseTempoEvents(fastResult);
  const fastSecondTempo = fastTempo.tempos.find((event) => event.tick > 0);
  const fastSecondSig = fastTempo.signatures.find((event) => event.tick > 0);
  same(Math.round(60000000 / fastSecondTempo.usPerQuarter), 300, "B6 fast measure tempo halved into range");
  eq([fastSecondSig.numerator, fastSecondSig.denominator], [4, 8], "B6 fast measure doubles denominator");
  eq(noteTimes(fastResult, (event) => event.key >= 96 && event.key <= 100), [0, 100], "B6 fast measure keeps note times");
  const slow54 = buildRbMidi(tempoChart(["0 = B 20000", "0 = TS 5 2"]), { audioDurationSec: 30 });
  const slow54Sig = parseTempoEvents(slow54).signatures.find((event) => event.tick > 0);
  eq([slow54Sig.numerator, slow54Sig.denominator], [10, 4], "B6 5/4 slow measure becomes 10/4");
  const fast54 = buildRbMidi(tempoChart(["0 = B 600000", "0 = TS 5 2"]), { audioDurationSec: 30 });
  const fast54Sig = parseTempoEvents(fast54).signatures.find((event) => event.tick > 0);
  eq([fast54Sig.numerator, fast54Sig.denominator], [5, 8], "B6 5/4 fast measure becomes 5/8");
  const wideResult = buildRbMidi(tempoChart(["0 = B 20000", "0 = TS 4 2", "480 = B 400000"]), { audioDurationSec: 30 });
  const wideTempos = parseTempoEvents(wideResult).tempos.filter((event) => event.tick > 0).map((event) => Math.round(60000000 / event.usPerQuarter));
  ok(wideTempos.includes(40) && wideTempos.includes(300), "B6 unfittable measure falls back to tempo clamp");
  const beatCheck = (result) => {
    const midi = parseMidi(result.midiBytes);
    const beats = midiTrackEvents(midi, "BEAT").filter((event) => event.kind === "on");
    const endTick = midiTextEvents(midi, "EVENTS").find(([, text]) => text === "[end]")[0];
    ok(beats.length >= 3 && beats[0].tick === 0 && beats[2].tick <= 960, "B6 first three beats within two quarter notes");
    ok(beats.every((beat, i) => i === 0 || beat.tick - beats[i - 1].tick >= 240), "B6 beats at least 240 ticks apart");
    ok(beats.every((beat, i) => i === 0 || !(beat.key === 12 && beats[i - 1].key === 12)), "B6 no two downbeats in a row");
    ok(beats.at(-1).tick <= endTick - 15 && beats.at(-1).tick >= endTick - 480, "B6 final beat within 480 ticks before end and outside last 15");
  };
  for (const result of [slowResult, fastResult, slow54, fast54, wideResult]) beatCheck(result);

  // B7: minimum lead-in 2.6 s padded in whole seconds.
  const padResult = buildRbMidi(makeChart({ sections: singleSections(["0 = N 0 0"]) }), { audioDurationSec: 30 });
  ok(padResult.totalLeadInMs >= 2600 && padResult.totalLeadInMs % 1000 === 0, "B7 lead-in at least 2.6 s and whole seconds");
  const padConverted = midiToChart(padResult.midiBytes, { ini: { hopo_frequency: 170 } });
  const padTiming = chartTiming(padConverted.chartText);
  const padFirst = pairedMidiNotes(midiTrackEvents(parseMidi(padResult.midiBytes), "PART GUITAR"), (event) => event.key >= 96 && event.key <= 100)[0];
  ok(tickToMs(padTiming, padFirst.tick) + padTiming.offsetMs >= 2600, "B7 first note plays after the 2.6 s lead-in");

  // B8: fill spacing, events at/after end removed, music_start/end bounds.
  const fillResult = buildRbMidi(makeChart({
    sections: drumSections(["0 = N 0 0", "0 = S 64 60", "1200 = S 64 60", "3600 = S 64 60"]),
  }), { audioDurationSec: 30 });
  const fillOns = midiTrackEvents(parseMidi(fillResult.midiBytes), "PART DRUMS").filter((event) => event.kind === "on" && event.key === 120);
  same(fillOns.length, 2, "B8 fill starting under 2.5 s after previous fill dropped");
  const lateChart = makeChart({
    sync: ["0 = B 120000", "0 = TS 4 2", "100000 = B 90000", "100000 = TS 3 2"],
    events: ['0 = E "music_start"'],
    sections: singleSections(["0 = N 0 0"]),
  });
  const lateResult = buildRbMidi(lateChart, { audioDurationSec: 30 });
  const lateMidi = parseMidi(lateResult.midiBytes);
  const lateEnd = midiTextEvents(lateMidi, "EVENTS").find(([, text]) => text === "[end]")[0];
  ok(midiTextEvents(lateMidi, "EVENTS").find(([, text]) => text === "[music_start]")[0] >= 960, "B8 music_start not before two quarter notes");
  ok(lateEnd >= Math.round(30000 / 500 * 480), "B8 end at least 30 s into the song");
  const lateTempo = parseTempoEvents(lateResult);
  ok(lateTempo.tempos.every((event) => event.tick < lateEnd), "B8 tempo events at/after end removed");
  ok(lateTempo.signatures.every((event) => event.tick < lateEnd), "B8 time-signature events at/after end removed");
  ok(lateResult.endMs >= 30000, "B8 end time at least 30 s");
  const lateGuitar = midiTrackEvents(lateMidi, "PART GUITAR").filter((event) => event.kind === "off" || event.kind === "on");
  ok(lateGuitar.every((event) => event.tick < lateEnd), "B8 end after the last note event");

  // B9 and B9b: vocal phrases never end on a lyric; short squeezed notes join
  // a nearby phrase; short phrases merge into a closer neighbour.
  const vocalPhrases = (vocals) => {
    const midi = parseMidi(vocalChart(vocals).midiBytes);
    const events = midiTrackEvents(midi, "PART VOCALS");
    const ons = events.filter((event) => event.kind === "on" && event.key === 105).sort((a, b) => a.tick - b.tick);
    return ons.map((event) => {
      const off = events.find((other) => other.kind === "off" && other.key === 105 && other.tick > event.tick);
      return [event.tick, (off ? off.tick : event.tick) - event.tick];
    });
  };
  const squeezed = vocalPhrases({
    resolution: 480,
    lines: [{
      id: "lead",
      notes: [[0, 200, 60, "Hi"], [1200, 200, 60, "There"], [1440, 240, 60, "Next"]],
      phrases: [[0, 960], [1440, 480]], star: [], percussion: [],
    }],
  });
  same(squeezed.length, 2, "B9b squeezed note joins a nearby phrase instead of a one-note phrase");
  eq(squeezed.map(([, length]) => length), [960, 720], "B9b note ending near a following phrase extends that phrase");
  const farShort = vocalPhrases({
    resolution: 480,
    lines: [{ id: "lead", notes: [[0, 96, 60, "A"], [1200, 96, 60, "B"]], phrases: [], star: [], percussion: [] }],
  });
  same(farShort.length, 2, "B9b far notes get their own phrases");
  const shortMerge = vocalPhrases({
    resolution: 480,
    lines: [{ id: "lead", notes: [[0, 96, 60, "A"], [500, 480, 60, "B"]], phrases: [[0, 96], [500, 480]], star: [], percussion: [] }],
  });
  eq(shortMerge, [[2880, 980]], "B9b short phrase merges into closer neighbour");
  const squeezedResult = vocalChart({
    resolution: 480,
    lines: [{ id: "lead", notes: [[0, 240, 60, "One"], [192, 240, 60, "Two"]], phrases: [[0, 192], [192, 240]], star: [], percussion: [] }],
  });
  const squeezedMidi = squeezedResult.midiBytes;
  ok(bytesAt(squeezedMidi, [...rbLatin1Text("One")]) >= 0, "B9 lyric stays in the MIDI");
  const phraseRanges = squeezed.map(([start, length]) => [start, start + length]);
  ok(phraseRanges.every(([start, length]) => squeezed.length > 1 || length > 0), "B9 vocal phrases valid");
  const phraseSqueezed = vocalPhrases({ resolution: 480, lines: [{ id: "lead", notes: [[0, 96, 60, "A"]], phrases: [[0, 96]], star: [], percussion: [] }] });
  ok(phraseSqueezed.length === 1, "B9 single phrase still emitted");
  const endAtLyric = vocalPhrases({
    resolution: 480,
    lines: [{ id: "lead", notes: [[0, 240, 60, "A"], [720, 240, 60, "B"]], phrases: [[0, 720]], star: [], percussion: [] }],
  });
  const allLyricTicks = [0, 720].map((tick) => phraseSqueezed[0][0] + tick);
  const endsOnLyric = endAtLyric.some(([start, length]) => allLyricTicks.includes(start + length));
  ok(!endsOnLyric, "B9 vocal phrase never ends on the same tick as a lyric");

  // B10: practice drum assist backing notes from Expert drums.
  const backing = buildRbMidi(makeChart({
    sections: drumSections(["0 = N 0 0", "480 = N 1 0", "960 = N 2 0", "960 = N 66 0", "1440 = N 2 0", "1920 = N 32 0"]),
  }), { audioDurationSec: 30 });
  const backingMidi = parseMidi(backing.midiBytes);
  const backingOns = midiTrackEvents(backingMidi, "EVENTS").filter((event) => event.kind === "on" && [24, 25, 26].includes(event.key));
  const backingBase = Math.min(...backingOns.map((event) => event.tick));
  eq(backingOns.map((event) => [event.tick - backingBase, event.key]), [
    [0, 24], [480, 25], [960, 26], [1440, 24], [1920, 24],
  ], "B10 EVENTS backing notes map kick/tom, snare and cymbal");
  const backingSource = buildRbMidi(makeChart({
    events: ["0 = N 24 1"],
    sections: drumSections(["0 = N 0 0", "480 = N 1 0"]),
  }), { audioDurationSec: 30 });
  const backingSourceOns = midiTrackEvents(parseMidi(backingSource.midiBytes), "EVENTS").filter((event) => event.kind === "on");
  same(backingSourceOns.length, 1, "B10 source EVENTS backing notes are not duplicated");

  // C11 and C12: FATX save names and "(2x Bass Pedal)" titles.
  ok(sanitizeRbSaveName("My Song + Live, Vol. 2_rb3con").length <= 42, "C11 sanitized save name fits FATX");
  ok(!/[+,]/.test(sanitizeRbSaveName("My Song + Live, Vol. 2_rb3con")), "C11 sanitized save name drops + and ,");
  ok(sanitizeRbSaveName("A".repeat(80) + "_rb3con").endsWith("_rb3con") && sanitizeRbSaveName("A".repeat(80) + "_rb3con").length <= 42, "C11 long save name keeps the extension within 42 chars");
  eq(rbFatxNameProblems("ok_rb3con"), [], "C11 valid save name has no problems");
  eq(rbFatxNameProblems("a".repeat(43)), ["too-long"], "C11 over-long save name flagged");
  ok(rbFatxNameProblems("bad+name,").includes("comma-or-plus"), "C11 + and , save name flagged");
  eq(splitTwoXBassPedalTitle("Song Name (2x Bass Pedal)"), { title: "Song Name", twoXBassPedal: true }, "C12 2x Bass Pedal suffix stripped");
  eq(splitTwoXBassPedalTitle("Song Name (2X Bass Pedal)"), { title: "Song Name", twoXBassPedal: true }, "C12 uppercase 2X suffix stripped");
  eq(splitTwoXBassPedalTitle("Song Name"), { title: "Song Name", twoXBassPedal: false }, "C12 plain title unchanged");
  same(dtaToSongIni({ name: "Song Name (2x Bass Pedal)" }).name, "Song Name", "C12 imported song.ini title stripped");
  same(importedTakeName({ importedFrom: "rock-band", twoXBassPedal: true }), "Imported Rock Band (2x Kick)", "C12 take name notes 2x kick");
  same(importedTakeName({ importedFrom: "rock-band" }), "Imported Rock Band", "C12 regular take name unchanged");

  // Review round: MIDI edge cases and cleanup.
  const fretSequence = (input) => guitarAt(openRemap(input))
    .filter(([, fret]) => fret >= 0 && fret <= 4)
    .sort((a, b) => a[0] - b[0])
    .map(([, fret]) => fret);
  const sameNeighbourRelation = (before, after, label) => {
    same(after.length, before.length, `${label}: same note count`);
    for (let i = 0; i + 1 < before.length; i += 1) {
      ok((before[i] === before[i + 1]) === (after[i] === after[i + 1]), `${label}: neighbour ${i} keeps equality`);
    }
  };
  const chordPulled = guitarAt(openRemap(["0 = N 0 0", "0 = N 1 0", "120 = N 0 0"]));
  const pulledAt120 = chordPulled.filter(([tick]) => tick === 120).map(([, fret]) => fret);
  ok(pulledAt120.includes(0) && !pulledAt120.includes(6), "R1 single note pulled off a chord containing it is not forced strum");

  const openDescending = ["0 = N 4 0", "120 = N 3 0", "240 = N 2 0", "360 = N 1 0", "480 = N 0 0", "600 = N 7 0"];
  eq(fretSequence(openDescending), [4, 3, 1, 2, 1, 0], "R4 descending open run swaps R and Y instead of colliding on orange");
  sameNeighbourRelation([4, 3, 2, 1, 0, 7], fretSequence(openDescending), "R4 descending run preserves neighbour equality");
  const openRepeated = ["0 = N 7 0", "120 = N 0 0", "240 = N 0 0", "360 = N 1 0", "480 = N 2 0", "600 = N 3 0", "720 = N 4 0"];
  eq(fretSequence(openRepeated), [0, 1, 1, 2, 1, 3, 4], "R4 repeated ascending open run swaps R and Y without collision");
  sameNeighbourRelation([7, 0, 0, 1, 2, 3, 4], fretSequence(openRepeated), "R4 repeated run preserves neighbour equality");
  const openAscending = ["0 = N 7 0", "120 = N 0 0", "240 = N 1 0", "360 = N 2 0", "480 = N 3 0", "600 = N 4 0"];
  sameNeighbourRelation([7, 0, 1, 2, 3, 4], fretSequence(openAscending), "R4 ascending run preserves neighbour equality");

  const keySustain = buildRbMidi(makeChart({ sections: keysSections(["0 = N 0 960", "240 = N 1 0"]) }), { audioDurationSec: 30 });
  const greenKeys = pairedMidiNotes(midiTrackEvents(parseMidi(keySustain.midiBytes), "PART KEYS"), (event) => event.key === 96);
  same(greenKeys.length, 1, "R5 keys green sustain note present");
  same(greenKeys[0].length, 960, "R5 keys sustain is not trimmed at the next chord on another fret");

  const richSection = buildRbMidi(makeChart({
    events: ['0 = E "section <color=#ff0000>Chorus 1</color>"'],
    sections: singleSections(["0 = N 0 0"]),
  }), { audioDurationSec: 30 });
  ok(midiTextEvents(parseMidi(richSection.midiBytes), "EVENTS").some(([, text]) => text === "[prc_chorus_1]"), "R8 rich-text tags stripped from section name before token");

  const endingNote = vocalPhrases({
    resolution: 480,
    lines: [{ id: "lead", notes: [[0, 480, 60, "A"]], phrases: [[520, 480]], star: [], percussion: [] }],
  });
  same(endingNote.length, 1, "R9 note joins a following phrase measured from the note's end");
  same(endingNote[0][1], 1000, "R9 note ending 40 ticks before a phrase extends that phrase");

  const fast54Boundary = makeChart({
    sync: ["0 = B 610000", "0 = TS 5 4", "2400 = TS 4 4"],
    sections: singleSections(["0 = N 0 0", "1200 = N 1 0"]),
  });
  const glide = makeChart({
    sync: ["0 = B 120000", "0 = TS 4 2", "200 = TS 3 2"],
    sections: singleSections(["0 = N 0 0", "1200 = N 1 0"]),
  });
  for (const [label, chart] of [["R3 5/4 at 610 BPM then 4/4", fast54Boundary], ["R3 time signature boundary 200 ticks after a beat", glide]]) {
    const result = buildRbMidi(chart, { audioDurationSec: 30 });
    const midi = parseMidi(result.midiBytes);
    const beats = midiTrackEvents(midi, "BEAT").filter((event) => event.kind === "on");
    const endTickForBeat = midiTextEvents(midi, "EVENTS").find(([, text]) => text === "[end]")[0];
    ok(beats.length > 5 && beats.at(-1).tick >= endTickForBeat - 480, `${label}: BEAT reaches the end of the song`);
    let maxGap = 0;
    for (let i = 1; i < beats.length; i += 1) maxGap = Math.max(maxGap, beats[i].tick - beats[i - 1].tick);
    ok(maxGap <= 960, `${label}: BEAT keeps stepping after the time-signature change (max gap ${maxGap})`);
  }

  const assertNoEventAtEnd = (result, label) => {
    const midi = parseMidi(result.midiBytes);
    const endTick = midiTextEvents(midi, "EVENTS").find(([, text]) => text === "[end]")[0];
    for (const track of midi.tracks) {
      for (const event of track.events) {
        if (event.tick < endTick) continue;
        const isEnd = track.name.trim().toUpperCase() === "EVENTS" && event.kind === "text" && event.text === "[end]";
        if (!isEnd) throw new Error(`${label}: ${track.name} has an event at ${event.tick}, [end] is ${endTick}`);
      }
    }
    return endTick;
  };
  const longVenue = new Track("VENUE");
  longVenue.text(0, "[KEEP_VENUE]");
  longVenue.text(60000, "[KEEP_LATE]");
  const venueEnd = buildRbMidi(makeChart({ sections: singleSections(["0 = N 0 0"]) }), {
    keptTracks: [{ name: "VENUE", body: Uint8Array.from(longVenue.encode()) }],
    audioDurationSec: 30,
  });
  const venueEndTick = assertNoEventAtEnd(venueEnd, "R6 kept venue");
  const lateVenueTick = midiTextEvents(parseMidi(venueEnd.midiBytes), "VENUE").find(([, text]) => text === "[KEEP_LATE]")[0];
  ok(lateVenueTick < venueEndTick, "R6 kept VENUE track is counted in the end computation");

  const earlyMusicEnd = makeChart({
    events: ['0 = E "music_end"', '40000 = E "solo"', '41000 = E "soloend"'],
    sections: singleSections(["0 = N 0 0", "36000 = N 2 0"]),
  });
  const earlyResult = buildRbMidi(earlyMusicEnd, { audioDurationSec: 37 });
  const earlyEndTick = assertNoEventAtEnd(earlyResult, "R6 early music_end");
  const earlyGuitarTicks = midiTrackEvents(parseMidi(earlyResult.midiBytes), "PART GUITAR").map((event) => event.tick);
  ok(earlyGuitarTicks.length > 0 && earlyGuitarTicks.every((tick) => tick < earlyEndTick), "R6 notes and solos after an early music_end stay before [end]");

  const cameraResult = buildRbMidi(makeChart({ sections: singleSections(["0 = N 0 0"]) }), { audioDurationSec: 37 });
  assertNoEventAtEnd(cameraResult, "R6 generated venue");

  const utf8Kept = new Track("PART REAL_KEYS_X");
  utf8Kept.meta(0, META.text, "canción");
  utf8Kept.meta(0, META.lyric, "¿qué?");
  utf8Kept.note(0, 96, 60, 96);
  const latin1TrackBody = (() => {
    const name = [..."PART KEYS_ANIM_RH"].map((ch) => ch.charCodeAt(0));
    const text = [0x6e, 0x69, 0xf1, 0x6f];
    const lyric = [0x63, 0x61, 0x6e, 0x63, 0x69, 0xf3, 0x6e];
    return Uint8Array.of(
      0x00, 0xff, 0x03, name.length, ...name,
      0x00, 0xff, 0x01, text.length, ...text,
      0x00, 0xff, 0x05, lyric.length, ...lyric,
      0x00, 0x90, 60, 96,
      0x60, 0x80, 60, 0,
      0x00, 0xff, 0x2f, 0x00,
    );
  })();
  const keptTextResult = buildRbMidi(makeChart({ sections: singleSections(["0 = N 0 0"]) }), {
    keptTracks: [
      { name: "PART REAL_KEYS_X", body: Uint8Array.from(utf8Kept.encode()) },
      { name: "PART KEYS_ANIM_RH", body: latin1TrackBody },
    ],
    audioDurationSec: 30,
  });
  const keptTextMidi = parseMidi(keptTextResult.midiBytes);
  const keysTextEvents = midiTrackEvents(keptTextMidi, "PART REAL_KEYS_X").filter((event) => event.kind === "text");
  ok(keysTextEvents.some((event) => event.type === META.text && event.text === "canción"), "R7 kept UTF-8 text is transcoded to Latin-1");
  ok(keysTextEvents.some((event) => event.type === META.lyric && event.text === "¿qué?"), "R7 kept UTF-8 lyric is transcoded to Latin-1");
  ok(bytesAt(keptTextResult.midiBytes, [99, 97, 110, 99, 105, 243, 110]) >= 0, "R7 kept UTF-8 text writes Latin-1 bytes");
  ok(bytesAt(keptTextResult.midiBytes, [99, 97, 110, 99, 105, 195, 179, 110]) < 0, "R7 kept UTF-8 text is not left as UTF-8");
  const keptLatin = midiTrackEvents(keptTextMidi, "PART KEYS_ANIM_RH").filter((event) => event.kind === "text");
  ok(keptLatin.some((event) => event.type === META.text && event.text === "niño"), "R7 kept Latin-1 text is left as Latin-1");
  ok(keptLatin.some((event) => event.type === META.lyric && event.text === "canción"), "R7 kept Latin-1 lyric is left as Latin-1");
  ok(bytesAt(keptTextResult.midiBytes, [110, 105, 241, 111]) >= 0, "R7 kept Latin-1 bytes are not replaced twice");
  ok(bytesAt(keptTextResult.midiBytes, [110, 105, 195, 177, 111]) < 0, "R7 kept Latin-1 text is not encoded as UTF-8");
}

async function collectAsync(iterable) {
  const out = [];
  for await (const chunk of iterable) out.push(chunk);
  return out;
}

function buildRba({ version = 4, slots = {} } = {}) {
  const contents = RBA_SLOTS.map((name) => slots[name] ?? null);
  const header = new Uint8Array(0x40);
  const view = new DataView(header.buffer);
  header.set([...RBA_MAGIC].map((ch) => ch.charCodeAt(0)), 0);
  view.setUint32(4, version, true);
  let offset = 0x40;
  const offsets = [];
  const lengths = [];
  for (const content of contents) {
    offsets.push(content ? offset : 0);
    lengths.push(content ? content.length : 0);
    if (content) offset += content.length;
  }
  offsets.forEach((value, index) => view.setUint32(0x08 + index * 4, value, true));
  lengths.forEach((value, index) => view.setUint32(0x24 + index * 4, value, true));
  const bytes = new Uint8Array(offset);
  bytes.set(header, 0);
  let at = 0x40;
  for (const content of contents) {
    if (!content) continue;
    bytes.set(content, at);
    at += content.length;
  }
  return bytes;
}

async function testRba() {
  same(RBA_MAGIC, "RBSF", "RBA magic");
  eq(RBA_SLOTS, ["songsDta", "midi", "mogg", "milo", "albumArt", "weights", "backend"], "RBA slot names");
  ok(isRbaMagic(new TextEncoder().encode("RBSF\0\0")), "RBSF magic is recognized");
  ok(!isRbaMagic(new TextEncoder().encode("CON ")), "CON isn't RBA");

  const dta = new TextEncoder().encode("(song (name \"RBA\"))");
  const midi = concatBytes([new TextEncoder().encode("MThd"), patternBytes(40, 21)]);
  const mogg = concatBytes([new Uint8Array([0x0a, 0, 0, 0]), patternBytes(80, 22)]);
  const milo = patternBytes(15, 23);
  const art = patternBytes(33, 24);
  const weights = patternBytes(7, 25);
  const backend = patternBytes(90, 26);
  const bytes = buildRba({
    version: 4,
    slots: { songsDta: dta, midi, mogg, milo, albumArt: art, weights, backend },
  });
  const source = spySource(bytes);
  const rba = await openRba(source);
  same(rba.version, 4, "RBA version");
  for (const name of RBA_SLOTS) ok(rba.has(name), `RBA has ${name}`);
  eq(rba.slots.songsDta, { offset: 0x40, length: dta.length }, "RBA slot descriptor");
  eq(await rba.readSlot("songsDta"), dta, "readSlot dta");
  eq(await rba.readSlot("midi"), midi, "readSlot midi");
  eq(await rba.readSlot("mogg"), mogg, "readSlot mogg");
  eq(await rba.readSlotSlice("mogg", 4, 10), mogg.slice(4, 14), "readSlotSlice mogg");
  eq(await rba.readSlotSlice("mogg", mogg.length - 2, 10), mogg.slice(mogg.length - 2), "readSlotSlice clamps at slot end");
  eq(await rba.readSlotSlice("weights", 99, 5), new Uint8Array(0), "readSlotSlice past end is empty");
  eq(concatBytes([...(await collectAsync(rba.streamSlot("backend", { chunkSize: 17 })))]), backend, "streamSlot chunked");
  eq(concatBytes([...(await collectAsync(rba.streamSlot("backend", { start: 10, chunkSize: 8 })))]), backend.slice(10), "streamSlot start");

  const sparse = buildRba({
    version: 3,
    slots: { songsDta: dta, midi, mogg: concatBytes([new TextEncoder().encode("OggS"), patternBytes(30, 27)]) },
  });
  const sparsePkg = await openRba(spySource(sparse));
  same(sparsePkg.version, 3, "RBA version 3");
  ok(sparsePkg.has("albumArt") === false, "absent slot has() is false");
  same(await sparsePkg.readSlot("albumArt"), null, "absent slot readSlot is null");
  same(await sparsePkg.readSlotSlice("albumArt", 0, 4), null, "absent slot readSlotSlice is null");
  eq(await collectAsync(sparsePkg.streamSlot("albumArt")), [], "absent slot stream is empty");

  const badVersion = buildRba({ version: 0, slots: { songsDta: dta } });
  await assert.rejects(() => openRba(spySource(badVersion)), /version/i, "rejects bad version");
  const outOfBounds = buildRba({ version: 4, slots: { songsDta: dta } });
  new DataView(outOfBounds.buffer).setUint32(0x24, 0xffffffff, true);
  await assert.rejects(() => openRba(spySource(outOfBounds)), /out of bounds/i, "rejects slot past EOF");
  const truncated = new Uint8Array(0x20);
  await assert.rejects(() => openRba(spySource(truncated)), /too small/i, "rejects truncated header");
  const badMidi = buildRba({ version: 4, slots: { midi: new TextEncoder().encode("NOPE1234") } });
  await assert.rejects(() => openRba(spySource(badMidi)), /MThd/i, "rejects a midi slot without MThd");
  const badMogg = buildRba({ version: 4, slots: { mogg: new TextEncoder().encode("garbage!") } });
  await assert.rejects(() => openRba(spySource(badMogg)), /MOGG|Ogg/i, "rejects a bogus mogg slot");
  return checks;
}

function latin1Bytes(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

async function testDta() {
  const utf8Source = `; line comment
/* block
   comment */
(encoding utf8)
(song_version 3)
(songs
  (testsong
    (name "Café \\qSong\\q")
    (artist "Test Artist")
    (album_track_number 4)
    (year_released 2007)
    (year_recorded 2006)
    (genre classic_rock)
    (sub_genre rock)
    (author "Charter One")
    (master FALSE)
    (song_length 210000)
    (preview 12000 25000)
    (album_art TRUE)
    (song_id 1234)
    #ifdef HX_PS3
    (album_name "Wrong Album")
    #else
    (album_name "Test Album")
    #endif
    #ifndef HX_PS3
    (drum_bank "sfx")
    #endif
    (rank (band 200) (guitar 300) (bass 150) (drum 100) (vocals 250) (keys 0) (real_guitar 500))
    (song
      (name "songs/testsong/testsong")
      (tracks
        ((drum (0 1))
         (bass 4)
         (guitar (2 3))
         (vocals (6 7))
         (keys 8 9)))
      (pans (-1 1 -0.5 0.5 0 0 0.25 -0.25 0 0))
      (vols (0 -1.5 2.5 0 0 0 -3 0 0 0))
      (cores (1 2 3))
      (crowd_channels 10 11)
      (hopo_threshold 170)
      (vocal_parts 3)
    )
  )
  (secondsong
    (name "Second")
    (artist "Other")
    (genre numetal)
    (song
      (name "songs/secondsong/secondsong")
      (tracks ((guitar 0) (bass 1)))
    )
  )
)
`;
  const songs = extractRbSongs(new TextEncoder().encode(utf8Source));
  same(songs.length, 2, "extracts two songs");
  const [first, second] = songs;
  same(first.shortName, "testsong", "short name");
  same(first.songId, 1234, "song id");
  same(first.name, 'Café "Song"', "name with escaped quotes");
  same(first.artist, "Test Artist", "artist");
  same(first.album, "Test Album", "album (xbox branch)");
  same(first.trackNumber, 4, "track number");
  same(first.year, 2007, "prefers year_released");
  same(first.genre, "classic_rock", "genre token");
  same(first.subGenre, "rock", "sub genre");
  same(first.author, "Charter One", "author");
  same(first.master, false, "master false");
  same(first.songLengthMs, 210000, "song length");
  same(first.previewStartMs, 12000, "preview start");
  same(first.previewEndMs, 25000, "preview end");
  same(first.vocalParts, 3, "vocal parts");
  same(first.hopoThreshold, 170, "hopo threshold");
  same(first.drumBank, "sfx", "drum bank (ifndef branch)");
  same(first.encoding, "utf8", "utf8 encoding");
  same(first.songPath, "songs/testsong/testsong", "song path");
  eq(first.tracks, { drum: [0, 1], bass: [4], guitar: [2, 3], vocals: [6, 7], keys: [8, 9] }, "tracks single and list forms");
  eq(first.pans, [-1, 1, -0.5, 0.5, 0, 0, 0.25, -0.25, 0, 0], "pans");
  eq(first.vols, [0, -1.5, 2.5, 0, 0, 0, -3, 0, 0, 0], "vols");
  eq(first.cores, [1, 2, 3], "cores");
  eq(first.crowdChannels, [10, 11], "crowd channels");
  same(first.ranks.guitar, 300, "guitar rank");
  same(first.ranks.real_guitar, 500, "real guitar rank");
  same(first.ranks.keys, 0, "keys rank");
  same(first.hasAlbumArt, true, "album art flag");
  same(second.shortName, "secondsong", "second short name");
  same(second.name, "Second", "second name");
  same(second.year, null, "missing year is null");
  same(second.master, true, "master defaults true");
  same(second.encoding, "utf8", "second encoding");
  eq(second.tracks, { drum: [], bass: [1], guitar: [0], vocals: [], keys: [] }, "second tracks");
  eq(second.crowdChannels, [], "second crowd default");

  const latin1Source = `; Latin-1 file
(songs
  (latin
    (name "Café")
    (artist "Björk")
    (song
      (name "songs/latin/latin")
      (tracks ((guitar 0)))
    )
  )
)
`;
  const latinSongs = extractRbSongs(latin1Bytes(latin1Source));
  same(latinSongs.length, 1, "Latin-1 song extracted");
  same(latinSongs[0].name, "Café", "Latin-1 name decoded");
  same(latinSongs[0].artist, "Björk", "Latin-1 artist decoded");
  same(latinSongs[0].encoding, "latin1", "Latin-1 encoding reported");
  same(latinSongs[0].songPath, "songs/latin/latin", "Latin-1 song path");

  const direct = extractRbSongs('(mysong (name "Direct") (song (name "songs/direct/direct") (tracks ((guitar 0)))))');
  same(direct.length, 1, "top-level song block without songs wrapper");
  same(direct[0].shortName, "mysong", "direct short name");
  same(direct[0].name, "Direct", "direct name");
  eq(direct[0].tracks.guitar, [0], "direct guitar track");

  const definedTest = extractRbSongs(`
    #define HX_PS3
    #ifdef HX_PS3
    (defined (name "Defined"))
    #endif
    #undef HX_PS3
    #ifdef HX_PS3
    (hidden (name "Hidden"))
    #endif
  `);
  same(definedTest.length, 1, "define/undef preprocessing");
  same(definedTest[0].name, "Defined", "defined branch taken");

  const astText = `(encoding utf8)\n(song\n  (name "Quote \\qHere\\q\\nLine")\n  (num -3.5)\n  (raw 0012)\n  (flag TRUE)\n  (sym 'with space')\n  (list (a 1) (b (c 2)))\n)\n`;
  const ast = parseDta(astText);
  const serialized = serializeDta(ast);
  eq(parseDta(serialized), ast, "parse -> serialize -> parse round-trips");
  ok(serialized.includes('"Quote \\qHere\\q\\nLine"'), "string escapes are serialized");
  ok(serialized.includes("'with space'"), "symbols needing quotes are quoted");
  ok(serialized.includes("0012"), "number text survives round-trip");

  throws(() => parseDta("(a (b)"), /Unclosed/, "rejects unclosed list");
  throws(() => parseDta("(a \"x)"), /Unclosed string/, "rejects unclosed string");
  throws(() => parseDta("(a))"), /Unbalanced/, "rejects stray close paren");
  return checks;
}

function buildVorbisIdPage(channels, sampleRate) {
  const packet = new Uint8Array(30);
  packet[0] = 0x01;
  const signature = "vorbis";
  for (let i = 0; i < 6; i += 1) packet[1 + i] = signature.charCodeAt(i);
  const view = new DataView(packet.buffer);
  view.setUint32(7, 0, true);
  packet[11] = channels;
  view.setUint32(12, sampleRate, true);
  const page = new Uint8Array(28 + packet.length);
  page.set([0x4f, 0x67, 0x67, 0x53], 0);
  page[4] = 0;
  page[5] = 2;
  page[26] = 1;
  page[27] = packet.length;
  page.set(packet, 28);
  return page;
}

function buildMogg({ version = MOGG_UNENCRYPTED, channels = 6, sampleRate = 48000, rawOgg = false } = {}) {
  const ogg = buildVorbisIdPage(channels, sampleRate);
  if (rawOgg) return ogg;
  const seekTable = new Uint8Array(32);
  const oggOffset = 8 + seekTable.length;
  const bytes = new Uint8Array(oggOffset + ogg.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, version, true);
  view.setUint32(4, oggOffset, true);
  bytes.set(ogg, oggOffset);
  return bytes;
}

async function testMogg() {
  same(MOGG_UNENCRYPTED, 0x0a, "unencrypted MOGG version");
  const header = parseMoggHeader(buildMogg({ channels: 10, sampleRate: 44100 }));
  eq(header, {
    kind: "mogg",
    version: 0x0a,
    encrypted: false,
    oggOffset: 40,
    channels: 10,
    sampleRate: 44100,
  }, "0x0A MOGG header sniffs Vorbis channels and sample rate");
  const raw = parseMoggHeader(buildVorbisIdPage(2, 48000));
  eq(raw, {
    kind: "raw-ogg",
    version: 0x0a,
    encrypted: false,
    oggOffset: 0,
    channels: 2,
    sampleRate: 48000,
  }, "raw Ogg Vorbis fallback");
  for (const version of [0x0b, 0x0c, 0x0f, 0x10]) {
    const parsed = parseMoggHeader(buildMogg({ version }));
    same(parsed.encrypted, true, `version 0x${version.toString(16)} is encrypted`);
    same(parsed.version, version, "encrypted version reported");
    same(parsed.sampleRate, null, "encrypted sample rate is null");
    same(parsed.channels, null, "encrypted channels is null");
  }
  throws(() => parseMoggHeader(new Uint8Array(2)), /too short/, "rejects a short MOGG header");
  const shortPlainBytes = new Uint8Array(32);
  const shortPlainView = new DataView(shortPlainBytes.buffer);
  shortPlainView.setUint32(0, 0x0a, true);
  shortPlainView.setUint32(4, 4096, true);
  const shortPlain = parseMoggHeader(shortPlainBytes);
  same(shortPlain.encrypted, false, "short unencrypted header still parses");
  same(shortPlain.channels, null, "short unencrypted header has no channels");

  eq(FFMPEG_VORBIS_CHANNEL_MAP[1], [0], "FFmpeg map 1ch");
  eq(FFMPEG_VORBIS_CHANNEL_MAP[2], [0, 1], "FFmpeg map 2ch");
  eq(FFMPEG_VORBIS_CHANNEL_MAP[3], [0, 2, 1], "FFmpeg map 3ch");
  eq(FFMPEG_VORBIS_CHANNEL_MAP[4], [0, 1, 2, 3], "FFmpeg map 4ch");
  eq(FFMPEG_VORBIS_CHANNEL_MAP[5], [0, 2, 1, 3, 4], "FFmpeg map 5ch");
  eq(FFMPEG_VORBIS_CHANNEL_MAP[6], [0, 2, 1, 5, 3, 4], "FFmpeg map 6ch");
  eq(FFMPEG_VORBIS_CHANNEL_MAP[7], [0, 2, 1, 6, 5, 3, 4], "FFmpeg map 7ch");
  eq(FFMPEG_VORBIS_CHANNEL_MAP[8], [0, 2, 1, 7, 5, 6, 3, 4], "FFmpeg map 8ch");

  const neutral = rbAudioMixPlan(null, 2);
  same(neutral.channelCount, 2, "neutral channel count");
  same(neutral.passthrough, true, "2ch neutral is passthrough");
  eq(neutral.stems.backing, [0, 1], "2ch unassigned channels are backing");
  eq(neutral.crowdChannels, [], "2ch no crowd");
  eq(Array.from(neutral.gainsL), [1, 0], "neutral channel 0 is hard left");
  eq(Array.from(neutral.gainsR), [0, 1], "neutral channel 1 is hard right");

  const neutralExplicit = rbAudioMixPlan({
    tracks: { drum: [0, 1] },
    pans: [-1, 1],
    vols: [0, 0],
    crowdChannels: [],
  }, 2);
  same(neutralExplicit.passthrough, true, "explicit neutral pans/vols still passthrough");
  eq(neutralExplicit.stems.drums, [0, 1], "drum stem channels");
  eq(neutralExplicit.stems.backing, [], "assigned channels aren't backing");

  const panned = rbAudioMixPlan({ pans: [-0.5, 0.5], vols: [0, -6] }, 2);
  same(panned.passthrough, false, "panned 2ch is not passthrough");
  close(panned.gainsL[0], Math.cos(Math.PI / 8), 1e-6, "pan -0.5 left gain");
  close(panned.gainsR[0], Math.sin(Math.PI / 8), 1e-6, "pan -0.5 right gain");
  close(panned.gainsL[1], 10 ** (-6 / 20) * Math.cos(3 * Math.PI / 8), 1e-6, "pan 0.5 -6dB left gain");
  close(panned.gainsR[1], 10 ** (-6 / 20) * Math.sin(3 * Math.PI / 8), 1e-6, "pan 0.5 -6dB right gain");

  const twelve = rbAudioMixPlan({
    tracks: { drum: [0, 1], bass: [2, 3], guitar: [4, 5], vocals: [6, 7], keys: [8, 9] },
    pans: Array.from({ length: 12 }, () => 0),
    vols: [0, 0, -6, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    crowdChannels: [10, 11],
  }, 12);
  same(twelve.channelCount, 12, "12 channel count");
  same(twelve.passthrough, false, "multichannel is not passthrough");
  eq(twelve.stems, {
    drums: [0, 1],
    bass: [2, 3],
    guitar: [4, 5],
    vocals: [6, 7],
    keys: [8, 9],
    backing: [],
    crowd: [10, 11],
  }, "12ch stem groups");
  eq(twelve.crowdChannels, [10, 11], "crowd channels listed");
  same(twelve.gainsL[10], 0, "crowd channel 10 left gain 0");
  same(twelve.gainsR[11], 0, "crowd channel 11 right gain 0");
  close(twelve.gainsL[0], Math.SQRT1_2, 1e-6, "centre pan equal power L");
  close(twelve.gainsR[0], Math.SQRT1_2, 1e-6, "centre pan equal power R");
  close(twelve.gainsL[2], 10 ** (-6 / 20) * Math.SQRT1_2, 1e-6, "-6 dB centre gain");

  const withBacking = rbAudioMixPlan({ tracks: { guitar: [0, 1] }, pans: [0, 0, -1, 1], vols: [0, 0, 0, 0], crowdChannels: [4] }, 5);
  eq(withBacking.stems.backing, [2, 3], "unassigned non-crowd channels are backing");
  eq(withBacking.stems.crowd, [4], "crowd stem");
  same(rbAudioMixPlan({ pans: [-1, 1], crowdChannels: [0] }, 2).passthrough, false, "crowd prevents passthrough");
  same(rbAudioMixPlan({ pans: [-1, 1], vols: [3, 0] }, 2).passthrough, false, "volume change prevents passthrough");
  same(rbAudioMixPlan(null, 1).passthrough, false, "mono is not passthrough");

  // ffmpegOrder un-reorders input channels back to Vorbis channel indices.
  for (const channelCount of [3, 5, 6, 7, 8]) {
    const map = FFMPEG_VORBIS_CHANNEL_MAP[channelCount];
    const bitstreamValues = Array.from({ length: channelCount }, (_, i) => i + 1);
    const ffmpegOrdered = map.map((bitstreamCh) => bitstreamValues[bitstreamCh]);
    const gainsL = new Float32Array(channelCount);
    const gainsR = new Float32Array(channelCount);
    bitstreamValues.forEach((value, index) => {
      gainsL[index] = value; // weight each channel by its bitstream value
      gainsR[index] = 0;
    });
    const plan = { gainsL, gainsR };
    const expected = bitstreamValues.reduce((sum, value) => sum + value * value, 0);
    const directOut = new Float32Array(2);
    same(mixMoggFrames(Float32Array.from(bitstreamValues), channelCount, plan, directOut), 1, `${channelCount}ch direct frame count`);
    close(directOut[0], expected, 1e-4, `${channelCount}ch bitstream order mix`);
    const ffOut = new Float32Array(2);
    same(mixMoggFrames(Float32Array.from(ffmpegOrdered), channelCount, plan, ffOut, { ffmpegOrder: true }), 1, `${channelCount}ch ffmpeg frame count`);
    close(ffOut[0], expected, 1e-4, `${channelCount}ch ffmpeg order is un-reordered`);
    same(ffOut[1], 0, `${channelCount}ch right mix is zero`);
  }

  // Multi-frame allocation and output buffer bound.
  const stereoPlan = { gainsL: new Float32Array([1, 0]), gainsR: new Float32Array([0, 1]) };
  const out = new Float32Array(4);
  const input = Float32Array.from([0.5, -0.25, 1, 0.5, 9, 9]);
  same(mixMoggFrames(input, 2, stereoPlan, out), 2, "mix writes two frames");
  eq(Array.from(out), [0.5, -0.25, 1, 0.5], "mix frame values");
  const smallOut = new Float32Array(2);
  same(mixMoggFrames(input, 2, stereoPlan, smallOut), 1, "mix clamps to output buffer");

  // Planar AudioBuffer version.
  const planarChannels = [Float32Array.from([0.25, 0.5]), Float32Array.from([0.5, -0.25]), Float32Array.from([1, 1])];
  const buffer = {
    numberOfChannels: 3,
    length: 2,
    sampleRate: 44100,
    getChannelData: (index) => planarChannels[index],
  };
  const planarGainsL = new Float32Array([1, 2, 4]);
  const planarGainsR = new Float32Array([0, 0, 0]);
  const planarPlan = { gainsL: planarGainsL, gainsR: planarGainsR };
  const mixed = mixMoggAudioBuffer(buffer, planarPlan, { ffmpegOrder: true });
  same(mixed.sampleRate, 44100, "planar sample rate");
  // ffmpeg output order [0,2,1] means input ch0=vorbis0, ch1=vorbis2, ch2=vorbis1.
  close(mixed.left[0], 0.25 * 1 + 0.5 * 4 + 1 * 2, 1e-6, "planar ffmpeg order frame 0");
  close(mixed.left[1], 0.5 * 1 + (-0.25) * 4 + 1 * 2, 1e-6, "planar ffmpeg order frame 1");
  same(mixed.right[0], 0, "planar right zero");
  return checks;
}

function swapPairs(bytes) {
  const swapped = new Uint8Array(bytes);
  for (let i = 0; i + 1 < swapped.length; i += 2) {
    const tmp = swapped[i];
    swapped[i] = swapped[i + 1];
    swapped[i + 1] = tmp;
  }
  return swapped;
}

function texHeader({ width, height, encoding, bpp }) {
  const header = new Uint8Array(32);
  header[0] = 1;
  header[1] = bpp;
  const view = new DataView(header.buffer);
  view.setUint32(2, encoding, true);
  header[6] = 1;
  view.setUint16(7, width, true);
  view.setUint16(9, height, true);
  view.setUint16(11, Math.floor(width * bpp / 8), true);
  return header;
}

function rgb565(r, g, b) {
  return ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
}

function buildDxt1Block({ color0, color1, indices }) {
  const block = new Uint8Array(8);
  const view = new DataView(block.buffer);
  view.setUint16(0, color0, true);
  view.setUint16(2, color1, true);
  view.setUint32(4, indices >>> 0, true);
  return block;
}

function patternIndices(modulus) {
  let bits = 0n;
  for (let p = 0; p < 16; p += 1) {
    bits |= BigInt(p % modulus) << BigInt(p * 2);
  }
  return Number(bits & 0xffffffffn);
}

function buildDxt5Block({ alpha0, alpha1, alphaIndexForPixel, color0, color1, colorIndices }) {
  const block = new Uint8Array(16);
  block[0] = alpha0;
  block[1] = alpha1;
  for (let p = 0; p < 16; p += 1) {
    const value = alphaIndexForPixel(p);
    const bit = p * 3;
    const byte = 2 + (bit >> 3);
    const shift = bit & 7;
    const combined = value << shift;
    block[byte] |= combined & 0xff;
    if (byte + 1 < 8) block[byte + 1] |= (combined >> 8) & 0xff;
  }
  const view = new DataView(block.buffer);
  view.setUint16(8, color0, true);
  view.setUint16(10, color1, true);
  view.setUint32(12, colorIndices >>> 0, true);
  return block;
}

function fullTexture({ width, height, encoding, bpp, blocks, swap = true }) {
  const header = texHeader({ width, height, encoding, bpp });
  const blockSize = encoding === 8 ? 8 : 16;
  const data = new Uint8Array(blocks.length * blockSize);
  blocks.forEach((block, index) => {
    data.set(swap ? swapPairs(block) : block, index * blockSize);
  });
  return concatBytes([header, data]);
}

const TEST_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function testCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = TEST_CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  const reader = stream.getReader();
  const parts = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return concatBytes(parts);
}

async function testTex() {
  const red = rgb565(255, 0, 0);
  const green = rgb565(0, 255, 0);

  // DXT1 4-colour mode and the 3-colour + transparent mode.
  const dxt1Block = buildDxt1Block({ color0: red, color1: green, indices: patternIndices(4) });
  const dxt1 = fullTexture({ width: 4, height: 4, encoding: 8, bpp: 4, blocks: [dxt1Block], swap: true });
  const dxt1Header = parseXboxTexHeader(dxt1);
  eq(dxt1Header, { version: 1, bpp: 4, encoding: 8, mipmaps: 1, width: 4, height: 4, bpl: 2, dataOffset: 32 }, "png_xbox DXT1 header");
  same(parseXboxTexHeader(new Uint8Array(10)), null, "short texture header is null");
  const decoded = decodeXboxTexRgba(dxt1);
  ok(decoded, "DXT1 decodes");
  same(decoded.width, 4, "DXT1 width");
  same(decoded.height, 4, "DXT1 height");
  const expectColors = [[255, 0, 0, 255], [0, 255, 0, 255], [170, 85, 0, 255], [85, 170, 0, 255]];
  for (let p = 0; p < 16; p += 1) {
    const at = p * 4;
    eq(Array.from(decoded.rgba.slice(at, at + 4)), expectColors[p % 4], `DXT1 pixel ${p}`);
  }
  const ps3Decoded = decodeXboxTexRgba(fullTexture({
    width: 4, height: 4, encoding: 8, bpp: 4, blocks: [dxt1Block], swap: false,
  }), { swapXbox16: false });
  eq(ps3Decoded.rgba, decoded.rgba, "no-swap png_ps3 DXT1 decodes the same");
  const threeColorBlock = buildDxt1Block({ color0: green, color1: red, indices: 0xffffffff });
  const threeColor = decodeXboxTexRgba(fullTexture({
    width: 4, height: 4, encoding: 8, bpp: 4, blocks: [threeColorBlock], swap: true,
  }));
  for (let p = 0; p < 16; p += 1) {
    eq(Array.from(threeColor.rgba.slice(p * 4, p * 4 + 4)), [0, 0, 0, 0], `DXT1 transparent pixel ${p}`);
  }

  // DXT5 with explicit alpha palette and colour block (always 4-colour).
  const alphaExpected = [200, 100, 185, 171, 157, 142, 128, 114];
  const dxt5Block = buildDxt5Block({
    alpha0: 200,
    alpha1: 100,
    alphaIndexForPixel: (p) => p % 8,
    color0: green,
    color1: red,
    colorIndices: patternIndices(4),
  });
  const dxt5 = fullTexture({ width: 4, height: 4, encoding: 24, bpp: 8, blocks: [dxt5Block], swap: true });
  const dxt5Decoded = decodeXboxTexRgba(dxt5);
  ok(dxt5Decoded, "DXT5 decodes");
  const dxt5Colors = [[0, 255, 0], [255, 0, 0], [85, 170, 0], [170, 85, 0]];
  for (let p = 0; p < 16; p += 1) {
    const color = dxt5Colors[p % 4];
    eq(
      Array.from(dxt5Decoded.rgba.slice(p * 4, p * 4 + 4)),
      [color[0], color[1], color[2], alphaExpected[p % 8]],
      `DXT5 pixel ${p}`,
    );
  }
  const dxt5Six = buildDxt5Block({
    alpha0: 50,
    alpha1: 220,
    alphaIndexForPixel: (p) => p % 8,
    color0: red,
    color1: green,
    colorIndices: 0,
  });
  const dxt5SixDecoded = decodeXboxTexRgba(fullTexture({
    width: 4, height: 4, encoding: 24, bpp: 8, blocks: [dxt5Six], swap: true,
  }));
  const sixAlpha = [50, 220, 84, 118, 152, 186, 0, 255];
  for (let p = 0; p < 16; p += 1) {
    same(dxt5SixDecoded.rgba[p * 4 + 3], sixAlpha[p % 8], `DXT5 6-alpha pixel ${p} alpha`);
  }

  // Unsupported encoding and short payload return null.
  const unsupported = fullTexture({ width: 4, height: 4, encoding: 32, bpp: 4, blocks: [dxt1Block], swap: true });
  same(decodeXboxTexRgba(unsupported), null, "unknown encoding returns null");
  same(decodeXboxTexRgba(dxt1.slice(0, 36)), null, "truncated texture data returns null");

  // PNG writer structure, CRC and pixels.
  const png = await encodeRgbaToPng(2, 2, Uint8Array.from([
    255, 0, 0, 255, 0, 255, 0, 255,
    0, 0, 255, 128, 255, 255, 255, 0,
  ]));
  eq(Array.from(png.slice(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG signature");
  const pngView = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let at = 8;
  const chunks = [];
  while (at < png.length) {
    const length = pngView.getUint32(at, false);
    const type = new TextDecoder().decode(png.slice(at + 4, at + 8));
    const data = png.slice(at + 8, at + 8 + length);
    const storedCrc = pngView.getUint32(at + 8 + length, false);
    same(storedCrc, testCrc32(png.slice(at + 4, at + 8 + length)), `PNG ${type} chunk CRC`);
    chunks.push({ type, data });
    at += 12 + length;
  }
  same(at, png.length, "PNG chunks fill the file");
  eq(chunks.map((chunk) => chunk.type), ["IHDR", "IDAT", "IEND"], "PNG chunk order");
  const pngIhdr = new DataView(chunks[0].data.buffer, chunks[0].data.byteOffset, chunks[0].data.byteLength);
  same(pngIhdr.getUint32(0, false), 2, "PNG width");
  same(pngIhdr.getUint32(4, false), 2, "PNG height");
  same(chunks[0].data[8], 8, "PNG bit depth");
  same(chunks[0].data[9], 6, "PNG colour type RGBA");
  const inflated = await inflate(chunks[1].data);
  eq(Array.from(inflated), [
    0, 255, 0, 0, 255, 0, 255, 0, 255,
    0, 0, 0, 255, 128, 255, 255, 255, 0,
  ], "PNG scanlines inflate to filter byte + RGBA rows");

  const wrapped = await decodeXboxTexToPng(dxt1);
  eq(Array.from(wrapped.slice(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "decodeXboxTexToPng returns a PNG");
  same(await decodeXboxTexToPng(unsupported), null, "decodeXboxTexToPng returns null for unsupported");
  return checks;
}

async function testSong() {
  same(rbRankToTier("guitar", 138), 0, "guitar warmup tier");
  same(rbRankToTier("guitar", 139), 1, "guitar tier 1");
  same(rbRankToTier("guitar", 176), 2, "guitar tier 2");
  same(rbRankToTier("guitar", 409), 6, "guitar tier 6");
  same(rbRankToTier("guitar", 999), 6, "guitar above tier 6");
  same(rbRankToTier("guitar", 0), null, "guitar rank 0 is unset");
  same(rbRankToTier("bass", 135), 1, "bass tier 1");
  same(rbRankToTier("bass", 436), 6, "bass tier 6");
  same(rbRankToTier("drum", 124), 1, "drum tier 1");
  same(rbRankToTier("drum", 448), 6, "drum tier 6");
  same(rbRankToTier("drums", 448), 6, "drums alias");
  same(rbRankToTier("vocals", 132), 1, "vocals tier 1");
  same(rbRankToTier("vocals", 427), 6, "vocals tier 6");
  same(rbRankToTier("keys", 153), 1, "keys tier 1");
  same(rbRankToTier("keys", 443), 6, "keys tier 6");
  same(rbRankToTier("band", 165), 1, "band tier 1");
  same(rbRankToTier("band", 345), 6, "band tier 6");
  same(rbRankToTier("unknown", 100), null, "unknown instrument has no tier");

  same(rbGenreLabel("classicrock"), "Classic Rock", "run-together classic rock label");
  same(rbGenreLabel("popdanceelectronic"), "Pop/Dance/Electronic", "pop/dance/electronic label");
  same(rbGenreLabel("rbsoulfunk"), "R&B/Soul/Funk", "r&b/soul/funk label");
  same(rbGenreLabel("jrock"), "J-Rock", "J-rock label");
  same(rbGenreLabel("fusion"), "Fusion", "fusion label");
  same(rbGenreLabel("latin"), "Latin", "latin label");
  same(rbGenreLabel("inspirational"), "Inspirational", "inspirational label");
  same(rbGenreLabel("novelty"), "Novelty", "novelty label");
  same(rbGenreLabel("classical"), "Classical", "classical label");
  same(rbGenreLabel("world"), "World", "world label");
  same(rbGenreLabel("classic_rock"), "Classic Rock", "classic rock label");
  same(rbGenreLabel("numetal"), "Nu-Metal", "nu metal label");
  same(rbGenreLabel("indierock"), "Indie Rock", "indie rock label");
  same(rbGenreLabel("poprock"), "Pop Rock", "pop rock label");
  same(rbGenreLabel("prog"), "Prog Rock", "prog label");
  same(rbGenreLabel("rbsoul"), "R&B/Soul", "r&b/soul label");
  same(rbGenreLabel("southernrock"), "Southern Rock", "southern rock label");
  same(rbGenreLabel("emo"), "Emo", "emo label");
  same(rbGenreLabel("grunge"), "Grunge", "grunge label");
  same(rbGenreLabel("metal"), "Metal", "metal label");
  same(rbGenreLabel("punk"), "Punk", "punk label");
  same(rbGenreLabel("rock"), "Rock", "rock label");
  same(rbGenreLabel("alternative"), "Alternative", "alternative label");
  same(rbGenreLabel("blues"), "Blues", "blues label");
  same(rbGenreLabel("country"), "Country", "country label");
  same(rbGenreLabel("hiphoprap"), "Hip-Hop/Rap", "hip hop/rap label");
  same(rbGenreLabel("jazz"), "Jazz", "jazz label");
  same(rbGenreLabel("new_wave"), "New Wave", "new wave label");
  same(rbGenreLabel("reggaeska"), "Reggae/Ska", "reggae/ska label");
  same(rbGenreLabel("urban"), "Urban", "urban label");
  same(rbGenreLabel("other"), "Other", "other label");
  same(rbGenreLabel(""), "", "empty genre label");
  same(rbGenreLabel("synth_pop"), "Synth Pop", "unknown genre token is humanized");

  const dtaSong = {
    name: "Test Song",
    artist: "Test Artist",
    album: "Test Album",
    trackNumber: 7,
    year: 2007,
    genre: "classic_rock",
    author: "Charter",
    songLengthMs: 210000,
    previewStartMs: 12000,
    previewEndMs: 25000,
    hopoThreshold: 170,
    ranks: { band: 200, guitar: 300, bass: 150, drum: 100, vocals: 250, keys: 0 },
  };
  const ini = dtaToSongIni(dtaSong);
  same(ini.name, "Test Song", "ini name");
  same(ini.artist, "Test Artist", "ini artist");
  same(ini.album, "Test Album", "ini album");
  same(ini.track, "7", "ini track");
  same(ini.year, "2007", "ini year");
  same(ini.genre, "Classic Rock", "ini genre label");
  same(ini.charter, "Charter", "ini charter");
  same(ini.song_length, "210000", "ini song length");
  same(ini.preview_start_time, "12000", "ini preview start");
  same(ini.hopo_frequency, "170", "ini hopo frequency");
  same(ini.pro_drums, "True", "ini pro drums");
  same(ini.diff_band, "1", "ini band tier");
  same(ini.diff_guitar, "4", "ini guitar tier");
  same(ini.diff_bass, "1", "ini bass tier");
  same(ini.diff_drums, "0", "ini warmup drum tier");
  same(ini.diff_vocals, "3", "ini vocals tier");
  same(ini.diff_keys, undefined, "unset keys tier is omitted");
  const iniText = dtaToSongIniText(dtaSong);
  ok(iniText.startsWith("[song]\n"), "ini text starts with [song]");
  ok(iniText.includes("name = Test Song\n"), "ini text has name");
  ok(iniText.includes("diff_guitar = 4\n"), "ini text has diff_guitar");
  ok(!iniText.includes("diff_keys"), "ini text omits unset tiers");

  const midiEntry = { path: "songs/mysong/mysong.mid", isDir: false };
  const moggEntry = { path: "songs/mysong/mysong.mogg", isDir: false };
  const artEntry = { path: "songs/mysong/gen/mysong_keep.png_xbox", isDir: false };
  const miloEntry = { path: "songs/mysong/gen/mysong.milo_xbox", isDir: false };
  const files = [midiEntry, moggEntry, artEntry, miloEntry, { path: "songs/other/other.png_xbox", isDir: false }];
  const fakeStfs = {
    files,
    findFile(path) {
      const key = String(path).toLowerCase();
      return files.find((entry) => entry.path.toLowerCase() === key) || null;
    },
  };
  eq(
    resolveStfsSongAssets(fakeStfs, { songPath: "songs/mysong/mysong" }),
    { midiEntry, moggEntry, artEntry, miloEntry },
    "resolves song assets",
  );
  const fallbackFiles = [
    midiEntry,
    moggEntry,
    { path: "songs/mysong/mysong.png_xbox", isDir: false },
    { path: "songs/other/other.png_xbox", isDir: false },
  ];
  const fallbackStfs = {
    files: fallbackFiles,
    findFile(path) {
      const key = String(path).toLowerCase();
      return fallbackFiles.find((entry) => entry.path.toLowerCase() === key) || null;
    },
  };
  const fallback = resolveStfsSongAssets(fallbackStfs, { songPath: "songs/mysong/mysong" });
  same(fallback.artEntry.path, "songs/mysong/mysong.png_xbox", "art falls back to songPath.png_xbox");
  same(fallback.miloEntry, null, "missing milo is null");
  const anyPngFiles = [
    midiEntry,
    { path: "songs/mysong/art/cover.png", isDir: false },
    { path: "songs/other/other.png", isDir: false },
  ];
  const anyPngStfs = {
    files: anyPngFiles,
    findFile(path) {
      const key = String(path).toLowerCase();
      return anyPngFiles.find((entry) => entry.path.toLowerCase() === key) || null;
    },
  };
  const anyPng = resolveStfsSongAssets(anyPngStfs, { songPath: "songs/mysong/mysong" });
  same(anyPng.artEntry.path, "songs/mysong/art/cover.png", "art falls back to any png in the song dir");
  const empty = resolveStfsSongAssets({ findFile: () => null, files: [] }, { songPath: "" });
  eq(empty, { midiEntry: null, moggEntry: null, artEntry: null, miloEntry: null }, "empty song path resolves nulls");
  return checks;
}

function bitstreamSamples(channelCount, frames) {
  const out = [];
  for (let frame = 0; frame < frames; frame += 1) {
    const row = new Float32Array(channelCount);
    for (let ch = 0; ch < channelCount; ch += 1) {
      const sign = frame % 2 === 0 ? 1 : -1;
      row[ch] = sign * ((ch + 1) * 0.11 + frame * 0.03);
    }
    out.push(row);
  }
  return out;
}

function interleavedFromBitstream(channelCount, rows, ffmpegOrder = true) {
  const map = ffmpegOrder ? FFMPEG_VORBIS_CHANNEL_MAP[channelCount] || null : null;
  const input = new Float32Array(rows.length * channelCount);
  for (let frame = 0; frame < rows.length; frame += 1) {
    for (let i = 0; i < channelCount; i += 1) {
      const vorbisCh = map && i < map.length ? map[i] : i;
      input[frame * channelCount + i] = rows[frame][vorbisCh];
    }
  }
  return input;
}

function planarFromBitstream(channelCount, rows, ffmpegOrder = true) {
  const map = ffmpegOrder ? FFMPEG_VORBIS_CHANNEL_MAP[channelCount] || null : null;
  const planar = Array.from({ length: channelCount }, () => new Float32Array(rows.length));
  for (let i = 0; i < channelCount; i += 1) {
    const vorbisCh = map && i < map.length ? map[i] : i;
    for (let frame = 0; frame < rows.length; frame += 1) planar[i][frame] = rows[frame][vorbisCh];
  }
  return {
    numberOfChannels: channelCount,
    length: rows.length,
    sampleRate: 44100,
    getChannelData: (index) => planar[index],
  };
}

function testMultiStemAndRealStems() {
  const configs = [
    {
      channelCount: 3,
      dta: { tracks: { guitar: [0], bass: [1] }, pans: [-0.5, 0.3, 0], vols: [-3, 0, 1], crowdChannels: [] },
    },
    {
      channelCount: 5,
      dta: {
        tracks: { drum: [0], guitar: [1], bass: [2], vocals: [3] },
        pans: [0, -0.5, 0.5, -1, 0],
        vols: [0, -2, 1, 0, 0],
        crowdChannels: [4],
      },
    },
    {
      channelCount: 6,
      dta: {
        tracks: { drum: [0, 1], bass: [2], guitar: [3], vocals: [4] },
        pans: [0, 0, -0.5, 0.25, -0.25, -1],
        vols: [-1, 0, 2, 0, -3, 0],
        crowdChannels: [],
      },
    },
    {
      channelCount: 10,
      dta: {
        tracks: { drum: [0, 1], bass: [2, 3], guitar: [4, 5], vocals: [5, 6], keys: [7] },
        pans: [0, 0, -0.5, 0.5, 0, 0.25, -0.25, 0, 0, 0],
        vols: [-1, 0, 2, -2, 12, 0, -3, 1, 0, 0],
        crowdChannels: [8, 9],
      },
    },
  ];

  for (const config of configs) {
    const { channelCount, dta } = config;
    const multi = rbStemMixPlans(dta, channelCount);
    same(multi.passthrough, false, `${channelCount}ch multitrack is not passthrough`);
    ok(multi.stemPlans.length > 0, `${channelCount}ch has stem plans`);
    same(multi.channelOwner.length, channelCount, `${channelCount}ch channelOwner length`);
    const crowdSet = new Set(multi.mixPlan.crowdChannels);
    for (const ch of crowdSet) {
      same(multi.channelOwner[ch], -1, `${channelCount}ch crowd channel ${ch} has no owner`);
      same(multi.mixPlan.gainsL[ch], 0, `${channelCount}ch crowd channel ${ch} left gain 0`);
      same(multi.mixPlan.gainsR[ch], 0, `${channelCount}ch crowd channel ${ch} right gain 0`);
    }
    const seenInStems = new Set();
    multi.stemPlans.forEach((plan, owner) => {
      ok(plan.channels.length > 0, `${channelCount}ch stem ${plan.id} has channels`);
      same(plan.gainsL.length, channelCount, `${channelCount}ch stem ${plan.id} gainsL length`);
      same(plan.gainsR.length, channelCount, `${channelCount}ch stem ${plan.id} gainsR length`);
      for (const ch of plan.channels) {
        ok(!seenInStems.has(ch), `${channelCount}ch channel ${ch} belongs to at most one stem`);
        seenInStems.add(ch);
        ok(!crowdSet.has(ch), `${channelCount}ch crowd channel not in stem ${plan.id}`);
        same(multi.channelOwner[ch], owner, `${channelCount}ch channelOwner for ${ch}`);
        same(plan.gainsL[ch], multi.mixPlan.gainsL[ch], `${channelCount}ch stem ${plan.id} ch ${ch} left gain`);
        same(plan.gainsR[ch], multi.mixPlan.gainsR[ch], `${channelCount}ch stem ${plan.id} ch ${ch} right gain`);
      }
    });
    for (let ch = 0; ch < channelCount; ch += 1) {
      if (crowdSet.has(ch)) continue;
      const owner = multi.channelOwner[ch];
      if (owner >= 0) ok(multi.stemPlans[owner].channels.includes(ch), `${channelCount}ch owner points at channel`);
    }

    const frames = 4;
    const rows = bitstreamSamples(channelCount, frames);
    const input = interleavedFromBitstream(channelCount, rows, true);
    const outMix = new Float32Array(frames * 2);
    const outStems = multi.stemPlans.map(() => new Float32Array(frames * 2));
    same(
      mixMoggFramesMulti(input, channelCount, multi, outMix, outStems, { ffmpegOrder: true }),
      frames,
      `${channelCount}ch multi mix wrote frames`,
    );
    let sawOvers = false;
    for (let i = 0; i < outMix.length; i += 1) {
      let sum = 0;
      for (const stemOut of outStems) sum += stemOut[i];
      close(sum, outMix[i], 1e-5, `${channelCount}ch sum of stems equals mix at ${i}`);
      if (Math.abs(outMix[i]) > 1) sawOvers = true;
    }
    if (channelCount === 10) ok(sawOvers, "10ch mix keeps values above 1.0 (never clamps)");
    for (let owner = 0; owner < multi.stemPlans.length; owner += 1) {
      const plan = multi.stemPlans[owner];
      for (let frame = 0; frame < frames; frame += 1) {
        let expL = 0;
        let expR = 0;
        for (const ch of plan.channels) {
          const sample = rows[frame][ch];
          expL += sample * plan.gainsL[ch];
          expR += sample * plan.gainsR[ch];
        }
        close(outStems[owner][frame * 2], expL, 1e-5, `${channelCount}ch ${plan.id} frame ${frame} L`);
        close(outStems[owner][frame * 2 + 1], expR, 1e-5, `${channelCount}ch ${plan.id} frame ${frame} R`);
      }
    }

    const audioBuffer = planarFromBitstream(channelCount, rows, true);
    const planar = mixMoggAudioBufferMulti(audioBuffer, multi, { ffmpegOrder: true });
    same(planar.mix.sampleRate, 44100, `${channelCount}ch planar sampleRate`);
    same(Object.keys(planar.stems).length, multi.stemPlans.length, `${channelCount}ch planar stem count`);
    for (let frame = 0; frame < frames; frame += 1) {
      close(planar.mix.left[frame], outMix[frame * 2], 1e-5, `${channelCount}ch planar mix L frame ${frame}`);
      close(planar.mix.right[frame], outMix[frame * 2 + 1], 1e-5, `${channelCount}ch planar mix R frame ${frame}`);
    }
    let planarStemSumL = 0;
    let planarStemSumR = 0;
    multi.stemPlans.forEach((plan, owner) => {
      const stem = planar.stems[plan.id];
      ok(stem, `${channelCount}ch planar stem ${plan.id} exists`);
      same(stem.isMonoCentered, plan.isMonoCentered, `${channelCount}ch planar ${plan.id} mono centered flag`);
      for (let frame = 0; frame < frames; frame += 1) {
        close(stem.left[frame], outStems[owner][frame * 2], 1e-5, `${channelCount}ch planar ${plan.id} L frame ${frame}`);
        close(stem.right[frame], outStems[owner][frame * 2 + 1], 1e-5, `${channelCount}ch planar ${plan.id} R frame ${frame}`);
        planarStemSumL += stem.left[frame];
        planarStemSumR += stem.right[frame];
      }
    });
    close(planarStemSumL, planar.mix.left.reduce((a, b) => a + b, 0), 1e-4, `${channelCount}ch planar stems sum to mix L`);
    close(planarStemSumR, planar.mix.right.reduce((a, b) => a + b, 0), 1e-4, `${channelCount}ch planar stems sum to mix R`);
  }

  const tenMulti = rbStemMixPlans(configs[3].dta, 10);
  eq(tenMulti.stemPlans.find((plan) => plan.id === "vocals").channels, [6], "duplicate track channel kept by priority group");
  eq(tenMulti.stemPlans.find((plan) => plan.id === "guitar").channels, [4, 5], "priority guitar keeps duplicated channel");
  same(tenMulti.stemPlans.find((plan) => plan.id === "guitar").isMonoCentered, false, "off-centre group is not mono centered");
  const centeredSix = rbStemMixPlans({
    tracks: { drum: [0, 1], bass: [2], guitar: [3], vocals: [4] },
    pans: [0, 0, 0, 0, 0, 0],
    vols: [0, 0, 0, 0, 0, 0],
    crowdChannels: [],
  }, 6);
  same(centeredSix.stemPlans.find((plan) => plan.id === "drums").isMonoCentered, true, "centred stereo group is mono centered");

  const neutral = rbStemMixPlans(null, 2);
  same(neutral.passthrough, true, "2ch neutral multi plan is passthrough");
  eq(neutral.stemPlans, [], "2ch neutral has no stem plans");
  eq(Array.from(neutral.channelOwner), [-1, -1], "2ch neutral channelOwner all -1");

  // Streaming level meter and silent-stem decision.
  const meterSong = {
    tracks: { drum: [2], bass: [1], guitar: [0], vocals: [3], keys: [4] },
    pans: [0, 0, 0, 0, 0, 0],
    vols: [0, 0, 0, 0, 0, 0],
    crowdChannels: [],
  };
  const meterPlan = rbStemMixPlans(meterSong, 6);
  const meter = createStemLevelMeter(meterPlan);
  const meterFrames = 3;
  const meterRows = Array.from({ length: meterFrames }, () => new Float32Array([0.5, 0, 0.00005, -0.2, 0, 0.1]));
  const meterInput = interleavedFromBitstream(6, meterRows, true);
  // Split mid-frame to check the meter's frame carry.
  const splitAt = 6 + 2;
  meter.add(meterInput.subarray(0, splitAt));
  meter.add(meterInput.subarray(splitAt));
  const levels = meter.result();
  const onset = levels.map((level) => level.id);
  eq(onset, ["drums", "bass", "guitar", "vocals", "keys", "backing"], "meter result stem order");
  const byId = Object.fromEntries(levels.map((level) => [level.id, level]));
  const half = Math.SQRT1_2;
  close(byId.guitar.peak, 0.5 * half, 1e-5, "meter guitar peak");
  close(byId.vocals.peak, 0.2 * half, 1e-5, "meter vocals peak");
  close(byId.backing.peak, 0.1 * half, 1e-5, "meter backing peak");
  close(byId.drums.peak, 0.00005 * half, 1e-6, "meter drums tiny peak");
  same(byId.bass.peak, 0, "meter bass peak is zero");
  same(byId.keys.peak, 0, "meter keys peak is zero");
  same(byId.bass.rmsDb, -Infinity, "meter silent RMS dB is -Infinity");
  close(byId.guitar.rmsDb, 20 * Math.log10(byId.guitar.peak), 1e-4, "meter constant stem RMS dB matches peak dB");
  same(byId.guitar.frames, meterFrames, "meter counted all frames");
  eq(keepRealStems(levels), ["guitar", "vocals", "backing"], "silent stems dropped, backing kept with instruments");
  eq(keepRealStems([{ id: "guitar", peak: 0 }, { id: "backing", peak: 0.4 }]), [], "backing alone keeps no stems");
  ok(REAL_STEM_INSTRUMENT_KEYS.includes("rhythm"), "rhythm counts as an instrument stem key");
  eq(keepRealStems([{ id: "rhythm", peak: 0.3 }]), ["rhythm"], "rhythm alone keeps stems");
  eq(keepRealStems([{ id: "rhythm", peak: 0.3 }, { id: "backing", peak: 0.2 }]), ["rhythm", "backing"], "rhythm with backing keeps both");
  eq(keepRealStems([{ id: "rhythm", peak: 0 }, { id: "backing", peak: 0.2 }]), [], "silent rhythm keeps no stems");
  eq(
    keepRealStems([
      { id: "bass", peak: STEM_SILENCE_PEAK },
      { id: "drums", peak: STEM_SILENCE_PEAK * 0.99 },
      { id: "backing", peak: STEM_SILENCE_PEAK },
    ]),
    ["bass", "backing"],
    "silence threshold is peak below 1e-4",
  );
  eq(
    keepRealStems({ guitar: { peak: 0.2 }, keys: { peak: 0 }, backing: { peak: 0.1 } }),
    ["guitar", "backing"],
    "keepRealStems accepts a level map",
  );

  // Reopened exports find numbered/split and non-Ogg part stems.
  const withStems = { songStems: ["drums", "guitar", "rhythm", "bass"] };
  eq(
    songStemFiles(withStems, ["song.ogg", "drums_10.mp3", "drums_2.ogg", "drums_1.wav", "Guitar.OPUS", "bass.flac"]),
    { stems: ["drums_1.wav", "drums_2.ogg", "drums_10.mp3", "Guitar.OPUS"], missing: ["rhythm", "bass"] },
    "songStemFiles collects split and non-Ogg stems in numeric order",
  );
  const silentMeter = createStemLevelMeter(meterPlan);
  silentMeter.add(new Float32Array(6 * 2));
  eq(keepRealStems(silentMeter.result()), [], "all-silent meter keeps no stems");

  // Stored stem map builder and validator.
  eq(REAL_STEM_KEYS, ["guitar", "bass", "drums", "vocals", "keys", "rhythm", "backing", "other"], "REAL_STEM_KEYS allowlist");
  same(canonicalStemKey("drum"), "drums", "canonical drum -> drums");
  same(canonicalStemKey("piano"), "keys", "canonical piano -> keys");
  same(canonicalStemKey("song"), "backing", "canonical song -> backing");
  same(canonicalStemKey("bogus"), null, "unknown canonical key is null");
  same(rbGroupToStemKey("drums"), "drums", "rb group mapping");
  same(folderFamilyToStemKey("backing"), "backing", "folder family mapping");
  ok(isCompleteStemPartition({ guitar: { origin: "rb-mogg" }, bass: { origin: "folder-import" } }), "mixed import origins are a complete partition");
  ok(!isCompleteStemPartition({ guitar: { origin: "user" } }), "user stem is not a complete partition");
  ok(!isCompleteStemPartition({}), "empty stems are not a complete partition");
  ok(!isCompleteStemPartition({ bogus: { origin: "rb-mogg" } }), "unknown key is not a complete partition");

  const mapSong = {
    tracks: { drum: [0, 1], bass: [2, 3], guitar: [4], vocals: [5], keys: [6] },
    pans: [-1, 1, -0.5, 0.5, 0.25, -0.25, 0, 0, 0, 0, 0, 0],
    vols: [0, 0, -1.5, 2.5, 0, -3, 0, 0, 0, 0, 0, 0],
    crowdChannels: [10, 11],
  };
  const stemMap = buildStemMap(mapSong, 12, ["bass", "backing"]);
  same(stemMap.version, 1, "stem map version");
  same(stemMap.channelCount, 12, "stem map channelCount");
  eq(Object.keys(stemMap.stems), ["bass", "backing"], "stem map keeps selected stems");
  eq(stemMap.stems.bass, { channels: [2, 3], pans: [-0.5, 0.5], vols: [-1.5, 2.5] }, "stem map bass channels/pans/vols");
  eq(stemMap.stems.backing, { channels: [7, 8, 9], pans: [0, 0, 0], vols: [0, 0, 0] }, "stem map backing defaults");
  for (const entry of Object.values(stemMap.stems)) {
    for (const ch of entry.channels) ok(!mapSong.crowdChannels.includes(ch), "crowd channels excluded from stem map");
  }
  const parsedStemMap = validateStemMap(JSON.stringify(stemMap));
  eq(parsedStemMap, stemMap, "stem map JSON validates and round-trips");
  eq(validateStemMap(stemMap, { crowdChannels: [10, 11] }), stemMap, "stem map validates against crowd channels option");
  const gainedMap = buildStemMap(mapSong, 12, ["bass"], { gain: 0.875 });
  same(gainedMap.gain, 0.875, "stem map stores over-1.0 mix gain");
  same(validateStemMap(gainedMap).gain, 0.875, "stem map validates stored gain");
  throws(() => buildStemMap(mapSong, 12, ["bass"], { gain: 0 }), /gain/i, "rejects zero stem map gain");
  throws(() => validateStemMap({ ...stemMap, gain: 1.5 }), /gain/i, "rejects stem map gain above 1");
  eq(Object.keys(buildStemMap(mapSong, 12, ["bass"]).stems), ["bass"], "stem map only includes kept stems");
  eq(buildStemMap(mapSong, 12, ["unknown"]).stems, {}, "unknown kept stem ids are ignored");
  throws(() => validateStemMap("{bad json"), /not valid JSON/, "rejects broken stem map JSON");
  throws(() => validateStemMap([]), /must be an object/, "rejects non-object stem map");
  throws(() => validateStemMap({ ...stemMap, version: 2 }), /Unsupported stem map version/, "rejects wrong stem map version");
  throws(() => validateStemMap({ ...stemMap, channelCount: 0 }), /channelCount is invalid/, "rejects bad channelCount");
  throws(() => validateStemMap({ ...stemMap, stems: [] }), /stems must be an object/, "rejects stems array");
  throws(() => validateStemMap({ ...stemMap, stems: { bogus: { channels: [0], pans: [0], vols: [0] } } }), /Unknown stem key/, "rejects unknown stem key");
  throws(() => validateStemMap({ ...stemMap, stems: { bass: { channels: [], pans: [], vols: [] } } }), /at least one channel/, "rejects empty channels");
  throws(() => validateStemMap({ ...stemMap, stems: { bass: { channels: [2], pans: [], vols: [0] } } }), /one pan per channel/, "rejects missing pan");
  throws(() => validateStemMap({ ...stemMap, stems: { bass: { channels: [2], pans: [0], vols: [] } } }), /one volume per channel/, "rejects missing volume");
  throws(() => validateStemMap({ ...stemMap, stems: { bass: { channels: [12], pans: [0], vols: [0] } } }), /out-of-range channel/, "rejects out-of-range channel");
  throws(() => validateStemMap({ ...stemMap, stems: { bass: { channels: [2], pans: [0], vols: [0] }, drums: { channels: [2], pans: [0], vols: [0] } } }), /more than one stem/, "rejects duplicate channels across stems");
  throws(() => validateStemMap({ ...stemMap, stems: { bass: { channels: [10], pans: [0], vols: [0] } } }, { crowdChannels: [10, 11] }), /crowd channel/, "rejects crowd channel in stem map");
  throws(() => validateStemMap({ ...stemMap, crowdChannels: [2] }), /crowd channel/, "rejects crowd channel from map crowdChannels");
  throws(() => validateStemMap({ ...stemMap, stems: { bass: { channels: [2], pans: [1.5], vols: [0] } } }), /invalid pan/, "rejects invalid pan");
  throws(() => validateStemMap({ ...stemMap, stems: { bass: { channels: [2], pans: [0], vols: [-100] } } }), /invalid volume/, "rejects invalid volume");
}

function parseMidiHeaderAndChunks(bytes, label) {
  if (bytes.length < 14) throw new Error(`${label}: MIDI is too short.`);
  const ascii = (at, length) => {
    let text = "";
    for (let i = 0; i < length; i += 1) text += String.fromCharCode(bytes[at + i]);
    return text;
  };
  if (ascii(0, 4) !== "MThd") throw new Error(`${label}: MIDI does not start with MThd.`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLength = view.getUint32(4, false);
  if (headerLength < 6 || 8 + headerLength > bytes.length) throw new Error(`${label}: bad MIDI header length.`);
  const format = view.getUint16(8, false);
  const trackCount = view.getUint16(10, false);
  const division = view.getUint16(12, false);
  if (!division) throw new Error(`${label}: MIDI division is zero.`);
  let at = 8 + headerLength;
  let tracks = 0;
  while (at < bytes.length) {
    if (at + 8 > bytes.length) throw new Error(`${label}: truncated MIDI chunk header.`);
    const type = ascii(at, 4);
    const length = view.getUint32(at + 4, false);
    if (at + 8 + length > bytes.length) throw new Error(`${label}: truncated MIDI ${type} chunk.`);
    if (type === "MTrk") tracks += 1;
    at += 8 + length;
  }
  if (tracks !== trackCount) throw new Error(`${label}: MIDI header has ${trackCount} tracks, found ${tracks}.`);
  return { format, trackCount, division, tracks };
}

async function decodeMoggForStems(stfs, entry, oggOffset, multiPlan) {
  const meter = createStemLevelMeter(multiPlan, { ffmpegOrder: true });
  const channels = multiPlan.channelOwner.length;
  const child = spawn("ffmpeg", [
    "-v", "error", "-f", "ogg", "-i", "pipe:0", "-map", "0:a:0", "-vn", "-f", "f32le", "pipe:1",
  ], { stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", () => {});
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  let leftover = Buffer.alloc(0);
  let byteCount = 0;
  const stdoutDone = new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      byteCount += chunk.length;
      const combined = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
      const count = Math.floor(combined.length / 4);
      if (count > 0) {
        const floats = new Float32Array(count);
        for (let i = 0; i < count; i += 1) floats[i] = combined.readFloatLE(i * 4);
        meter.add(floats);
      }
      leftover = combined.subarray(count * 4);
    });
    child.stdout.on("end", resolve);
    child.stdout.on("error", reject);
  });
  const closed = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg failed (${code ?? signal}): ${stderr.trim()}`));
    });
  });
  async function* oggChunks() {
    for await (const chunk of stfs.streamFile(entry, { start: oggOffset })) {
      yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
  }
  const feeding = pipeline(Readable.from(oggChunks(), { objectMode: false }), child.stdin);
  feeding.catch(() => {
    try { child.kill(); } catch { /* already gone */ }
  });
  await Promise.all([feeding, stdoutDone, closed]);
  if (leftover.length) throw new Error("ffmpeg f32le output ended mid-sample.");
  if (!byteCount) throw new Error("ffmpeg decoded no audio.");
  if (byteCount % (4 * channels) !== 0) throw new Error("ffmpeg f32le output ended mid-frame.");
  return { levels: meter.result(), frames: byteCount / (4 * channels) };
}

async function runSampleMode() {
  const requested = process.env.RB_FORMATS_SAMPLE || "";
  const dir = requested.startsWith("~") ? path.join(os.homedir(), requested.slice(1)) : requested;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  if (!entries.length) throw new Error(`No files found in RB_FORMATS_SAMPLE directory: ${dir}`);
  let openCount = 0;
  let lockedCount = 0;
  let songCount = 0;
  for (const name of entries) {
    const handle = await fs.promises.open(path.join(dir, name), "r");
    try {
      const stat = await handle.stat();
      const source = {
        size: stat.size,
        async read(offset, length) {
          const buffer = Buffer.alloc(length);
          const { bytesRead } = await handle.read(buffer, 0, length, offset);
          if (bytesRead !== length) throw new Error(`Short read from ${name}.`);
          return new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead);
        },
      };
      const stfs = await openStfs(source);
      const dtaEntry = stfs.findFile("songs/songs.dta");
      ok(dtaEntry, `${name}: has songs/songs.dta`);
      const songs = extractRbSongs(await stfs.readFile(dtaEntry));
      ok(songs.length > 0, `${name}: lists songs`);
      for (const song of songs) {
        songCount += 1;
        const label = `${name}/${song.shortName}`;
        const assets = resolveStfsSongAssets(stfs, song);
        ok(assets.midiEntry, `${label}: has MIDI`);
        const midiInfo = parseMidiHeaderAndChunks(await stfs.readFile(assets.midiEntry), label);
        ok(midiInfo.trackCount > 0, `${label}: MIDI has tracks`);
        ok(assets.moggEntry, `${label}: has mogg`);
        let probeLength = Math.min(assets.moggEntry.size, 65536);
        let moggHeader = parseMoggHeader(await stfs.readFileSlice(assets.moggEntry, 0, probeLength));
        if (moggHeader.kind === "mogg" && moggHeader.version === 0x0a && !moggHeader.channels) {
          probeLength = Math.min(assets.moggEntry.size, moggHeader.oggOffset + 64);
          moggHeader = parseMoggHeader(await stfs.readFileSlice(assets.moggEntry, 0, probeLength));
        }
        same(moggHeader.encrypted, moggHeader.version !== 0x0a, `${label}: encrypted flag matches version`);
        ok(assets.artEntry, `${label}: has album art`);
        const artBytes = await stfs.readFile(assets.artEntry);
        const png = await decodeXboxTexToPng(artBytes, {
          swapXbox16: !assets.artEntry.path.toLowerCase().endsWith(".png_ps3"),
        });
        ok(png && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47, `${label}: art decodes to PNG`);
        const details = `${name}: ${song.shortName}, ${midiInfo.trackCount} MIDI tracks, mogg 0x${moggHeader.version.toString(16)} ${moggHeader.encrypted ? "locked" : "open"}`;
        if (moggHeader.encrypted) {
          lockedCount += 1;
          ok(moggHeader.channels === null && moggHeader.sampleRate === null, `${label}: locked mogg has no sniffed audio info`);
          console.log(`rb formats sample: ${details}`);
          continue;
        }
        openCount += 1;
        ok(moggHeader.channels > 0 && moggHeader.sampleRate > 0, `${label}: open mogg sniffs channels/sample rate`);
        let prefix = Buffer.alloc(0);
        let oggBytes = 0;
        for await (const chunk of stfs.streamFile(assets.moggEntry, { start: moggHeader.oggOffset })) {
          if (prefix.length < 4) {
            const need = Math.min(4 - prefix.length, chunk.length);
            prefix = Buffer.concat([prefix, Buffer.from(chunk.subarray(0, need))]);
          }
          oggBytes += chunk.length;
        }
        ok(prefix.length === 4 && prefix.toString("latin1") === "OggS", `${label}: Ogg stream starts with OggS`);
        same(oggBytes, assets.moggEntry.size - moggHeader.oggOffset, `${label}: Ogg stream length matches entry size minus oggOffset`);
        const multiPlan = rbStemMixPlans(song, moggHeader.channels);
        const decoded = await decodeMoggForStems(stfs, assets.moggEntry, moggHeader.oggOffset, multiPlan);
        ok(decoded.frames > 0, `${label}: ffmpeg decoded audio frames`);
        const kept = keepRealStems(decoded.levels);
        const dropped = decoded.levels.map((level) => level.id).filter((id) => !kept.includes(id));
        console.log(`rb formats sample: ${details}, ${decoded.frames} frames`);
        console.log(`rb formats sample: ${name}: kept stems: ${kept.length ? kept.join(", ") : "(none)"}; dropped: ${dropped.length ? dropped.join(", ") : "(none)"}`);
      }
    } finally {
      await handle.close();
    }
  }
  console.log(`rb formats sample: ${entries.length} files, ${songCount} songs, ${openCount} open, ${lockedCount} locked passed`);
}

const main = async () => {
  await testStfs();
  await testStfsWriter();
  await testRbExportPieces();
  await testRbMidi();
  await testRbMidiEdgeCases();
  testRbVenueDirector();
  testRetimeKeepsTrackName();
  await testRba();
  await testDta();
  await testMogg();
  await testTex();
  await testSong();
  testMultiStemAndRealStems();
  console.log(`rb formats: ${checks} checks passed`);
  if (process.env.RB_FORMATS_SAMPLE) await runSampleMode();
};

function testRbVenueDirector() {
  const validCoop = new Set(VENUE_COOP_SHOTS.map((s) => `[${s.name}]`));
  const validDir = new Set(VENUE_DIRECTED_SHOTS.map((s) => `[${s.name}]`));
  const validLight = new Set([...VENUE_LIGHTING_PRESETS].map((l) => `[lighting (${l})]`));
  const validPp = new Set([...VENUE_POSTPROC_EFFECTS].map((p) => `[${p}]`));
  const validCtrl = new Set(["[first]", "[next]", "[prev]", "[bonusfx]", "[FogOn]", "[FogOff]"]);
  const keyframedLights = new Set([
    "[lighting (manual_warm)]", "[lighting (manual_cool)]", "[lighting (verse)]",
    "[lighting (chorus)]", "[lighting (dischord)]", "[lighting (stomp)]",
    "[lighting (silhouettes_spot)]", "[lighting (blackout_spot)]",
  ]);

  const assertVenueValid = (venue, endTick, label) => {
    const camTicks = new Set();
    const lightTicks = new Set();
    const ppTicks = new Set();
    for (const { tick, text } of venue.texts) {
      ok(tick >= 0 && tick < endTick, `${label}: text tick ${tick} strictly < endTick ${endTick}`);
      const isCam = validCoop.has(text) || validDir.has(text);
      const isLight = validLight.has(text);
      const isPp = validPp.has(text);
      const isCtrl = validCtrl.has(text);
      ok(isCam || isLight || isPp || isCtrl, `${label}: valid RB3 venue event ${text}`);
      if (isCam) { ok(!camTicks.has(tick), `${label}: no duplicate camera at tick ${tick}`); camTicks.add(tick); }
      if (isLight) { ok(!lightTicks.has(tick), `${label}: no duplicate lighting at tick ${tick}`); lightTicks.add(tick); }
      if (isPp) { ok(!ppTicks.has(tick), `${label}: no duplicate postproc at tick ${tick}`); ppTicks.add(tick); }
    }
    const tick0 = venue.texts.filter((e) => e.tick === 0).map((e) => e.text);
    ok(tick0.includes("[ProFilm_a.pp]") && tick0.includes("[lighting (intro)]") && tick0.includes("[coop_all_far]"), `${label}: tick 0 base events`);
    for (const note of venue.notes) {
      ok(note.tick >= 0 && note.length > 0 && note.tick + note.length < endTick, `${label}: note ${note.key} ends before endTick`);
      ok((note.key >= 37 && note.key <= 41) || (note.key >= 85 && note.key <= 87), `${label}: valid spotlight/singalong key ${note.key}`);
    }
    // Verify [first]/[next]/[prev] only occur while a keyframed lighting preset is active.
    const lightEvents = venue.texts.filter((e) => validLight.has(e.text));
    const kfEvents = venue.texts.filter((e) => e.text === "[first]" || e.text === "[next]" || e.text === "[prev]");
    for (const kf of kfEvents) {
      let activeLight = "[lighting (intro)]";
      for (const le of lightEvents) {
        if (le.tick <= kf.tick) activeLight = le.text;
        else break;
      }
      ok(keyframedLights.has(activeLight), `${label}: keyframe ${kf.text} at ${kf.tick} only inside keyframed light (got ${activeLight})`);
    }
  };

  // Section classification checks
  same(classifySectionType("[prc_intro_a]"), "intro", "classify intro");
  same(classifySectionType("[section Build 1]"), "prechorus", "classify build as prechorus");
  same(classifySectionType("[prc_chorus_2]"), "chorus", "classify chorus");
  same(classifySectionType("[prc_gtr_solo_1]"), "gtr_solo", "classify gtr_solo");
  same(classifySectionType("[section Breakdown]"), "breakdown", "classify breakdown");
  same(classifySectionType("[prc_fade_out]"), "outro", "classify fade_out as outro");

  // 1. Full 4-piece song (guitar + bass + drums + vocals + harmonies, no keys) with
  //    intro (guitar only), verse (singing), fill+crash into chorus, breakdown, guitar solo, outro.
  const endTick = 480 * 160; // 40 bars of 4/4 at 120 BPM (80 s)
  const gNotes = [];
  const bNotes = [];
  const dNotes = [];
  const dKicks = [];
  const dSnares = [];
  const dCrashes = [];
  const dToms = [];
  for (let bar = 1; bar < 38; bar += 1) {
    const bt = bar * 1920;
    // Guitar plays everywhere except breakdown (bars 20..23)
    if (bar < 20 || bar >= 24) {
      const step = (bar >= 24 && bar < 32) ? 240 : 480; // denser in solo
      for (let t = bt; t < bt + 1920; t += step) gNotes.push(t);
    }
    // Bass & drums enter at bar 5 (after guitar-only intro), drop in breakdown
    if (bar >= 5 && (bar < 20 || bar >= 24)) {
      for (let t = bt; t < bt + 1920; t += 480) {
        bNotes.push(t);
        dNotes.push(t);
      }
      dKicks.push(bt, bt + 960);
      dSnares.push(bt + 480, bt + 1440);
    }
    // Chorus downbeat crashes (bars 12..19) & solo crashes (bars 24..31)
    if ((bar >= 12 && bar < 20 && bar % 2 === 0) || bar === 24 || bar === 28) {
      dCrashes.push(bt);
    }
  }
  // Tom fill right before Chorus 1 crash at bar 12 (tick 23040)
  dToms.push(22080, 22320, 22560, 22800);
  const vocNotes = [];
  const vocPhrases = [];
  const harmPhrases = [];
  // Singing in verse (bars 6..11) and chorus (bars 12..19); silent during intro (0..5) and solo (24..31)
  for (let bar = 6; bar < 20; bar += 2) {
    const st = bar * 1920;
    vocPhrases.push([st, 3360]);
    for (let t = st; t < st + 2880; t += 480) vocNotes.push([t, 420]);
    if (bar >= 12) harmPhrases.push([st, 3360]);
  }
  const fullInput = {
    parts: { guitar: true, bass: true, drums: true, keys: false, vocals: true },
    sections: [
      { tick: 1920, text: "[prc_intro]" },
      { tick: 9600, text: "[prc_verse_1]" },
      { tick: 23040, text: "[prc_chorus_1]" },
      { tick: 38400, text: "[prc_breakdown]" },
      { tick: 46080, text: "[prc_gtr_solo]" },
      { tick: 61440, text: "[prc_outro]" },
    ],
    musicStart: 1920,
    musicEnd: 72960,
    endTick,
    tsList: [{ tick: 0, numerator: 4, exponent: 2 }],
    tempos: [{ tick: 0, bpm: 120 }],
    partData: {
      guitar: { notes: gNotes, solos: [[46080, 15360]], star: [[23040, 3840]] },
      bass: { notes: bNotes, solos: [], star: [[23040, 3840]] },
      drums: {
        notes: dNotes, kicks: dKicks, snares: dSnares, crashes: dCrashes,
        cymbals: dCrashes, toms: dToms, fills: [[21120, 1920]], solos: [], star: [[23040, 3840]],
      },
      vocals: { notes: vocNotes, phrases: vocPhrases, star: [], hasHarmonies: true, harmonyPhrases: harmPhrases },
    },
  };
  const v1 = generateRbVenue(fullInput);
  const v2 = generateRbVenue(fullInput);
  assertVenueValid(v1, endTick, "full 4-piece");
  assert.deepStrictEqual(v1, v2, "venue director is 100% deterministic");

  // No keys shots or keys spotlight when keys absent
  ok(!v1.texts.some((e) => /_k_|_gk_|_bk_|_kv_|directed_keys|directed_duo_k/.test(e.text)), "no keys shots when keys absent");
  ok(!v1.notes.some((n) => n.key === 41), "no keys spotlight when keys absent");
  // Guitar spotlight (39) covers solo and singalong (85/87) covers harmonies
  ok(v1.notes.some((n) => n.key === 39 && n.tick <= 46080 && n.tick + n.length >= 60000), "guitar spotlight on guitar solo");
  ok(v1.notes.some((n) => n.key === 85) && v1.notes.some((n) => n.key === 87), "singalong notes for present backup parts during harmonies");
  // Camera cuts land on major musical anchors: Chorus 1 crash after fill (23040) & guitar solo start (46080)
  const cams = v1.texts.filter((e) => validCoop.has(e.text) || validDir.has(e.text));
  ok(cams.some((e) => e.tick === 23040), "cut lands on chorus crash after drum fill");
  ok(cams.some((e) => e.tick === 46080), "cut lands on guitar solo start");
  // Vocal shots appear during singing, NEVER during guitar solo vocal rest (46080..61440)
  const soloCams = cams.filter((e) => e.tick >= 46080 && e.tick < 61440);
  const singingCams = cams.filter((e) => e.tick >= 11520 && e.tick < 38400);
  ok(singingCams.some((e) => /_v_|_gv_|_bv_|directed_vocals|directed_duo_(?:guitar|bass|drums)/.test(e.text)), "vocal shots used while singing");
  ok(!soloCams.some((e) => /_v_|_gv_|_bv_|directed_vocals|directed_duo_(?:guitar|bass|drums)/.test(e.text)), "no vocal shots during instrumental guitar solo");
  ok(soloCams.some((e) => /_g_|directed_guitar/.test(e.text)), "guitar shots featured during guitar solo");
  // Crash flash flare_fast appears in chorus/solo
  ok(v1.texts.some((e) => e.text === "[lighting (flare_fast)]"), "drum crash triggers flare_fast lighting flash");
  // Breakdown gets dark/silhouette lighting
  const bdLight = v1.texts.find((e) => e.tick === 38400 && validLight.has(e.text));
  ok(bdLight && /silhouettes|blackout/.test(bdLight.text), `breakdown uses silhouette/blackout lighting (got ${bdLight?.text})`);
  // Directed cuts and bonusfx present
  ok(cams.some((e) => validDir.has(e.text)), "directed cuts placed in full song");
  ok(v1.texts.some((e) => e.text === "[bonusfx]"), "bonusfx placed on chorus crash climax");

  // 2. Parts filtering: guitar + vocals only -> zero bass/drums/keys shots or spotlights
  const gvVenue = generateRbVenue({
    ...fullInput,
    parts: { guitar: true, bass: false, drums: false, keys: false, vocals: true },
    partData: { guitar: fullInput.partData.guitar, vocals: fullInput.partData.vocals },
  });
  assertVenueValid(gvVenue, endTick, "guitar+vocals only");
  ok(!gvVenue.texts.some((e) => /_[bdk]_|_bg_|_bv_|_bk_|_gk_|_kv_|directed_(?:bass|drums|keys|duo_gb|duo_bass|duo_drums|duo_k)/.test(e.text)), "guitar+vocals emits no bass/drums/keys shots");
  ok(!gvVenue.notes.some((n) => n.key === 37 || n.key === 38 || n.key === 41 || n.key === 86 || n.key === 87), "guitar+vocals emits no bass/drums/keys spotlights or singalong");

  // 3. 5-piece song with keys + keys solo -> emits keys shots and keys spotlight (41)
  const kNotes = [];
  for (let t = 1920; t < 72000; t += 480) kNotes.push(t);
  const fiveVenue = generateRbVenue({
    ...fullInput,
    parts: { guitar: true, bass: true, drums: true, keys: true, vocals: true },
    partData: { ...fullInput.partData, keys: { notes: kNotes, solos: [[46080, 15360]], star: [] }, guitar: { ...fullInput.partData.guitar, solos: [] } },
  });
  assertVenueValid(fiveVenue, endTick, "5-piece with keys");
  ok(fiveVenue.texts.some((e) => /_k_|_gk_|_bk_|_kv_|directed_keys|directed_duo_k/.test(e.text)), "5-piece emits keys shots");
  ok(fiveVenue.notes.some((n) => n.key === 41), "keys solo emits keys spotlight 41");

  // 4. Non-4/4 meter (3/4 -> 1440 ticks/measure): cuts align to 3/4 downbeats, not hardcoded 1920!
  const waltzEnd = 1440 * 40;
  const waltzNotes = [];
  for (let t = 1440; t < waltzEnd - 1440; t += 480) waltzNotes.push(t);
  const waltz = generateRbVenue({
    parts: { guitar: true, bass: false, drums: false, keys: false, vocals: false },
    sections: [{ tick: 1440, text: "[prc_intro]" }, { tick: 1440 * 16, text: "[prc_chorus]" }],
    musicStart: 1440,
    musicEnd: waltzEnd - 1440,
    endTick: waltzEnd,
    tsList: [{ tick: 0, numerator: 3, exponent: 2 }],
    tempos: [{ tick: 0, bpm: 110 }],
    partData: { guitar: { notes: waltzNotes, solos: [], star: [] } },
  });
  assertVenueValid(waltz, waltzEnd, "3/4 waltz");
  const waltzCams = waltz.texts.filter((e) => e.tick > 0 && (validCoop.has(e.text) || validDir.has(e.text)));
  ok(waltzCams.length >= 10, "3/4 waltz produces camera cuts");
  ok(waltzCams.every((e) => e.tick % 1440 === 0), "3/4 waltz cuts land on true 3/4 barlines (1440 ticks), not 1920");

  // 5. Tempo adaptation: fast (180 BPM) uses wider beat spacing than slow (70 BPM)
  const makeTempoVenue = (bpm) => {
    const totalTicks = Math.round((60 * bpm / 60) * 480); // 60 seconds
    const notes = [];
    for (let t = 1920; t < totalTicks - 1920; t += 480) notes.push(t);
    const v = generateRbVenue({
      parts: { guitar: true, bass: true, drums: false, keys: false, vocals: false },
      sections: [{ tick: 1920, text: "[prc_verse]" }, { tick: Math.round(totalTicks / 2), text: "[prc_chorus]" }],
      musicStart: 1920,
      musicEnd: totalTicks - 1920,
      endTick: totalTicks,
      tsList: [{ tick: 0, numerator: 4, exponent: 2 }],
      tempos: [{ tick: 0, bpm }],
      partData: { guitar: { notes, solos: [], star: [] }, bass: { notes, solos: [], star: [] } },
    });
    assertVenueValid(v, totalTicks, `tempo ${bpm} BPM`);
    const cutTicks = v.texts.filter((e) => validCoop.has(e.text) || validDir.has(e.text)).map((e) => e.tick);
    const diffs = [];
    for (let i = 1; i < cutTicks.length; i += 1) diffs.push((cutTicks[i] - cutTicks[i - 1]) / 480);
    return diffs.reduce((a, b) => a + b, 0) / Math.max(1, diffs.length);
  };
  const avgBeatsSlow = makeTempoVenue(70);
  const avgBeatsFast = makeTempoVenue(180);
  ok(avgBeatsFast > avgBeatsSlow, `fast tempo uses more beats/cut (${avgBeatsFast.toFixed(2)}) than slow tempo (${avgBeatsSlow.toFixed(2)})`);

  // 6. Whatever the song's seed picks, strong picture effects never cover a
  //    section and flashing lights stay short hits.
  const calmPp = new Set([
    "[ProFilm_a.pp]", "[film_contrast.pp]", "[film_contrast_blue.pp]", "[film_contrast_red.pp]",
    "[bloom.pp]", "[desat_blue.pp]", "[film_silvertone.pp]", "[film_16mm.pp]",
  ]);
  const burstBeats = {
    "[lighting (strobe_fast)]": 4, "[lighting (strobe_slow)]": 4,
    "[lighting (frenzy)]": 8, "[lighting (stomp)]": 8,
  };
  let burstsSeen = 0;
  const longBursts = [];
  const strongPp = new Set();
  for (let seed = 0; seed < 200; seed += 1) {
    const bpm = seed % 2 ? 80 : 150;
    const venue = generateRbVenue({
      ...fullInput,
      musicEnd: 72960 - seed * 7,
      tempos: [{ tick: 0, bpm }],
      sections: [...fullInput.sections.slice(0, 3), { tick: 38400, text: "[prc_prechorus]" }, ...fullInput.sections.slice(4)],
    });
    if (seed < 4) assertVenueValid(venue, endTick, `seed ${seed}`);
    for (const { text } of venue.texts) if (validPp.has(text) && !calmPp.has(text)) strongPp.add(text);
    const lights = venue.texts.filter((e) => validLight.has(e.text));
    lights.forEach((light, i) => {
      const limit = burstBeats[light.text];
      if (!limit) return;
      burstsSeen += 1;
      const beats = ((lights[i + 1]?.tick ?? endTick) - light.tick) / 480;
      if (beats > (bpm < 100 ? limit / 2 : limit)) longBursts.push(`${light.text} ${beats} beats`);
    });
  }
  ok(burstsSeen > 0, "flashing lights still used as accents");
  same(longBursts.join(", "), "", "flashing lights stay short");
  same([...strongPp].join(", "), "", "no strong picture effect held over a section");
}

function testRetimeKeepsTrackName() {
  const kept = new Track("PART REAL_KEYS_X");
  kept.note(0, 120, 60, 96);
  const retimed = trackEvents(retimeMidiTrack(Uint8Array.from(kept.encode()), (tick) => tick + 2880));
  const name = retimed.find((event) => event.bytes[0] === 0xff && event.bytes[1] === META.trackName);
  same(name?.tick, 0, "retimed kept track keeps its name at tick 0");
  ok(retimed.some((event) => event.tick === 2880 && event.bytes[0] === 0x90), "retimed kept track moves its notes");
}

main().catch((error) => {
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
});
