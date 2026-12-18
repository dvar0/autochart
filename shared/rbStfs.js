// Xbox 360 STFS package reader ("CON ", "LIVE", "PIRS").
// Works over a random-access ByteSource { size, read(offset, length) }.
// Pure JavaScript, no Node APIs and no dependencies.

export const STFS_MAGICS = ["CON ", "LIVE", "PIRS"];
export const STFS_BLOCK_SIZE = 0x1000;
export const STFS_BLOCKS_PER_L0 = 0xAA;
export const STFS_BLOCKS_PER_L1 = 0xAA * 0xAA;
export const STFS_HEADER_SIZE = 0xad0e;
export const STFS_DATA_BASE = 0xb000;
export const RB3_TITLE_ID = 0x45410914;
// Safe pack ceiling below FAT32 / FATX's 4 GiB single-file limit.
export const STFS_MAX_PACK_BYTES = 4290000000;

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

// ---------- Xbox 360 STFS writer (Read-Only / Female Metadata v2) ----------

function writeU24le(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
}

function writeUtf16beSlot(bytes, offset, text, maxUnits) {
  const value = String(text ?? "");
  let units = 0;
  for (let i = 0; i < value.length && units < maxUnits; i += 1) {
    const code = value.charCodeAt(i);
    bytes[offset + units * 2] = code >>> 8;
    bytes[offset + units * 2 + 1] = code & 0xff;
    units += 1;
  }
  // The slot's remaining bytes stay zero (including the null terminator).
}

function asciiBytes(text, length) {
  const out = new Uint8Array(length);
  const value = String(text ?? "");
  for (let i = 0; i < length && i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code > 0x7f) throw new RangeError("STFS header text must be ASCII.");
    out[i] = code;
  }
  return out;
}

function fatDosTime(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.UTC(2020, 0, 1));
  const time = Number.isFinite(date.getTime()) ? date : new Date(Date.UTC(2020, 0, 1));
  const year = Math.max(1980, Math.min(2107, time.getUTCFullYear()));
  const month = time.getUTCMonth() + 1;
  const day = time.getUTCDate();
  const hour = time.getUTCHours();
  const minute = time.getUTCMinutes();
  const second = Math.floor(time.getUTCSeconds() / 2);
  const dateBits = ((year - 1980) << 9) | (month << 5) | day;
  const timeBits = (hour << 11) | (minute << 5) | second;
  return ((dateBits << 16) | timeBits) >>> 0;
}

function fileByteLength(file) {
  if (!file || typeof file.path !== "string") throw new TypeError("STFS file entries need a path.");
  if (file.data !== undefined) {
    if (!(file.data instanceof Uint8Array)) throw new TypeError("STFS file data must be a Uint8Array.");
    if (file.size !== undefined && Number(file.size) !== file.data.length) {
      throw new Error(`STFS file ${file.path} size does not match its data.`);
    }
    return file.data.length;
  }
  const size = Number(file.size);
  if (!Number.isInteger(size) || size < 0) {
    throw new TypeError(`STFS file ${file.path} needs data or a non-negative integer size.`);
  }
  return size;
}

function stfsNameBytes(segment, path) {
  if (typeof segment !== "string" || !segment.length) throw new Error(`Invalid STFS path segment in ${path}.`);
  if (segment === "." || segment === ".." || segment.includes("\\")) {
    throw new Error(`Invalid STFS path segment in ${path}.`);
  }
  if (segment.length > 40) throw new RangeError(`STFS filename segment is longer than 40 bytes: ${segment}`);
  const bytes = new Uint8Array(segment.length);
  for (let i = 0; i < segment.length; i += 1) {
    const code = segment.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) throw new RangeError(`STFS filename must be printable ASCII: ${segment}`);
    bytes[i] = code;
  }
  return bytes;
}

