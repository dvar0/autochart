// Checks for the pure-JS Rock Band format modules in shared/: STFS package
// reading, Magma .rba reading, songs.dta parsing, MOGG headers and stereo
// mixing, .png_xbox texture decoding, and songs.dta -> song.ini mapping.
// Every fixture is synthesized in code.
//
//   node scripts/test-rb-formats.mjs

import assert from "node:assert/strict";
import {
  STFS_MAGICS,
  backingBlockToOffset,
  dataBlockToBackingBlock,
  isStfsMagic,
  openStfs,
  stfsBlockShift,
  stfsDataBaseOffset,
} from "../shared/rbStfs.js";
import { RBA_MAGIC, RBA_SLOTS, isRbaMagic, openRba } from "../shared/rbRba.js";
import { extractRbSongs, parseDta, serializeDta } from "../shared/rbDta.js";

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

  // Xenia-style block math at each table boundary for one and two hash
  // blocks per table.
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
    return checks;
  })();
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

const main = async () => {
  await testStfs();
  await testRba();
  await testDta();
  console.log(`rb formats: ${checks} checks passed`);
};

main().catch((error) => {
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
});
