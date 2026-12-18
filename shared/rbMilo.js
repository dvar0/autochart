// Minimal uncompressed Rock Band 3 .milo_xbox generator: an ObjectDir v28
// named "lipsync" holding one silent CharLipSync v1 per vocal part
// (song.lipsync, and part2/part3.lipsync for harmonies). Pure JavaScript, no
// Node APIs and no dependencies.

import { buildLipsyncPart, detectLipsyncLang } from "./rbLipsync.js";

const MILO_MAGIC = 0xcabedeaf;
const MILO_DATA_OFFSET = 0x810;
const OBJECTDIR_VERSION = 28;
const OBJECTDIR_REV = 27;
const OBJECT_TERMINATOR = [0xad, 0xde, 0xad, 0xde];

// Standard seven-viewport defaults carried in every ObjectDir rev 27 body
// (3x4 row-major float32 matrices, big-endian on disk).
const VIEWPORT_MATRICES = [
  [0.7071067690849304, -0.7071067690849304, 0, 0.5773502588272095, 0.5773502588272095, -0.5773502588272095, 0.40824827551841736, 0.40824827551841736, 0.8164965510368347, -443.4049987792969, -443.4049987792969, 443.4049987792969],
  [0, -1, 0, 1, 0, 0, 0, 0, 1, -768, 0, 0],
  [0, 1, 0, -1, 0, 0, 0, 0, 1, 768, 0, 0],
  [1, 0, 0, 0, 0, -1, 0, 1, 0, 0, 0, 768],
  [1, 0, 0, 0, 0, 1, 0, -1, 0, 0, 0, -768],
  [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, -768, 0],
  [-1, 0, 0, 0, -1, 0, 0, 0, 1, 0, 768, 0],
];