/**
 * Plans an STFS package's directory/file table and logical block layout.
 * `files` is [{ path, data? , size?, stream? }]. Returns
 * { entries, files, fileTableBlockCount, totalAllocatedBlockCount,
 *   backingBlockCount, hashTables }.
 */
export function layoutStfsBlocks(filesInput) {
  const files = Array.from(filesInput || []);
  const sizes = files.map(fileByteLength);
  const dirs = new Map();
  const dirOrder = [];
  const fileItems = [];
  const ensureDir = (dirPath) => {
    if (dirs.has(dirPath)) return dirs.get(dirPath);
    const slash = dirPath.lastIndexOf("/");
    const parentPath = slash < 0 ? "" : dirPath.slice(0, slash);
    const name = slash < 0 ? dirPath : dirPath.slice(slash + 1);
    if (parentPath) ensureDir(parentPath);
    const item = {
      isDir: true,
      name,
      path: dirPath,
      parentPath,
      parent: parentPath ? dirs.get(parentPath) : null,
      children: [],
      parentIndex: -1,
    };
    stfsNameBytes(name, dirPath);
    dirs.set(dirPath, item);
    dirOrder.push(item);
    return item;
  };

  files.forEach((file, index) => {
    const raw = String(file.path || "").replace(/^\/+/, "");
    const parts = raw.split("/");
    if (!raw || parts.some((part) => !part)) throw new Error(`Invalid STFS path: ${file.path}`);
    parts.forEach((part) => stfsNameBytes(part, raw));
    const name = parts[parts.length - 1];
    const dirPath = parts.slice(0, -1).join("/");
    const parent = dirPath ? ensureDir(dirPath) : null;
    const key = raw.toLowerCase();
    if (fileItems.some((item) => item.key === key) || dirOrder.some((item) => item.path.toLowerCase() === key)) {
      throw new Error(`Duplicate STFS path: ${file.path}`);
    }
    fileItems.push({
      isDir: false,
      key,
      name,
      path: raw,
      dirPath,
      parent,
      inputIndex: index,
      size: sizes[index],
    });
  });

  // Directories breadth-first, siblings sorted deterministically by name
  // (songs, then songs/<short>..., then songs/<short>/gen...).
  const entries = [];
  const dirIndex = new Map();
  const allDirs = [...dirs.values()].sort((a, b) => a.path.localeCompare(b.path));
  const roots = allDirs.filter((dir) => !dir.parentPath);
  const queue = [...roots];
  for (let at = 0; at < queue.length; at += 1) {
    const dir = queue[at];
    const parentIndex = dir.parentPath ? dirIndex.get(dir.parentPath) : -1;
    const index = entries.length;
    dirIndex.set(dir.path, index);
    entries.push({
      isDir: true,
      name: dir.name,
      path: dir.path,
      parentIndex,
      startingBlock: 0,
      allocatedBlocks: 0,
      allocatedBlocksCopy: 0,
      fileSize: 0,
      consecutive: false,
      sourceIndex: -1,
    });
    const children = allDirs.filter((child) => child.parentPath === dir.path).sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) queue.push(child);
  }

  const fileTableBlockCount = Math.max(1, Math.ceil((entries.length + fileItems.length) / 64));
  let nextLogical = fileTableBlockCount;
  const layoutFiles = fileItems.map((item) => {
    if (item.size > 0xffffffff) {
      throw Object.assign(new RangeError(`STFS file ${item.path} is larger than 4 GiB.`), { code: "RB_PACK_TOO_LARGE" });
    }
    const allocatedBlocks = Math.ceil(item.size / STFS_BLOCK_SIZE);
    const startingBlock = allocatedBlocks ? nextLogical : 0;
    nextLogical += allocatedBlocks;
    const parentIndex = item.dirPath ? dirIndex.get(item.dirPath) : -1;
    if (item.dirPath && parentIndex === undefined) throw new Error(`Missing STFS directory for ${item.path}.`);
    const entryIndex = entries.length;
    entries.push({
      isDir: false,
      name: item.name,
      path: item.path,
      parentIndex,
      startingBlock,
      allocatedBlocks,
      allocatedBlocksCopy: allocatedBlocks,
      fileSize: item.size,
      consecutive: true,
      sourceIndex: item.inputIndex,
    });
    return {
      path: item.path,
      inputIndex: item.inputIndex,
      size: item.size,
      entryIndex,
      startingBlock,
      allocatedBlocks,
    };
  });
  if (entries.length > fileTableBlockCount * 64) throw new Error("STFS file table overflow.");
  const totalAllocatedBlockCount = nextLogical;
  const backingBlockCount = dataBlockToBackingBlock(totalAllocatedBlockCount - 1, 0) + 1;
  const l0Count = Math.ceil(totalAllocatedBlockCount / STFS_BLOCKS_PER_L0);
  const l1Count = totalAllocatedBlockCount > STFS_BLOCKS_PER_L0
    ? Math.ceil(l0Count / STFS_BLOCKS_PER_L0)
    : 0;
  const l2Count = totalAllocatedBlockCount > STFS_BLOCKS_PER_L1 ? 1 : 0;
  if (l1Count > STFS_BLOCKS_PER_L0) {
    throw new RangeError("STFS packages larger than the L2 hash table range are not supported.");
  }
  const l0Backing = Array.from({ length: l0Count }, (_, t) =>
    t === 0 ? 0 : dataBlockToBackingBlock(t * STFS_BLOCKS_PER_L0, 0) - 1);
  const l1Backing = Array.from({ length: l1Count }, (_, u) =>
    u === 0 ? STFS_BLOCKS_PER_L0 + 1 : dataBlockToBackingBlock(u * STFS_BLOCKS_PER_L1, 0) - 2);
  const l2Backing = l2Count ? [dataBlockToBackingBlock(STFS_BLOCKS_PER_L1, 0) - 3] : [];
  if (entries.length > 0x7fff) {
    throw Object.assign(new RangeError("STFS package has too many directory/file entries."), { code: "RB_PACK_TOO_LARGE" });
  }
  if (fileTableBlockCount > 0xffff) {
    throw Object.assign(new RangeError("STFS file table has too many blocks."), { code: "RB_PACK_TOO_LARGE" });
  }
  if (totalAllocatedBlockCount > 0xfffffe) {
    throw Object.assign(new RangeError("STFS package has too many data blocks."), { code: "RB_PACK_TOO_LARGE" });
  }
  const totalSize = STFS_DATA_BASE + backingBlockCount * STFS_BLOCK_SIZE;
  if (totalSize > STFS_MAX_PACK_BYTES) {
    throw Object.assign(new RangeError("Rock Band 3 package is too large for a single STFS file."), { code: "RB_PACK_TOO_LARGE" });
  }
  return {
    entries,
    files: layoutFiles,
    fileTableBlockCount,
    totalAllocatedBlockCount,
    backingBlockCount,
    hashTables: {
      l0Count,
      l1Count,
      l2Count,
      l0Backing,
      l1Backing,
      l2Backing,
    },
  };
}

