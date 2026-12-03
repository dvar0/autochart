#!/usr/bin/env node
// Windowed stem stream contract: for a streaming (long) song, a stem stream
// fed by decoded windows (windowedSong.js) plus the mask precomputed in a
// worker (stemGains.js, Uint16 per band and frame) must render the same audio
// as the whole-array + full-powers path (createStemStream + stemPowers),
// within float tolerance, at several start offsets including across chunk
// boundaries — and a render that hits a not-yet-decoded chunk must read
// silence and count the miss instead of throwing.
// Run with node scripts/test-stem-stream-windows.cjs.
"use strict";

const assert = require("node:assert/strict");

(async () => {
  const { createStemStream, STREAM_RATE } = await import("../src/pages/generate/stemStream.js");
  const { createWindowedSong } = await import("../src/pages/generate/windowedSong.js");
  const { computeStemGains } = await import("../src/pages/generate/stemGains.js");
  const { encodeMelTables, decodeMelTables } = await import("../engine/lib/onnx/melTables.mjs");
  const { stemPowers } = await import("../shared/stemTables.js");

  // Deterministic pseudo-random song: 20 s stereo at 44.1 kHz.
  const RATE = STREAM_RATE;
  const seconds = 20;
  const len = seconds * RATE;
  let seed = 123456789;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const left = new Float32Array(len);
  const right = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    const t = i / RATE;
    left[i] = 0.4 * Math.sin(2 * Math.PI * 220 * t) + 0.2 * Math.sin(2 * Math.PI * 331 * t) + (rand() - 0.5) * 0.3;
    right[i] = 0.4 * Math.sin(2 * Math.PI * 277 * t) + 0.2 * Math.sin(2 * Math.PI * 415 * t) + (rand() - 0.5) * 0.3;
  }
  const leadIn = Math.round(0.5 * RATE); // the separation's lead-in, in samples

  // Fake separation tables with a fold (piano inside "other"), as an
  // htdemucs recipe would store them.
  const nMels = 16;
  // Sized like a real separation's tables: the frames cover the whole padded
  // song, so the overlap-add normalization is full everywhere.
  const nFrames = Math.ceil((leadIn + len) / 1024) + 2;
  const channels = ["drums", "bass", "vocals", "guitar", "other", "piano"];
  const recipe = "transcriber-mel-80+other=other&piano";
  const peak = 40;
  const mels = {};
  for (const name of channels) {
    const mel = new Float32Array(nMels * nFrames);
    for (let i = 0; i < mel.length; i += 1) mel[i] = peak - 80 + rand() * 80;
    mels[name] = { mel, nMels, nFrames };
  }
  const tables = {
    recipe,
    channels,
    samples: leadIn + len,
    peak,
    mels,
  };
  // Round like the engine does, then encode (gzip) and decode back.
  const { roundMelTables } = await import("../engine/lib/onnx/melTables.mjs");
  const rounded = roundMelTables(mels, { recipe, channels, samples: leadIn + len });
  const compressed = await encodeMelTables(rounded);
  const decoded = await decodeMelTables(compressed);
  const rowIds = ["other", "drums", "bass", "vocals"];

  const interleaved = new Float32Array(len * 2);
  for (let i = 0; i < len; i += 1) {
    interleaved[2 * i] = left[i];
    interleaved[2 * i + 1] = right[i];
  }

  function windowedSource({ chunkSeconds = 2, keepChunks = 4, delay = false } = {}) {
    return createWindowedSong({
      rate: RATE,
      durationSamples: len,
      chunkSeconds,
      keepChunks,
      decodeWindow: (start, count) => {
        const slice = interleaved.slice(2 * start, 2 * (start + count));
        return delay ? new Promise((resolve) => setTimeout(() => resolve(slice), 30)) : Promise.resolve(slice);
      },
    });
  }

  // Renders the whole stream from `start` in engine-sized chunks, letting the
  // prefetch promises settle between chunks (as the pump's timer does).
  async function renderAll(stream) {
    const outL = [];
    const outR = [];
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const count = 8192;
      const { left: l, right: r } = stream.render(count);
      let any = false;
      for (let i = 0; i < count; i += 1) {
        if (stream.position - count + i >= 0 && l[i] !== 0) any = true;
      }
      outL.push(l);
      outR.push(r);
      if (stream.position >= stream.total) break;
      if (!any && stream.position >= stream.total) break;
    }
    const total = outL.reduce((sum, a) => sum + a.length, 0);
    const L = new Float32Array(total);
    const R = new Float32Array(total);
    let at = 0;
    for (const a of outL) { L.set(a, at); at += a.length; }
    at = 0;
    for (const a of outR) { R.set(a, at); at += a.length; }
    return { left: L, right: R };
  }

  const heardSets = [["vocals"], ["other"], ["other", "drums"], ["drums", "bass", "vocals"]];
  const starts = [0, Math.round(1.0 * RATE), 2 * 88200, Math.round(5.37 * RATE), Math.round(18.9 * RATE)];
  for (const heard of heardSets) {
    const powers = stemPowers(decoded, rowIds);
    const { gains } = await computeStemGains(compressed, rowIds, heard);
    assert.equal(gains.length, nMels * nFrames);
    for (const start of starts) {
      const ref = createStemStream({ song: { left, right }, leadIn, powers, heard, start });
      const refOut = await renderAll(ref);
      const source = windowedSource();
      const win = createStemStream({ source, durationSamples: len, leadIn, gains: { nMels, nFrames, data: gains }, heard, start });
      if (win.ready) await win.ready;
      const winOut = await renderAll(win);
      assert.equal(winOut.left.length, refOut.left.length, `length at start ${start} for ${heard}`);
      let maxDiff = 0;
      for (let i = 0; i < refOut.left.length; i += 1) {
        maxDiff = Math.max(maxDiff, Math.abs(refOut.left[i] - winOut.left[i]), Math.abs(refOut.right[i] - winOut.right[i]));
      }
      assert.ok(maxDiff <= 1e-4, `windowed+gains vs whole+powers for ${heard.join("+")} at ${start}: max diff ${maxDiff}`);
      assert.equal(win.misses, 0, `no missing-chunk reads while prefetched (${heard} @ ${start})`);
    }
  }

  // A render whose chunk isn't decoded yet reads silence and counts misses;
  // a fresh stream opened once the window has landed renders the stem exactly
  // (that's what a seek does: GameEngine waits for readyAt, then opens).
  {
    const heard = ["vocals"];
    const powers = stemPowers(decoded, rowIds);
    const { gains } = await computeStemGains(compressed, rowIds, heard);
    const source = windowedSource({ delay: true });
    const start = Math.round(3.1 * RATE);
    const cold = createStemStream({ source, durationSamples: len, leadIn, gains: { nMels, nFrames, data: gains }, heard, start });
    assert.ok(cold.ready, "ready promise while the window decodes");
    const early = cold.render(8192); // chunk not there yet
    assert.ok(cold.misses > 0, "missing chunk counted");
    let earlyNonZero = 0;
    for (let i = 0; i < early.left.length; i += 1) if (early.left[i] !== 0 || early.right[i] !== 0) earlyNonZero += 1;
    assert.equal(earlyNonZero, 0, "missing chunk renders silence");
    await cold.ready;
    const ref = createStemStream({ song: { left, right }, leadIn, powers, heard, start });
    const win = createStemStream({ source, durationSamples: len, leadIn, gains: { nMels, nFrames, data: gains }, heard, start });
    assert.equal(win.ready, null, "window already decoded: readyAt is null");
    const refOut = await renderAll(ref);
    const winOut = await renderAll(win);
    let maxDiff = 0;
    for (let i = 0; i < refOut.left.length; i += 1) {
      maxDiff = Math.max(maxDiff, Math.abs(refOut.left[i] - winOut.left[i]), Math.abs(refOut.right[i] - winOut.right[i]));
    }
    assert.ok(maxDiff <= 1e-4, `recovered after the window landed: max diff ${maxDiff}`);
  }

  // The mix (nothing heard) passes the windowed samples through unchanged.
  {
    const source = windowedSource();
    const win = createStemStream({ source, durationSamples: len, leadIn, heard: null, start: Math.round(2.5 * RATE) });
    if (win.ready) await win.ready;
    const out = await renderAll(win);
    const start = Math.round(2.5 * RATE);
    let maxDiff = 0;
    for (let i = 0; i < out.left.length; i += 1) {
      const songIndex = start + i - leadIn; // stream position is on the padded timeline
      const l = songIndex >= 0 && songIndex < len ? left[songIndex] : 0;
      maxDiff = Math.max(maxDiff, Math.abs(out.left[i] - l));
    }
    assert.ok(maxDiff === 0, `mix pass-through exact (diff ${maxDiff})`);
  }

  // The stage's stem graph from one streaming pass (scanStemPower, only the
  // picked stems summed) matches the one built from the full powers, folds
  // and the mix included.
  {
    const { scanStemPower } = await import("../src/pages/generate/stemGains.js");
    const { buildStemGraph, stemGraphFromPower } = await import("../src/highway/stemGraph.js");
    const allRows = ["other", "piano", "drums", "bass", "vocals", "guitar"];
    const powers = stemPowers(decoded, allRows);
    for (const ids of [["vocals"], ["piano"], ["other"], ["other", "drums"], ["mix"]]) {
      const ref = buildStemGraph(powers, ids);
      const { nMels: m, nFrames: f, heard } = await scanStemPower(compressed, allRows, ids);
      const got = stemGraphFromPower(heard, m, f);
      let levelDiff = 0;
      let onsetDiff = 0;
      for (let i = 0; i < ref.nFrames; i += 1) {
        levelDiff = Math.max(levelDiff, Math.abs(ref.level[i] - got.level[i]));
        onsetDiff = Math.max(onsetDiff, Math.abs(ref.onset[i] - got.onset[i]));
      }
      assert.equal(got.nFrames, ref.nFrames);
      assert.ok(levelDiff <= 1e-3 && onsetDiff <= 1e-3, `streamed graph for ${ids.join("+")}: level diff ${levelDiff}, onset diff ${onsetDiff}`);
    }
  }

  console.log("stem stream windows: windowed+gains matches whole+powers within 1e-4 at all starts, missing chunks read silence and are counted, mix passes through, streamed stem graphs match — passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
