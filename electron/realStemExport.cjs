"use strict";

// Desktop export of a Rock Band project's stored real stems: decodes the
// stored original multichannel Ogg and the project's full mix once, splits
// out each kept instrument stem with shared/rbMogg.js, keeps song.ogg as the
// full mix minus those stems (backing plus crowd), and encodes every file as
// Ogg Vorbis straight from float. A project's lead-in silence is prepended to
// every stem and song.ogg.

const fs = require("fs/promises");
const path = require("path");
const { spawn } = require("child_process");
const { resolveFfmpegPath } = require("./ffmpegPath.cjs");
const { ffmpegOutput } = require("./ffmpegOutput.cjs");

function ffmpegUnavailable(err) {
  if (err?.code === "ENOENT") {
    return new Error("ffmpeg is required to convert export media. Install ffmpeg or repair the Autochart installation.");
  }
  return err;
}

function wavFloatHeader(sampleRate) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(0xffffffff, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 8, 28);
  header.writeUInt16LE(8, 32);
  header.writeUInt16LE(32, 34);
  header.write("data", 36);
  header.writeUInt32LE(0xffffffff, 40);
  return header;
}

function startDecoder(args, label) {
  const child = spawn(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", ...args,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("readable", () => {});
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-8000);
  });
  const done = new Promise((resolve, reject) => {
    child.on("error", (err) => reject(ffmpegUnavailable(err)));
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Could not decode ${label} for the real-stem export (${code ?? signal}): ${stderr.trim()}`));
    });
  });
  done.catch(() => {});
  return { child, done };
}

function frameReader(stream, channels) {
  const iterator = stream[Symbol.asyncIterator]();
  const frameBytes = channels * 4;
  let buffer = Buffer.alloc(0);
  let ended = false;
  async function readFrames(count) {
    const needBytes = count * frameBytes;
    while (buffer.length < needBytes && !ended) {
      const next = await iterator.next();
      if (next.done) {
        ended = true;
        break;
      }
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    }
    const availableFrames = Math.floor(buffer.length / frameBytes);
    const frames = Math.min(count, availableFrames);
    if (!frames) {
      if (buffer.length) throw new Error("Decoded audio ended mid-frame.");
      return null;
    }
    const bytes = frames * frameBytes;
    const out = new Float32Array(frames * channels);
    new Uint8Array(out.buffer).set(buffer.subarray(0, bytes));
    buffer = buffer.subarray(bytes);
    return out;
  }
  return { readFrames };
}

function startEncoder(dest, sampleRate, codec = "libvorbis") {
  const output = ffmpegOutput(dest);
  const codecArgs = codec === "vorbis"
    ? ["-ac", "2", "-c:a", "vorbis", "-strict", "-2", "-q:a", "6"]
    : ["-c:a", "libvorbis", "-q:a", "6"];
  const child = spawn(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-ignore_length", "1", "-f", "wav", "-i", "pipe:0",
    ...codecArgs, output.path,
  ], { stdio: ["pipe", "ignore", "pipe"] });
  child.stdin.on("error", () => {});
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-8000);
  });
  const done = output.finish(new Promise((resolve, reject) => {
    child.on("error", (err) => reject(ffmpegUnavailable(err)));
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Could not encode "${path.basename(dest)}" for Clone Hero / YARG. ${stderr.trim()}`));
    });
  }));
  done.catch(() => {});
  async function writeBuffer(buffer) {
    if (child.stdin.write(buffer)) return;
    await Promise.race([new Promise((resolve) => child.stdin.once("drain", resolve)), done]);
  }
  async function writeFloats(floats) {
    await writeBuffer(Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength));
  }
  async function writeHeader() {
    await writeBuffer(wavFloatHeader(sampleRate));
  }
  async function end() {
    child.stdin.end();
    await done;
  }
  function kill() {
    try { child.stdin.destroy(); child.kill("SIGKILL"); } catch { /* already gone */ }
  }
  return { child, done, writeBuffer, writeFloats, writeHeader, end, kill };
}

async function readOggInfo(filePath) {
  const shared = await import("../shared/rbMogg.js");
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const header = shared.parseMoggHeader(new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead));
    if (!header.channels || !header.sampleRate) throw new Error("The stored Rock Band audio header is unreadable.");
    return { channels: header.channels, sampleRate: header.sampleRate };
  } finally {
    await handle.close();
  }
}

async function writeLeadIn(encoders, frames, sampleRate) {
  if (!frames) return;
  const chunkFrames = 8192;
  const silence = new Float32Array(chunkFrames * 2);
  let left = frames;
  while (left > 0) {
    const framesThis = Math.min(chunkFrames, left);
    const part = framesThis === chunkFrames ? silence : silence.subarray(0, framesThis * 2);
    for (const encoder of encoders) await encoder.writeFloats(part);
    left -= framesThis;
  }
}

