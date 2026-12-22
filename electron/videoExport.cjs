"use strict";

// Video export in the main process: the native save dialog, streaming the
// worker's H.264 intermediate into a temp file, and writing the final MP4 with
// the bundled GPL FFmpeg (libx264 for H.264, SVT-AV1 for AV1).
//
// One pipeline covers all six quality/format combinations:
// - The worker always renders a clean H.264 intermediate at 2560x1440 for every
//   quality; FFmpeg scales it down to the output size with Lanczos before
//   encoding.
// - FFmpeg encodes that intermediate to the final MP4 with AAC audio. Single-
//   pass encodes stream while frames arrive (stdin with backpressure) and keep
//   the intermediate so an over-budget retry only repeats the final encode;
//   Discord H.264 runs a cheap CRF 23 probe after the intermediate is complete
//   (single-pass CRF if it fits, two-pass bitrate if not), and H.264 retries
//   run two-pass. Discord AV1 clips up to about two minutes that the budget
//   limits run a cheap x264 size probe first (longer ones stream at the budget):
//   capped CRF 30 when CRF 30 fits under the budget, single-pass bitrate at the
//   budget when it wouldn't (SVT-AV1 capped CRF undershoots its rate cap).
// - The finished file is measured and must stay under the hard ceiling shown in
//   the sheet before it is moved into place; an older file at the same path is
//   never replaced by a failed or canceled export.
// - Free disk space is checked up front (intermediate estimate + final ceiling
//   + working margin) and a plain error explains when there isn't enough.
const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { resolveFfmpegPath } = require("./ffmpegPath.cjs");
const folderAccess = require("./folderAccess.cjs");

const SILENCE_RATE = 48000;
const SILENCE_CHANNELS = 2;
const DISCORD_MAX_BYTES = 20_000_000;
const DISCORD_TARGET_BYTES = 19_600_000;
const DISCORD_AUDIO_BITRATES = Object.freeze([128_000, 96_000, 64_000]);
const DISCORD_MIN_VIDEO_BITRATE = 64_000;
const DISCORD_AUDIO_STEP_FLOOR = 780_000;
const MAX_FINAL_ATTEMPTS = 3;
const DISK_MARGIN_BYTES = 64_000_000;
const SIZE_HEADROOM = 0.98;

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) return Buffer.from(data);
  throw new Error("Invalid video data.");
}

function cleanFileName(name) {
  const base = String(name || "Video.mp4")
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 150);
  const safe = base.replace(/^[.\s-]+|[.\s-]+$/g, "") || "Video.mp4";
  return /\.mp4$/i.test(safe) ? safe : `${safe}.mp4`;
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function mbText(bytes) {
  return String(Math.max(0, Math.ceil(Number(bytes) / 1_000_000)));
}

// Seconds as a plain decimal string FFmpeg parses exactly (no 1e-7, no long
// floating-point tails), to the microsecond.
function secondsArg(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0";
  return String(Math.round(n * 1e6) / 1e6);
}

// 16-bit stereo PCM WAV of silence, for a clip that starts before the source
// audio (a take with lead-in silence or a negative chart offset).
async function writeSilenceWav(filePath, seconds, sampleRate = SILENCE_RATE, channels = SILENCE_CHANNELS) {
  const frames = Math.max(0, Math.round(seconds * sampleRate));
  const dataBytes = frames * channels * 2;
  const header = Buffer.alloc(44 + dataBytes);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  await fs.writeFile(filePath, header);
}

// Audio input arguments shared by every final encode. `inputIndex` is the
// video input's index; audio inputs follow it.
function audioInputArgs({ inputIndex = 0, audioPath, silencePath = null, sourceStart = 0, silence = 0, duration }) {
  const length = secondsArg(Math.max(0.05, Number(duration) || 0));
  const start = Math.max(0, Number(sourceStart) || 0);
  const lead = Math.max(0, Number(silence) || 0);
  const args = [];
  const pad = lead > 0.0005;
  const audioIndex = inputIndex + (pad ? 2 : 1);
  if (pad) {
    args.push("-i", silencePath);
    if (start > 0) args.push("-ss", secondsArg(start));
    args.push("-t", length, "-i", audioPath);
    args.push(
      "-filter_complex",
      `[${inputIndex + 1}:a]aresample=48000,aformat=channel_layouts=stereo[sil];` +
      `[${audioIndex}:a]aresample=48000,aformat=channel_layouts=stereo[aud];` +
      `[sil][aud]concat=n=2:v=0:a=1,atrim=duration=${length},asetpts=PTS-STARTPTS[aout]`,
      "-map", `${inputIndex}:v:0`, "-map", "[aout]"
    );
  } else {
    if (start > 0) args.push("-ss", secondsArg(start));
    args.push("-t", length, "-i", audioPath);
    args.push(
      "-af", `aresample=48000,aformat=channel_layouts=stereo,atrim=duration=${length},asetpts=PTS-STARTPTS`,
      "-map", `${inputIndex}:v:0`, "-map", `${audioIndex}:a:0`
    );
  }
  return args;
}

/**
 * The FFmpeg arguments that mux an Annex-B H.264 stream with a window of the
 * project's audio. Pure — kept for the test script and compatibility; all
 * exports now go through the final encoders. The raw H.264 copy carries unset
 * packet timestamps, so the output is bounded with -t rather than -shortest.
 */
function buildMuxArgs({
  videoPath,
  audioPath,
  silencePath = null,
  sourceStart = 0,
  silence = 0,
  duration,
  fps = 60,
  audioBitrate = 128_000,
  metadata = {},
  outputPath,
}) {
  const length = secondsArg(Math.max(0.05, Number(duration) || 0));
  const args = [
    "-y", "-hide_banner", "-loglevel", "error",
    // -r pins the raw H.264 input's frame rate; without it FFmpeg's raw
    // demuxer mis-times WebCodecs streams past the first timebase wrap.
    "-r", String(fps),
    "-f", "h264", "-framerate", String(fps), "-i", videoPath,
  ];
  args.push(...audioInputArgs({ inputIndex: 0, audioPath, silencePath, sourceStart, silence, duration }));
  args.push(
    "-c:v", "copy",
    "-c:a", "aac", "-b:a", String(audioBitrate),
    "-t", length,
    "-movflags", "+faststart"
  );
  if (typeof metadata.title === "string" && metadata.title.trim()) args.push("-metadata", `title=${metadata.title.trim()}`);
  if (typeof metadata.artist === "string" && metadata.artist.trim()) args.push("-metadata", `artist=${metadata.artist.trim()}`);
  args.push(outputPath);
  return args;
}