// --- pure-JS SHA-1 (incremental) ---

function createSha1() {
  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const block = new Uint8Array(64);
  let blockLength = 0;
  let totalBytes = 0;
  const w = new Uint32Array(80);

  function compress(bytes, offset) {
    for (let i = 0; i < 16; i += 1) {
      const at = offset + i * 4;
      w[i] = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    }
    for (let i = 16; i < 80; i += 1) {
      const v = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (v << 1) | (v >>> 31);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i += 1) {
      let f;
      let k;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  function update(data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    totalBytes += bytes.length;
    let at = 0;
    if (blockLength) {
      const take = Math.min(64 - blockLength, bytes.length);
      block.set(bytes.subarray(0, take), blockLength);
      blockLength += take;
      at += take;
      if (blockLength === 64) {
        compress(block, 0);
        blockLength = 0;
      }
    }
    while (at + 64 <= bytes.length) {
      compress(bytes, at);
      at += 64;
    }
    if (at < bytes.length) {
      block.set(bytes.subarray(at), 0);
      blockLength = bytes.length - at;
    }
    return api;
  }

  function digest() {
    const bitHigh = Math.floor(totalBytes / 0x20000000) >>> 0;
    const bitLow = (totalBytes * 8) >>> 0;
    const tail = new Uint8Array(blockLength < 56 ? 64 : 128);
    tail.set(block.subarray(0, blockLength), 0);
    tail[blockLength] = 0x80;
    const lengthAt = tail.length - 8;
    tail[lengthAt] = bitHigh >>> 24;
    tail[lengthAt + 1] = (bitHigh >>> 16) & 0xff;
    tail[lengthAt + 2] = (bitHigh >>> 8) & 0xff;
    tail[lengthAt + 3] = bitHigh & 0xff;
    tail[lengthAt + 4] = bitLow >>> 24;
    tail[lengthAt + 5] = (bitLow >>> 16) & 0xff;
    tail[lengthAt + 6] = (bitLow >>> 8) & 0xff;
    tail[lengthAt + 7] = bitLow & 0xff;
    compress(tail, 0);
    if (tail.length > 64) compress(tail, 64);
    const out = new Uint8Array(20);
    const values = [h0, h1, h2, h3, h4];
    values.forEach((value, index) => {
      out[index * 4] = value >>> 24;
      out[index * 4 + 1] = (value >>> 16) & 0xff;
      out[index * 4 + 2] = (value >>> 8) & 0xff;
      out[index * 4 + 3] = value & 0xff;
    });
    return out;
  }

  const api = { update, digest };
  return api;
}

function sha1Bytes(bytes) {
  return createSha1().update(bytes).digest();
}

function fillFileTable(layout, timestamp) {
  const table = new Uint8Array(layout.fileTableBlockCount * STFS_BLOCK_SIZE);
  const view = new DataView(table.buffer);
  layout.entries.forEach((entry, index) => {
    const base = index * FILE_TABLE_ENTRY_SIZE;
    const nameBytes = stfsNameBytes(entry.name, entry.path);
    table.set(nameBytes, base);
    table[base + 0x28] = (nameBytes.length & 0x3f) | (entry.isDir ? 0x80 : 0x40);
    writeU24le(table, base + 0x29, entry.allocatedBlocks);
    writeU24le(table, base + 0x2c, entry.allocatedBlocksCopy);
    writeU24le(table, base + 0x2f, entry.startingBlock);
    view.setInt16(base + 0x32, entry.parentIndex, false);
    view.setUint32(base + 0x34, entry.fileSize, false);
    view.setUint32(base + 0x38, timestamp, false);
    view.setUint32(base + 0x3c, timestamp, false);
  });
  return table;
}

function buildStfsHeaderBytes({ metadata, layout, topHashTableHash }) {
  const header = new Uint8Array(STFS_DATA_BASE);
  const view = new DataView(header.buffer);
  const putAscii = (offset, text, length) => header.set(asciiBytes(text, length), offset);
  putAscii(0, "CON ", 4);
  view.setUint16(0x04, 0x01a8, false);
  // consoleId (0x06..0x0A) zero
  putAscii(0x0b, metadata.partNumber || "", 20);
  header[0x1f] = Number.isInteger(metadata.consoleType) ? metadata.consoleType : 2;
  putAscii(0x20, metadata.certDate || "01-01-10", 8);
  view.setUint32(0x28, 0x00010001, false);
  // publicModulus (0x2C..0xAB), certSignature (0xAC..0x1AB), signature (0x1AC..0x22B) zero
  header.set([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00], 0x22c);
  // headerHash at 0x32C is written last.
  view.setUint32(0x340, STFS_HEADER_SIZE, false);
  view.setUint32(0x344, metadata.contentType ?? 1, false);
  view.setUint32(0x348, metadata.metadataVersion ?? 2, false);
  const contentSize = layout.backingBlockCount * STFS_BLOCK_SIZE;
  const high = Math.floor(contentSize / 0x100000000);
  const low = contentSize >>> 0;
  view.setUint32(0x34c, high, false);
  view.setUint32(0x350, low, false);
  view.setUint32(0x354, 0, false);
  view.setUint32(0x358, 0, false);
  view.setUint32(0x35c, 0, false);
  view.setUint32(0x360, metadata.titleId ?? RB3_TITLE_ID, false);
  // 0x364 platform, executableType, discNumber, discInSet zero
  view.setUint32(0x368, 0, false);
  // 0x36C consoleId (5) and 0x371 profileId (8) zero
  header[0x379] = 0x24;
  header[0x37a] = 0;
  header[0x37b] = 1;
  header[0x37c] = layout.fileTableBlockCount & 0xff;
  header[0x37d] = (layout.fileTableBlockCount >>> 8) & 0xff;
  header[0x37e] = 0;
  header[0x37f] = 0;
  header[0x380] = 0;
  header.set(topHashTableHash, 0x381);
  view.setUint32(0x395, layout.totalAllocatedBlockCount, false);
  view.setUint32(0x399, 0, false);
  // 0x39D..0x3AD dataFileCount / combined size / descriptor type zero
  writeUtf16beSlot(header, 0x0411, metadata.displayName ?? "", 127);
  writeUtf16beSlot(header, 0x0d11, metadata.displayDescription ?? "Exported from Autochart", 127);
  writeUtf16beSlot(header, 0x1611, metadata.publisherName ?? "", 63);
  writeUtf16beSlot(header, 0x1691, metadata.titleName ?? "Rock Band 3", 63);
  header[0x1711] = metadata.transferFlags ?? 0xc0;
  const thumbnail = metadata.thumbnail instanceof Uint8Array ? metadata.thumbnail : new Uint8Array(0);
  const titleThumbnail = metadata.titleThumbnail instanceof Uint8Array ? metadata.titleThumbnail : new Uint8Array(0);
  if (thumbnail.length > 0x4000) throw new RangeError("STFS thumbnail is larger than 0x4000 bytes.");
  if (titleThumbnail.length > 0x4000) throw new RangeError("STFS title thumbnail is larger than 0x4000 bytes.");
  view.setUint32(0x1712, thumbnail.length, false);
  view.setUint32(0x1716, titleThumbnail.length, false);
  header.set(thumbnail, 0x171a);
  header.set(titleThumbnail, 0x571a);
  // Metadata v2 extended area (0x971A..0xAD0D) and padding to 0xB000 stay zero.
  header.set(sha1Bytes(header.subarray(0x344, STFS_DATA_BASE)), 0x32c);
  return header;
}

function fileBlockStream(file, size, onMismatch) {
  const blockSize = STFS_BLOCK_SIZE;
  if (file.data !== undefined) {
    return (async function* dataBlocks() {
      for (let offset = 0; offset < size; offset += blockSize) {
        const block = new Uint8Array(blockSize);
        const end = Math.min(size, offset + blockSize);
        block.set(file.data.subarray(offset, end), 0);
        yield block;
      }
    })();
  }
  return (async function* streamedBlocks() {
    const source = file.stream ? file.stream() : file.chunks();
    const iterator = source[Symbol.asyncIterator] ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
    const block = new Uint8Array(blockSize);
    let filled = 0;
    let produced = 0;
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        const chunk = next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value);
        if (!chunk.length) continue;
        let at = 0;
        while (at < chunk.length) {
          const take = Math.min(blockSize - filled, chunk.length - at);
          block.set(chunk.subarray(at, at + take), filled);
          filled += take;
          produced += take;
          at += take;
          if (filled === blockSize) {
            yield block.slice();
            filled = 0;
          }
        }
        if (produced > size) {
          onMismatch(`STFS file ${file.path} streamed more bytes than its size.`);
          return;
        }
      }
    } finally {
      if (iterator.return) await iterator.return();
    }
    if (produced !== size) {
      onMismatch(`STFS file ${file.path} streamed ${produced} bytes, expected ${size}.`);
      return;
    }
    if (filled) {
      const last = new Uint8Array(blockSize);
      last.set(block.subarray(0, filled), 0);
      yield last;
    }
  })();
}

