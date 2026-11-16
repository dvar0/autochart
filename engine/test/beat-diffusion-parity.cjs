"use strict";

// Greedy parity of the beat-diffusion engine (engine/lib/onnx/beatDiffusion.mjs)
// with the reference decode loop: replays fixture cases (beat_mel, prefixes,
// bar starts and the reference's draft, revised bars and tokens) on CPU or
// WebGPU and compares token for token. Drum fixtures (export_drum_onnx.py)
// carry only the prefix, bar starts and the reference's stream, and run on
// the reference's sampler defaults.
//
//   node engine/test/beat-diffusion-parity.cjs --model <model folder> --fixtures <dir> [--device webgpu]

const fs = require("fs");
const path = require("path");
require("../lib/onnx/sessionLoader.cjs");
const bd = require("../lib/onnx/beatDiffusion.mjs");

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

function readNpy(file) {
  const buf = fs.readFileSync(file);
  const major = buf[6];
  const headerStart = major >= 2 ? 12 : 10;
  const headerLen = major >= 2 ? buf.readUInt32LE(8) : buf.readUInt16LE(8);
  const header = buf.toString("latin1", headerStart, headerStart + headerLen);
  if (!header.includes("'<f4'")) throw new Error(`${file}: only little-endian float32 npy is supported`);
  const shape = header.match(/\(([^)]*)\)/)[1].split(",").filter((s) => s.trim()).map(Number);
  const start = buf.byteOffset + headerStart + headerLen;
  return { shape, data: new Float32Array(buf.buffer.slice(start, buf.byteOffset + buf.length)) };
}

function firstDiff(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) if (a[i] !== b[i]) return i;
  return a.length === b.length ? null : n;
}

async function main() {
  const folder = path.resolve(arg("--model"));
  const fixtures = path.resolve(arg("--fixtures"));
  const device = arg("--device", "cpu");
  const manifest = JSON.parse(fs.readFileSync(path.join(folder, "manifest.json"), "utf8"));
  manifest.folder = folder;
  const model = await bd.loadBeatDiffusion(manifest, device);
  const cases = fs.readdirSync(fixtures).filter((f) => f.endsWith(".json")).sort();
  if (!cases.length) throw new Error(`no fixture cases in ${fixtures}`);
  let passed = 0;
  for (const file of cases) {
    const fx = JSON.parse(fs.readFileSync(path.join(fixtures, file), "utf8"));
    const mel = readNpy(path.join(fixtures, fx.beat_mel));
    const [nBeats, channels] = mel.shape.length === 4 ? mel.shape : mel.shape.slice(1);
    const expected = fx.tokens || fx.stream;
    const t0 = Date.now();
    const audio = await bd.encodeAudio(model.sessions, mel.data, nBeats, channels);
    const decoder = new bd.BeatDiffusionDecoder(model);
    const trace = {};
    const s = fx.sampler || { draft_steps: 24, revise_rounds: 2, revise_fraction: 0.1, revise_steps: 8 };
    let tokens;
    try {
      tokens = await decoder.generate({
        audioStates: audio,
        nBeats,
        prefix: fx.prefix,
        uncondPrefix: fx.uncond_prefix,
        guidanceScale: fx.guidance_scale,
        temperature: 0,
        topP: 1,
        gumbelScale: 0,
        barStarts: fx.bar_starts,
        structureOrder: s.structure_order,
        draftSteps: s.draft_steps,
        reviseRounds: s.revise_rounds,
        reviseFraction: s.revise_fraction,
        reviseSteps: s.revise_steps,
        trace,
      });
    } finally {
      if (audio && audio.location === "gpu-buffer" && audio.dispose) audio.dispose();
    }
    const diff = firstDiff(tokens, expected);
    const row = {
      case: file.replace(/\.json$/, ""),
      device,
      beats: nBeats,
      tokens: expected.length,
      match: diff === null,
      firstDiff: diff,
      ...(fx.draft ? {
        draftMatch: firstDiff(trace.draft, fx.draft) === null,
        revisedBarsMatch: JSON.stringify(trace.revisedBars) === JSON.stringify(fx.revised_bars),
      } : {}),
      seconds: Math.round((Date.now() - t0) / 100) / 10,
      calls: decoder.calls,
    };
    if (diff !== null) {
      row.context = { expected: expected.slice(Math.max(0, diff - 8), diff + 8), got: tokens.slice(Math.max(0, diff - 8), diff + 8) };
    }
    console.log(JSON.stringify(row));
    if (row.match) passed += 1;
  }
  console.log(`beat-diffusion parity (${device}): ${passed}/${cases.length} cases match`);
  if (passed === cases.length) console.log("beat-diffusion parity passed");
  else process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
