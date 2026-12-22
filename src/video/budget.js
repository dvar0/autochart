// Quality presets, formats and the size ceiling. Every preset encodes at 60 fps:
// timing matters in a rhythm game, so a long clip drops resolution instead of
// frame rate and never goes below 540p.
//
// Three qualities:
// - Discord: AV1 (SVT-AV1 preset 8; capped CRF 30 when a cheap size probe says
//   CRF 30 fits, single-pass bitrate at the budget when it wouldn't; clips over
//   about two minutes go straight to the budget bitrate) + AAC or
//   H.264 (x264 slower; CRF 23 with VBV, or two-pass bitrate when a cheap CRF
//   probe says CRF 23 would overshoot the budget) + AAC in MP4, up to 20 MB
//   (20,000,000 bytes). Short clips land wherever CRF puts them, under
//   Balanced's size.
// - Balanced: 1080p60, AV1 CRF 30 or H.264 CRF 23, steady quality with a maximum
//   that grows with the clip's length (about 5.45 Mbps total, audio included).
// - High quality: 1440p60, AV1 CRF 26 or H.264 CRF 21, steady quality with a
//   maximum that grows with the clip's length (about 9.12 Mbps total).
//
// Every quality renders at 2560x1440: desktop encodes that as its H.264
// intermediate (a 1440p-clean 50 Mbps intermediate) and lets FFmpeg scale to the
// output size with Lanczos; the browser draws it onto the output-size canvas
// with high-quality smoothing before encoding (WebCodecs has no CRF mode, so
// the browser caps Discord under Balanced's bitrate).
//
// The shown size is a hard maximum, never an estimate. The encoder gets a
// capped-CRF rate limit (VBV for x264, capped CRF for SVT-AV1), the finished
// file is measured, and an over-limit file is redone at a corrected bitrate
// (up to 3 tries). The browser uses the same ceilings and retries.

export const VIDEO_FPS = 60;

export const VIDEO_QUALITIES = Object.freeze(["discord", "balanced", "high"]);
export const VIDEO_FORMATS = Object.freeze(["av1", "h264"]);
export const DEFAULT_QUALITY = "balanced";
export const DEFAULT_FORMAT = "av1";

export const DISCORD_MAX_BYTES = 20_000_000;
export const DISCORD_TARGET_BYTES = 19_600_000;
export const DISCORD_AUDIO_BITRATES = Object.freeze([128_000, 96_000, 64_000]);
export const DISCORD_MIN_VIDEO_BITRATE = 64_000;
export const DISCORD_AV1_PRESET = 8;
export const DISCORD_INTERMEDIATE_BITRATE = 50_000_000;
export const DISCORD_INTERMEDIATE_BITRATE_MODE = "variable";

export const INTERMEDIATE_WIDTH = 2560;
export const INTERMEDIATE_HEIGHT = 1440;

export const DISCORD_AUDIO_STEP_FLOOR = 780_000;
export const DISCORD_SOFT_FLOOR = 300_000;
// Below this budget bitrate (clips over about two minutes) AV1 CRF 30 never
// fits, so there is nothing to probe.
export const DISCORD_AV1_PROBE_FLOOR = 1_200_000;

export const BALANCED_WIDTH = 1920;
export const BALANCED_HEIGHT = 1080;
export const BALANCED_MAX_TOTAL_BITRATE = 5_450_000;
export const BALANCED_AUDIO_BITRATE = 128_000;
export const BALANCED_AV1_CRF = 30;
export const BALANCED_H264_CRF = 23;
export const BALANCED_WEB_VIDEO_BITRATE = 4_500_000;

export const HIGH_WIDTH = 2560;
export const HIGH_HEIGHT = 1440;
export const HIGH_MAX_TOTAL_BITRATE = 9_120_000;
export const HIGH_AUDIO_BITRATE = 256_000;
export const HIGH_AV1_CRF = 26;
export const HIGH_H264_CRF = 21;
export const HIGH_WEB_VIDEO_BITRATE = 7_500_000;