function metadataArgs(metadata) {
  const args = [];
  if (typeof metadata?.title === "string" && metadata.title.trim()) args.push("-metadata", `title=${metadata.title.trim()}`);
  if (typeof metadata?.artist === "string" && metadata.artist.trim()) args.push("-metadata", `artist=${metadata.artist.trim()}`);
  return args;
}

// Scale the 1440p intermediate to the output size before encoding. Pure.
function scaleFilterArgs(width, height) {
  const w = Math.round(Number(width));
  const h = Math.round(Number(height));
  if (!(w > 0 && h > 0)) return [];
  return ["-vf", `scale=${w}:${h}:flags=lanczos`];
}

/**
 * The FFmpeg arguments that encode initial H.264 (from a raw stream on stdin
 * while frames arrive, or from the saved intermediate file on a retry) to
 * 8-bit yuv420p AV1 in MP4 with AAC audio, faststart and metadata. Pure.
 *
 * Bitrate mode (when crf is null) uses `-b:v`; capped-CRF mode (all
 * presets, and AV1 retries) uses `-crf N` with `-maxrate` mapped to SVT-AV1's
 * max_bit_rate and no overshoot allowed.
 */
function buildAv1Args({
  videoPath = null,
  stdin = false,
  audioPath,
  silencePath = null,
  sourceStart = 0,
  silence = 0,
  duration,
  fps = 60,
  width = null,
  height = null,
  crf = null,
  videoBitrate = 785_000,
  maxRate = null,
  audioBitrate = 96_000,
  preset = 8,
  mbrOvershootPct = 0,
  metadata = {},
  outputPath,
}) {
  const length = secondsArg(Math.max(0.05, Number(duration) || 0));
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1"];
  if (stdin) {
    args.push("-r", String(fps), "-f", "h264", "-framerate", String(fps), "-i", "pipe:0");
  } else {
    args.push("-r", String(fps), "-f", "h264", "-framerate", String(fps), "-i", videoPath);
  }
  args.push(...audioInputArgs({ inputIndex: 0, audioPath, silencePath, sourceStart, silence, duration }));
  args.push(...scaleFilterArgs(width, height));
  args.push("-c:v", "libsvtav1", "-preset", String(Math.round(preset)));
  if (Number(crf) > 0) {
    args.push("-crf", String(Math.round(Number(crf))));
    if (Number(maxRate) > 0) {
      args.push(
        "-maxrate", String(Math.round(maxRate)),
        "-svtav1-params", `mbr-overshoot-pct=${Math.round(clampNumber(mbrOvershootPct, 0, 100, 0))}`
      );
    }
  } else {
    args.push("-b:v", String(Math.max(1, Math.round(videoBitrate))));
  }
  args.push(
    "-g", "300",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", String(Math.round(audioBitrate)),
    "-t", length,
    "-movflags", "+faststart"
  );
  args.push(...metadataArgs(metadata));
  args.push(outputPath);
  return args;
}

/**
 * The FFmpeg arguments that encode H.264 with x264 in MP4 (AAC audio,
 * faststart, metadata): steady-quality capped CRF (`-crf` + VBV `-maxrate` /
 * `-bufsize`), single-pass bitrate, or two-pass bitrate (pass 1 writes stats
 * and a null output; pass 2 writes the MP4). Pure.
 */
function buildX264Args({
  videoPath = null,
  stdin = false,
  audioPath,
  silencePath = null,
  sourceStart = 0,
  silence = 0,
  duration,
  fps = 60,
  width = null,
  height = null,
  crf = null,
  videoBitrate = 2_000_000,
  maxRate = null,
  preset = "medium",
  twoPass = false,
  pass = null,
  passlogfile = null,
  audioBitrate = 128_000,
  metadata = {},
  outputPath,
}) {
  const length = secondsArg(Math.max(0.05, Number(duration) || 0));
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1"];
  if (stdin) {
    args.push("-r", String(fps), "-f", "h264", "-framerate", String(fps), "-i", "pipe:0");
  } else {
    args.push("-r", String(fps), "-f", "h264", "-framerate", String(fps), "-i", videoPath);
  }
  if (twoPass && pass === 1) {
    args.push(...scaleFilterArgs(width, height));
    args.push(
      "-c:v", "libx264",
      "-preset", String(preset || "medium"),
      "-b:v", String(Math.max(1, Math.round(videoBitrate))),
      "-pass", "1",
      "-passlogfile", String(passlogfile || "ffmpeg2pass"),
      "-g", "300",
      "-pix_fmt", "yuv420p",
      "-an",
      "-f", "null",
      `${passlogfile || "ffmpeg2pass"}.pass1.null`
    );
    return args;
  }
  args.push(...audioInputArgs({ inputIndex: 0, audioPath, silencePath, sourceStart, silence, duration }));
  args.push(...scaleFilterArgs(width, height));
  args.push("-c:v", "libx264", "-preset", String(preset || "medium"));
  if (twoPass) {
    args.push(
      "-b:v", String(Math.max(1, Math.round(videoBitrate))),
      "-pass", "2",
      "-passlogfile", String(passlogfile || "ffmpeg2pass")
    );
  } else if (Number(crf) > 0) {
    args.push("-crf", String(Math.round(Number(crf))));
    if (Number(maxRate) > 0) {
      const cap = Math.max(1, Math.round(maxRate));
      args.push("-maxrate", String(cap), "-bufsize", String(cap * 2));
    }
  } else {
    args.push("-b:v", String(Math.max(1, Math.round(videoBitrate))));
    if (Number(maxRate) > 0) {
      const cap = Math.max(1, Math.round(maxRate));
      args.push("-maxrate", String(cap), "-bufsize", String(cap * 2));
    }
  }
  args.push(
    "-g", "300",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", String(Math.round(audioBitrate)),
    "-t", length,
    "-movflags", "+faststart"
  );
  args.push(...metadataArgs(metadata));
  args.push(outputPath);
  return args;
}

