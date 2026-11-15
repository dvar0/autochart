"use strict";

// Parity of the masked-diffusion beat stage (engine/lib/onnx/mdBeat.mjs) with
// md_beat_this's own decode: same trim, same log-mel, same first-step logits
// and the same beat and downbeat frames over a song stretch.
//
//   node engine/test/md-beat-parity.cjs --model <export folder> [--device webgpu]
//
// The export folder holds the three md_beat_*.onnx graphs, md_beat.json (the
// stage recipe) and fixture/.

const fs = require("fs");
const path = require("path");
require("../lib/onnx/sessionLoader.cjs");
const md = require("../lib/onnx/mdBeat.mjs");
const { tensor, runSession } = require("../lib/onnx/runtime.mjs");

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

function readF32(file) {
  const buf = fs.readFileSync(file);
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
}

function maxDiff(a, b) {
  let max = 0;
  for (let i = 0; i < a.length; i += 1) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

let failed = false;
function check(label, ok, detail) {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
  if (!ok) failed = true;
}

async function main() {
  const folder = path.resolve(arg("--model"));
  const device = arg("--device", "cpu");
  const stage = JSON.parse(fs.readFileSync(path.join(folder, "md_beat.json"), "utf8"));
  const roles = { mel: "md-beat-mel", frontend: "md-beat-frontend", core: "md-beat-core" };
  const manifest = {
    folder,
    graphs: Object.fromEntries(Object.entries(stage.graphs).map(([k, file]) => [`md_beat_${k}`, { file, role: roles[k] }])),
    stages: { beat: { md: stage } },
  };
  const fxDir = path.join(folder, "fixture");
  const fx = JSON.parse(fs.readFileSync(path.join(fxDir, "fixture.json"), "utf8"));
  const signal = readF32(path.join(fxDir, "signal_22050.f32"));
  const recipe = md.mdRecipe(manifest);

  const trim = md.rmsTrimBounds(signal, recipe.sampleRate, recipe.trim);
  check("rms trim", trim[0] === fx.trim[0] && trim[1] === fx.trim[1], `${trim} vs ${fx.trim}`);
  const starts = md.mdChunkStarts(fx.logmel[0], recipe);
  check("chunk starts", JSON.stringify(starts) === JSON.stringify(fx.chunk_starts), JSON.stringify(starts));

  const t0 = Date.now();
  const sessions = await md.loadMdBeatSessions(manifest, device);
  console.log(`sessions on ${sessions.device} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  const wav = signal.subarray(trim[0], trim[1]);
  const melOut = await runSession(sessions.mel, { wav: tensor("float32", wav, [wav.length]) });
  const mel = await melOut.logmel.getData(true);
  check("log-mel", maxDiff(mel, readF32(path.join(fxDir, "logmel.f32"))) < 1e-3, `max |d| ${maxDiff(mel, readF32(path.join(fxDir, "logmel.f32"))).toExponential(2)}`);

  const chunk = new Float32Array(recipe.chunkSize * 128);
  chunk.set(mel.subarray(0, (recipe.chunkSize - recipe.border) * 128), recipe.border * 128);
  const fOut = await runSession(sessions.frontend, { spect: tensor("float32", chunk, [1, recipe.chunkSize, 128]) });
  const masked = tensor("int64", new BigInt64Array(recipe.chunkSize), [1, recipe.chunkSize]);
  const cOut = await runSession(sessions.core, { features: fOut.features, beat_tokens: masked, downbeat_tokens: masked });
  const b0 = await cOut.beat_logits.getData(true);
  const d0 = await cOut.downbeat_logits.getData(true);
  const limit = device === "cpu" ? 1e-3 : 5e-2;
  const db = maxDiff(b0, readF32(path.join(fxDir, "step0_beat_logits.f32")));
  const dd = maxDiff(d0, readF32(path.join(fxDir, "step0_downbeat_logits.f32")));
  check("first-step logits", db < limit && dd < limit, `beat ${db.toExponential(2)}, downbeat ${dd.toExponential(2)}`);

  const t1 = Date.now();
  const out = await md.detectMdBeats(signal, manifest, sessions, { log: (m) => console.log(m) });
  console.log(`decode: ${((Date.now() - t1) / 1000).toFixed(1)}s on ${sessions.device}`);
  const frames = (flags) => { const f = []; flags.forEach((v, i) => { if (v) f.push(i); }); return f; };
  const beats = frames(out.beatFrames);
  const downs = frames(out.downbeatFrames);
  const ref = new Set(fx.beat_frames_onnx);
  const same = beats.filter((f) => ref.has(f)).length;
  check("beat frames", same === beats.length && beats.length === fx.beat_frames_onnx.length, `${beats.length} vs ${fx.beat_frames_onnx.length}, ${same} shared`);
  check("downbeat frames", JSON.stringify(downs) === JSON.stringify(fx.downbeat_frames_onnx), `${downs.length} vs ${fx.downbeat_frames_onnx.length}`);
  const refTorch = new Set(fx.beat_frames_torch);
  console.log(`vs torch: ${beats.filter((f) => refTorch.has(f)).length}/${fx.beat_frames_torch.length} beat frames shared`);
  console.log(`first beats (s): ${Array.from(out.beatTimes.subarray(0, 4), (t) => t.toFixed(3)).join(", ")}`);
  if (!failed) console.log("md beat parity passed");
  else process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