export const AV1_PRESET = 8;
export const DISCORD_X264_PRESET = "slower";
export const BALANCED_X264_PRESET = "medium";
export const HIGH_X264_PRESET = "medium";
export const BALANCED_INTERMEDIATE_BITRATE = 50_000_000;
export const HIGH_INTERMEDIATE_BITRATE = 50_000_000;
export const INTERMEDIATE_BITRATE_MODE = "variable";

// Keep a little room in the encoder rate limit for the MP4 container and the
// audio track so a normal capped-CRF encode lands under the file budget.
const SIZE_HEADROOM = 0.98;

export const HIGH_VIDEO_BITRATE = HIGH_MAX_TOTAL_BITRATE;

export const DISCORD_TIERS = Object.freeze([
  Object.freeze({ width: 1920, height: 1080, label: "1080p", minBitrate: 700_000, maxBitrate: 8_000_000 }),
  Object.freeze({ width: 1280, height: 720, label: "720p", minBitrate: 350_000, maxBitrate: 4_000_000 }),
  Object.freeze({ width: 960, height: 540, label: "540p", minBitrate: 0, maxBitrate: 2_500_000 }),
]);

// H.264 needs more bits per pixel than AV1: at the Discord budget the busy
// 2:55 song gets 540p (the measured x264 two-pass point), mid-length clips use
// 720p and short clips with lots of headroom use 1080p.
export const DISCORD_H264_TIERS = Object.freeze([
  Object.freeze({ width: 1920, height: 1080, label: "1080p", minBitrate: 2_500_000, maxBitrate: 8_000_000 }),
  Object.freeze({ width: 1280, height: 720, label: "720p", minBitrate: 1_100_000, maxBitrate: 4_000_000 }),
  Object.freeze({ width: 960, height: 540, label: "540p", minBitrate: 0, maxBitrate: 2_500_000 }),
]);

export function estimatedBytesFor(videoBitrate, audioBitrate, durationSec) {
  const duration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  return Math.round(((videoBitrate + audioBitrate) * duration) / 8);
}

function tierFor(videoBitrate, format = "av1") {
  const tiers = format === "h264" ? DISCORD_H264_TIERS : DISCORD_TIERS;
  return tiers.find((candidate) => videoBitrate >= candidate.minBitrate)
    || tiers[tiers.length - 1];
}

function roundBitrate(value) {
  return Math.max(DISCORD_MIN_VIDEO_BITRATE, Math.floor(value / 10_000) * 10_000);
}

function cleanFormat(format) {
  return format === "h264" ? "h264" : "av1";
}

// The exact size ceiling in bytes for a quality and clip length. The sheet
// rounds this up to whole MB for display; the encoder enforces this byte count.
function ceilingBytes(quality, durationSec, { maxBytes = null } = {}) {
  const duration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  if (quality === "discord") {
    const limit = Number(maxBytes);
    return Math.min(DISCORD_MAX_BYTES, Math.max(1, Number.isFinite(limit) && limit > 0 ? limit : DISCORD_MAX_BYTES));
  }
  const totalBitrate = quality === "high" ? HIGH_MAX_TOTAL_BITRATE : BALANCED_MAX_TOTAL_BITRATE;
  let bytes = Math.floor((totalBitrate * duration) / 8);
  const limit = Number(maxBytes);
  if (Number.isFinite(limit) && limit > 0) bytes = Math.min(bytes, Math.max(1, Math.floor(limit)));
  return Math.max(0, bytes);
}

function cappedVideoBitrate(totalBitrate, audioBitrate) {
  return Math.max(64_000, Math.floor(((totalBitrate * SIZE_HEADROOM) - audioBitrate) / 10_000) * 10_000);
}