const H264_CRF_PROBE_PRESET = "veryfast";
const H264_CRF_PROBE_HEADROOM = 1.06;

// Cheap video-only CRF 23 probe of the saved intermediate: its size estimates
// whether a single-pass CRF 23 final encode would fit under the Discord budget
// (if not, the final encode uses two-pass bitrate). Pure.
function buildH264ProbeArgs({
  videoPath,
  duration,
  fps = 60,
  width = null,
  height = null,
  crf = 23,
  preset = H264_CRF_PROBE_PRESET,
  outputPath,
}) {
  const length = secondsArg(Math.max(0.05, Number(duration) || 0));
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1"];
  args.push("-r", String(fps), "-f", "h264", "-framerate", String(fps), "-i", videoPath);
  args.push(...scaleFilterArgs(width, height));
  args.push(
    "-c:v", "libx264", "-preset", String(preset),
    "-crf", String(Math.round(Number(crf) || 23)),
    "-g", "300", "-pix_fmt", "yuv420p", "-an", "-t", length,
    outputPath
  );
  return args;
}

// AV1 Discord size probe: an x264 veryfast CRF 23 pass over the 1440p
// intermediate scaled to the output size estimates what AV1 CRF 30 would
// spend, calibrated per output height. Bounds bracket the measured ratio of
// AV1 CRF 30 bytes to probe bytes across content, at the app's SVT-AV1 preset
// (measure them again if the preset changes); between them a second, slower
// full-size probe is used. Pure — exported for tests.
const AV1_CRF_PROBE_RATIOS = Object.freeze({
  1080: Object.freeze({ fast: [2.0, 2.8], full: [1.25, 1.6] }),
  720: Object.freeze({ fast: [1.25, 1.8], full: [0.76, 1.12] }),
  540: Object.freeze({ fast: [0.9, 2.4], full: [0.9, 2.4] }),
});

function av1CrfProbeVerdict({
  probeBytes,
  durationSec,
  audioBitrate = 128_000,
  maxBytes = DISCORD_TARGET_BYTES,
  outputHeight = 1080,
  full = false,
} = {}) {
  const bytes = Number(probeBytes);
  if (!(bytes > 0)) return "uncertain";
  const duration = Math.max(0, Number(durationSec) || 0);
  const audioBytes = Math.ceil((Math.max(0, Number(audioBitrate) || 0) * duration) / 8);
  const height = Number(outputHeight) || 1080;
  const band = height <= 540
    ? AV1_CRF_PROBE_RATIOS[540].fast
    : (height <= 720
      ? AV1_CRF_PROBE_RATIOS[720][full ? "full" : "fast"]
      : AV1_CRF_PROBE_RATIOS[1080][full ? "full" : "fast"]);
  const limit = Math.max(1, Number(maxBytes) || DISCORD_TARGET_BYTES);
  const lowTotal = bytes * band[0] + audioBytes;
  const highTotal = bytes * band[1] + audioBytes;
  if (highTotal <= limit) return "fits";
  if (lowTotal > limit) return "over";
  return "uncertain";
}

function buildAv1ProbeArgs({
  videoPath,
  duration,
  fps = 60,
  width = 1280,
  height = 720,
  outputPath,
}) {
  return buildH264ProbeArgs({
    videoPath,
    duration,
    fps,
    width,
    height,
    crf: 23,
    preset: H264_CRF_PROBE_PRESET,
    outputPath,
  });
}

// Correct any final encode that came out over its ceiling. AV1 retries keep
// their capped CRF and lower the rate cap; H.264 retries switch to a two-pass
// bitrate computed from the measured overshoot. Matches src/video/budget.js
// retryPlan.
function retryFinalPlan(plan, { maxBytes = null, actualBytes = null } = {}) {
  const planMax = Number(plan?.maxBytes) > 0 ? Number(plan.maxBytes) : Infinity;
  const passed = Number(maxBytes ?? plan?.maxBytes);
  const limit = Math.min(planMax, Math.max(1, Number.isFinite(passed) && passed > 0 ? passed : DISCORD_MAX_BYTES));
  const duration = Number(plan?.durationSec) || 0;
  const format = (plan?.format || plan?.codec) === "h264" ? "h264" : "av1";
  const isH264 = format === "h264";
  const audioBitrate = Number(plan?.audioBitrate) || 128_000;
  const measuredFactor = Number(actualBytes) > 0
    ? Math.max(0.1, Math.min(0.9, (limit / Number(actualBytes)) * 0.94))
    : 0.8;
  const observedTotalBps = duration > 0 && Number(actualBytes) > 0 ? (Number(actualBytes) * 8) / duration : 0;
  const observedVideoBps = Math.max(64_000, observedTotalBps - audioBitrate);
  const inBitrateMode = plan?.crf == null;
  let videoBitrate = inBitrateMode
    ? Math.floor(((Number(plan?.videoBitrate) || 64_000) * measuredFactor) / 10_000) * 10_000
    : (Number(actualBytes) > 0 && duration > 0
      ? Math.floor((observedVideoBps * measuredFactor) / 10_000) * 10_000
      : Math.floor(((Number(plan?.videoBitrate) || 64_000) * measuredFactor) / 10_000) * 10_000);
  if (duration > 0) {
    const safety = isH264 ? 0.94 : 0.8;
    const budgetVideo = Math.floor((((limit * 8 * safety) / duration) - audioBitrate) / 10_000) * 10_000;
    videoBitrate = Math.min(videoBitrate, budgetVideo);
    if (!isH264 && Number(actualBytes) > 0) {
      const previousCap = Math.max(64_000, Number(plan?.videoBitrate) || 64_000);
      const scaledCap = Math.floor((previousCap * measuredFactor) / 10_000) * 10_000;
      videoBitrate = Math.min(videoBitrate, Math.max(64_000, scaledCap));
    }
  }
  videoBitrate = Math.max(64_000, videoBitrate);
  return {
    ...plan,
    crf: isH264 ? null : (plan?.crf ?? null),
    twoPass: isH264,
    probeCrf: false,
    audioBitrate,
    videoBitrate,
    maxVideoBitrate: videoBitrate,
    durationSec: duration,
    maxBytes: limit,
    estimatedBytes: Math.round(((videoBitrate + audioBitrate) * duration) / 8),
  };
}

