"use strict";

// Word by word, unit checks (no models): how sectionsOf groups lines
// with null and 0 ends, and the engine request keeping a null end null.
//
//   node engine/test/lyrics-align-unit.cjs

const assert = require("assert");

async function main() {
  const { sectionsOf } = await import("../lib/onnx/lyricsAlign.mjs");

  // Lines with no end (null), under 8 s apart: one section.
  const loose = [
    { start: 1, end: null, syllables: ["a"] },
    { start: 3.5, end: null, syllables: ["b"] },
    { start: 7, end: null, syllables: ["c"] },
  ];
  assert.strictEqual(sectionsOf(loose).length, 1, "null ends, small gaps: one section");

  // A gap over 8 s still starts a section.
  const gapped = [
    { start: 1, end: null, syllables: ["a"] },
    { start: 12, end: null, syllables: ["b"] },
  ];
  assert.strictEqual(sectionsOf(gapped).length, 2, "a gap over 8 s starts a section");

  // An end of 0 acts as a stamp that ends the line before the next one
  // starts, so every line becomes its own section. Requests never see it:
  // electron/engineManager.cjs alignLyricsRequest turns an end that isn't
  // past the line's start into null.
  const zeroed = [
    { start: 1, end: 0, syllables: ["a"] },
    { start: 2, end: 0, syllables: ["b"] },
    { start: 3, end: null, syllables: ["c"] },
  ];
  assert.strictEqual(sectionsOf(zeroed).length, 3, "end 0: each line is its own section");

  // The request keeps a null end null (Number(null) was 0, which ended every
  // line before it started).
  const engineManager = require("../../electron/engineManager.cjs");
  const plainObject = (value) => JSON.parse(JSON.stringify(value));
  const request = engineManager.__test.alignLyricsRequest(
    { lines: [{ start: 16.6, end: null, syllables: ["a"] }] },
    plainObject
  );
  assert.strictEqual(request.lines.length, 1);
  assert.strictEqual(request.lines[0].start, 16.6);
  assert.strictEqual(request.lines[0].end, null);

  console.log("lyrics-align-unit passed");
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
