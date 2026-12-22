"use strict";

// End-to-end video export checks in a real Electron renderer: the compositor
// worker encodes an H.264 intermediate with WebCodecs, the desktop path streams
// it to the main process which encodes the final MP4 with the bundled FFmpeg
// (AV1/SVT-AV1 or H.264/x264, capped CRF or two-pass bitrate, AAC audio) for
// all three qualities and both formats, and the browser path muxes an MP4 in JS
// with mediabunny (in memory or streamed into a picked file). Verifies codecs,
// frame rates, matching audio/video durations and the audio range offset (chart
// offset / lead-in), every file under its shown ceiling, the noisy low-ceiling
// cap/redo path in both formats, and cancel cleanup.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { app, BrowserWindow, ipcMain, dialog, shell } = require("electron");
const esbuild = require("esbuild");
const { registerVideoExportIpc, buildMuxArgs, buildAv1Args, buildX264Args, buildH264ProbeArgs, buildAv1ProbeArgs, av1CrfProbeVerdict, retryAv1Plan, retryFinalPlan, estimateTempBytes } = require("../electron/videoExport.cjs");
const { resolveFfmpegPath } = require("../electron/ffmpegPath.cjs");

const ROOT = path.resolve(__dirname, "..");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.on("window-all-closed", () => {});

function readBoxes(buffer, start, end) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = buffer.readUInt32BE(pos);
    const type = buffer.toString("latin1", pos + 4, pos + 8);
    let header = 8;
    if (size === 1) {
      size = Number(buffer.readBigUInt64BE(pos + 8));
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) break;
    boxes.push({ type, start: pos, payload: pos + header, end: pos + size });
    pos += size;
  }
  return boxes;
}

function fullBoxDuration(buffer, box) {
  const version = buffer[box.payload];
  if (version === 1) {
    return {
      timescale: buffer.readUInt32BE(box.payload + 20),
      duration: Number(buffer.readBigUInt64BE(box.payload + 24)),
    };
  }
  return {
    timescale: buffer.readUInt32BE(box.payload + 12),
    duration: buffer.readUInt32BE(box.payload + 16),
  };
}

function parseMp4(buffer) {
  const top = readBoxes(buffer, 0, buffer.length);
  const moov = top.find((box) => box.type === "moov");
  assert.ok(moov, "MP4 has a moov box");
  const moovKids = readBoxes(buffer, moov.payload, moov.end);
  const mvhd = moovKids.find((box) => box.type === "mvhd");
  assert.ok(mvhd, "MP4 has mvhd");
  const movie = fullBoxDuration(buffer, mvhd);
  const tracks = [];
  for (const trak of moovKids.filter((box) => box.type === "trak")) {
    const kids = readBoxes(buffer, trak.payload, trak.end);
    const tkhd = kids.find((box) => box.type === "tkhd");
    const mdia = kids.find((box) => box.type === "mdia");
    assert.ok(tkhd && mdia, "trak has tkhd and mdia");
    const version = buffer[tkhd.payload];
    const sizeOffset = tkhd.payload + (version === 1 ? 88 : 76);
    const width = buffer.readUInt32BE(sizeOffset) / 65536;
    const height = buffer.readUInt32BE(sizeOffset + 4) / 65536;
    const mdiaKids = readBoxes(buffer, mdia.payload, mdia.end);
    const mdhd = mdiaKids.find((box) => box.type === "mdhd");
    const hdlr = mdiaKids.find((box) => box.type === "hdlr");
    const minf = mdiaKids.find((box) => box.type === "minf");
    const handler = buffer.toString("latin1", hdlr.payload + 8, hdlr.payload + 12);
    const media = fullBoxDuration(buffer, mdhd);
    const stbl = readBoxes(buffer, minf.payload, minf.end).find((box) => box.type === "stbl");
    const stblKids = readBoxes(buffer, stbl.payload, stbl.end);
    const stsd = stblKids.find((box) => box.type === "stsd");
    const stts = stblKids.find((box) => box.type === "stts");
    const stsz = stblKids.find((box) => box.type === "stsz");
    const entryOffset = stsd.payload + 8;
    const entrySize = buffer.readUInt32BE(entryOffset);
    const entryType = buffer.toString("latin1", entryOffset + 4, entryOffset + 8);
    const entry = buffer.subarray(entryOffset, entryOffset + entrySize);
    let profile = null;
    let av1 = null;
    if (entryType === "avc1") {
      const avcC = entry.indexOf("avcC");
      if (avcC >= 0) profile = entry[avcC + 5];
    } else if (entryType === "av01") {
      const av1C = entry.indexOf("av1C");
      if (av1C >= 0) {
        const payload = av1C + 4;
        const byte1 = entry[payload + 1];
        const byte2 = entry[payload + 2];
        av1 = {
          profile: (byte1 >> 5) & 7,
          level: byte1 & 0x1f,
          tier: (byte2 >> 7) & 1,
          highBitDepth: (byte2 >> 6) & 1,
          twelveBit: (byte2 >> 5) & 1,
          monochrome: (byte2 >> 4) & 1,
        };
      }
    }
    let sampleCount = 0;
    let sampleDelta = 0;
    if (stts) {
      const n = buffer.readUInt32BE(stts.payload + 4);
      let at = stts.payload + 8;
      for (let i = 0; i < n; i += 1) {
        const count = buffer.readUInt32BE(at);
        const delta = buffer.readUInt32BE(at + 4);
        sampleCount += count;
        sampleDelta = delta;
        at += 8;
      }
    }
    if (!sampleCount && stsz) sampleCount = buffer.readUInt32BE(stsz.payload + 8);
    tracks.push({
      handler,
      width,
      height,
      codec: entryType,
      profile,
      av1,
      timescale: media.timescale,
      duration: media.duration / media.timescale,
      sampleCount,
      sampleDelta,
      fps: sampleDelta ? media.timescale / sampleDelta : 0,
    });
  }
  return {
    duration: movie.duration / movie.timescale,
    tracks,
  };
}

// A 62 s stereo 48 kHz WAV with two short tone bursts: at source 0-0.4 s and
// 1.5-1.9 s. The quiet stretches let the tests tell where the muxed audio
// actually starts (audio range offset / lead-in silence).
function writeTestWav(filePath, seconds = 62) {
  const rate = 48000;
  const channels = 2;
  const frames = Math.round(seconds * rate);
  const dataBytes = frames * channels * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * channels * 2, 28);
  buffer.writeUInt16LE(channels * 2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataBytes, 40);
  for (const [from, to] of [[0, 0.4], [1.5, 1.9]]) {
    const start = Math.round(from * rate);
    const end = Math.round(to * rate);
    for (let i = start; i < end; i += 1) {
      const value = Math.round(Math.sin((i / rate) * Math.PI * 2 * 440) * 0.5 * 0x7fff);
      const offset = 44 + i * 4;
      buffer.writeInt16LE(value, offset);
      buffer.writeInt16LE(value, offset + 2);
    }
  }
  fs.writeFileSync(filePath, buffer);
}

function decodeAudioRms(file, rate = 8000, windows) {
  // The bundled FFmpeg has no raw PCM muxer, so decode to a temp WAV and read
  // its data chunk.
  const wavPath = `${file}.decoded.wav`;
  execFileSync(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-y", "-i", file,
    "-map", "0:a:0", "-ac", "1", "-ar", String(rate), wavPath,
  ], { maxBuffer: 128 * 1024 * 1024 });
  const raw = fs.readFileSync(wavPath);
  fs.rmSync(wavPath, { force: true });
  const dataAt = raw.indexOf("data", 12, "latin1");
  assert.ok(dataAt > 0, "decoded WAV has a data chunk");
  const dataStart = dataAt + 8;
  const sampleCount = Math.floor((raw.length - dataStart) / 2);
  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) samples[i] = raw.readInt16LE(dataStart + i * 2);
  return windows.map(([from, to]) => {
    const a = Math.round(from * rate);
    const b = Math.min(samples.length, Math.round(to * rate));
    if (b <= a) return 0;
    let sum = 0;
    for (let i = a; i < b; i += 1) {
      const v = samples[i] / 32768;
      sum += v * v;
    }
    return Math.sqrt(sum / (b - a));
  });
}