function u32be(value) {
  const n = value >>> 0;
  return [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function stringBytes(text) {
  const bytes = new TextEncoder().encode(String(text));
  return [...u32be(bytes.length), ...bytes];
}

function float32be(value) {
  const buffer = new ArrayBuffer(4);
  new DataView(buffer).setFloat32(0, value, false);
  return [...new Uint8Array(buffer)];
}

function objectDirMetaBytes() {
  const bytes = [
    ...u32be(OBJECTDIR_REV),
    ...u32be(2),
    ...u32be(0),
    ...u32be(0),
    ...u32be(0),
    ...u32be(VIEWPORT_MATRICES.length),
  ];
  for (const matrix of VIEWPORT_MATRICES) {
    if (matrix.length !== 12) throw new Error("Milo viewport matrix must have 12 values.");
    for (const value of matrix) bytes.push(...float32be(value));
  }
  bytes.push(...u32be(0)); // curViewport
  bytes.push(1); // inlineProxy
  for (let i = 0; i < 26; i += 1) bytes.push(0);
  return Uint8Array.from(bytes);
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

function u32beAt(view, offset) {
  return view.getUint32(offset, false);
}

function encodeCharLipSync({ visemeNames, frameCount, events }) {
  const frameChunks = [];
  let dataLen = 0;
  for (let f = 0; f < frameCount; f += 1) {
    const list = events[f] || [];
    if (list.length > 255) throw new Error("CharLipSync frame has too many events.");
    const bytes = new Uint8Array(1 + list.length * 2);
    bytes[0] = list.length;
    list.forEach((event, index) => {
      bytes[1 + index * 2] = event.index;
      bytes[2 + index * 2] = event.weight;
    });
    frameChunks.push(bytes);
    dataLen += bytes.length;
  }
  return concatBytes([
    Uint8Array.from([
      ...u32be(1), // CharLipSync rev 1
      ...u32be(2), // Hmx::Object rev 2
      ...stringBytes(""), // type
      ...u32be(0), // props null
      0, // note
      ...u32be(visemeNames.length),
      ...visemeNames.flatMap((name) => stringBytes(name)),
      ...u32be(frameCount),
      ...u32be(dataLen),
    ]),
    ...frameChunks,
    Uint8Array.from([...u32be(0), ...OBJECT_TERMINATOR]),
  ]);
}

function objectDirPrefix(entries) {
  const names = ["lipsync", ...entries];
  const stringTableBytes = names.reduce((sum, name) => sum + new TextEncoder().encode(name).length + 1, 0);
  const chunks = [
    Uint8Array.from([
      ...u32be(OBJECTDIR_VERSION),
      ...stringBytes("ObjectDir"),
      ...stringBytes("lipsync"),
      ...u32be(2 * (1 + entries.length)),
      ...u32be(stringTableBytes),
      ...u32be(entries.length),
    ]),
  ];
  for (const name of entries) chunks.push(Uint8Array.from([...stringBytes("CharLipSync"), ...stringBytes(name)]));
  chunks.push(objectDirMetaBytes());
  chunks.push(Uint8Array.from(OBJECT_TERMINATOR));
  return concatBytes(chunks);
}

function entriesForVocalParts(vocalParts) {
  const parts = Math.max(0, Math.min(3, Math.floor(Number(vocalParts) || 0)));
  if (parts <= 1) return ["song.lipsync"];
  if (parts === 2) return ["part2.lipsync", "song.lipsync"];
  return ["part2.lipsync", "part3.lipsync", "song.lipsync"];
}

/**
 * Builds an uncompressed .milo_xbox lipsync archive with animated CharLipSync
 * parts. `lines` is {lead, harm2, harm3}, each [{startMs, endMs, lyric,
 * lipsyncText}]; without notes (or vocalParts 0) the part is a silent Blink.
 */
export function buildRbMilo({ durationSec = 0, vocalParts = 1, lines = null, lang = "", silent = false } = {}) {
  const count = Math.max(0, Math.min(3, Math.floor(Number(vocalParts) || 0)));
  const entries = count <= 0 ? ["song.lipsync"] : entriesForVocalParts(count);
  const lineMap = lines && !Array.isArray(lines) ? lines : Array.isArray(lines) ? { lead: lines } : {};
  const allText = [...(lineMap.lead || []), ...(lineMap.harm2 || []), ...(lineMap.harm3 || [])]
    .map((line) => `${line?.lipsyncText ?? ""} ${line?.lyric ?? ""}`).join(" ");
  const resolvedLang = detectLipsyncLang(allText, lang);
  const seconds = Number(durationSec);
  const payloads = entries.map((name, index) => {
    const key = name === "song.lipsync" ? "lead" : name === "part2.lipsync" ? "harm2" : "harm3";
    const partLines = count <= 0 ? [] : (lineMap[key] || []);
    const part = buildLipsyncPart(partLines, {
      durationSec: seconds,
      partIndex: index,
      lang: resolvedLang,
      silent: silent || count <= 0 || !partLines.length,
    });
    return encodeCharLipSync(part);
  });
  const prefix = objectDirPrefix(entries);
  const blocks = payloads.map((payload, index) => (index === 0 ? concatBytes([prefix, payload]) : payload));
  const blockSizes = blocks.map((block) => block.length);
  const maxBlockSize = Math.max(...blockSizes);
  const header = new Uint8Array(MILO_DATA_OFFSET);
  const view = new DataView(header.buffer);
  view.setUint32(0, MILO_MAGIC, true);
  view.setUint32(4, MILO_DATA_OFFSET, true);
  view.setUint32(8, blocks.length, true);
  view.setUint32(12, maxBlockSize, true);
  blockSizes.forEach((size, index) => view.setUint32(16 + index * 4, size, true));
  return concatBytes([header, ...blocks]);
}

/**
 * Backwards-compatible silent archive: one Blink-only CharLipSync per vocal
 * part with empty frame events.
 */
export function buildMinimalRbMilo({ durationSec = 0, vocalParts = 1 } = {}) {
  return buildRbMilo({ durationSec, vocalParts, lines: null, silent: true });
}

function readStringAt(bytes, offset) {
  if (offset + 4 > bytes.length) throw new Error("Milo string length is out of bounds.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint32(offset, false);
  if (offset + 4 + length > bytes.length) throw new Error("Milo string extends beyond the block.");
  let value = "";
  for (let i = 0; i < length; i += 1) value += String.fromCharCode(bytes[offset + 4 + i]);
  return { value, next: offset + 4 + length };
}

/**
 * Parses an uncompressed lipsync .milo_xbox archive into its header,
 * ObjectDir metadata and CharLipSync parts (with decoded per-frame weights
 * and raw delta events).
 */
export function parseRbMilo(bytesInput) {
  const bytes = bytesInput instanceof Uint8Array ? bytesInput : new Uint8Array(bytesInput);
  if (bytes.length < MILO_DATA_OFFSET) throw new Error("Milo archive is too small.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== MILO_MAGIC) throw new Error(`Unsupported Milo magic 0x${magic.toString(16)}.`);
  const dataOffset = view.getUint32(4, true);
  if (dataOffset !== MILO_DATA_OFFSET) throw new Error(`Unsupported Milo data offset ${dataOffset}.`);
  const blockCount = view.getUint32(8, true);
  if (blockCount < 1 || blockCount > 3) throw new Error(`Unsupported Milo block count ${blockCount}.`);
  const maxBlockSize = view.getUint32(12, true);
  const blockSizes = Array.from({ length: blockCount }, (_, i) => view.getUint32(16 + i * 4, true));
  const blocks = [];
  let at = dataOffset;
  for (const size of blockSizes) {
    if (size <= 0 || at + size > bytes.length) throw new Error("Milo block size is out of bounds.");
    blocks.push(bytes.subarray(at, at + size));
    at += size;
  }
  // ObjectDir header in block 0.
  const b0 = blocks[0];
  const b0view = new DataView(b0.buffer, b0.byteOffset, b0.byteLength);
  let pos = 0;
  const version = u32beAt(b0view, pos); pos += 4;
  if (version !== OBJECTDIR_VERSION) throw new Error(`Unsupported ObjectDir version ${version}.`);
  const dirType = readStringAt(b0, pos); pos = dirType.next;
  const dirName = readStringAt(b0, pos); pos = dirName.next;
  const stringTableCount = u32beAt(b0view, pos); pos += 4;
  const stringTableBytes = u32beAt(b0view, pos); pos += 4;
  const entryCount = u32beAt(b0view, pos); pos += 4;
  const entries = [];
  for (let i = 0; i < entryCount; i += 1) {
    const type = readStringAt(b0, pos); pos = type.next;
    const name = readStringAt(b0, pos); pos = name.next;
    entries.push({ type: type.value, name: name.value });
  }
  const bodyLength = objectDirMetaBytes().length;
  if (pos + bodyLength + 4 > b0.length) throw new Error("ObjectDir body is truncated.");
  // Verify the fixed ObjectDir rev 27 body and terminator without interpreting matrices.
  const body = b0.subarray(pos, pos + bodyLength);
  const expectedBody = objectDirMetaBytes();
  for (let i = 0; i < bodyLength; i += 1) if (body[i] !== expectedBody[i]) throw new Error("ObjectDir rev 27 body mismatch.");
  pos += bodyLength;
  const dirTerminator = [...b0.subarray(pos, pos + 4)];
  if (dirTerminator.join(",") !== OBJECT_TERMINATOR.join(",")) throw new Error("ObjectDir terminator missing.");
  pos += 4;
  if (blockCount !== entries.length) throw new Error("Milo block count does not match ObjectDir entries.");

  const parts = [];
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
    const block = blocks[blockIndex];
    let off = blockIndex === 0 ? pos : 0;
    const bview = new DataView(block.buffer, block.byteOffset, block.byteLength);
    const rev = u32beAt(bview, off); off += 4;
    if (rev !== 1) throw new Error(`Unsupported CharLipSync rev ${rev}.`);
    const objRev = u32beAt(bview, off); off += 4;
    const type = readStringAt(block, off); off = type.next;
    const props = u32beAt(bview, off); off += 4;
    const note = block[off]; off += 1;
    const visemeCount = u32beAt(bview, off); off += 4;
    if (visemeCount > 36) throw new Error("CharLipSync has too many visemes.");
    const visemes = [];
    for (let i = 0; i < visemeCount; i += 1) {
      const value = readStringAt(block, off); off = value.next;
      visemes.push(value.value);
    }
    const frameCount = u32beAt(bview, off); off += 4;
    const dataLen = u32beAt(bview, off); off += 4;
    if (off + dataLen > block.length) throw new Error("CharLipSync frame data is truncated.");
    const endData = off + dataLen;
    const events = [];
    const frames = [];
    const state = new Array(visemeCount).fill(0);
    for (let f = 0; f < frameCount; f += 1) {
      if (off >= endData) throw new Error("CharLipSync frame stream ended early.");
      const count = block[off]; off += 1;
      const frameEvents = [];
      for (let e = 0; e < count; e += 1) {
        if (off + 2 > endData) throw new Error("CharLipSync event is truncated.");
        const index = block[off]; const weight = block[off + 1]; off += 2;
        if (index >= visemeCount) throw new Error("CharLipSync event viseme is out of range.");
        state[index] = weight;
        frameEvents.push({ index, viseme: visemes[index], weight });
      }
      events.push(frameEvents);
      frames.push(state.map((weight, index) => [visemes[index], weight]).filter(([, weight]) => weight > 0));
    }
    if (off !== endData) throw new Error("CharLipSync frame data length mismatch.");
    const propAnimCount = u32beAt(bview, off); off += 4;
    const terminator = [...block.subarray(off, off + 4)];
    if (terminator.join(",") !== OBJECT_TERMINATOR.join(",")) throw new Error("CharLipSync terminator missing.");
    off += 4;
    if (off !== block.length) throw new Error("CharLipSync payload has trailing bytes.");
    parts.push({
      name: entries[blockIndex].name,
      rev, objRev, type: type.value, props, note,
      visemes, frameCount, dataLen, events, frames, propAnimCount,
    });
  }
  return {
    magic, dataOffset, blockCount, maxBlockSize, blockSizes,
    objectDir: {
      version, type: dirType.value, name: dirName.value,
      stringTableCount, stringTableBytes, entryCount, entries,
    },
    parts,
  };
}
