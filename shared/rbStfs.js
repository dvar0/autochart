// Xbox 360 STFS package reader ("CON ", "LIVE", "PIRS").
// Works over a random-access ByteSource { size, read(offset, length) }.
// Pure JavaScript, no Node APIs and no dependencies.

export const STFS_MAGICS = ["CON ", "LIVE", "PIRS"];
export const STFS_BLOCK_SIZE = 0x1000;
export const STFS_BLOCKS_PER_L0 = 0xAA;
export const STFS_BLOCKS_PER_L1 = 0xAA * 0xAA;

const HASH_ENTRY_SIZE = 24;
const FILE_TABLE_ENTRY_SIZE = 0x40;

function asciiAt(bytes, offset, length) {
  if (offset < 0 || offset + length > bytes.length) return "";
  let text = "";
  for (let i = 0; i < length; i += 1) text += String.fromCharCode(bytes[offset + i]);
  return text;
}

/** Whether these first bytes start an STFS package. */
export function isStfsMagic(bytes) {
  if (!bytes || bytes.length < 4) return false;
  return STFS_MAGICS.includes(asciiAt(bytes, 0, 4));
}

function u32be(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function u24le(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

// 0 = one hash block per table (read-only / "female"), 1 = two hash blocks
// per table (read-write / "male").
export function stfsBlockShift(magic, headerSize, blockSeparation) {
  const readOnly = magic === "LIVE" || magic === "PIRS" || (blockSeparation & 1) === 1;
  return readOnly ? 0 : 1;
}

// Offset where backing block 0 starts.
export function stfsDataBaseOffset(headerSize) {
  const value = Number(headerSize);
  if (!Number.isFinite(value) || value < 0) throw new RangeError("STFS header size must be a non-negative number.");
  return Math.floor((value + 0x0fff) / 0x1000) * 0x1000;
}

// Logical data block number to backing block number (the L0/L1/L2 hash
// tables sit between the data blocks).
export function dataBlockToBackingBlock(blockNum, blockShift) {
  if (!Number.isInteger(blockNum) || blockNum < 0) throw new RangeError("STFS block number must be a non-negative integer.");
  const mult = 1 << blockShift;
  let backing = blockNum + Math.floor((blockNum + STFS_BLOCKS_PER_L0) / STFS_BLOCKS_PER_L0) * mult;
  if (blockNum >= STFS_BLOCKS_PER_L0) {
    backing += (Math.floor(blockNum / STFS_BLOCKS_PER_L1) + 1) * mult;
    if (blockNum >= STFS_BLOCKS_PER_L1) backing += mult;
  }
  return backing;
}

export function backingBlockToOffset(backingBlock, dataBaseOffset) {
  return dataBaseOffset + backingBlock * STFS_BLOCK_SIZE;
}

// Read-write packages' active secondary hash-table copy isn't supported.
function activeTableCopyOffset() {
  return 0;
}

async function readExact(source, offset, length) {
  if (length <= 0) return new Uint8Array(0);
  if (!Number.isFinite(offset) || offset < 0 || offset + length > source.size) {
    throw new Error(`STFS read out of bounds (${offset}..${offset + length} of ${source.size}).`);
  }
  const out = new Uint8Array(length);
  let done = 0;
  while (done < length) {
    const chunk = await source.read(offset + done, length - done);
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (!bytes.length) throw new Error("Unexpected end of STFS package.");
    const take = Math.min(bytes.length, length - done);
    out.set(bytes.subarray(0, take), done);
    done += take;
  }
  return out;
}

function parseVolumeDescriptor(bytes) {
  if (bytes[0x379] !== 0x24) {
    throw new Error(`Unsupported STFS volume descriptor size ${bytes[0x379]} at 0x379.`);
  }
  const fileTableBlockCount = bytes[0x37c] | (bytes[0x37d] << 8);
  const fileTableBlockNumber = u24le(bytes, 0x37e);
  return {
    descriptorSize: bytes[0x379],
    reserved: bytes[0x37a],
    blockSeparation: bytes[0x37b],
    fileTableBlockCount,
    fileTableBlockNumber,
    topHashTableHash: bytes.slice(0x381, 0x395),
    totalAllocatedBlockCount: u32be(bytes, 0x395),
    totalUnallocatedBlockCount: u32be(bytes, 0x399),
  };
}

function decodeDisplayName(bytes) {
  if (bytes.length < 0x412) return "";
  const end = Math.min(bytes.length, 0x491);
  let text = "";
  for (let at = 0x411; at + 1 < end; at += 2) {
    const unit = (bytes[at] << 8) | bytes[at + 1];
    if (unit === 0) break;
    text += String.fromCharCode(unit);
  }
  return text;
}

function parseFileTableEntry(bytes, view, base) {
  const flagsAndLength = bytes[base + 0x28];
  const nameLength = flagsAndLength & 0x3f;
  if (nameLength === 0 || bytes[base] === 0) return null;
  const rawName = bytes.subarray(base, base + 40);
  let nameEnd = rawName.indexOf(0);
  if (nameEnd === -1) nameEnd = rawName.length;
  if (nameLength < nameEnd) nameEnd = nameLength;
  const name = new TextDecoder().decode(rawName.subarray(0, Math.min(nameEnd, 40)));
  if (!name) return null;
  return {
    name,
    path: name,
    size: view.getUint32(base + 0x34, false),
    flagsAndLength,
    nameLength,
    consecutive: (flagsAndLength & 0x40) !== 0,
    isDir: (flagsAndLength & 0x80) !== 0,
    allocatedBlocks: u24le(bytes, base + 0x29),
    allocatedBlocksCopy: u24le(bytes, base + 0x2c),
    startingBlock: u24le(bytes, base + 0x2f),
    pathIndicator: view.getInt16(base + 0x32, false),
    updateTime: view.getUint32(base + 0x38, false),
    accessTime: view.getUint32(base + 0x3c, false),
  };
}

function buildPaths(entries) {
  const cache = new Map();
  const visiting = new Set();
  const pathOf = (index) => {
    if (cache.has(index)) return cache.get(index);
    const entry = entries[index];
    if (!entry) return "";
    if (visiting.has(index)) return entry.name;
    visiting.add(index);
    const parent = entry.pathIndicator;
    const path = parent >= 0 && parent < entries.length && parent !== index && entries[parent]
      ? `${pathOf(parent)}/${entry.name}`
      : entry.name;
    visiting.delete(index);
    cache.set(index, path);
    return path;
  };
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i]) entries[i].path = pathOf(i).replace(/^\/+/, "").replace(/\/+/g, "/").toLowerCase();
  }
}

