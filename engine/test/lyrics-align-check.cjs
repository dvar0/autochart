"use strict";

// Word by word, on a real project: a project folder's lyrics (an LRC
// set in song.json) force-aligned to its vocal with an installed vocals
// model's aligner, each line's LRC time beside the matched time.
//
//   node engine/test/lyrics-align-check.cjs <project-folder>

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
require("../lib/onnx/sessionLoader.cjs");

const ENGINE_ROOT = path.resolve(__dirname, "..");

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

async function main() {
  const given = process.argv[2] || "";
  const project = path.resolve(given.startsWith("--") ? arg("--project") || "" : given);
  if (!project || !fs.existsSync(path.join(project, "song.json"))) {
    throw new Error("Give a project folder (one with song.json).");
  }
  const song = JSON.parse(fs.readFileSync(path.join(project, "song.json"), "utf8"));
  const lyricSets = song?.parts?.vocals?.lyricSets || [];
  if (!lyricSets.length) throw new Error("The project has no lyric sets.");
  const audioFile = fs.readdirSync(project).find((name) => /^audio-/.test(name));
  if (!audioFile) throw new Error("The project has no audio file.");
  const audioPath = path.join(project, audioFile);

  // The lyrics as timed lines (the app's own reader), romaji for a Japanese set.
  const { timedLyricLines } = await import("../../src/lib/chart/lyrics.js");
  const set = lyricSets[0];
  const lines = timedLyricLines(set.text, {});
  if (!lines) throw new Error("The lyric set has no timed lines.");

  // The 16 kHz vocal through an installed vocals model's stem components.
  const onnxLib = require("../lib/onnx");
  const roots = [
    song.engine?.modelsFolder,
    path.join(ENGINE_ROOT, "models-onnx"),
  ].filter(Boolean);
  const partFolder = ["vocals-0.6b-1", "vocals-1.7b-1"]
    .flatMap((id) => roots.map((root) => path.join(root, id)))
    .find((folder) => fs.existsSync(path.join(folder, "manifest.json")));
  if (!partFolder) throw new Error("No installed vocals model (vocals-0.6b-1 or vocals-1.7b-1).");
  const ids = ["stems-1", "mel-80-1", "vocal-aligner-1"];
  const root = path.dirname(partFolder);
  const manifest = await (async () => {
    const { mergeComponentManifests } = await import("../lib/onnx/manifest.mjs");
    const part = JSON.parse(fs.readFileSync(path.join(partFolder, "manifest.json"), "utf8"));
    const components = ids.map((id) => ({ id, manifest: JSON.parse(fs.readFileSync(path.join(root, id, "manifest.json"), "utf8")) }));
    const merged = mergeComponentManifests(part, components);
    merged.folder = partFolder;
    merged.componentFolders = Object.fromEntries(ids.map((id) => [id, path.join(root, id)]));
    return merged;
  })();

  const t0 = Date.now();
  const raw = execFileSync("ffmpeg", ["-v", "error", "-i", audioPath, "-ac", "2", "-ar", "22050", "-f", "f32le", "-"], { maxBuffer: 1 << 30 });
  const all = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4);
  const n = all.length / 2;
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i += 1) { left[i] = all[2 * i]; right[i] = all[2 * i + 1]; }
  const fullMono = onnxLib.averageMono(left, right);
  const melSession = await onnxLib.loadMelSession(manifest, "cpu");
  const fullMel = await onnxLib.runMelGraph(melSession, fullMono);
  const student = await import("../lib/onnx/stemStudent.mjs");
  const { mels } = await student.separateMelStudent({
    manifest, device: "cpu", left, right, fullMel, channels: ["vocals"],
  });
  const y16 = onnxLib.vocalWave16({
    mono: fullMono, vocalDb: mels.vocals.mel, fullDb: fullMel.mel, nMels: fullMel.nMels, nFrames: fullMel.nFrames,
  });
  const separated = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`vocal ${(y16.length / 16000).toFixed(1)}s from ${path.basename(audioPath)} (${separated}s)`);

  const session = await onnxLib.loadAligner(manifest, "cpu");
  const t1 = Date.now();
  const matched = await onnxLib.matchLyrics({
    session,
    y16,
    lines: lines.lines.map((line) => ({ start: line.start, end: line.end, syllables: [...line.syllables] })),
    onProgress: (done, total) => process.stdout.write(`\rmatching ${done}/${total}  `),
  });
  process.stdout.write("\n");
  const elapsed = ((Date.now() - t1) / 1000).toFixed(1);
  console.log(`\n  LRC    matched   words   end`);
  matched.forEach((line, k) => {
    const lrc = lines.lines[k].start;
    const at = line.times[0] ?? NaN;
    const mark = Math.abs(at - lrc) > 1.5 ? " !" : "";
    console.log(
      lrc.toFixed(2).padStart(7),
      at.toFixed(2).padStart(9),
      mark,
      "  ",
      line.syllables.join("").replace(/[=§]/g, " ").padEnd(38).slice(0, 38),
      line.end != null ? line.end.toFixed(2) : "",
    );
  });
  console.log(`\nseparation ${separated}s, matching ${elapsed}s (${matched.length} lines)`);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