function retryAv1Plan(plan, options = {}) {
  return retryFinalPlan({ ...plan, format: "av1", codec: "av1" }, options);
}

// Estimated temporary disk space for an export: the H.264 intermediate (with
// 15% headroom for variable bitrate), the final file's ceiling, and a working
// margin for staging/pass files. Pure — exported for tests.
function estimateTempBytes({ intermediateBitrate = 50_000_000, duration = 0, maxBytes = DISCORD_MAX_BYTES } = {}) {
  const seconds = Math.max(0, Number(duration) || 0);
  const rate = Math.max(1, Number(intermediateBitrate) || 50_000_000);
  const intermediate = Math.ceil((rate * seconds / 8) * 1.15);
  const finalBytes = Math.max(0, Number(maxBytes) || 0);
  return intermediate + finalBytes + DISK_MARGIN_BYTES;
}

// Where FFmpeg writes the finished video. On Windows that's the job's temp
// folder: Controlled folder access can refuse FFmpeg where Autochart is allowed.
function stagingOutputPath(job) {
  const folder = process.platform === "win32" ? job.tempDir : path.dirname(job.outputPath);
  return path.join(folder, `.autochart-video-${crypto.randomBytes(8).toString("hex")}.mp4`);
}

async function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    await fs.rm(filePath, { force: true });
  } catch {
    // best effort
  }
}

async function moveIntoPlace(from, to) {
  if (path.dirname(from) !== path.dirname(to)) {
    // Copied next to the video first, so a failed copy never leaves half a
    // video there (and temp may be on another drive).
    const staged = path.join(path.dirname(to), path.basename(from));
    try {
      await fs.copyFile(from, staged);
      await moveIntoPlace(staged, to);
    } catch (error) {
      await safeUnlink(staged);
      throw error;
    }
    await safeUnlink(from);
    return;
  }
  try {
    await fs.rename(from, to);
  } catch (error) {
    if (process.platform === "win32" && ["EEXIST", "EPERM", "EACCES"].includes(error?.code)) {
      await fs.rm(to, { force: true });
      await fs.rename(from, to);
    } else {
      throw error;
    }
  }
}

function ffmpegStartError(error) {
  if (error?.code === "ENOENT") {
    return new Error("FFmpeg is required to write the video. Install FFmpeg or repair the Autochart installation.");
  }
  return new Error(`FFmpeg couldn't start: ${error?.message || String(error)}`);
}

function ffmpegExitError(result) {
  const stderr = String(result?.stderr || "").trim();
  return new Error(stderr || `FFmpeg exited with code ${result?.code}${result?.signal ? ` (${result.signal})` : ""}.`);
}

// Spawn one FFmpeg process on the job, parse `-progress` lines into
// `job.progress` mapped across `range`, and resolve `done` when the process
// closes (never rejects: callers check cancellation and the exit code).
function spawnProcess(job, args, { pipe = false, duration = 0, range = [0, 0.98] } = {}) {
  const child = spawn(resolveFfmpegPath(), args, {
    stdio: [pipe ? "pipe" : "ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  job.child = child;
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  const [rangeStart, rangeEnd] = range;
  const span = Math.max(0, rangeEnd - rangeStart);
  let stdoutBuffer = "";
  child.stdout?.on("data", (chunk) => {
    stdoutBuffer += chunk.toString();
    let newline = stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = stdoutBuffer.slice(0, newline).trim();
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line.startsWith("out_time_us=")) {
        const microseconds = Number(line.slice("out_time_us=".length));
        if (Number.isFinite(microseconds) && duration > 0) {
          const fraction = Math.max(0, Math.min(1, microseconds / 1_000_000 / duration));
          const mapped = Math.min(rangeEnd, rangeStart + fraction * span);
          if (!job.cancelled && mapped > (job.progress || 0)) {
            job.progress = Math.min(0.98, mapped);
          }
        }
      }
      newline = stdoutBuffer.indexOf("\n");
    }
  });
  const done = new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (job.child === child) job.child = null;
      resolve(result);
    };
    child.once("close", (code, signal) => finish({ code, signal, error: null, stderr }));
    child.once("error", (error) => finish({ code: -1, signal: null, error, stderr }));
  });
  job.childDone = done.then(() => {});
  if (child.stdin) child.stdin.on("error", () => {});
  const proc = { child, done, pipe: Boolean(pipe) };
  job.process = proc;
  return proc;
}

// Write one chunk into the pipe feeding FFmpeg's stdin. The returned promise
// waits for the chunk to be flushed, which is the backpressure that slows the
// renderer's worker when the final encoder is the slower step.
function writePipe(job, proc, buffer) {
  return new Promise((resolve, reject) => {
    const stdin = proc?.child?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      reject(new Error(job.cancelled ? "Video export canceled." : "The video encoder stopped."));
      return;
    }
    let settled = false;
    const cleanup = () => {
      stdin.off("error", onError);
      stdin.off("close", onClose);
    };
    const onError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error instanceof Error ? error : new Error("The video encoder stopped."));
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(job.cancelled ? "Video export canceled." : "The video encoder stopped."));
    };
    stdin.once("error", onError);
    stdin.once("close", onClose);
    stdin.write(buffer, (error) => {
      if (settled) return;
      if (error) {
        onError(error);
        return;
      }
      settled = true;
      cleanup();
      resolve();
    });
  });
}

function closePipe(proc) {
  const stdin = proc?.child?.stdin;
  if (!stdin || stdin.destroyed || stdin.writableEnded) return;
  try {
    stdin.end();
  } catch {
    // already closed
  }
}

