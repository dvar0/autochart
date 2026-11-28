// "Mute a part on a miss" for the desktop export (libraryStore.cjs): decodes
// the export's audio with the bundled FFmpeg, splits it into the charted
// parts' stems in a worker thread (stemExportWorker.mjs — the render takes a
// few seconds and must not sit on the Electron main thread), and encodes each
// stem plus the rest (song.ogg) into the export's staging folder straight
// from float, so nothing clips before the Vorbis encode. Everything that
// can't line up resolves to null and the export writes song.ogg alone, the
// way it does without the setting.
const fs = require("fs/promises");
const path = require("path");
const { spawn } = require("child_process");
const { Worker } = require("worker_threads");
const { resolveFfmpegPath } = require("./ffmpegPath.cjs");

const RATE = 44100;

// ffmpeg decodes to raw float fine but has no f32le demuxer, so encoding goes
// back in through a float WAV on stdin (encodeVorbis).
function decodeF32le(src) {
  return new Promise((resolve, reject) => {
    const child = spawn(resolveFfmpegPath(), [
      "-hide_banner", "-loglevel", "error",
      "-i", src, "-map", "0:a:0", "-vn", "-ac", "2", "-ar", String(RATE), "-f", "f32le", "-",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    let stderr = "";
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on("error", (err) => {
      reject(err.code === "ENOENT"
        ? new Error("ffmpeg is required to convert export media. Install ffmpeg or repair the Autochart installation.")
        : err);
    });
    child.on("close", (code) => {
      if (code !== 0) {
        console.error(`[export] FFmpeg failed decoding export audio (${code}): ${stderr.trim()}`);
        reject(new Error(`Could not read the song audio for the stem export: ${path.basename(src)}`));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

// 16-bit PCM has to clip; this header keeps the samples float all the way
// into the encoder (WAV format 3, IEEE float).
function floatWav(left, right) {
  const frames = left.length;
  const buffer = Buffer.alloc(44 + frames * 8);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + frames * 8, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(3, 20);
  buffer.writeUInt16LE(2, 22);
  buffer.writeUInt32LE(RATE, 24);
  buffer.writeUInt32LE(RATE * 8, 28);
  buffer.writeUInt16LE(8, 32);
  buffer.writeUInt16LE(32, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(frames * 8, 40);
  const samples = new Float32Array(buffer.buffer, 44, frames * 2);
  for (let i = 0; i < frames; i += 1) {
    samples[2 * i] = left[i];
    samples[2 * i + 1] = right[i];
  }
  return buffer;
}

// song.ogg's encode, as writeCloneHeroAudio does it (the bundled FFmpeg may
// lack libvorbis and fall back to its native encoder).
function encodeVorbis(wav, dest) {
  const attempt = (encoderArgs) => new Promise((resolve, reject) => {
    const child = spawn(resolveFfmpegPath(), [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "wav", "-i", "pipe:0", ...encoderArgs, dest,
    ], { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    // A failed encode can close the pipe early; that error is the close code's to report.
    child.stdin.on("error", () => {});
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on("error", (err) => {
      reject(err.code === "ENOENT"
        ? new Error("ffmpeg is required to convert export media. Install ffmpeg or repair the Autochart installation.")
        : err);
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Could not encode "${path.basename(dest)}" for Clone Hero / YARG. ${stderr.trim()}`));
    });
    child.stdin.end(wav);
  });
  return attempt(["-c:a", "libvorbis", "-q:a", "5"]).catch((err) => {
    if (!/Unknown encoder 'libvorbis'|Encoder not found/i.test(String(err?.message || ""))) throw err;
    return attempt(["-ac", "2", "-c:a", "vorbis", "-strict", "-2", "-q:a", "5"]);
  });
}

// One worker per split: it holds a whole song of float audio, so it goes away
// as soon as its arrays are back. Any failure — a file it can't load, tables
// that don't line up — resolves to null and the export stays as it is.
function splitInWorker({ interleaved, padFrames, frames, tables, stems }) {
  return new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(path.join(__dirname, "stemExportWorker.mjs"));
    } catch (err) {
      console.warn(`[export] Could not start the stem split: ${err?.message || err}`);
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      worker.terminate().catch(() => {});
      resolve(value);
    };
    worker.on("message", ({ id, stems: stemsOut, rest }) => {
      finish(stemsOut && rest ? { stems: stemsOut, rest } : null);
    });
    worker.on("error", (err) => {
      console.warn(`[export] The stem split failed: ${err?.message || err}`);
      finish(null);
    });
    worker.on("exit", () => finish(null));
    try {
      worker.postMessage(
        { id: 1, interleaved, padFrames, frames, tables, stems },
        [interleaved.buffer, ...tables.map(([, bytes]) => bytes.buffer)]
      );
    } catch (err) {
      console.warn(`[export] Could not hand the song to the stem split: ${err?.message || err}`);
      finish(null);
    }
  });
}

/**
 * The stem files of one export, written into the staging folder: song.ogg as
 * the song minus the stems, then one <stem>.ogg per part.
 *
 * @param {object} args
 * @param {string} args.audioSourcePath the audio the tables saw (its lead-in included when padAudioMs is 0)
 * @param {number} args.padAudioMs lead-in silence still to put in front
 * @param {{ stemSet: string, path: string }[]} args.tables the separation's stored mel tables
 * @param {string[]} args.stems the stems to write (shared/stemSplit.js chartedStems)
 * @param {string} args.stageDir the export's staging folder
 * @returns {{ stems: string[] } | null} what was written, or null to write song.ogg alone
 */
async function writeStemAudio({ audioSourcePath, padAudioMs, tables, stems, stageDir }) {
  if (!stems.length || !tables.length) return null;
  let split;
  try {
    const interleaved = await decodeF32le(audioSourcePath);
    const frames = Math.floor(interleaved.length / 8);
    if (!frames) return null;
    const bytes = await Promise.all(tables.map((table) => fs.readFile(table.path)));
    split = await splitInWorker({
      interleaved,
      padFrames: Math.max(0, Math.round(((Number(padAudioMs) || 0) / 1000) * RATE)),
      frames,
      tables: bytes.map((data, index) => [tables[index].stemSet, data]),
      stems,
    });
    if (!split) return null;
  } catch (err) {
    console.warn(`[export] Exporting without part stems: ${err?.message || err}`);
    return null;
  }
  // The split is in: from here a failed encode fails the export (the staging
  // folder is discarded whole), rather than leaving one part doubled.
  await encodeVorbis(floatWav(split.rest.left, split.rest.right), path.join(stageDir, "song.ogg"));
  for (const [name, audio] of Object.entries(split.stems)) {
    await encodeVorbis(floatWav(audio.left, audio.right), path.join(stageDir, `${name}.ogg`));
  }
  return { stems: Object.keys(split.stems) };
}

module.exports = { writeStemAudio };
