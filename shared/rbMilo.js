// Minimal uncompressed Rock Band 3 .milo_xbox generator: an ObjectDir v28
// named "lipsync" holding one silent CharLipSync v1 per vocal part
// (song.lipsync, and part2/part3.lipsync for harmonies). Pure JavaScript, no
// Node APIs and no dependencies.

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

function charLipSyncBytes(frameCount) {
  const bytes = [
    ...u32be(1), // CharLipSync rev 1
    ...u32be(2), // Hmx::Object rev 2
    ...u32be(0), // type ""
    ...u32be(0), // props null
    0, // note
    ...u32be(1), // visemeCount
    ...stringBytes("Blink"),
    ...u32be(frameCount),
    ...u32be(frameCount),
  ];
  const head = Uint8Array.from(bytes);
  const out = new Uint8Array(head.length + frameCount + 4 + 4);
  out.set(head, 0);
  let at = head.length + frameCount;
  out.set(u32be(0), at); // propAnimCount
  at += 4;
  out.set(OBJECT_TERMINATOR, at);
  return out;
}

/**
 * Builds a minimal valid uncompressed .milo_xbox lipsync archive.
 * vocalParts is 1..3 (clamped); durationSec sets the 30 fps frame count.
 */
export function buildMinimalRbMilo({ durationSec = 0, vocalParts = 1 } = {}) {
  const parts = Math.max(1, Math.min(3, Math.floor(Number(vocalParts) || 1)));
  const entries = ["song.lipsync"];
  if (parts >= 2) entries.push("part2.lipsync");
  if (parts >= 3) entries.push("part3.lipsync");
  const seconds = Number(durationSec);
  const frameCount = Math.max(1, Math.min(36000, Math.ceil((Number.isFinite(seconds) && seconds > 0 ? seconds : 0) * 30)));
  const names = ["lipsync", ...entries];
  const stringTableBytes = names.reduce((sum, name) => sum + new TextEncoder().encode(name).length + 1, 0);
  const chunks = [];
  chunks.push(Uint8Array.from([
    ...u32be(OBJECTDIR_VERSION),
    ...stringBytes("ObjectDir"),
    ...stringBytes("lipsync"),
    ...u32be(2 * (1 + entries.length)),
    ...u32be(stringTableBytes),
    ...u32be(entries.length),
  ]));
  for (const name of entries) {
    chunks.push(Uint8Array.from([...stringBytes("CharLipSync"), ...stringBytes(name)]));
  }
  chunks.push(objectDirMetaBytes());
  chunks.push(Uint8Array.from(OBJECT_TERMINATOR));
  for (let i = 0; i < entries.length; i += 1) chunks.push(charLipSyncBytes(frameCount));
  const blockLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(MILO_DATA_OFFSET + blockLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, MILO_MAGIC, true);
  view.setUint32(4, MILO_DATA_OFFSET, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, blockLength, true);
  view.setUint32(16, blockLength, true);
  let at = MILO_DATA_OFFSET;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