async function waitForProcess(job, proc) {
  const result = await proc.done;
  if (job.cancelled) {
    const error = new Error("Video export canceled.");
    error.code = "canceled";
    throw error;
  }
  if (result.error) throw ffmpegStartError(result.error);
  if (result.code !== 0) throw ffmpegExitError(result);
  return result;
}

function canceledError() {
  const error = new Error("Video export canceled.");
  error.code = "canceled";
  return error;
}

function normalizeEncodeJob(payload) {
  const planRaw = payload?.plan && typeof payload.plan === "object" ? payload.plan : {};
  const qualityRaw = planRaw.preset || planRaw.quality || payload?.preset;
  const preset = ["discord", "balanced", "high"].includes(qualityRaw) ? qualityRaw : "balanced";
  const formatRaw = planRaw.format || planRaw.codec || payload?.format;
  const format = formatRaw === "h264" ? "h264" : "av1";
  const clipRaw = payload?.clip && typeof payload.clip === "object" ? payload.clip : {};
  const clip = {
    duration: clampNumber(clipRaw.duration, 0.05, 6 * 60 * 60, 1),
    sourceStart: clampNumber(clipRaw.sourceStart, 0, 24 * 60 * 60, 0),
    silence: clampNumber(clipRaw.silence, 0, 60, 0),
  };
  const fps = clampNumber(payload?.fps ?? planRaw.fps, 1, 240, 60);
  const audioBitrate = Math.round(clampNumber(planRaw.audioBitrate ?? payload?.audioBitrate, 32_000, 512_000, preset === "high" ? 256_000 : 128_000));
  const videoBitrate = Math.round(clampNumber(planRaw.videoBitrate, 64_000, 100_000_000, preset === "high" ? 7_500_000 : 4_500_000));
  const maxVideoBitrate = Math.round(clampNumber(planRaw.maxVideoBitrate, 64_000, 100_000_000, videoBitrate));
  const crfValue = planRaw.crf;
  const crf = crfValue === null || crfValue === undefined || !(Number(crfValue) > 0)
    ? null
    : clampNumber(crfValue, 1, format === "h264" ? 51 : 63, format === "h264" ? 23 : 30);
  const av1Preset = Math.round(clampNumber(planRaw.av1Preset ?? planRaw.presetValue ?? payload?.av1Preset, 0, 13, 8));
  const x264Preset = typeof planRaw.x264Preset === "string" && /^[a-z]+$/.test(planRaw.x264Preset) ? planRaw.x264Preset : (preset === "discord" ? "slower" : "medium");
  const intermediateBitrate = Math.round(clampNumber(planRaw.intermediateBitrate, 1_000_000, 100_000_000, 50_000_000));
  const intermediateBitrateMode = planRaw.intermediateBitrateMode === "constant" ? "constant" : "variable";
  const defaultLimit = preset === "discord" ? DISCORD_MAX_BYTES : Number(planRaw.maxBytes) || DISCORD_MAX_BYTES;
  const hardLimit = Math.round(clampNumber(payload?.maxBytes ?? planRaw.maxBytes, 64_000, 2_000_000_000, defaultLimit));
  const twoPass = format === "h264" && (Boolean(planRaw.twoPass) || crf == null);
  const probeCrf = !twoPass && Boolean(planRaw.probeCrf);
  return {
    preset,
    quality: preset,
    format,
    codec: format,
    fps,
    clip,
    audioBitrate,
    videoBitrate,
    maxVideoBitrate,
    crf,
    av1Preset,
    x264Preset,
    intermediateBitrate,
    intermediateBitrateMode,
    hardLimit,
    twoPass,
    probeCrf,
  };
}