/**
 * Opens an STFS package from a ByteSource.
 * Returns { magic, displayName, contentType, metadataVersion, headerSize,
 *   volume, files, findFile, readFile, readFileSlice, streamFile }.
 */
export async function openStfs(source) {
  if (!source || typeof source.read !== "function" || !Number.isFinite(source.size)) {
    throw new TypeError("openStfs needs a ByteSource with size and read(offset, length).");
  }
  if (source.size < 0x39d) throw new Error("This STFS package is too small for its header.");
  const headerLength = Math.min(source.size, 0x491);
  const header = await readExact(source, 0, headerLength);
  const magic = asciiAt(header, 0, 4);
  if (!STFS_MAGICS.includes(magic)) throw new Error("That isn't an STFS package.");

  const headerSize = u32be(header, 0x340);
  const contentType = u32be(header, 0x344);
  const metadataVersion = u32be(header, 0x348);
  const volume = parseVolumeDescriptor(header);
  const blockShift = stfsBlockShift(magic, headerSize, volume.blockSeparation);
  const dataBaseOffset = stfsDataBaseOffset(headerSize);
  const hashCache = new Map();

  async function readLogicalBlock(blockNum) {
    const backing = dataBlockToBackingBlock(blockNum, blockShift);
    return readExact(source, backingBlockToOffset(backing, dataBaseOffset), STFS_BLOCK_SIZE);
  }

  async function readHashBlockFor(logicalBlock) {
    const tableIndex = Math.floor(logicalBlock / STFS_BLOCKS_PER_L0);
    if (hashCache.has(tableIndex)) return hashCache.get(tableIndex);
    const baseBacking = tableIndex === 0
      ? 0
      : dataBlockToBackingBlock(tableIndex * STFS_BLOCKS_PER_L0, blockShift) - (1 << blockShift);
    const backing = baseBacking + activeTableCopyOffset();
    const bytes = await readExact(source, backingBlockToOffset(backing, dataBaseOffset), STFS_BLOCK_SIZE);
    hashCache.set(tableIndex, bytes);
    return bytes;
  }

  async function hashNextBlock(logicalBlock) {
    const hashBlock = await readHashBlockFor(logicalBlock);
    const offset = (logicalBlock % STFS_BLOCKS_PER_L0) * HASH_ENTRY_SIZE;
    return (hashBlock[offset + 21] << 16) | (hashBlock[offset + 22] << 8) | hashBlock[offset + 23];
  }

  // Reads the file table blocks (which are chained through the hash table,
  // not necessarily consecutive in the file).
  if (volume.fileTableBlockCount * STFS_BLOCK_SIZE > source.size) {
    throw new Error("STFS file table block count is larger than the package.");
  }
  const fileTableBlocks = [];
  const seenTableBlocks = new Set();
  let tableBlock = volume.fileTableBlockNumber;
  for (let i = 0; i < volume.fileTableBlockCount; i += 1) {
    if (seenTableBlocks.has(tableBlock)) throw new Error("STFS file table block chain has a cycle.");
    seenTableBlocks.add(tableBlock);
    fileTableBlocks.push(tableBlock);
    if (i + 1 < volume.fileTableBlockCount) {
      const next = await hashNextBlock(tableBlock);
      if (next === 0xffffff) throw new Error("STFS file table chain ends early.");
      tableBlock = next;
    }
  }
  const rawEntries = [];
  for (const blockNum of fileTableBlocks) {
    const block = await readLogicalBlock(blockNum);
    const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
    for (let base = 0; base + FILE_TABLE_ENTRY_SIZE <= block.length; base += FILE_TABLE_ENTRY_SIZE) {
      const entry = parseFileTableEntry(block, view, base);
      if (entry) {
        if (!Number.isFinite(entry.size) || entry.size > source.size) {
          throw new Error("STFS file table entry size is larger than the package.");
        }
      }
      rawEntries.push(entry || null);
    }
  }
  buildPaths(rawEntries);
  const entries = rawEntries.filter(Boolean);
  const byPath = new Map();
  for (const entry of entries) {
    const key = entry.path;
    if (!byPath.has(key)) byPath.set(key, entry);
  }

  function findFile(path) {
    const key = String(path || "").replace(/^\/+/, "").replace(/\/+/g, "/").toLowerCase();
    return byPath.get(key) || null;
  }

  function resolveEntry(entryOrPath) {
    const entry = typeof entryOrPath === "string" ? findFile(entryOrPath) : entryOrPath;
    if (!entry) throw new Error(`STFS file not found: ${entryOrPath}`);
    return entry;
  }

  // Logical data blocks for file block indices firstIndex..lastIndex.
  async function collectBlocks(entry, firstIndex, lastIndex) {
    const blocks = [];
    if (entry.consecutive) {
      for (let i = firstIndex; i <= lastIndex; i += 1) blocks.push(entry.startingBlock + i);
      return blocks;
    }
    let block = entry.startingBlock;
    const seen = new Set();
    for (let i = 0; i <= lastIndex; i += 1) {
      if (seen.has(block)) throw new Error(`STFS block chain for ${entry.path} has a cycle.`);
      seen.add(block);
      if (i >= firstIndex) blocks.push(block);
      if (i < lastIndex) {
        const next = await hashNextBlock(block);
        if (next === 0xffffff) throw new Error(`STFS block chain for ${entry.path} ends early.`);
        block = next;
      }
    }
    return blocks;
  }

  // Group consecutive logical blocks whose backing blocks are also adjacent.
  function blocksToRuns(blocks, firstIndex) {
    const runs = [];
    let current = null;
    for (let i = 0; i < blocks.length; i += 1) {
      const logical = blocks[i];
      const backing = dataBlockToBackingBlock(logical, blockShift);
      if (current && backing === current.lastBacking + 1) {
        current.lastBacking = backing;
        current.count += 1;
      } else {
        current = {
          firstFileBlock: firstIndex + i,
          firstBacking: backing,
          lastBacking: backing,
          count: 1,
        };
        runs.push(current);
      }
    }
    return runs;
  }

  async function readRange(entry, start, length) {
    const fileSize = entry.size;
    if (!Number.isFinite(start) || start < 0) throw new RangeError("STFS read start must be non-negative.");
    const from = Math.min(start, fileSize);
    const to = Math.min(fileSize, from + Math.max(0, length));
    if (to <= from) return new Uint8Array(0);
    const firstIndex = Math.floor(from / STFS_BLOCK_SIZE);
    const lastIndex = Math.floor((to - 1) / STFS_BLOCK_SIZE);
    const blocks = await collectBlocks(entry, firstIndex, lastIndex);
    const runs = blocksToRuns(blocks, firstIndex);
    const out = new Uint8Array(to - from);
    for (const run of runs) {
      const runByteStart = run.firstFileBlock * STFS_BLOCK_SIZE;
      const bytes = await readExact(
        source,
        backingBlockToOffset(run.firstBacking, dataBaseOffset),
        run.count * STFS_BLOCK_SIZE
      );
      const copyStart = Math.max(from, runByteStart);
      const copyEnd = Math.min(to, runByteStart + run.count * STFS_BLOCK_SIZE);
      if (copyEnd > copyStart) {
        const sourceStart = copyStart - runByteStart;
        out.set(bytes.subarray(sourceStart, sourceStart + (copyEnd - copyStart)), copyStart - from);
      }
    }
    return out;
  }

  function readFile(entryOrPath, { maxBytes } = {}) {
    const entry = resolveEntry(entryOrPath);
    const length = maxBytes === undefined ? entry.size : Math.min(entry.size, Math.max(0, Number(maxBytes) || 0));
    return readRange(entry, 0, length);
  }

  function readFileSlice(entryOrPath, start, length) {
    const entry = resolveEntry(entryOrPath);
    return readRange(entry, start, length);
  }

  async function* streamFile(entryOrPath, { start = 0, chunkBlocks = 0 } = {}) {
    const entry = resolveEntry(entryOrPath);
    const fileSize = entry.size;
    if (!Number.isFinite(start) || start < 0) throw new RangeError("STFS stream start must be non-negative.");
    if (start >= fileSize) return;
    const firstIndex = Math.floor(start / STFS_BLOCK_SIZE);
    const lastIndex = Math.floor((fileSize - 1) / STFS_BLOCK_SIZE);
    const blocks = await collectBlocks(entry, firstIndex, lastIndex);
    let runs = blocksToRuns(blocks, firstIndex);
    if (Number.isFinite(chunkBlocks) && chunkBlocks > 0) {
      const split = [];
      for (const run of runs) {
        if (run.count <= chunkBlocks) {
          split.push(run);
          continue;
        }
        for (let offset = 0; offset < run.count; offset += chunkBlocks) {
          const count = Math.min(chunkBlocks, run.count - offset);
          split.push({
            firstFileBlock: run.firstFileBlock + offset,
            firstBacking: run.firstBacking + offset,
            lastBacking: run.firstBacking + offset + count - 1,
            count,
          });
        }
      }
      runs = split;
    }
    for (const run of runs) {
      const runByteStart = run.firstFileBlock * STFS_BLOCK_SIZE;
      const runByteEnd = runByteStart + run.count * STFS_BLOCK_SIZE;
      const from = Math.max(start, runByteStart);
      const to = Math.min(fileSize, runByteEnd);
      if (to <= from) continue;
      const bytes = await readExact(
        source,
        backingBlockToOffset(run.firstBacking, dataBaseOffset),
        run.count * STFS_BLOCK_SIZE
      );
      const offset = from - runByteStart;
      yield bytes.subarray(offset, offset + (to - from));
    }
  }

  return {
    magic,
    headerSize,
    contentType,
    metadataVersion,
    displayName: decodeDisplayName(header),
    volume: {
      ...volume,
      blockShift,
      dataBaseOffset,
    },
    files: entries,
    findFile,
    readFile,
    readFileSlice,
    streamFile,
  };
}