// The Discord plan for a clip length. `maxBytes` is the size budget: 20 MB in
// the app, and a lower number lets tests prove the redo path. For very long
// clips the audio bitrate steps down (128 -> 96 -> 64 kbps) before the video
// bitrate falls any further. `format` selects AV1 (SVT-AV1) or H.264 (x264
// two-pass).
export function discordPlan(durationSec, { maxBytes = DISCORD_MAX_BYTES, format = "av1" } = {}) {
  const duration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  const hardLimit = Math.min(DISCORD_MAX_BYTES, Math.max(1, Number(maxBytes) || DISCORD_MAX_BYTES));
  const budgetBytes = Math.min(DISCORD_TARGET_BYTES, hardLimit);
  const totalBps = duration > 0 ? (budgetBytes * 8) / duration : DISCORD_TIERS[0].maxBitrate;
  let audioBitrate = DISCORD_AUDIO_BITRATES[0];
  let rawVideo = DISCORD_MIN_VIDEO_BITRATE;
  for (let index = 0; index < DISCORD_AUDIO_BITRATES.length; index += 1) {
    audioBitrate = DISCORD_AUDIO_BITRATES[index];
    const available = Math.floor((totalBps - audioBitrate) / 10_000) * 10_000;
    rawVideo = Math.max(DISCORD_MIN_VIDEO_BITRATE, available);
    const last = index === DISCORD_AUDIO_BITRATES.length - 1;
    if (rawVideo >= DISCORD_AUDIO_STEP_FLOOR || last) break;
  }
  const chosenFormat = cleanFormat(format);
  const tier = tierFor(rawVideo, chosenFormat);
  // The resolution still follows the 20 MB budget, but the bitrate never goes
  // above Balanced's for the same clip: a short Discord export stays at or
  // below Balanced's size instead of spending the whole 20 MB.
  const balanced = steadyPlan("balanced", duration, { format: chosenFormat });
  // A short clip's cap sits under Balanced's so Discord never lands above
  // Balanced's file for the same clip: x264 capped CRF at preset slower runs
  // a bit above Balanced's capped file, and SVT-AV1 rounds slightly around it.
  const shortFactor = chosenFormat === "h264" ? 0.86 : 0.95;
  const shortCap = Math.floor((balanced.maxVideoBitrate * shortFactor) / 10_000) * 10_000;
  const uncappedVideoBitrate = roundBitrate(Math.min(rawVideo, tier.maxBitrate));
  const videoBitrate = Math.min(uncappedVideoBitrate, shortCap);
  // When the budget (not the short-clip cap) sets the video bitrate, a cheap
  // probe decides whether CRF 30 fits under the budget or the encode should use
  // the budget bitrate directly (SVT-AV1 capped CRF undershoots its cap, which
  // would leave several MB of the budget unused). Short clips stay on the
  // streaming capped-CRF path so they never exceed Balanced's size.
  const budgetGoverned = uncappedVideoBitrate <= shortCap;
  // Long clips skip the probe, so their final encode runs while frames arrive.
  const budgetOnly = chosenFormat === "av1" && budgetGoverned && videoBitrate < DISCORD_AV1_PROBE_FLOOR;
  const estimatedBytes = estimatedBytesFor(videoBitrate, audioBitrate, duration);
  // WebCodecs has no CRF/quantizer mode, so the browser runs Discord at a
  // bitrate no higher than Balanced's for the same clip (just under it, so
  // encoder rounding never puts Discord above Balanced's file).
  const webCap = Math.floor((balanced.videoBitrate * 0.95) / 10_000) * 10_000;
  const webVideoBitrate = Math.max(64_000, Math.min(videoBitrate, webCap));
  return {
    preset: "discord",
    quality: "discord",
    format: chosenFormat,
    width: tier.width,
    height: tier.height,
    resolutionLabel: tier.label,
    fps: VIDEO_FPS,
    videoBitrate,
    maxVideoBitrate: videoBitrate,
    webVideoBitrate,
    audioBitrate,
    bitrateMode: "variable",
    codec: chosenFormat,
    crf: chosenFormat === "av1" ? (budgetOnly ? null : BALANCED_AV1_CRF) : BALANCED_H264_CRF,
    av1Preset: chosenFormat === "av1" ? DISCORD_AV1_PRESET : null,
    x264Preset: chosenFormat === "h264" ? DISCORD_X264_PRESET : null,
    twoPass: false,
    probeCrf: chosenFormat === "h264" ? true : budgetGoverned && !budgetOnly,
    intermediateWidth: INTERMEDIATE_WIDTH,
    intermediateHeight: INTERMEDIATE_HEIGHT,
    intermediateBitrate: DISCORD_INTERMEDIATE_BITRATE,
    intermediateBitrateMode: INTERMEDIATE_BITRATE_MODE,
    durationSec: duration,
    maxBytes: hardLimit,
    estimatedBytes,
    soft: chosenFormat === "av1" && tier.label === "540p" && videoBitrate < DISCORD_SOFT_FLOOR,
  };
}

