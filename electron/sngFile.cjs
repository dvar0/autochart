"use strict";

// .sng song files on disk (format: shared/sng.js): packing an exported song
// folder into one, replacing one safely, and taking a file back out. Files go
// through in chunks, so a long background video is never held in memory.

const crypto = require("crypto");
const fs = require("fs/promises");
const { createReadStream } = require("fs");
const path = require("path");
const { fsyncDirectory, fsyncHandle } = require("./fileSafety.cjs");
const { retryWindowsTransient } = require("./windowsFs.cjs");

const CHUNK_BYTES = 1024 * 1024;
// A .sng's index sits at its front. Ours take a few KB.
const MAX_HEAD_BYTES = 16 * 1024 * 1024;

// The identity of the .sng at `file`, or null when nothing is there.
async function sngFileState(file) {
  let stat;
  try {
    stat = await fs.lstat(file);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`"${path.basename(file)}" isn't a plain file, so it can't be replaced. Choose another name.`);
  }
  return { device: stat.dev, inode: stat.ino, size: stat.size, modified: stat.mtimeMs };
}

function sameFileState(left, right) {
  if (!left || !right) return left === right;
  return ["device", "inode", "size", "modified"].every((key) => left[key] === right[key]);
}

/** A .sng's metadata and file index (readSngIndex), without its file data. */
async function readSngFileIndex(file) {
  const { SngHeadTooShort, readSngIndex } = await import("../shared/sng.js");
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    for (let length = Math.min(size, 64 * 1024); ; length = Math.min(size, length * 4)) {
      const head = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(head, read, length - read, read);
        if (!bytesRead) break;
        read += bytesRead;
      }
      try {
        const index = readSngIndex(head.subarray(0, read));
        if (index.files.some((entry) => !(entry.offset + entry.size <= size))) {
          throw new Error("This .sng is cut short.");
        }
        return index;
      } catch (err) {
        if (!(err instanceof SngHeadTooShort)) throw err;
        if (read < length || length >= size || length >= MAX_HEAD_BYTES) throw new Error("This .sng is damaged.");
      }
    }
  } finally {
    await handle.close();
  }
}

// Writes the chunks to a new file and flushes it. The file is removed if
// anything fails.
async function writeNewFile(file, chunks) {
  const handle = await fs.open(file, "wx");
  let closed = false;
  try {
    for await (const chunk of chunks) {
      let written = 0;
      while (written < chunk.length) {
        written += (await handle.write(chunk, written, chunk.length - written)).bytesWritten;
      }
    }
    await fsyncHandle(handle);
    closed = true;
    await handle.close();
  } catch (err) {
    if (!closed) await handle.close().catch(() => {});
    await retryWindowsTransient(() => fs.rm(file, { force: true })).catch(() => {});
    throw err;
  }
}

/**
 * Packs a song folder's files into a .sng at `dest`: song.ini becomes its
 * metadata, every other file goes in as it is. It's written beside `dest` and
 * moved into place once complete, only if `dest` is still what `expected`
 * (sngFileState) says, so a failure leaves what was there.
 */
async function packSngFile(sourceDir, dest, expected) {
  const { iniToSngMetadata, streamSng } = await import("../shared/sng.js");
  const assertUnchanged = async () => {
    if (!sameFileState(expected, await sngFileState(dest))) {
      throw new Error(`"${path.basename(dest)}" changed while the song was being saved. Try again.`);
    }
  };
  let ini = "";
  const files = [];
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const file = path.join(sourceDir, entry.name);
    if (!entry.isFile()) throw new Error(`Can't put ${entry.name} in a .sng.`);
    if (entry.name === "song.ini") {
      ini = await fs.readFile(file, "utf8");
      continue;
    }
    files.push({
      name: entry.name,
      size: (await fs.stat(file)).size,
      chunks: () => createReadStream(file, { highWaterMark: CHUNK_BYTES }),
    });
  }
  const parent = path.dirname(dest);
  const temp = path.join(parent, `.autochart-sng-${process.pid}-${crypto.randomUUID()}.tmp`);
  await writeNewFile(temp, streamSng(iniToSngMetadata(ini), files));
  try {
    await assertUnchanged();
    await retryWindowsTransient(() => fs.rename(temp, dest), { verify: assertUnchanged });
  } catch (err) {
    await retryWindowsTransient(() => fs.rm(temp, { force: true })).catch(() => {});
    throw err;
  }
  await fsyncDirectory(parent);
}

/** Writes one file of the .sng at `source` to `dest`, which must not exist. */
async function extractSngFile(source, name, dest) {
  const { maskSngChunks } = await import("../shared/sng.js");
  const index = await readSngFileIndex(source);
  const entry = index.files.find((item) => item.name === name);
  if (!entry) throw new Error("That file isn't in the .sng.");
  const chunks = entry.size
    ? createReadStream(source, { start: entry.offset, end: entry.offset + entry.size - 1, highWaterMark: CHUNK_BYTES })
    : [];
  await writeNewFile(dest, maskSngChunks(chunks, index.mask));
  if ((await fs.stat(dest)).size !== entry.size) {
    await fs.rm(dest, { force: true });
    throw new Error("This .sng is cut short.");
  }
}

module.exports = { extractSngFile, packSngFile, readSngFileIndex, sngFileState };