function makePageSource() {
  return `
import { clipAudioWindow, trimChartAudio, frameCountForDuration } from "./src/video/timeline.js";
import { qualityPlan } from "./src/video/budget.js";
import { serializeScene } from "./src/video/serialization.js";
import { runWithBudgetRedo } from "./src/video/exportRedo.js";
import { probeVideoEncoderSupport } from "./src/video/encoder.js";

const SAMPLE_RATE = 48000;

function makeAudio(seconds) {
  const length = Math.ceil((seconds + 2) * SAMPLE_RATE);
  const data = new Float32Array(length);
  for (const [from, to] of [[0, 0.4], [1.5, 1.9]]) {
    const start = Math.round(from * SAMPLE_RATE);
    const end = Math.round(to * SAMPLE_RATE);
    for (let i = start; i < end; i += 1) data[i] = Math.sin((i / SAMPLE_RATE) * Math.PI * 2 * 440) * 0.5;
  }
  return { sampleRate: SAMPLE_RATE, length, numberOfChannels: 2, duration: length / SAMPLE_RATE, getChannelData: () => data };
}

function makeScene(seconds, start = 0, chartOffset = 0) {
  const secondsPerTick = 60 / (120 * 192);
  const tickToSeconds = (tick) => tick * secondsPerTick;
  const notes = [];
  for (let t = 0.25; t < seconds; t += 0.25) {
    const index = Math.round(t * 4);
    notes.push({
      tick: Math.round((start + t) / secondsPerTick),
      time: start + t,
      endTime: start + t,
      sustain: 0,
      frets: [index % 5],
      open: false,
      tap: false,
      force: false,
    });
  }
  const track = {
    instrument: "guitar",
    song: { offset: 0, resolution: 192 },
    tempoMap: {
      segments: [{ tick: 0, time: 0, bpm: 120, secondsPerTick }],
      timeSignatures: [{ tick: 0, numerator: 4, denominator: 4 }],
      tickToSeconds,
      secondsToTick: (s) => s / secondsPerTick,
    },
    notes,
    starPower: [],
    solos: [],
    fills: [],
    rolls: [],
  };
  return serializeScene({
    chartOffset,
    videoOffset: 0,
    range: { start, end: start + seconds },
    songInfo: { show: true, title: "Test Song", artist: "Test Artist", waveform: Array(40).fill(0.5) },
    bgVideoOn: false,
    lanes: [{ key: "guitar:expert:test", id: "guitar", kind: "highway", track }],
  });
}

function toBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function runWorkerEncode({ plan, mode, scene, clip, name, fileHandle = null, audio, maxBytes = null }) {
  const fps = plan.fps;
  const frameCount = frameCountForDuration(scene.range.end - scene.range.start, fps);
  const channels = mode === "web" ? trimChartAudio(audio, clip, 2) : null;
  const code = window.__videoWorkerCode;
  const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })), { type: "module" });
  let jobId = "";
  let outputPath = "";
  try {
    return await new Promise(async (resolve, reject) => {
      let chain = Promise.resolve();
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      if (mode === "desktop") {
        const chosen = await window.autochart.video.chooseSavePath({ defaultName: name });
        if (!chosen || chosen.canceled) return fail(new Error("save dialog canceled"));
        outputPath = chosen.path;
        const job = await window.autochart.video.beginEncode({
          path: outputPath,
          songId: "test-song",
          preset: plan.preset,
          plan,
          clip: { sourceStart: clip.sourceStart, silence: clip.silence, duration: clip.duration },
          fps,
          metadata: { title: "Test Song", artist: "Test Artist" },
          ...(maxBytes ? { maxBytes } : {}),
        });
        jobId = job.jobId;
      }
      worker.onerror = (event) => fail(new Error("worker error: " + (event.message || "unknown")));
      worker.onmessage = (event) => {
        const data = event.data || {};
        if (data.type === "ready") {
          if (data.encoder) window.lastEncoder = data.encoder;
          return;
        }
        if (data.type === "progress") return;
        if (data.type === "batch") {
          chain = chain.then(async () => {
            try {
              await window.autochart.video.writeVideoChunk({ jobId, data: data.data });
              worker.postMessage({ type: "ack", id: data.id });
            } catch (error) {
              worker.postMessage({ type: "ack", id: data.id, error: error?.message || String(error) });
              fail(error);
            }
          });
          return;
        }
        if (data.type === "encoded" && mode === "desktop") {
          chain.then(async () => {
            try {
              const result = await window.autochart.video.finalizeMux({
                jobId,
                clip: { sourceStart: clip.sourceStart, silence: clip.silence, duration: clip.duration },
                audioBitrate: plan.audioBitrate,
                fps,
                metadata: { title: "Test Song", artist: "Test Artist" },
              });
              if (settled) return;
              settled = true;
              resolve({ path: result.path, sizeBytes: result.sizeBytes, plan, frameCount, attempts: result.attempts || null, audioCodec: result.audioCodec || "aac", format: result.format || plan.format });
            } catch (error) { fail(error); }
          });
          return;
        }
        if (data.type === "mp4") {
          if (settled) return;
          settled = true;
          const bytes = new Uint8Array(data.data);
          resolve({ base64: toBase64(bytes), sizeBytes: bytes.length, audioCodec: data.audioCodec, plan, frameCount, streamed: false, encoder: window.lastEncoder || null });
          return;
        }
        if (data.type === "mp4streamed") {
          if (settled) return;
          settled = true;
          resolve({ sizeBytes: data.sizeBytes, audioCodec: data.audioCodec, plan, frameCount, streamed: true, encoder: window.lastEncoder || null });
          return;
        }
        if (data.type === "error") fail(new Error(data.message || "worker failed"));
      };
      worker.postMessage({
        type: "start",
        mode,
        plan,
        scene,
        assets: {},
        fonts: [],
        audio: mode === "web" ? { sampleRate: audio.sampleRate, channels } : null,
        fileHandle: mode === "web" ? fileHandle : null,
        encoderBitrate: mode === "desktop"
          ? plan.intermediateBitrate
          : (plan.webVideoBitrate ?? plan.videoBitrate),
        encoderBitrateMode: mode === "desktop"
          ? plan.intermediateBitrateMode
          : plan.bitrateMode,
        frameCount,
      });
    });
  } finally {
    worker.terminate();
  }
}

window.runExport = async function runExport({ seconds, preset, quality, format = "av1", mode, name, start = 0, chartOffset = 0, leadIn = 0, stream = false, maxBytes = null, planMaxBytes = null, webCodec = null }) {
  const chosenQuality = quality || preset || "balanced";
  const plan = qualityPlan(chosenQuality, seconds, { format, ...(planMaxBytes ? { maxBytes: planMaxBytes } : {}) });
  if (webCodec) plan.webCodec = webCodec;
  const scene = makeScene(seconds, start, chartOffset);
  const clip = clipAudioWindow({ start, end: start + seconds, chartOffset, leadIn, fps: plan.fps });
  const audio = makeAudio(seconds + Math.abs(chartOffset) + Math.abs(leadIn) + 2);
  let fileHandle = null;
  let streamKey = "";
  if (mode === "web" && stream) {
    const dir = await navigator.storage.getDirectory();
    streamKey = "stream-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".mp4";
    fileHandle = await dir.getFileHandle(streamKey, { create: true });
  }
  const result = await runWorkerEncode({ plan, mode, scene, clip, name, fileHandle, audio, maxBytes });
  if (mode === "web" && stream) {
    const dir = await navigator.storage.getDirectory();
    const file = await (await dir.getFileHandle(streamKey)).getFile();
    const bytes = new Uint8Array(await file.arrayBuffer());
    return { base64: toBase64(bytes), fileSize: bytes.length, sizeBytes: result.sizeBytes, audioCodec: result.audioCodec, plan, frameCount: result.frameCount, streamed: true, encoder: result.encoder };
  }
  return { ...result, encoder: result.encoder || window.lastEncoder || null };
};

// The desktop main process redid the AV1 step from the kept intermediate
// when the lowered budget was blamed; the worker only rendered once.
window.runRedoTest = async function runRedoTest({ seconds = 2, maxBytes, name, quality = "discord", format = "av1" }) {
  const plan = qualityPlan(quality, seconds, { format });
  const scene = makeScene(seconds);
  const clip = clipAudioWindow({ start: 0, end: seconds, chartOffset: 0, leadIn: 0, fps: plan.fps });
  const audio = makeAudio(seconds + 2);
  const result = await runWorkerEncode({ plan, mode: "desktop", scene, clip, name, audio, maxBytes });
  return {
    attempts: result.attempts || [],
    final: { path: result.path, sizeBytes: result.sizeBytes },
  };
};

// Cancels a Discord export while the worker is rendering / FFmpeg is encoding
// the arriving frames. The save path may already hold an older file.
window.runCancelTest = async function runCancelTest({ seconds = 20, name, quality = "discord", format = "av1" }) {
  const plan = qualityPlan(quality, seconds, { format });
  const scene = makeScene(seconds);
  const clip = clipAudioWindow({ start: 0, end: seconds, chartOffset: 0, leadIn: 0, fps: plan.fps });
  const chosen = await window.autochart.video.chooseSavePath({ defaultName: name });
  if (!chosen || chosen.canceled) throw new Error("save dialog canceled");
  const job = await window.autochart.video.beginEncode({
    path: chosen.path,
    songId: "test-song",
    preset: plan.preset,
    plan,
    clip: { sourceStart: clip.sourceStart, silence: clip.silence, duration: clip.duration },
    fps: plan.fps,
    metadata: { title: "Test Song", artist: "Test Artist" },
  });
  const code = window.__videoWorkerCode;
  const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })), { type: "module" });
  const frameCount = frameCountForDuration(seconds, plan.fps);
  let sawProgress = false;
  let wroteChunk = false;
  worker.onmessage = async (event) => {
    const data = event.data || {};
    if (data.type === "progress" && data.frame > 5) sawProgress = true;
    if (data.type === "batch") {
      try {
        await window.autochart.video.writeVideoChunk({ jobId: job.jobId, data: data.data });
        wroteChunk = true;
      } catch {}
      worker.postMessage({ type: "ack", id: data.id });
    }
  };
  worker.postMessage({
    type: "start",
    mode: "desktop",
    plan,
    scene,
    assets: {},
    fonts: [],
    audio: null,
    encoderBitrate: plan.intermediateBitrate,
    encoderBitrateMode: plan.intermediateBitrateMode,
    frameCount,
  });
  for (let i = 0; i < 200 && !(sawProgress && wroteChunk); i += 1) await new Promise((r) => setTimeout(r, 50));
  worker.terminate();
  await window.autochart.video.cancelExport({ jobId: job.jobId });
  return { sawProgress, wroteChunk, outputPath: chosen.path };
};

// Cancels during the AV1-only redo step (the worker finished once, the first
// AV1 pass was over a deliberately tiny budget, and the retry was in flight).
window.runCancelRetryTest = async function runCancelRetryTest({ seconds = 2, maxBytes = 200_000, name, quality = "discord", format = "av1" }) {
  const plan = qualityPlan(quality, seconds, { format });
  const scene = makeScene(seconds);
  const clip = clipAudioWindow({ start: 0, end: seconds, chartOffset: 0, leadIn: 0, fps: plan.fps });
  const audio = makeAudio(seconds + 2);
  const channels = null;
  const chosen = await window.autochart.video.chooseSavePath({ defaultName: name });
  if (!chosen || chosen.canceled) throw new Error("save dialog canceled");
  const job = await window.autochart.video.beginEncode({
    path: chosen.path,
    songId: "test-song",
    preset: plan.preset,
    plan,
    clip: { sourceStart: clip.sourceStart, silence: clip.silence, duration: clip.duration },
    fps: plan.fps,
    metadata: { title: "Test Song", artist: "Test Artist" },
    maxBytes,
  });
  const code = window.__videoWorkerCode;
  const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })), { type: "module" });
  const frameCount = frameCountForDuration(seconds, plan.fps);
  let finalizePromise = null;
  let sawRetry = false;
  let sawProgress = false;
  let cancelSent = false;
  let chain = Promise.resolve();
  let workerDone;
  const finishedWorker = new Promise((resolve) => { workerDone = resolve; });
  worker.onmessage = async (event) => {
    const data = event.data || {};
    if (data.type === "progress" && data.frame > 5) sawProgress = true;
    if (data.type === "batch") {
      chain = chain.then(async () => {
        try { await window.autochart.video.writeVideoChunk({ jobId: job.jobId, data: data.data }); } catch {}
        worker.postMessage({ type: "ack", id: data.id });
      });
    }
    if (data.type === "encoded") {
      chain.then(async () => {
        try {
          finalizePromise = window.autochart.video.finalizeMux({
            jobId: job.jobId,
            clip: { sourceStart: clip.sourceStart, silence: clip.silence, duration: clip.duration },
            audioBitrate: plan.audioBitrate,
            fps: plan.fps,
            metadata: { title: "Test Song", artist: "Test Artist" },
          });
        } catch (error) {
          workerDone({ error: String(error?.message || error) });
        }
      });
      workerDone(null);
    }
  };
  worker.postMessage({
    type: "start",
    mode: "desktop",
    plan,
    scene,
    assets: {},
    fonts: [],
    audio: null,
    encoderBitrate: plan.intermediateBitrate,
    encoderBitrateMode: plan.intermediateBitrateMode,
    frameCount,
  });
  await finishedWorker;
  for (let i = 0; i < 500 && !finalizePromise; i += 1) await new Promise((r) => setTimeout(r, 10));
  for (let i = 0; i < 400 && !cancelSent; i += 1) {
    const progress = await window.autochart.video.getProgress({ jobId: job.jobId });
    if (progress && progress.attempt >= 1) {
      sawRetry = true;
      cancelSent = true;
      await window.autochart.video.cancelExport({ jobId: job.jobId });
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  worker.terminate();
  let error = "";
  if (finalizePromise) {
    try { await finalizePromise; } catch (caught) { error = String(caught?.message || caught); }
  }
  return { sawProgress, sawRetry, cancelSent, error, outputPath: chosen.path };
};

// WebCodecs support probe used by the web sheet's disabled options.
window.probeWebSupport = async function probeWebSupport() {
  const plans = ["discord", "balanced", "high"].map((quality) => qualityPlan(quality, 175, { format: "av1" }));
  return [...(await probeVideoEncoderSupport(plans))];
};

// Real noisy, fast-moving 1080p60 video through the desktop pipeline with a
// low ceiling, in either format. The page renders random frames and encodes the
// H.264 intermediate with WebCodecs, then the main process runs the capped-CRF
// final encode and measures/redoes it under the ceiling.
window.runNoisyCeiling = async function runNoisyCeiling({ format = "av1", seconds = 1.5, maxBytes = 350_000, name }) {
  const plan = qualityPlan("balanced", seconds, { format, maxBytes });
  const chosen = await window.autochart.video.chooseSavePath({ defaultName: name });
  if (!chosen || chosen.canceled) throw new Error("save dialog canceled");
  const job = await window.autochart.video.beginEncode({
    path: chosen.path,
    songId: "test-song",
    preset: plan.preset,
    plan,
    clip: { sourceStart: 0, silence: 0, duration: seconds },
    fps: 60,
    metadata: { title: "Noise", artist: "Test" },
    maxBytes,
  });
  const width = plan.width;
  const height = plan.height;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  const tileW = 480;
  const tileH = 270;
  const tile = new OffscreenCanvas(tileW, tileH);
  const tctx = tile.getContext("2d", { willReadFrequently: true });
  const image = tctx.createImageData(tileW, tileH);
  ctx.imageSmoothingEnabled = false;
  const chunks = [];
  let encoderError = null;
  const encoder = new VideoEncoder({
    output: (chunk) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      chunks.push(data);
    },
    error: (error) => { encoderError = error; },
  });
  encoder.configure({
    codec: "avc1.64002a",
    width,
    height,
    framerate: 60,
    bitrate: plan.intermediateBitrate,
    bitrateMode: "variable",
    hardwareAcceleration: "no-preference",
    avc: { format: "annexb" },
  });
  const frameCount = Math.round(seconds * 60);
  let seed = 123456789;
  const nextRandom = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed >>> 24;
  };
  // Fast-moving colorful blocks with fresh grain every frame: noisy and
  // fast-moving like a busy background video, but encodable at a low bitrate.
  const pixels = image.data;
  for (let i = 0; i < frameCount; i += 1) {
    let p = 0;
    for (let y = 0; y < tileH; y += 1) {
      for (let x = 0; x < tileW; x += 1) {
        const bx = x >> 1;
        const by = y >> 1;
        pixels[p] = Math.max(16, Math.min(255, ((bx * 7 + by * 3 + i * 23) & 255) + (nextRandom() & 31) - 16));
        pixels[p + 1] = Math.max(16, Math.min(255, ((bx * 5 - by * 7 + i * 17) & 255) + (nextRandom() & 31) - 16));
        pixels[p + 2] = Math.max(16, Math.min(255, ((bx * 3 + by * 5 + i * 11) & 255) + (nextRandom() & 31) - 16));
        pixels[p + 3] = 255;
        p += 4;
      }
    }
    tctx.putImageData(image, 0, 0);
    ctx.drawImage(tile, 0, 0, width, height);
    const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1_000_000) / 60), duration: Math.round(1_000_000 / 60) });
    encoder.encode(frame, { keyFrame: i % 120 === 0 });
    frame.close();
    while (encoder.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 2));
    if (encoderError) throw encoderError;
  }
  await encoder.flush();
  encoder.close();
  if (encoderError) throw encoderError;
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  const batchSize = 1_500_000;
  for (let at = 0; at < joined.length; at += batchSize) {
    await window.autochart.video.writeVideoChunk({ jobId: job.jobId, data: joined.subarray(at, Math.min(joined.length, at + batchSize)) });
  }
  const result = await window.autochart.video.finalizeMux({
    jobId: job.jobId,
    clip: { sourceStart: 0, silence: 0, duration: seconds },
    audioBitrate: plan.audioBitrate,
    fps: 60,
    metadata: { title: "Noise", artist: "Test" },
  });
  return {
    path: result.path,
    sizeBytes: result.sizeBytes,
    attempts: result.attempts || [],
    maxBytes: plan.maxBytes,
    format: result.format,
    plan,
  };
};

// Cancels a two-pass H.264 export while pass 1 is running, after the worker
// has finished rendering the intermediate.
window.runCancelTwoPassTest = async function runCancelTwoPassTest({ seconds = 2, name }) {
  const base = qualityPlan("discord", seconds, { format: "h264" });
  const plan = { ...base, crf: null, twoPass: true, probeCrf: false };
  const scene = makeScene(seconds);
  const clip = clipAudioWindow({ start: 0, end: seconds, chartOffset: 0, leadIn: 0, fps: plan.fps });
  const audio = makeAudio(seconds + 2);
  const chosen = await window.autochart.video.chooseSavePath({ defaultName: name });
  if (!chosen || chosen.canceled) throw new Error("save dialog canceled");
  const job = await window.autochart.video.beginEncode({
    path: chosen.path,
    songId: "test-song",
    preset: plan.preset,
    plan,
    clip: { sourceStart: clip.sourceStart, silence: clip.silence, duration: clip.duration },
    fps: 60,
    metadata: { title: "Test Song", artist: "Test Artist" },
  });
  const code = window.__videoWorkerCode;
  const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })), { type: "module" });
  const frameCount = frameCountForDuration(seconds, 60);
  let finalizePromise = null;
  let workerDone;
  const finishedWorker = new Promise((resolve) => { workerDone = resolve; });
  let chain = Promise.resolve();
  worker.onmessage = (event) => {
    const data = event.data || {};
    if (data.type === "batch") {
      chain = chain.then(async () => {
        try { await window.autochart.video.writeVideoChunk({ jobId: job.jobId, data: data.data }); } catch {}
        worker.postMessage({ type: "ack", id: data.id });
      });
    }
    if (data.type === "encoded") {
      chain.then(() => {
        finalizePromise = window.autochart.video.finalizeMux({
          jobId: job.jobId,
          clip: { sourceStart: clip.sourceStart, silence: clip.silence, duration: clip.duration },
          audioBitrate: plan.audioBitrate,
          fps: 60,
          metadata: { title: "Test Song", artist: "Test Artist" },
        });
        workerDone(null);
      });
    }
  };
  worker.postMessage({
    type: "start",
    mode: "desktop",
    plan,
    scene,
    assets: {},
    fonts: [],
    audio: null,
    encoderBitrate: plan.intermediateBitrate,
    encoderBitrateMode: plan.intermediateBitrateMode,
    frameCount,
  });
  await finishedWorker;
  for (let i = 0; i < 500 && !finalizePromise; i += 1) await new Promise((r) => setTimeout(r, 10));
  let sawFinalProgress = false;
  let cancelSent = false;
  for (let i = 0; i < 600 && !cancelSent; i += 1) {
    const progress = await window.autochart.video.getProgress({ jobId: job.jobId });
    if (progress && progress.fraction > 0.45) {
      sawFinalProgress = true;
      cancelSent = true;
      await window.autochart.video.cancelExport({ jobId: job.jobId });
      break;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  worker.terminate();
  let error = "";
  if (finalizePromise) {
    try { await finalizePromise; } catch (caught) { error = String(caught?.message || caught); }
  }
  return { sawFinalProgress, cancelSent, error, outputPath: chosen.path };
};
`;
}

