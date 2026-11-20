"use strict";

// Parity of the section model port (engine/lib/onnx/sectionModel.mjs) with the
// reference, on the fixtures its export script writes (one per test song: the
// note model's encoder output, bar lines, the reference's form hints, greedy
// events, eight sampled takes, the take it picks, and that take's lanes):
//   - form hints: the same part letters, continuous columns within 1e-3
//   - greedy decoding through the three graphs: the same events
//   - the take picked from the reference's takes, and its lanes (both label sets)
//
//   node engine/test/section-model-parity.cjs --model <folder with the section graphs> --fixtures <dir>

const fs = require("fs");
const path = require("path");
require("../lib/onnx/sessionLoader.cjs");
const sm = require("../lib/onnx/sectionModel.mjs");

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

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function main() {
  const folder = path.resolve(arg("--model"));
  const fixtures = path.resolve(arg("--fixtures"));
  const manifest = JSON.parse(fs.readFileSync(path.join(folder, "manifest.json"), "utf8"));
  manifest.folder = folder;
  const model = await sm.loadSectionModel(manifest);
  if (!model) throw new Error(`${folder}: no section model in the manifest`);
  const cases = fs.readdirSync(fixtures).filter((f) => /^song_\d+\.json$/.test(f)).sort();
  if (!cases.length) throw new Error(`no fixtures in ${fixtures}`);
  let failures = 0;
  for (const file of cases) {
    const fx = JSON.parse(fs.readFileSync(path.join(fixtures, file), "utf8"));
    const stem = file.replace(/\.json$/, "");
    const feats = readNpy(path.join(fixtures, `${stem}_feats.npy`));
    const ref = readNpy(path.join(fixtures, `${stem}_hints.npy`));
    const [n, d] = feats.shape;
    const t0 = Date.now();
    const hints = sm.structureHints(feats.data, n, d);
    const hintMs = Date.now() - t0;
    const D = sm.HINT_DIM;
    let worst = 0;
    let letterMiss = 0;
    for (let i = 0; i < n; i += 1) {
      for (let c = 0; c < D; c += 1) {
        const diff = Math.abs(hints[i * D + c] - ref.data[i * D + c]);
        if (c < 6) worst = Math.max(worst, diff);
        else if (diff > 0) letterMiss += 1;
      }
    }
    const hintsOk = worst < 1e-3 && letterMiss === 0;

    const t1 = Date.now();
    const out = await sm.writeSections(model, { feats: feats.data, n, d, bars: fx.bars, difficulty: fx.difficulty, temperature: 0 });
    const decodeMs = Date.now() - t1;
    const eventsOk = same(out.events, fx.events);

    const picked = sm.mostAgreedTake(fx.takes, { skipFirst: true });
    const lanes = sm.eventsLane(fx.takes[fx.picked], n);
    const pickOk = picked === fx.picked && same(lanes, fx.lanes) && same(sm.v2Lane(lanes), fx.v2Lanes);

    const ok = hintsOk && eventsOk && pickOk;
    if (!ok) failures += 1;
    console.log(JSON.stringify({
      song: fx.song, beats: n, difficulty: fx.difficulty,
      hints: { ok: hintsOk, maxDiff: Number(worst.toExponential(2)), letterMismatches: letterMiss, ms: hintMs },
      greedy: { ok: eventsOk, events: out.events.length, expected: fx.events.length, ms: decodeMs },
      pick: { ok: pickOk, picked, expected: fx.picked },
    }));
  }

  // 32 sampled takes on the longest song, for timing
  const longest = cases.map((f) => JSON.parse(fs.readFileSync(path.join(fixtures, f), "utf8"))).sort((a, b) => b.n - a.n)[0];
  const stem = cases.find((f) => JSON.parse(fs.readFileSync(path.join(fixtures, f), "utf8")).n === longest.n).replace(/\.json$/, "");
  const feats = readNpy(path.join(fixtures, `${stem}_feats.npy`));
  let seed = 1;
  const rng = { nextFloat: () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) };
  const t2 = Date.now();
  const out = await sm.writeSections(model, { feats: feats.data, n: feats.shape[0], d: feats.shape[1], bars: longest.bars, difficulty: longest.difficulty, takes: 32, temperature: 0.8, rng });
  console.log(JSON.stringify({ sampled: { beats: feats.shape[0], takes: out.takes.length, picked: out.picked, events: out.events.length, ...sm.eventCounts(out.events), ms: Date.now() - t2 } }));

  console.log(`section model parity: ${cases.length - failures}/${cases.length} songs match`);
  if (failures) {
    process.exitCode = 1;
    return;
  }
  console.log("section model parity passed");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