function registerVideoExportIpc({ app, ipcMain, dialog, shell, BrowserWindow, resolveAudioPath = null }) {
  const jobs = new Map();
  const pendingCleanups = new Set();
  const allowedOutputs = new Map(); // path -> sender id from the save dialog
  const recentOutputs = new Set();

  function cleanupJob(job) {
    if (!job) return Promise.resolve();
    if (job.cleanupPromise) return job.cleanupPromise;
    job.cleanupPromise = (async () => {
      jobs.delete(job.jobId);
      try {
        if (job.fh) await job.fh.close();
      } catch {
        // already closed
      }
      job.fh = null;
      await safeUnlink(job.stagingPath);
      job.stagingPath = null;
      try {
        await fs.rm(job.tempDir, { recursive: true, force: true });
      } catch {
        // best effort temp cleanup
      }
    })();
    const tracked = job.cleanupPromise.finally(() => pendingCleanups.delete(tracked));
    pendingCleanups.add(tracked);
    return job.cleanupPromise;
  }

  function killChild(job) {
    for (const child of [job.process?.child, job.child]) {
      if (!child) continue;
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  }

  async function cancelJob(job) {
    job.cancelled = true;
    killChild(job);
    if (job.childDone) await job.childDone.catch(() => {});
    await cleanupJob(job);
  }

  function planView(job) {
    return {
      preset: job.preset,
      quality: job.preset,
      format: job.format,
      codec: job.format,
      durationSec: job.clip.duration,
      videoBitrate: job.videoBitrate,
      maxVideoBitrate: job.maxVideoBitrate,
      audioBitrate: job.audioBitrate,
      crf: job.crf,
      av1Preset: job.av1Preset,
      x264Preset: job.x264Preset,
      twoPass: job.twoPass,
      probeCrf: job.probeCrf,
      maxBytes: job.hardLimit,
      fps: job.fps,
      width: job.planWidth,
      height: job.planHeight,
    };
  }

  function applyPlanToJob(job, plan) {
    job.videoBitrate = plan.videoBitrate;
    job.maxVideoBitrate = plan.maxVideoBitrate ?? plan.videoBitrate;
    job.audioBitrate = plan.audioBitrate;
    job.crf = plan.crf ?? null;
    job.twoPass = Boolean(plan.twoPass);
    job.probeCrf = Boolean(plan.probeCrf);
  }

  function finalArgs(job, { stdin, outputPath, crf, videoBitrate, twoPass, pass = null, passlogfile = null }) {
    const common = {
      videoPath: job.videoPath,
      stdin,
      audioPath: job.audioPath,
      silencePath: job.silencePath,
      sourceStart: job.clip.sourceStart,
      silence: job.clip.silence,
      duration: job.clip.duration,
      fps: job.fps,
      width: job.planWidth,
      height: job.planHeight,
      videoBitrate,
      audioBitrate: job.audioBitrate,
      metadata: job.metadata,
      outputPath,
    };
    if (job.format === "av1") {
      return buildAv1Args({
        ...common,
        crf,
        maxRate: crf != null ? job.maxVideoBitrate : null,
        preset: job.av1Preset,
      });
    }
    return buildX264Args({
      ...common,
      crf: twoPass ? null : crf,
      maxRate: !twoPass && crf != null ? job.maxVideoBitrate : null,
      preset: job.x264Preset,
      twoPass,
      pass,
      passlogfile,
    });
  }

  function startSingleFinal(job, { stdin = false, outputPath, rangeStart = 0 }) {
    const args = finalArgs(job, {
      stdin,
      outputPath,
      crf: job.crf,
      videoBitrate: job.videoBitrate,
      twoPass: false,
    });
    const proc = spawnProcess(job, args, {
      pipe: stdin,
      duration: job.clip.duration,
      range: [rangeStart, 0.98],
    });
    if (stdin) job.streamingProcess = proc;
    return proc;
  }

  async function runSingleFinal(job, options) {
    const proc = startSingleFinal(job, options);
    await waitForProcess(job, proc);
  }

  async function runTwoPassFinal(job, { outputPath, rangeStart = 0 }) {
    const passlogfile = path.join(job.tempDir, `x264pass-${crypto.randomBytes(4).toString("hex")}`);
    const midpoint = rangeStart + (0.98 - rangeStart) * 0.5;
    const pass1 = spawnProcess(job, finalArgs(job, {
      stdin: false,
      outputPath,
      crf: null,
      videoBitrate: job.videoBitrate,
      twoPass: true,
      pass: 1,
      passlogfile,
    }), { pipe: false, duration: job.clip.duration, range: [rangeStart, midpoint] });
    await waitForProcess(job, pass1);
    if (job.cancelled) throw canceledError();
    const pass2 = spawnProcess(job, finalArgs(job, {
      stdin: false,
      outputPath,
      crf: null,
      videoBitrate: job.videoBitrate,
      twoPass: true,
      pass: 2,
      passlogfile,
    }), { pipe: false, duration: job.clip.duration, range: [midpoint, 0.98] });
    await waitForProcess(job, pass2);
  }

  ipcMain.handle("video:chooseSavePath", async (event, payload = {}) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const defaultName = cleanFileName(payload?.defaultName);
    // Automation runs can point the export at a folder and skip the dialog.
    const overrideDir = String(process.env.AUTOCHART_VIDEO_EXPORT_DIR || "").trim();
    if (overrideDir && path.isAbsolute(overrideDir)) {
      await fs.mkdir(overrideDir, { recursive: true });
      const filePath = path.join(overrideDir, defaultName);
      allowedOutputs.set(filePath, event.sender.id);
      return { canceled: false, path: filePath, name: defaultName };
    }
    let defaultDir = app.getPath("videos");
    try {
      await fs.access(defaultDir);
    } catch {
      defaultDir = app.getPath("documents");
    }
    const result = await dialog.showSaveDialog(win ?? undefined, {
      title: typeof payload?.title === "string" && payload.title.trim() ? payload.title.slice(0, 200) : "Export video",
      defaultPath: path.join(defaultDir, defaultName),
      filters: [{ name: "MP4 video", extensions: ["mp4"] }],
      properties: ["createDirectory", "showOverwriteConfirmation"],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    let filePath = path.resolve(result.filePath);
    if (!/\.mp4$/i.test(filePath)) filePath += ".mp4";
    allowedOutputs.set(filePath, event.sender.id);
    return { canceled: false, path: filePath, name: path.basename(filePath) };
  });

  ipcMain.handle("video:beginEncode", async (event, payload = {}) => {
    const outputPath = typeof payload?.path === "string" ? payload.path : "";
    if (!outputPath || allowedOutputs.get(outputPath) !== event.sender.id) {
      throw new Error("Choose where to save the video first.");
    }
    // Retries reuse the same chosen path; it stays allowed for this sender
    // until the sheet chooses another one. Only one running job per sender.
    for (const job of [...jobs.values()]) {
      if (job.senderId === event.sender.id) await cancelJob(job);
    }
    // A protected folder that refuses writes fails here, before encoding,
    // instead of at the final move.
    await folderAccess.assertFolderWritable(path.dirname(outputPath), {
      getPath: (name) => app.getPath(name),
    });
    const normalized = normalizeEncodeJob(payload);
    if (!resolveAudioPath) throw new Error("No project audio is available for the video.");
    const songId = typeof payload?.songId === "string" ? payload.songId : "";
    if (!songId) throw new Error("This video export has no project to read audio from.");
    const audioPath = await resolveAudioPath(songId);
    if (!audioPath) throw new Error("This project has no audio file to export.");
    const neededBytes = estimateTempBytes({
      intermediateBitrate: normalized.intermediateBitrate,
      duration: normalized.clip.duration,
      maxBytes: normalized.hardLimit,
    });
    const tempRoot = app.getPath("temp");
    try {
      const stats = await fs.statfs(tempRoot);
      const freeBytes = Math.max(0, Number(stats.bavail) * Number(stats.bsize || stats.frsize));
      if (Number.isFinite(freeBytes) && freeBytes < neededBytes) {
        const error = new Error(`Not enough free disk space to export this video (${mbText(neededBytes)} MB needed, ${mbText(freeBytes)} MB free).`);
        error.code = "insufficientSpace";
        error.neededBytes = neededBytes;
        error.freeBytes = freeBytes;
        throw error;
      }
    } catch (error) {
      if (error?.code === "insufficientSpace") throw error;
      // If the platform cannot report free space, let the write itself report.
    }
    const jobId = crypto.randomUUID();
    const tempDir = await fs.mkdtemp(path.join(tempRoot, "autochart-video-"));
    const videoPath = path.join(tempDir, "video.h264");
    let fh;
    try {
      fh = await fs.open(videoPath, "w");
    } catch (error) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    const metadata = payload.metadata && typeof payload.metadata === "object" ? payload.metadata : {};
    let silencePath = null;
    const job = {
      jobId,
      outputPath,
      songId,
      tempDir,
      videoPath,
      fh,
      senderId: event.sender.id,
      position: 0,
      child: null,
      childDone: null,
      process: null,
      stagingPath: null,
      cancelled: false,
      cleanupPromise: null,
      progress: 0,
      attempt: 0,
      streamingProcess: null,
      streamingInputClosed: false,
      attempts: [],
      metadata,
      audioPath,
      silencePath,
      ...normalized,
      planWidth: clampNumber(payload?.plan?.width, 16, 7680, 1920),
      planHeight: clampNumber(payload?.plan?.height, 16, 4320, 1080),
    };
    try {
      if (job.clip.silence > 0.0005) {
        silencePath = path.join(tempDir, "silence.wav");
        await writeSilenceWav(silencePath, job.clip.silence);
        job.silencePath = silencePath;
      }
      if ((job.format === "h264" && job.twoPass) || job.probeCrf) {
        // Two-pass H.264 (and the Discord CRF 23 probe that decides whether
        // to use it) runs after the intermediate is complete.
        job.stagingPath = null;
      } else {
        job.stagingPath = stagingOutputPath(job);
        startSingleFinal(job, { stdin: true, outputPath: job.stagingPath, rangeStart: 0 });
      }
      jobs.set(jobId, job);
      return { jobId };
    } catch (error) {
      // runSingleFinal awaits the process; if the spawn itself failed, clean up.
      await cleanupJob(job);
      throw error;
    }
  });

  ipcMain.handle("video:writeVideoChunk", async (event, payload = {}) => {
    const job = jobs.get(payload?.jobId);
    if (!job || job.senderId !== event.sender.id) {
      throw new Error("The video export is no longer running.");
    }
    if (job.cancelled) throw new Error("Video export canceled.");
    const buffer = toBuffer(payload.data);
    if (!buffer.length) return { ok: true };
    await job.fh.write(buffer, 0, buffer.length, job.position);
    job.position += buffer.length;
    if (job.streamingProcess && !job.streamingInputClosed) {
      await writePipe(job, job.streamingProcess, buffer);
    }
    return { ok: true };
  });

  ipcMain.handle("video:getProgress", async (event, payload = {}) => {
    const job = jobs.get(payload?.jobId);
    if (!job || job.senderId !== event.sender.id) return null;
    return {
      fraction: Math.max(0, Math.min(0.98, Number(job.progress) || 0)),
      attempt: Number(job.attempt) || 0,
    };
  });

  async function probeH264CrfFits(job) {
    const probePath = path.join(job.tempDir, `crf-probe-${crypto.randomBytes(4).toString("hex")}.mp4`);
    try {
      const args = buildH264ProbeArgs({
        videoPath: job.videoPath,
        duration: job.clip.duration,
        fps: job.fps,
        width: job.planWidth,
        height: job.planHeight,
        crf: job.crf ?? 23,
        outputPath: probePath,
      });
      const proc = spawnProcess(job, args, {
        pipe: false,
        duration: job.clip.duration,
        range: [0, 0.2],
      });
      await waitForProcess(job, proc);
      const probeBytes = (await fs.stat(probePath)).size;
      const audioBytes = Math.ceil((job.audioBitrate * job.clip.duration) / 8);
      return probeBytes * H264_CRF_PROBE_HEADROOM + audioBytes <= job.hardLimit;
    } finally {
      await safeUnlink(probePath);
    }
  }

  async function runAv1Probe(job, { width, height, range, tag }) {
    const probePath = path.join(job.tempDir, `av1-probe-${tag}-${crypto.randomBytes(4).toString("hex")}.mp4`);
    try {
      const args = buildAv1ProbeArgs({
        videoPath: job.videoPath,
        duration: job.clip.duration,
        fps: job.fps,
        width,
        height,
        outputPath: probePath,
      });
      const proc = spawnProcess(job, args, {
        pipe: false,
        duration: job.clip.duration,
        range,
      });
      await waitForProcess(job, proc);
      return (await fs.stat(probePath)).size;
    } finally {
      await safeUnlink(probePath);
    }
  }

  async function probeAv1CrfFits(job) {
    const duration = job.clip.duration;
    const audio = job.audioBitrate;
    const maxBytes = Math.min(DISCORD_TARGET_BYTES, job.hardLimit);
    const outWidth = job.planWidth;
    const outHeight = job.planHeight;
    const fastWidth = Math.min(outWidth, 1280);
    let fastHeight = Math.round((fastWidth * outHeight) / outWidth);
    fastHeight -= fastHeight % 2;
    job.progress = Math.max(job.progress || 0, 0.4);
    const fastBytes = await runAv1Probe(job, {
      width: fastWidth,
      height: fastHeight,
      range: [0.4, 0.45],
      tag: "fast",
    });
    const fastVerdict = av1CrfProbeVerdict({
      probeBytes: fastBytes,
      durationSec: duration,
      audioBitrate: audio,
      maxBytes,
      outputHeight: outHeight,
      full: false,
    });
    if (fastVerdict !== "uncertain") return fastVerdict === "fits";
    if (outHeight > 720) {
      job.progress = Math.max(job.progress || 0, 0.45);
      const fullBytes = await runAv1Probe(job, {
        width: outWidth,
        height: outHeight,
        range: [0.45, 0.5],
        tag: "full",
      });
      const fullVerdict = av1CrfProbeVerdict({
        probeBytes: fullBytes,
        durationSec: duration,
        audioBitrate: audio,
        maxBytes,
        outputHeight: outHeight,
        full: true,
      });
      return fullVerdict === "fits";
    }
    if (outHeight > 540) {
      job.progress = Math.max(job.progress || 0, 0.45);
      const fullBytes = await runAv1Probe(job, {
        width: 1920,
        height: 1080,
        range: [0.45, 0.5],
        tag: "full",
      });
      const fullVerdict = av1CrfProbeVerdict({
        probeBytes: fullBytes,
        durationSec: duration,
        audioBitrate: audio,
        maxBytes,
        outputHeight: outHeight,
        full: true,
      });
      return fullVerdict === "fits";
    }
    // Uncertain at a small output size: use the budget bitrate, never an
    // underfilled capped-CRF encode.
    return false;
  }

  async function finalizeJob(job) {
    try {
      if (job.fh) {
        await job.fh.close();
        job.fh = null;
      }
      if (job.cancelled) throw canceledError();
      if (job.streamingProcess) {
        job.streamingInputClosed = true;
        closePipe(job.streamingProcess);
        await waitForProcess(job, job.streamingProcess);
        job.streamingProcess = null;
      }
      if (!job.stagingPath) {
        job.stagingPath = stagingOutputPath(job);
        let rangeStart = 0;
        const probed = Boolean(job.probeCrf);
        if (probed) {
          job.probeCrf = false;
          if (job.format === "h264") {
            // Discord H.264: a quick CRF 23 probe decides single-pass CRF (a
            // short clip that fits under the budget) or two-pass bitrate.
            const fits = await probeH264CrfFits(job);
            if (job.cancelled) throw canceledError();
            job.twoPass = !fits;
            rangeStart = 0.2;
          } else {
            // Discord AV1: a size probe decides capped CRF 30 (when it fits
            // under the budget) or single-pass bitrate at the budget.
            const fits = await probeAv1CrfFits(job);
            if (job.cancelled) throw canceledError();
            if (!fits) {
              job.crf = null;
              job.maxVideoBitrate = job.videoBitrate;
            }
            rangeStart = 0.5;
          }
          job.progress = Math.max(job.progress || 0, rangeStart);
        }
        if (job.format === "h264" && job.twoPass) {
          // Two-pass H.264: the intermediate is ready; encode pass 1 and pass 2.
          const from = probed ? 0.2 : 0.45;
          job.progress = Math.max(job.progress || 0, from);
          await runTwoPassFinal(job, { outputPath: job.stagingPath, rangeStart: from });
        } else {
          job.progress = Math.max(job.progress || 0, rangeStart);
          await runSingleFinal(job, { stdin: false, outputPath: job.stagingPath, rangeStart });
        }
      }
      let sizeBytes = (await fs.stat(job.stagingPath)).size;
      job.attempts.push({
        format: job.format,
        videoBitrate: job.videoBitrate,
        audioBitrate: job.audioBitrate,
        crf: job.crf,
        sizeBytes,
      });
      while (sizeBytes > job.hardLimit && job.attempts.length < MAX_FINAL_ATTEMPTS) {
        if (job.cancelled) throw canceledError();
        await safeUnlink(job.stagingPath);
        const next = retryFinalPlan(planView(job), { maxBytes: job.hardLimit, actualBytes: sizeBytes });
        applyPlanToJob(job, next);
        job.attempt += 1;
        job.progress = 0;
        job.stagingPath = stagingOutputPath(job);
        if (job.format === "h264") {
          await runTwoPassFinal(job, { outputPath: job.stagingPath, rangeStart: 0 });
        } else {
          await runSingleFinal(job, { stdin: false, outputPath: job.stagingPath, rangeStart: 0 });
        }
        sizeBytes = (await fs.stat(job.stagingPath)).size;
        job.attempts.push({
          format: job.format,
          videoBitrate: job.videoBitrate,
          audioBitrate: job.audioBitrate,
          crf: job.crf,
          sizeBytes,
        });
      }
      if (job.cancelled) throw canceledError();
      if (sizeBytes > job.hardLimit) {
        const error = new Error(`This clip is too long to fit in ${mbText(job.hardLimit)} MB. Try a shorter range.`);
        error.code = "videoTooLarge";
        error.maxBytes = job.hardLimit;
        error.attempts = job.attempts;
        throw error;
      }
      await moveIntoPlace(job.stagingPath, job.outputPath);
      job.stagingPath = null;
      recentOutputs.add(job.outputPath);
      const stat = await fs.stat(job.outputPath);
      const summary = {
        path: job.outputPath,
        name: path.basename(job.outputPath),
        sizeBytes: stat.size,
        audioCodec: "aac",
        format: job.format,
        attempts: job.attempts,
      };
      await cleanupJob(job);
      return summary;
    } catch (error) {
      await safeUnlink(job.stagingPath);
      await cleanupJob(job);
      // A refused final move into the picked folder (Controlled folder
      // access) gets marked so the sheet can explain it.
      throw await folderAccess.annotateWriteError(error, {
        targetFolder: path.dirname(job.outputPath),
        getPath: (name) => app.getPath(name),
      });
    }
  }

  ipcMain.handle("video:finalizeMux", async (event, payload = {}) => {
    const job = jobs.get(payload?.jobId);
    if (!job || job.senderId !== event.sender.id) {
      throw new Error("The video export is no longer running.");
    }
    if (job.cancelled) throw canceledError();
    return finalizeJob(job);
  });

  ipcMain.handle("video:cancelExport", async (event, payload = {}) => {
    const job = jobs.get(payload?.jobId);
    if (!job || job.senderId !== event.sender.id) return { ok: true };
    await cancelJob(job);
    return { ok: true };
  });

  ipcMain.handle("video:showInFolder", async (_event, payload = {}) => {
    const target = typeof payload?.path === "string" ? payload.path : "";
    if (!target || !recentOutputs.has(target)) throw new Error("No exported video to show.");
    shell.showItemInFolder(target);
    return true;
  });

  return {
    async cancelAll() {
      for (const job of [...jobs.values()]) await cancelJob(job);
      if (pendingCleanups.size) await Promise.allSettled([...pendingCleanups]);
    },
  };
}

module.exports = {
  registerVideoExportIpc,
  buildMuxArgs,
  buildAv1Args,
  buildX264Args,
  buildH264ProbeArgs,
  buildAv1ProbeArgs,
  av1CrfProbeVerdict,
  retryAv1Plan,
  retryFinalPlan,
  estimateTempBytes,
  writeSilenceWav,
  DISCORD_MAX_BYTES,
  DISCORD_AUDIO_BITRATES,
  MAX_FINAL_ATTEMPTS,
};