async function main() {
  const { qualityPlan, retryPlan, DISCORD_MAX_BYTES } = await import("../src/video/budget.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "autochart-video-export-"));
  const exportDir = path.join(root, "exports");
  const tmpDir = path.join(root, "tmp");
  fs.mkdirSync(exportDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  process.env.AUTOCHART_VIDEO_EXPORT_DIR = exportDir;
  const audioFile = path.join(root, "test-audio.wav");
  writeTestWav(audioFile);
  await app.whenReady();
  app.setPath("temp", tmpDir);
  registerVideoExportIpc({
    app, ipcMain, dialog, shell, BrowserWindow,
    resolveAudioPath: async (songId) => {
      if (songId !== "test-song") throw new Error("unknown test song");
      return audioFile;
    },
  });

  // Pure mux/encode-args checks: exact audio window offset, -t instead of
  // -shortest, AV1 and x264 builders, and the retry planner parity.
  {
    const args = buildMuxArgs({
      videoPath: "/tmp/v.mp4", audioPath: "/tmp/a.wav",
      sourceStart: 57.15, silence: 0, duration: 30, fps: 60, audioBitrate: 128000,
      metadata: { title: "T", artist: "A" }, outputPath: "/tmp/o.mp4",
    });
    const ss = args.indexOf("-ss");
    assert.ok(ss >= 0 && args[ss + 1] === "57.15", "mux seeks to the exact audio start offset");
    const t = args.indexOf("-t");
    assert.ok(t >= 0 && args[t + 1] === "30", "mux bounds the output with -t");
    assert.ok(!args.includes("-shortest"), "never rely on -shortest with raw H.264");
    assert.ok(args.join(" ").includes("atrim=duration=30"), "audio is trimmed with atrim");
    const padded = buildMuxArgs({
      videoPath: "/tmp/v.mp4", audioPath: "/tmp/a.wav", silencePath: "/tmp/s.wav",
      sourceStart: 0, silence: 1.5, duration: 10, fps: 60, audioBitrate: 128000,
      metadata: {}, outputPath: "/tmp/o.mp4",
    });
    assert.ok(padded.join(" ").includes("concat=n=2:v=0:a=1"), "lead-in silence is concatenated before the source audio");

    const av1Pipe = buildAv1Args({
      stdin: true, audioPath: "/tmp/a.wav", sourceStart: 57.15, silence: 0,
      duration: 30, fps: 60, width: 960, height: 540, videoBitrate: 785000, audioBitrate: 96000, preset: 8,
      metadata: { title: "T", artist: "A" }, outputPath: "/tmp/o.mp4",
    }).join(" ");
    assert.ok(av1Pipe.includes("-f h264") && av1Pipe.includes("-i pipe:0"), "AV1 streams raw H.264 from stdin");
    assert.ok(av1Pipe.includes("-c:v libsvtav1") && av1Pipe.includes("-preset 8"), "AV1 uses SVT-AV1 preset 8");
    assert.ok(av1Pipe.includes("-vf scale=960:540:flags=lanczos"), "AV1 scales the 1440p intermediate with Lanczos");
    assert.ok(av1Pipe.includes("-b:v 785000") && av1Pipe.includes("-g 300"), "AV1 targets the planned bitrate with GOP 300");
    assert.ok(av1Pipe.includes("-pix_fmt yuv420p") && av1Pipe.includes("-c:a aac"), "AV1 output is 8-bit yuv420p with AAC");
    assert.ok(av1Pipe.includes("-progress pipe:1") && av1Pipe.includes("-movflags +faststart"), "AV1 reports progress and is faststart");
    assert.ok(av1Pipe.includes("atrim=duration=30") && !av1Pipe.includes("-shortest"), "audio is bounded by atrim and -t");
    const av1File = buildAv1Args({
      videoPath: "/tmp/video.h264", stdin: false, audioPath: "/tmp/a.wav", sourceStart: 0,
      silence: 0, duration: 5, fps: 60, videoBitrate: 500000, audioBitrate: 128000,
      preset: 8, metadata: {}, outputPath: "/tmp/o.mp4",
    }).join(" ");
    assert.ok(!av1File.includes("pipe:0") && av1File.includes("-i /tmp/video.h264"), "a redo reads the kept intermediate file");
    const av1Crf = buildAv1Args({
      stdin: false, videoPath: "/tmp/video.h264", audioPath: "/tmp/a.wav", duration: 30, fps: 60,
      crf: 26, maxRate: 8_800_000, videoBitrate: 7_500_000, audioBitrate: 256000, preset: 8,
      metadata: {}, outputPath: "/tmp/o.mp4",
    }).join(" ");
    assert.ok(av1Crf.includes("-crf 26") && !av1Crf.includes("-b:v"), "Balanced/High AV1 uses capped CRF");
    assert.ok(av1Crf.includes("-maxrate 8800000") && av1Crf.includes("-svtav1-params mbr-overshoot-pct=0"));
    const x264Crf = buildX264Args({
      videoPath: "/tmp/video.h264", audioPath: "/tmp/a.wav", duration: 30, fps: 60,
      width: 960, height: 540, crf: 23, maxRate: 5_260_000, audioBitrate: 128000, preset: "medium",
      metadata: {}, outputPath: "/tmp/o.mp4",
    }).join(" ");
    assert.ok(x264Crf.includes("-c:v libx264") && x264Crf.includes("-preset medium") && x264Crf.includes("-crf 23"));
    assert.ok(x264Crf.includes("-vf scale=960:540:flags=lanczos"), "x264 scales the 1440p intermediate with Lanczos");
    assert.ok(x264Crf.includes("-maxrate 5260000") && x264Crf.includes("-bufsize 10520000"), "x264 capped CRF uses VBV");
    const x264Pass1 = buildX264Args({
      videoPath: "/tmp/video.h264", audioPath: "/tmp/a.wav", duration: 30, fps: 60,
      width: 960, height: 540, videoBitrate: 800000, audioBitrate: 96000, twoPass: true, pass: 1,
      passlogfile: "/tmp/log", metadata: {}, outputPath: "/tmp/o.mp4",
    }).join(" ");
    assert.ok(x264Pass1.includes("-pass 1") && x264Pass1.includes("-f null") && !x264Pass1.includes("-c:a"));
    assert.ok(x264Pass1.includes("-vf scale=960:540:flags=lanczos"));
    const x264Pass2 = buildX264Args({
      videoPath: "/tmp/video.h264", audioPath: "/tmp/a.wav", duration: 30, fps: 60,
      width: 960, height: 540, videoBitrate: 800000, audioBitrate: 96000, twoPass: true, pass: 2,
      passlogfile: "/tmp/log", metadata: {}, outputPath: "/tmp/o.mp4",
    }).join(" ");
    assert.ok(x264Pass2.includes("-pass 2") && x264Pass2.includes("-c:a aac") && x264Pass2.endsWith("/tmp/o.mp4"));
    assert.ok(x264Pass2.includes("-vf scale=960:540:flags=lanczos"));

    const probeArgs = buildH264ProbeArgs({
      videoPath: "/tmp/video.h264", duration: 30, fps: 60, width: 960, height: 540, crf: 23, outputPath: "/tmp/probe.mp4",
    }).join(" ");
    assert.ok(probeArgs.includes("-i /tmp/video.h264") && probeArgs.includes("-vf scale=960:540:flags=lanczos"));
    assert.ok(probeArgs.includes("-c:v libx264") && probeArgs.includes("-preset veryfast") && probeArgs.includes("-crf 23"));
    assert.ok(probeArgs.includes("-an") && probeArgs.endsWith("/tmp/probe.mp4"), "the probe is video-only CRF 23");
    const av1ProbeArgs = buildAv1ProbeArgs({
      videoPath: "/tmp/video.h264", duration: 60, fps: 60, outputPath: "/tmp/av1-probe.mp4",
    }).join(" ");
    assert.ok(av1ProbeArgs.includes("-i /tmp/video.h264") && av1ProbeArgs.includes("-vf scale=1280:720:flags=lanczos"));
    assert.ok(av1ProbeArgs.includes("-c:v libx264") && av1ProbeArgs.includes("-preset veryfast") && av1ProbeArgs.includes("-crf 23"));
    assert.ok(av1ProbeArgs.includes("-an") && av1ProbeArgs.endsWith("/tmp/av1-probe.mp4"), "the AV1 size probe is video-only CRF 23");
    const verdictBase = { durationSec: 60, audioBitrate: 128000, maxBytes: 19_600_000, outputHeight: 1080 };
    assert.equal(av1CrfProbeVerdict({ ...verdictBase, probeBytes: 1_000_000 }), "fits");
    assert.equal(av1CrfProbeVerdict({ ...verdictBase, probeBytes: 20_000_000 }), "over");
    assert.equal(av1CrfProbeVerdict({ ...verdictBase, probeBytes: 9_000_000 }), "uncertain");
    assert.equal(av1CrfProbeVerdict({ ...verdictBase, probeBytes: 11_500_000, full: true }), "fits");

    const discordAv1 = qualityPlan("discord", 30, { format: "av1" });
    const mainRetry = retryAv1Plan(discordAv1, { maxBytes: DISCORD_MAX_BYTES, actualBytes: 23_000_000 });
    const budgetRetry = retryPlan(discordAv1, { maxBytes: DISCORD_MAX_BYTES, actualBytes: 23_000_000 });
    assert.equal(mainRetry.videoBitrate, budgetRetry.videoBitrate, "main-process redo matches the planner's retry");
    assert.equal(mainRetry.audioBitrate, budgetRetry.audioBitrate, "main-process redo matches the planner's audio rung");
    assert.equal(mainRetry.crf, discordAv1.crf, "Discord AV1 redo keeps capped CRF");
    assert.ok(mainRetry.videoBitrate < discordAv1.videoBitrate, "the redo lowers the rate cap");
    const discordH264Plan = qualityPlan("discord", 30, { format: "h264" });
    const h264MainRetry = retryFinalPlan(discordH264Plan, { maxBytes: DISCORD_MAX_BYTES, actualBytes: 23_000_000 });
    const h264BudgetRetry = retryPlan(discordH264Plan, { maxBytes: DISCORD_MAX_BYTES, actualBytes: 23_000_000 });
    assert.equal(h264MainRetry.videoBitrate, h264BudgetRetry.videoBitrate, "Discord H.264 redo matches planner");
    assert.equal(h264MainRetry.crf, null, "Discord H.264 redo switches to two-pass bitrate");
    assert.equal(h264MainRetry.twoPass, true);
    assert.equal(h264MainRetry.probeCrf, false);
    for (const quality of ["balanced", "high"]) {
      for (const format of ["av1", "h264"]) {
        const plan = qualityPlan(quality, 30, { format });
        const actual = plan.maxBytes + 2_000_000;
        const main = retryFinalPlan(plan, { maxBytes: plan.maxBytes, actualBytes: actual });
        const budget = retryPlan(plan, { maxBytes: plan.maxBytes, actualBytes: actual });
        assert.equal(main.videoBitrate, budget.videoBitrate, "steady-quality redo matches planner");
        assert.equal(main.crf, budget.crf);
        assert.equal(main.crf, format === "av1" ? plan.crf : null);
        assert.equal(main.twoPass, format === "h264");
      }
    }
    for (const format of ["av1", "h264"]) {
      const full = qualityPlan("discord", 175, { format });
      assert.equal(full.maxBytes, 20_000_000, "the full song keeps Discord's 20 MB maximum");
      assert.ok(full.estimatedBytes <= 20_000_000, "the full song plan stays under 20,000,000 bytes");
      assert.equal(full.crf, format === "av1" ? null : 23, "a whole AV1 song encodes at the budget bitrate");
      assert.equal(full.probeCrf, format === "h264", "a whole AV1 song skips the size probe");
    }
    assert.ok(estimateTempBytes({ intermediateBitrate: 50_000_000, duration: 30, maxBytes: 34_000_000 }) >= 50_000_000 * 30 / 8);
  }

  const workerBuilt = await esbuild.build({
    absWorkingDir: ROOT,
    entryPoints: [path.join(ROOT, "src", "video", "exportWorker.js")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "chrome120",
    write: false,
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  const pageBuilt = await esbuild.build({
    absWorkingDir: ROOT,
    stdin: { resolveDir: ROOT, contents: makePageSource(), loader: "js" },
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "chrome120",
    write: false,
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
    logLevel: "silent",
  });
  const html = `<!doctype html><html><body><script>${pageBuilt.outputFiles[0].text}</script></body></html>`;
  const htmlPath = path.join(root, "index.html");
  fs.writeFileSync(htmlPath, html);

  const win = new BrowserWindow({
    show: false,
    width: 640,
    height: 360,
    webPreferences: {
      preload: path.join(ROOT, "electron", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    console.error("Renderer exited:", details);
    app.exit(1);
  });
  await win.loadFile(htmlPath);
  await win.webContents.executeJavaScript(`window.__videoWorkerCode = ${JSON.stringify(workerBuilt.outputFiles[0].text)}; void 0;`);
  const evaluate = (code) => win.webContents.executeJavaScript(code);

  const results = [];
  try {
    // Desktop: all six quality/format combinations through the H.264
    // intermediate -> FFmpeg final pipeline, every file under its ceiling.
    const shorts = [
      { key: "discord30", seconds: 30, quality: "discord", format: "av1", mode: "desktop", name: "discord-30s.mp4", codec: "av01", width: 1920, height: 1080, frames: 1800, duration: 30 },
      { key: "discord60", seconds: 60, quality: "discord", format: "av1", mode: "desktop", name: "discord-60s.mp4", codec: "av01", width: 1920, height: 1080, frames: 3600, duration: 60 },
      { key: "discordH264", seconds: 2, quality: "discord", format: "h264", mode: "desktop", name: "discord-h264-2s.mp4", codec: "avc1", width: 1920, height: 1080, frames: 120, duration: 2 },
      { key: "balanced30", seconds: 30, quality: "balanced", format: "av1", mode: "desktop", name: "balanced-30s.mp4", codec: "av01", width: 1920, height: 1080, frames: 1800, duration: 30 },
      { key: "balancedAv1", seconds: 1, quality: "balanced", format: "av1", mode: "desktop", name: "balanced-av1-1s.mp4", codec: "av01", width: 1920, height: 1080, frames: 60, duration: 1 },
      { key: "balancedH264", seconds: 2, quality: "balanced", format: "h264", mode: "desktop", name: "balanced-h264-2s.mp4", codec: "avc1", width: 1920, height: 1080, frames: 120, duration: 2 },
      { key: "highAv1", seconds: 1, quality: "high", format: "av1", mode: "desktop", name: "high-av1-1s.mp4", codec: "av01", width: 2560, height: 1440, frames: 60, duration: 1 },
      { key: "highH264", seconds: 1, quality: "high", format: "h264", mode: "desktop", name: "high-h264-1s.mp4", codec: "avc1", width: 2560, height: 1440, frames: 60, duration: 1 },
    ];
    for (const spec of shorts) {
      const result = await evaluate(`window.runExport(${JSON.stringify(spec)})`);
      const file = fs.readFileSync(result.path);
      const mp4 = parseMp4(file);
      results.push({ spec, result, mp4 });
      assert.ok(result.sizeBytes <= result.plan.maxBytes, `${spec.key} is under its shown maximum (${result.sizeBytes} <= ${result.plan.maxBytes})`);
      assert.ok(file.length <= result.plan.maxBytes, `${spec.key} on disk is under its shown maximum`);
      assert.equal(result.audioCodec, "aac");
      assert.equal(result.format, spec.format);
      assertVideoTrack(mp4, {
        codec: spec.codec,
        ...(spec.codec === "avc1" ? { profile: 0x64 } : {}),
        width: spec.width, height: spec.height, fps: 60, frames: spec.frames, duration: spec.duration,
      });
      assertAudioTrack(mp4, { codecs: ["mp4a"], duration: spec.duration });
      assert.equal(mp4.tracks.filter((track) => track.handler === "vide").length, 1);
      assert.equal(result.encoder.width, 2560, `${spec.key} renders its intermediate at 1440p`);
      assert.equal(result.encoder.height, 1440);
    }
    const discord30 = results.find((item) => item.spec.key === "discord30");
    const discord60 = results.find((item) => item.spec.key === "discord60");
    assert.equal(discord30.result.plan.probeCrf, false, "a 30 s Discord clip stays on the short capped-CRF path");
    assert.equal(discord60.result.plan.probeCrf, true, "a 60 s Discord AV1 clip probes CRF 30's size first");
    assert.ok(discord30.mp4.tracks.some((track) => track.codec === "av01"), "Discord AV1 video track");
    assert.ok(discord30.result.encoder?.codec?.startsWith("avc1.64"), "the intermediate stepped through a H.264 High config");
    assert.ok(["prefer-hardware", "no-preference", "prefer-software"].includes(discord30.result.encoder.hardwareAcceleration));
    assert.equal(discord30.result.encoder.fallback, discord30.result.encoder.hardwareAcceleration !== "prefer-hardware");
    const discordH264 = results.find((item) => item.spec.key === "discordH264");
    assert.ok(discordH264.result.attempts.length >= 1, "Discord H.264 ran x264");
    assert.equal(discordH264.result.plan.crf, 23, "a short Discord H.264 clip runs CRF 23");
    assert.equal(discordH264.result.plan.twoPass, false, "a short clip that fits the budget stays single-pass CRF");
    assert.equal(discordH264.result.plan.x264Preset, "slower");
    const balanced30 = results.find((item) => item.spec.key === "balanced30");
    assert.ok(discord30.result.sizeBytes <= Math.ceil(balanced30.result.sizeBytes * 1.005), `short Discord AV1 (${discord30.result.sizeBytes} B) is no bigger than Balanced (${balanced30.result.sizeBytes} B) within encoder rounding`);
    assert.ok(discord30.result.sizeBytes < 20_000_000, "short Discord AV1 stays under 20,000,000 bytes");
    const balancedH264 = results.find((item) => item.spec.key === "balancedH264");
    assert.ok(discordH264.result.sizeBytes <= Math.ceil(balancedH264.result.sizeBytes * 1.005), `short Discord H.264 (${discordH264.result.sizeBytes} B) is no bigger than Balanced (${balancedH264.result.sizeBytes} B) within encoder rounding`);
    assert.ok(discordH264.result.sizeBytes < 20_000_000, "short Discord H.264 stays under 20,000,000 bytes");

    // Audio sync: a 1 s clip at chart time 0 with the chart offset +1.5 s
    // starts the project's audio at source 1.5 s (the 1.5-1.9 s tone comes
    // first, then silence). This is the same range.start + offset mapping the
    // planner uses.
    const sync = await evaluate(`window.runExport(${JSON.stringify({ key: "sync", seconds: 1, quality: "discord", format: "av1", mode: "desktop", name: "sync-1s.mp4", chartOffset: 1.5 })})`);
    const syncClip = { start: 0, end: 1, chartOffset: 1.5, leadIn: 0 };
    assert.equal(0 + syncClip.chartOffset - syncClip.leadIn, 1.5, "audio start offset is range.start + chartOffset - leadIn");
    const [firstRms, lateRms] = decodeAudioRms(sync.path, 8000, [[0.02, 0.35], [0.65, 0.95]]);
    assert.ok(firstRms > 0.08, `muxed audio starts on the source tone at 1.5 s (rms ${firstRms.toFixed(4)})`);
    assert.ok(lateRms < 0.01, `audio after the tone is silent (rms ${lateRms.toFixed(4)})`);
    const syncMp4 = parseMp4(fs.readFileSync(sync.path));
    assertVideoTrack(syncMp4, { codec: "av01", width: 1920, height: 1080, fps: 60, frames: 60, duration: 1 });
    assertAudioTrack(syncMp4, { codecs: ["mp4a"], duration: 1 });

    // Lead-in silence: chart time 0 with a 0.5 s lead-in starts silent for
    // 0.5 s, then plays the source from 0 (its 0-0.4 s tone lands at 0.5-0.9 s).
    const lead = await evaluate(`window.runExport(${JSON.stringify({ key: "lead", seconds: 1.2, quality: "discord", format: "av1", mode: "desktop", name: "lead-1.2s.mp4", leadIn: 0.5 })})`);
    const [leadQuiet, leadTone, leadTail] = decodeAudioRms(lead.path, 8000, [[0.05, 0.4], [0.55, 0.85], [1.02, 1.16]]);
    assert.ok(leadQuiet < 0.01, `lead-in is silent (rms ${leadQuiet.toFixed(4)})`);
    assert.ok(leadTone > 0.08, `source tone plays after the lead-in (rms ${leadTone.toFixed(4)})`);
    assert.ok(leadTail < 0.01, `tail is silent (rms ${leadTail.toFixed(4)})`);
    assertAudioTrack(parseMp4(fs.readFileSync(lead.path)), { codecs: ["mp4a"], duration: 1.2 });

    // Discord AV1 redo on a real encode: a lowered budget makes the first AV1
    // pass over budget and the main process redoes only the AV1 step from the
    // kept intermediate until the file fits.
    const redoMaxBytes = 150_000;
    const redo = await evaluate(`window.runRedoTest(${JSON.stringify({ seconds: 2, maxBytes: redoMaxBytes, name: "redo-2s.mp4" })})`);
    assert.ok(redo.attempts.length >= 2 && redo.attempts.length <= 3, "the over-budget real encode was redone from the intermediate");
    assert.ok(redo.attempts[0].sizeBytes > redoMaxBytes, `first pass (${redo.attempts[0].sizeBytes} B) is over the lowered budget`);
    assert.ok(redo.attempts[1].videoBitrate < redo.attempts[0].videoBitrate, "the redo lowered the video bitrate");
    assert.ok(redo.final.sizeBytes <= redoMaxBytes, `final pass (${redo.final.sizeBytes} B) lands under the lowered budget`);
    assert.ok(fileSize(redo.final.path) <= redoMaxBytes, "the final file on disk is under the budget");
    const redoMp4 = parseMp4(fs.readFileSync(redo.final.path));
    assertVideoTrack(redoMp4, { codec: "av01", width: 1920, height: 1080, fps: 60, frames: 120, duration: 2 });
    assertAudioTrack(redoMp4, { codecs: ["mp4a"], duration: 2 });

    // When the size budget sets the bitrate, a probe picks CRF 30 if it fits; a
    // very tight budget (a whole song) goes straight to the budget bitrate.
    for (const { name, planMaxBytes, probe, crf } of [
      { name: "budget-roomy-5s.mp4", planMaxBytes: 2_500_000, probe: true, crf: 30 },
      { name: "budget-tight-5s.mp4", planMaxBytes: 400_000, probe: false, crf: null },
    ]) {
      const probed = await evaluate(`window.runExport(${JSON.stringify({ seconds: 5, quality: "discord", format: "av1", mode: "desktop", name, planMaxBytes })})`);
      assert.equal(probed.plan.probeCrf, probe, `${name} probes only when CRF 30 could fit`);
      assert.equal(probed.attempts[0].crf, crf, `${name} picks the right encode`);
      assert.ok(fileSize(probed.path) <= planMaxBytes, `${name} is under its budget`);
      const mp4 = parseMp4(fs.readFileSync(probed.path));
      assertVideoTrack(mp4, { codec: "av01", width: probed.plan.width, height: probed.plan.height, fps: 60, frames: 300, duration: 5 });
      assertAudioTrack(mp4, { codecs: ["mp4a"], duration: 5 });
      assertNoExportLeftovers(tmpDir, exportDir);
    }

    // A noisy, fast-moving real encode with a low ceiling lands under it in
    // both formats (capped CRF at work, with measurement and redo if needed).
    const noisy = {};
    for (const format of ["av1", "h264"]) {
      const limit = 550_000;
      const result = await evaluate(`window.runNoisyCeiling(${JSON.stringify({ format, seconds: 1.5, maxBytes: limit, name: `noisy-${format}.mp4` })})`);
      assert.ok(result.sizeBytes <= limit, `noisy ${format} lands under the low ceiling (${result.sizeBytes} <= ${limit})`);
      assert.ok(fileSize(result.path) <= limit, `noisy ${format} on disk is under the low ceiling`);
      const mp4 = parseMp4(fs.readFileSync(result.path));
      assertVideoTrack(mp4, {
        codec: format === "av1" ? "av01" : "avc1",
        ...(format === "h264" ? { profile: 0x64 } : {}),
        width: 1920, height: 1080, fps: 60, frames: 90, duration: 1.5,
      });
      assertAudioTrack(mp4, { codecs: ["mp4a"], duration: 1.5 });
      noisy[format] = result;
    }

    // Browser path: the same worker muxes a short MP4 in JS with mediabunny,
    // both in memory and streamed into a picked file handle, with the chosen
    // format (AV1 or H.264) and the audio codec reported.
    const probe = await evaluate(`window.probeWebSupport()`);
    assert.ok(Array.isArray(probe) && probe.includes("balanced:h264"), "web support probe reports codecs the sheet can disable");
    assert.ok(probe.includes("balanced:av1"), "WebCodecs AV1 is reported on this Chromium");

    const web = await evaluate(`window.runExport(${JSON.stringify({ key: "web", seconds: 0.5, quality: "discord", format: "av1", mode: "web", name: "web.mp4" })})`);
    const webBuffer = Buffer.from(web.base64, "base64");
    assert.ok(webBuffer.length > 1000, "browser mux wrote an MP4");
    const webMp4 = parseMp4(webBuffer);
    const webVideo = webMp4.tracks.find((track) => track.handler === "vide");
    const webCodec = web.encoder?.codecFamily === "av1" ? "av01" : "avc1";
    assert.equal(webVideo.codec, webCodec, "browser video track codec matches the WebCodecs encoder");
    assertVideoTrack(webMp4, {
      ...(webCodec === "av01" ? { codec: "av01" } : { profile: 0x64 }),
      width: web.plan.width, height: web.plan.height, fps: 60, frames: 30, duration: 0.5,
    });
    assertAudioTrack(webMp4, { codecs: ["mp4a", "Opus"], duration: 0.5 });
    assert.equal(web.audioCodec, webMp4.tracks.find((track) => track.handler === "soun").codec === "mp4a" ? "aac" : "opus");
    assert.ok(web.sizeBytes < 20_000_000, "browser Discord file is under 20 MB");

    const webStream = await evaluate(`window.runExport(${JSON.stringify({ key: "webstream", seconds: 1, quality: "discord", format: "av1", mode: "web", name: "web-stream.mp4", stream: true })})`);
    const streamBuffer = Buffer.from(webStream.base64, "base64");
    assert.equal(webStream.streamed, true, "file-handle output uses the streaming target");
    assert.equal(streamBuffer.length, webStream.fileSize, "streamed file was read back in full");
    assert.equal(webStream.sizeBytes, streamBuffer.length, "reported streamed size matches the file");
    const streamMp4 = parseMp4(streamBuffer);
    const streamVideo = streamMp4.tracks.find((track) => track.handler === "vide");
    const streamCodec = webStream.encoder?.codecFamily === "av1" ? "av01" : "avc1";
    assert.equal(streamVideo.codec, streamCodec, "streamed browser video track codec matches the WebCodecs encoder");
    assertVideoTrack(streamMp4, {
      ...(streamCodec === "av01" ? { codec: "av01" } : { profile: 0x64 }),
      width: webStream.plan.width, height: webStream.plan.height, fps: 60, frames: 60, duration: 1,
    });
    assertAudioTrack(streamMp4, { codecs: ["mp4a", "Opus"], duration: 1 });
    assert.equal(webStream.audioCodec, streamMp4.tracks.find((track) => track.handler === "soun").codec === "mp4a" ? "aac" : "opus");

    // Browser H.264 format switch (Balanced 1080p60): avc1 track, same mux path.
    const webH264 = await evaluate(`window.runExport(${JSON.stringify({ key: "webh264", seconds: 0.5, quality: "balanced", format: "h264", mode: "web", name: "web-balanced-h264.mp4" })})`);
    const webH264Buffer = Buffer.from(webH264.base64, "base64");
    const webH264Mp4 = parseMp4(webH264Buffer);
    assert.equal(webH264.plan.format, "h264");
    assertVideoTrack(webH264Mp4, { codec: "avc1", profile: 0x64, width: 1920, height: 1080, fps: 60, frames: 30, duration: 0.5 });
    assertAudioTrack(webH264Mp4, { codecs: ["mp4a", "Opus"], duration: 0.5 });
    assert.equal(webH264.audioCodec, webH264Mp4.tracks.find((track) => track.handler === "soun").codec === "mp4a" ? "aac" : "opus");

    // Browser High quality AV1 1440p60 (same three qualities on the web).
    const webHigh = await evaluate(`window.runExport(${JSON.stringify({ key: "webhigh", seconds: 0.5, quality: "high", format: "av1", mode: "web", name: "web-high-av1.mp4" })})`);
    const webHighBuffer = Buffer.from(webHigh.base64, "base64");
    const webHighMp4 = parseMp4(webHighBuffer);
    assertVideoTrack(webHighMp4, { codec: "av01", width: 2560, height: 1440, fps: 60, frames: 30, duration: 0.5 });
    assertAudioTrack(webHighMp4, { codecs: ["mp4a", "Opus"], duration: 0.5 });

    // Cancel mid-export leaves no temp files and no FFmpeg running, and leaves
    // an older file with the same name untouched.
    const cancelPath = path.join(exportDir, "cancel.mp4");
    const oldBytes = Buffer.from("an older exported video that must survive a canceled export");
    fs.writeFileSync(cancelPath, oldBytes);
    const cancel = await evaluate(`window.runCancelTest(${JSON.stringify({ seconds: 20, name: "cancel.mp4" })})`);
    assert.equal(cancel.sawProgress, true, "the export was running when it was canceled");
    assert.equal(cancel.wroteChunk, true, "the decoder had streamed chunks to FFmpeg when canceled");
    assert.deepEqual(fs.readFileSync(cancelPath), oldBytes, "the old file survived a canceled render");
    assertNoExportLeftovers(tmpDir, exportDir);
    // Cancel during an H.264 streaming export (x264 final running).
    const cancelH264Path = path.join(exportDir, "cancel-h264.mp4");
    fs.writeFileSync(cancelH264Path, oldBytes);
    const cancelH264 = await evaluate(`window.runCancelTest(${JSON.stringify({ seconds: 15, quality: "balanced", format: "h264", name: "cancel-h264.mp4" })})`);
    assert.equal(cancelH264.sawProgress, true, "the H.264 export was running when canceled");
    assert.deepEqual(fs.readFileSync(cancelH264Path), oldBytes, "the old file survived a canceled H.264 render");
    assertNoExportLeftovers(tmpDir, exportDir);
    // Cancel during the AV1-only redo step: old file intact, temp files and
    // processes gone.
    const retryCancelPath = path.join(exportDir, "retry-cancel.mp4");
    fs.writeFileSync(retryCancelPath, oldBytes);
    const retryCancel = await evaluate(`window.runCancelRetryTest(${JSON.stringify({ seconds: 4, maxBytes: 400_000, name: "retry-cancel.mp4" })})`);
    assert.equal(retryCancel.sawRetry, true, "the AV1 retry step was running when canceled");
    assert.match(retryCancel.error, /canceled/i);
    assert.deepEqual(fs.readFileSync(retryCancelPath), oldBytes, "the old file survived a canceled AV1 step");
    assertNoExportLeftovers(tmpDir, exportDir);
    // Cancel during x264 two-pass pass 1: old file intact, temp files and
    // processes gone.
    const twoPassCancelPath = path.join(exportDir, "twopass-cancel.mp4");
    fs.writeFileSync(twoPassCancelPath, oldBytes);
    const twoPassCancel = await evaluate(`window.runCancelTwoPassTest(${JSON.stringify({ seconds: 4, name: "twopass-cancel.mp4" })})`);
    assert.equal(twoPassCancel.sawFinalProgress, true, "x264 two-pass was running when canceled");
    assert.match(twoPassCancel.error, /canceled/i);
    assert.deepEqual(fs.readFileSync(twoPassCancelPath), oldBytes, "the old file survived a canceled x264 pass");
    assertNoExportLeftovers(tmpDir, exportDir);

    console.log(
      `Video export end-to-end checks passed: six desktop combinations under their ceilings ` +
      `(Discord 30 s ${fileSize(discord30.result.path)} B, 60 s ${fileSize(results.find((i) => i.spec.key === "discord60").result.path)} B, ` +
      `Discord H.264 ${fileSize(discordH264.result.path)} B; Balanced AV1/H.264; High AV1/H.264), audio sync/lead-in verified, ` +
      `redo ${redo.attempts[0].sizeBytes}->${redo.final.sizeBytes} B under ${redoMaxBytes}, ` +
      `noisy ceiling AV1 ${noisy.av1.sizeBytes} B / H.264 ${noisy.h264.sizeBytes} B under 550000 B, ` +
      `browser mux ${webBuffer.length} B (${webCodec} ${web.audioCodec}), streamed ${streamBuffer.length} B (${streamCodec} ${webStream.audioCodec}), ` +
      `web H.264 ${webH264Buffer.length} B (${webH264.audioCodec}), web High AV1 ${webHighBuffer.length} B, ` +
      `cancel/retry-cancel/stream-H.264/two-pass-cancel clean with old files intact.`
    );
  } finally {
    win.destroy();
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

function fileSize(file) {
  return fs.statSync(file).size;
}

function assertNoExportLeftovers(tmpDir, exportDir) {
  const tempLeftovers = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).filter((name) => name.startsWith("autochart-video-")) : [];
  assert.deepEqual(tempLeftovers, [], "no export temp folders left behind");
  const stagingLeftovers = fs.existsSync(exportDir) ? fs.readdirSync(exportDir).filter((name) => name.startsWith(".autochart-video-")) : [];
  assert.deepEqual(stagingLeftovers, [], "no staging output files left behind");
  let ffmpegLeft = "";
  try {
    ffmpegLeft = execFileSync("pgrep", ["-f", tmpDir], { encoding: "utf8" }).trim();
  } catch {
    ffmpegLeft = "";
  }
  assert.equal(ffmpegLeft, "", `no running FFmpeg after cancel (${ffmpegLeft})`);
}

function assertVideoTrack(mp4, { codec = "avc1", width, height, profile, fps, frames, duration }) {
  const track = mp4.tracks.find((item) => item.handler === "vide");
  assert.ok(track, "video track present");
  assert.equal(track.codec, codec, `video codec is ${codec}`);
  if (codec === "avc1") {
    assert.equal(track.profile, profile, "H.264 High profile");
  } else if (codec === "av01") {
    assert.ok(track.av1, "AV1 av1C configuration present");
    assert.equal(track.av1.profile, 0, "AV1 Main profile");
    assert.equal(track.av1.highBitDepth, 0, "AV1 8-bit");
    assert.equal(track.av1.twelveBit, 0, "AV1 not 12-bit");
  }
  assert.equal(Math.round(track.width), width);
  assert.equal(Math.round(track.height), height);
  assert.ok(Math.abs(track.fps - fps) < 0.05, `video fps ${track.fps} is ${fps}`);
  assert.equal(track.sampleCount, frames, `video frame count ${track.sampleCount} is ${frames}`);
  assert.ok(Math.abs(track.duration - duration) < 0.05, `video duration ${track.duration} matches ${duration}`);
}

function assertAudioTrack(mp4, { codecs, duration }) {
  const track = mp4.tracks.find((item) => item.handler === "soun");
  assert.ok(track, "audio track present");
  assert.ok(codecs.includes(track.codec), `audio codec ${track.codec} is one of ${codecs.join("/")}`);
  assert.ok(Math.abs(track.duration - duration) < 0.08, `audio duration ${track.duration} matches ${duration}`);
}

main().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  }
);