async function writeRbRealStemsInternal({ sourceOggPath, mixPath, stemMap, stageDir, leadInSilenceMs = 0 }, codec) {
  const shared = await import("../shared/rbMogg.js");
  const { channels, sampleRate } = await readOggInfo(sourceOggPath);
  const exportPlan = shared.rbStemMapMixPlan(stemMap);
  const stemPlans = exportPlan.stemPlans;
  const written = [];
  const encoders = new Map();
  let sourceDecoder = null;
  let mixDecoder = null;
  try {
    for (const plan of stemPlans) {
      const name = `${plan.id}.ogg`;
      encoders.set(plan.id, startEncoder(path.join(stageDir, name), sampleRate, codec));
      written.push(name);
    }
    const songEncoder = startEncoder(path.join(stageDir, "song.ogg"), sampleRate, codec);
    encoders.set("__song__", songEncoder);
    written.push("song.ogg");
    for (const encoder of encoders.values()) await encoder.writeHeader();
    const leadInFrames = Math.max(0, Math.round(((Number(leadInSilenceMs) || 0) / 1000) * sampleRate));
    await writeLeadIn([...encoders.values()], leadInFrames, sampleRate);

    mixDecoder = startDecoder([
      "-i", mixPath, "-map", "0:a:0", "-vn", "-ac", "2", "-ar", String(sampleRate), "-f", "f32le", "pipe:1",
    ], "the song audio");
    const mixReader = frameReader(mixDecoder.child.stdout, 2);
    const sourceReader = stemPlans.length
      ? (() => {
          sourceDecoder = startDecoder(["-f", "ogg", "-i", sourceOggPath, "-map", "0:a:0", "-vn", "-f", "f32le", "pipe:1"], "the stored Rock Band audio");
          return frameReader(sourceDecoder.child.stdout, channels);
        })()
      : null;
    const chunks = stemPlans.map(() => new Float32Array(0));
    for (;;) {
      const sourceChunk = sourceReader ? await sourceReader.readFrames(4096) : null;
      const mixChunk = await mixReader.readFrames(4096);
      if (!sourceChunk && !mixChunk) break;
      const sourceFrames = sourceChunk ? Math.floor(sourceChunk.length / channels) : 0;
      const mixFrames = mixChunk ? Math.floor(mixChunk.length / 2) : 0;
      const frames = Math.max(sourceFrames, mixFrames);
      const fullSource = new Float32Array(frames * channels);
      if (sourceChunk) fullSource.set(sourceChunk.subarray(0, sourceFrames * channels));
      const fullMix = new Float32Array(frames * 2);
      if (mixChunk) fullMix.set(mixChunk.subarray(0, mixFrames * 2));
      const outMix = new Float32Array(frames * 2);
      const outStems = stemPlans.map(() => new Float32Array(frames * 2));
      if (stemPlans.length) {
        shared.mixMoggFramesMulti(fullSource, channels, exportPlan, outMix, outStems, { ffmpegOrder: true });
        for (let index = 0; index < stemPlans.length; index += 1) {
          await encoders.get(stemPlans[index].id).writeFloats(outStems[index]);
        }
      }
      const rest = new Float32Array(frames * 2);
      if (mixFrames) {
        for (let i = 0; i < frames * 2; i += 1) rest[i] = fullMix[i] - (i < mixFrames * 2 ? outMix[i] : 0);
      }
      await songEncoder.writeFloats(rest);
      void chunks;
    }
    if (sourceDecoder) await sourceDecoder.done;
    await mixDecoder.done;
    for (const key of [...encoders.keys()]) {
      const encoder = encoders.get(key);
      await encoder.end();
      encoders.delete(key);
    }
    return { stems: stemPlans.map((plan) => plan.id), files: written };
  } catch (err) {
    try { sourceDecoder?.child.kill("SIGKILL"); } catch { /* gone */ }
    try { mixDecoder?.child.kill("SIGKILL"); } catch { /* gone */ }
    for (const encoder of encoders.values()) {
      encoder.kill();
      await encoder.done.catch(() => {});
    }
    throw err;
  }
}

async function writeRbRealStems(args) {
  if (!args?.sourceOggPath || !args?.mixPath || !args?.stemMap || !args?.stageDir) {
    throw new Error("The stored Rock Band stems are incomplete.");
  }
  try {
    return await writeRbRealStemsInternal(args, "libvorbis");
  } catch (err) {
    if (!/Unknown encoder 'libvorbis'|Encoder not found/i.test(String(err?.message || ""))) throw err;
    const shared = await import("../shared/rbMogg.js");
    const exportPlan = shared.rbStemMapMixPlan(args.stemMap);
    for (const name of ["song.ogg", ...exportPlan.stemPlans.map((plan) => `${plan.id}.ogg`)]) {
      await fs.rm(path.join(args.stageDir, name), { force: true });
    }
    return writeRbRealStemsInternal(args, "vorbis");
  }
}

async function countDecodedFrames(audioPath, sampleRate = 48000) {
  const child = spawn(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-i", audioPath,
    "-map", "0:a:0", "-vn", "-ac", "2", "-ar", String(sampleRate), "-f", "f32le", "pipe:1",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const done = new Promise((resolve, reject) => {
    child.on("error", (err) => reject(ffmpegUnavailable(err)));
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Could not read the song audio (${code ?? signal}): ${stderr.trim()}`));
    });
  });
  done.catch(() => {});
  let bytes = 0;
  for await (const chunk of child.stdout) bytes += chunk.length;
  await done;
  if (bytes % 8 !== 0) throw new Error("The song audio ended mid-frame.");
  return bytes / 8;
}

async function writeSilentOgg({ dest, frames, sampleRate, leadInFrames = 0 }) {
  async function attempt(codec) {
    const encoder = startEncoder(dest, sampleRate, codec);
    try {
      await encoder.writeHeader();
      const chunkFrames = 8192;
      const zeros = new Float32Array(chunkFrames * 2);
      let left = frames + Math.max(0, leadInFrames);
      while (left > 0) {
        const take = Math.min(chunkFrames, left);
        await encoder.writeFloats(take === chunkFrames ? zeros : zeros.subarray(0, take * 2));
        left -= take;
      }
      await encoder.end();
    } catch (err) {
      encoder.kill();
      await encoder.done.catch(() => {});
      await fs.rm(dest, { force: true });
      throw err;
    }
  }
  try {
    await attempt("libvorbis");
  } catch (err) {
    if (!/Unknown encoder 'libvorbis'|Encoder not found/i.test(String(err?.message || ""))) throw err;
    await attempt("vorbis");
  }
}

module.exports = { writeRbRealStems, countDecodedFrames, writeSilentOgg };