function steadyPlan(quality, durationSec, { format = "av1", maxBytes = null } = {}) {
  const duration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  const chosenFormat = cleanFormat(format);
  const isHigh = quality === "high";
  const width = isHigh ? HIGH_WIDTH : BALANCED_WIDTH;
  const height = isHigh ? HIGH_HEIGHT : BALANCED_HEIGHT;
  const resolutionLabel = isHigh ? "1440p" : "1080p";
  const audioBitrate = isHigh ? HIGH_AUDIO_BITRATE : BALANCED_AUDIO_BITRATE;
  const nominalTotalBitrate = isHigh ? HIGH_MAX_TOTAL_BITRATE : BALANCED_MAX_TOTAL_BITRATE;
  const limitBytes = ceilingBytes(quality, duration, { maxBytes });
  // With a lowered ceiling (tests), keep the encoder's rate cap below it too.
  const effectiveTotalBitrate = duration > 0
    ? Math.min(nominalTotalBitrate, (limitBytes * 8) / duration)
    : nominalTotalBitrate;
  const maxVideoBitrate = cappedVideoBitrate(effectiveTotalBitrate, audioBitrate);
  const webTarget = isHigh ? HIGH_WEB_VIDEO_BITRATE : BALANCED_WEB_VIDEO_BITRATE;
  const videoBitrate = Math.max(64_000, Math.min(webTarget, maxVideoBitrate));
  return {
    preset: quality,
    quality,
    format: chosenFormat,
    width,
    height,
    resolutionLabel,
    fps: VIDEO_FPS,
    videoBitrate,
    maxVideoBitrate,
    audioBitrate,
    bitrateMode: "variable",
    codec: chosenFormat,
    crf: chosenFormat === "av1"
      ? (isHigh ? HIGH_AV1_CRF : BALANCED_AV1_CRF)
      : (isHigh ? HIGH_H264_CRF : BALANCED_H264_CRF),
    av1Preset: chosenFormat === "av1" ? AV1_PRESET : null,
    x264Preset: chosenFormat === "h264" ? (isHigh ? HIGH_X264_PRESET : BALANCED_X264_PRESET) : null,
    twoPass: false,
    intermediateWidth: INTERMEDIATE_WIDTH,
    intermediateHeight: INTERMEDIATE_HEIGHT,
    intermediateBitrate: isHigh ? HIGH_INTERMEDIATE_BITRATE : BALANCED_INTERMEDIATE_BITRATE,
    intermediateBitrateMode: INTERMEDIATE_BITRATE_MODE,
    durationSec: duration,
    maxBytes: limitBytes,
    estimatedBytes: limitBytes,
    soft: false,
  };
}

export function balancedPlan(durationSec, options = {}) {
  return steadyPlan("balanced", durationSec, options);
}

export function highPlan(durationSec, options = {}) {
  return steadyPlan("high", durationSec, options);
}

export function qualityPlan(quality, durationSec, options = {}) {
  if (quality === "discord") return discordPlan(durationSec, options);
  if (quality === "high") return highPlan(durationSec, options);
  return balancedPlan(durationSec, options);
}

