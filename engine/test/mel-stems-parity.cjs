"use strict";

// Parity of the mel stem stage (engine/lib/onnx/melStems.mjs) with
// the training side's whole-song inference: the same stretch of a song gives
// the same input features, the same window plan and the same stem dB.
//
//   node engine/test/mel-stems-parity.cjs --model <export folder> [--stage melsplit.json] [--device webgpu]
//
// The export folder holds Melsplit's graph, its stage recipe (--stage, which
// names the graph file) and fixture/ (audio, mix mel, features, logits and stem dB).

const fs = require("fs");
const path = require("path");
require("../lib/onnx/sessionLoader.cjs");
const melStems = require("../lib/onnx/melStems.mjs");

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

function readF32(file) {
  const buf = fs.readFileSync(file);
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
}

function stats(a, b) {
  let max = 0;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    const d = Math.abs(a[i] - b[i]);
    if (d > max) max = d;
    sum += d;
  }
  return { max, mean: sum / a.length };
}

function check(label, value, limit) {
  const ok = value <= limit;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}: ${value.toExponential(2)} (limit ${limit})`);
  if (!ok) process.exitCode = 1;
}

async function main() {
  const folder = path.resolve(arg("--model"));
  const device = arg("--device", "cpu");
  const stage = JSON.parse(fs.readFileSync(path.join(folder, arg("--stage", "melsplit.json")), "utf8"));
  const manifest = {
    folder,
    graphs: { stems: { file: stage.graph, role: "mel-stems" } },
    // The export's own format name is the training side's.
    stages: { stems: { ...stage, format: melStems.MEL_STEMS_FORMAT } },
  };
  const fxDir = path.join(folder, "fixture");
  const fx = JSON.parse(fs.readFileSync(path.join(fxDir, "fixture.json"), "utf8"));
  const audio = readF32(path.join(fxDir, "audio_22050.f32"));
  const n = fx.samples;
  const left = audio.subarray(0, n);
  const right = audio.subarray(n, 2 * n);
  const fullDb = readF32(path.join(fxDir, "full_db.f32"));
  const refFeatures = readF32(path.join(fxDir, "features.f32"));
  const refStemDb = readF32(path.join(fxDir, "stem_db.f32"));
  const recipe = melStems.melStemsRecipe(manifest);
  const frames = fx.frames;
  const featureFrames = fx.shapes.features[2];

  const plan = melStems.windowPlan(featureFrames, recipe.window, recipe.overlap)
    .map(({ start, keepFrom, keepTo }) => [start, keepFrom, keepTo]);
  const same = JSON.stringify(plan) === JSON.stringify(fx.windows);
  console.log(`${same ? "ok  " : "FAIL"} window plan ${JSON.stringify(plan)}`);
  if (!same) process.exitCode = 1;
  const short = melStems.windowPlan(300, 1024, 256);
  if (JSON.stringify(short) !== JSON.stringify([{ start: 0, keepFrom: 0, keepTo: 300 }])) {
    console.log("FAIL short song plan");
    process.exitCode = 1;
  }

  // The fixture's audio is leveled already: gain 1 here, and the gain itself checked.
  const t0 = Date.now();
  const features = melStems.melStemsFeatures(left, right, featureFrames, recipe, 1);
  console.log(`features: ${((Date.now() - t0) / 1000).toFixed(2)}s for ${featureFrames} frames`);
  const f = stats(features, refFeatures);
  check("features max |d| (normalized units)", f.max, 2e-3);
  check("features mean |d|", f.mean, 2e-5);
  const tone = Float32Array.from({ length: 22050 }, (_, i) => 0.2 * Math.sin(i / 7));
  check("level gain of a 0.2 sine", Math.abs(melStems.levelGain(tone, tone, 0.1) - 0.1 / (0.2 / Math.SQRT2)), 1e-3);

  const t1 = Date.now();
  const result = await melStems.separateMelStems({
    manifest,
    device,
    left,
    right,
    fullMel: { mel: fullDb, nMels: recipe.outputBands, nFrames: frames },
    gain: 1,
    // the fixture's mix mel is relative already (a bundle's mel_full)
    fullRefDb: fx.fullRefDb ?? null,
    log: (m) => console.log(m),
  });
  console.log(`separation: ${((Date.now() - t1) / 1000).toFixed(2)}s on ${result.device}`);
  const got = new Float32Array(refStemDb.length);
  recipe.stems.forEach((name, s) => {
    const mel = result.mels[name].mel;
    for (let i = 0; i < mel.length; i += 1) {
      const v = mel[i];
      got[s * mel.length + i] = v < -80 ? -80 : v > 0 ? 0 : v;
    }
  });
  const d = stats(got, refStemDb);
  check("stem dB max |d|", d.max, device === "cpu" ? 0.05 : 0.5);
  check("stem dB mean |d|", d.mean, device === "cpu" ? 1e-3 : 1e-2);
  // Rendering a stem whose mel equals the mix's gives the mix back.
  const t2 = Date.now();
  const back = melStems.renderStem({ left, right, mixDb: fullDb, stemDb: fullDb, nMels: recipe.outputBands, nFrames: frames });
  console.log(`render: ${((Date.now() - t2) / 1000).toFixed(2)}s for ${(n / 22050).toFixed(1)}s of stereo`);
  check("render with a unit mask, max |d| vs the mix", Math.max(stats(back.left, left).max, stats(back.right, right).max), 1e-4);
  const guitar = melStems.renderStem({
    left, right, mixDb: fullDb, stemDb: result.mels.guitar.mel, nMels: recipe.outputBands, nFrames: frames,
  });
  let mixPower = 0, stemPower = 0;
  for (let i = 0; i < n; i += 1) { mixPower += left[i] ** 2; stemPower += guitar.left[i] ** 2; }
  console.log(`guitar render: ${(10 * Math.log10(stemPower / mixPower)).toFixed(1)} dB under the mix`);
  if (!process.exitCode) console.log("mel stems parity passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