/**
 * Streams a Read-Only STFS package to a random-access sink
 * { prepare?(totalSize), write(offset, bytes) }. Files are [{ path, data }]
 * or [{ path, size, stream() }]. Metadata carries displayName, thumbnails
 * and the STFS fields the package needs. Returns a small result record.
 */
export async function writeStfs(sink, options = {}) {
  if (!sink || typeof sink.write !== "function") {
    throw new TypeError("writeStfs needs a sink with write(offset, bytes).");
  }
  const files = Array.from(options.files || []);
  const metadata = options.metadata || {};
  for (const file of files) {
    if (file.data === undefined && typeof file.stream !== "function" && typeof file.chunks !== "function") {
      throw new TypeError(`STFS file ${file.path} needs a stream of chunks.`);
    }
  }
  const layout = layoutStfsBlocks(files);
  const totalSize = STFS_DATA_BASE + layout.backingBlockCount * STFS_BLOCK_SIZE;
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
  const signal = options.signal || null;
  const abortError = () => {
    const error = new Error("Export canceled.");
    error.name = "AbortError";
    error.code = "ABORT_ERR";
    return error;
  };
  const checkAbort = () => {
    if (signal?.aborted) throw abortError();
  };
  checkAbort();
  await sink.prepare?.(totalSize);
  const timestamp = fatDosTime(metadata.timestamp);
  const table = fillFileTable(layout, timestamp);
  const { l0Count, l1Count, l0Backing, l1Backing, l2Backing } = layout.hashTables;
  const totalBlocks = layout.totalAllocatedBlockCount;
  const useL1 = totalBlocks > STFS_BLOCKS_PER_L0;
  const useL2 = totalBlocks > STFS_BLOCKS_PER_L1;
  let l0Buf = new Uint8Array(STFS_BLOCK_SIZE);
  let l1Buf = new Uint8Array(STFS_BLOCK_SIZE);
  const l2Buf = new Uint8Array(STFS_BLOCK_SIZE);
  let topHashTableHash = null;
  let streamError = null;

  const writeBacking = (backing, bytes) =>
    sink.write(STFS_DATA_BASE + backing * STFS_BLOCK_SIZE, bytes);

  const flushL2 = async () => {
    await writeBacking(l2Backing[0], l2Buf);
    topHashTableHash = sha1Bytes(l2Buf);
  };

  const flushL1 = async (u) => {
    await writeBacking(l1Backing[u], l1Buf);
    const l1Hash = sha1Bytes(l1Buf);
    if (!useL2) {
      topHashTableHash = l1Hash;
    } else {
      const entryAt = (u % STFS_BLOCKS_PER_L0) * HASH_ENTRY_SIZE;
      l2Buf.set(l1Hash, entryAt);
      // bytes 20..23 stay zero
    }
    l1Buf = new Uint8Array(STFS_BLOCK_SIZE);
  };

  let writtenBlocks = 0;
  const reportProgress = async (force = false) => {
    if (!onProgress) return;
    if (!force && writtenBlocks > 0 && writtenBlocks % STFS_BLOCKS_PER_L0 !== 0) return;
    await onProgress({ writtenBlocks, totalBlocks });
  };
  const flushL0 = async (t) => {
    checkAbort();
    await writeBacking(l0Backing[t], l0Buf);
    const l0Hash = sha1Bytes(l0Buf);
    if (!useL1) {
      topHashTableHash = l0Hash;
    } else {
      const entryAt = (t % STFS_BLOCKS_PER_L0) * HASH_ENTRY_SIZE;
      l1Buf.set(l0Hash, entryAt);
      // bytes 20..23 stay zero
      if (t % STFS_BLOCKS_PER_L0 === STFS_BLOCKS_PER_L0 - 1 || t === l0Count - 1) {
        await flushL1(Math.floor(t / STFS_BLOCKS_PER_L0));
      }
    }
    l0Buf = new Uint8Array(STFS_BLOCK_SIZE);
    await reportProgress();
  };

  const writeLogicalBlock = async (logicalBlock, bytes, nextBlock) => {
    checkAbort();
    await writeBacking(dataBlockToBackingBlock(logicalBlock, 0), bytes);
    writtenBlocks += 1;
    const hash = sha1Bytes(bytes);
    const slot = logicalBlock % STFS_BLOCKS_PER_L0;
    const entryAt = slot * HASH_ENTRY_SIZE;
    l0Buf.set(hash, entryAt);
    l0Buf[entryAt + 20] = 0x80;
    l0Buf[entryAt + 21] = (nextBlock >>> 16) & 0xff;
    l0Buf[entryAt + 22] = (nextBlock >>> 8) & 0xff;
    l0Buf[entryAt + 23] = nextBlock & 0xff;
    if (slot === STFS_BLOCKS_PER_L0 - 1 || logicalBlock === totalBlocks - 1) {
      await flushL0(Math.floor(logicalBlock / STFS_BLOCKS_PER_L0));
    }
  };

  let logical = 0;
  for (let i = 0; i < layout.fileTableBlockCount; i += 1) {
    const block = table.subarray(i * STFS_BLOCK_SIZE, (i + 1) * STFS_BLOCK_SIZE);
    const next = i + 1 < layout.fileTableBlockCount ? logical + 1 : 0xffffff;
    await writeLogicalBlock(logical, block, next);
    logical += 1;
  }

  for (const fileLayout of layout.files) {
    if (!fileLayout.allocatedBlocks) continue;
    const file = files[fileLayout.inputIndex];
    let blockIndex = 0;
    for await (const block of fileBlockStream(file, fileLayout.size, (message) => {
      streamError = new Error(message);
    })) {
      if (streamError) break;
      const blockLogical = fileLayout.startingBlock + blockIndex;
      const next = blockIndex + 1 < fileLayout.allocatedBlocks ? blockLogical + 1 : 0xffffff;
      await writeLogicalBlock(blockLogical, block, next);
      blockIndex += 1;
    }
    if (streamError) throw streamError;
    if (blockIndex !== fileLayout.allocatedBlocks) {
      throw new Error(`STFS file ${file.path} ended early.`);
    }
    logical += blockIndex;
  }
  if (logical !== totalBlocks) throw new Error("STFS logical block count does not match the layout.");
  if (useL2) {
    if (Math.floor((l1Count - 1) / STFS_BLOCKS_PER_L0) !== 0) {
      throw new RangeError("STFS packages need more than one L2 hash block.");
    }
    await flushL2();
  }
  checkAbort();
  if (!topHashTableHash) throw new Error("STFS hash tables were not completed.");
  await reportProgress(true);

  const header = buildStfsHeaderBytes({ metadata, layout, topHashTableHash });
  await sink.write(0, header);
  return {
    totalSize,
    headerHash: header.slice(0x32c, 0x340),
    topHashTableHash,
    totalAllocatedBlockCount: totalBlocks,
    backingBlockCount: layout.backingBlockCount,
    layout,
  };
}

/** In-memory STFS package builder (small packages/tests). */
export async function buildStfs(options = {}) {
  let out = null;
  const sink = {
    prepare(totalSize) {
      out = new Uint8Array(totalSize);
    },
    write(offset, bytes) {
      out.set(bytes, offset);
    },
  };
  await writeStfs(sink, options);
  return out;
}