// One retry after an encode came out over its size budget: lower the video
// bitrate and keep the resolution and frame rate. `actualBytes` is the file
// size that overshot, so the retry scales to land under the budget. AV1 keeps
// its capped CRF at a lower rate cap; H.264 drops from CRF to a corrected
// two-pass bitrate.
export function retryPlan(plan, { maxBytes = null, actualBytes = null, factor = 0.8 } = {}) {
  if (!plan) return plan;
  const limit = Math.min(
    plan.maxBytes > 0 ? plan.maxBytes : Infinity,
    Math.max(1, Number(maxBytes ?? plan.maxBytes) || DISCORD_MAX_BYTES)
  );
  const duration = plan.durationSec
    || (plan.estimatedBytes > 0 && plan.videoBitrate + plan.audioBitrate > 0
      ? (plan.estimatedBytes * 8) / (plan.videoBitrate + plan.audioBitrate)
      : 0);
  const measuredFactor = actualBytes > 0
    ? Math.max(0.1, Math.min(0.9, (limit / actualBytes) * 0.94))
    : factor;
  const audioBitrate = plan.audioBitrate || BALANCED_AUDIO_BITRATE;
  const observedTotalBps = duration > 0 && actualBytes > 0 ? (actualBytes * 8) / duration : 0;
  const observedVideoBps = Math.max(64_000, observedTotalBps - audioBitrate);
  const inBitrateMode = plan.crf == null;
  let videoBitrate = inBitrateMode
    ? Math.floor(((plan.videoBitrate || 64_000) * measuredFactor) / 10_000) * 10_000
    : (actualBytes > 0 && duration > 0
      ? Math.floor((observedVideoBps * measuredFactor) / 10_000) * 10_000
      : Math.floor(((plan.videoBitrate || 64_000) * measuredFactor) / 10_000) * 10_000);
  if (duration > 0) {
    const safety = plan.format === "av1" ? 0.8 : 0.94;
    const budgetVideo = Math.floor((((limit * 8 * safety) / duration) - audioBitrate) / 10_000) * 10_000;
    videoBitrate = Math.min(videoBitrate, budgetVideo);
    if (plan.format === "av1" && actualBytes > 0) {
      // Capped CRF: lower the rate cap proportionally to the overshoot so a
      // second redo always tightens it further.
      const previousCap = Math.max(64_000, Number(plan.videoBitrate) || 64_000);
      const scaledCap = Math.floor((previousCap * measuredFactor) / 10_000) * 10_000;
      videoBitrate = Math.min(videoBitrate, Math.max(64_000, scaledCap));
    }
  }
  videoBitrate = Math.max(64_000, videoBitrate);
  const keepCrf = plan.format === "av1" ? (plan.crf ?? null) : null;
  const nextWebBitrate = plan.webVideoBitrate !== undefined
    ? Math.max(64_000, Math.min(videoBitrate, Number(plan.webVideoBitrate) || videoBitrate))
    : undefined;
  return {
    ...plan,
    crf: keepCrf,
    videoBitrate,
    maxVideoBitrate: videoBitrate,
    ...(nextWebBitrate !== undefined ? { webVideoBitrate: nextWebBitrate } : {}),
    twoPass: plan.format === "h264",
    probeCrf: false,
    audioBitrate,
    durationSec: duration,
    maxBytes: limit,
    estimatedBytes: estimatedBytesFor(videoBitrate, audioBitrate, duration),
  };
}

// "1440p · 60 fps" on the readout's left.
export function planReadoutLabel(plan) {
  return `${plan.resolutionLabel} · ${plan.fps} fps`;
}

// The sheet shows the ceiling rounded up to whole decimal MB (1 MB = 1,000,000
// bytes), never down.
export function maxSizeText(maxBytes) {
  const bytes = Number(maxBytes);
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  return `${Math.ceil(bytes / 1_000_000)} MB`;
}
