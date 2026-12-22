#!/usr/bin/env node
// Video export engine checks that don't need a display:
//   - frame times are deterministic (start + i / fps, never a wall clock)
//   - the clip's audio window matches the chart timeline (offset + lead-in)
//   - the Discord size budget picks bitrate/resolution/audio from the clip length
//   - the Discord redo plan scales an overshooting clip under the budget
//   - the song-info-off layout grows the highways into the freed band
//   - waveform peaks, audio trimming, serialized scene round-trip, clock override
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildAv1Args, buildX264Args, buildH264ProbeArgs, buildAv1ProbeArgs, av1CrfProbeVerdict, retryAv1Plan, retryFinalPlan, estimateTempBytes } = require("../electron/videoExport.cjs");
import {
  VIDEO_FPS,
  chooseTimeTicks,
  clipAudioWindow,
  computeWaveformPeaks,
  defaultExportFileName,
  formatClipLength,
  formatClipRange,
  formatPreciseTime,
  formatTickLabel,
  frameCountForDuration,
  frameTimes,
  outputDurationFor,
  parseTimeInput,
  sanitizeFileName,
  snapToNearest,
  trimChartAudio,
} from "../src/video/timeline.js";
import {
  BALANCED_H264_CRF,
  BALANCED_AV1_CRF,
  DEFAULT_FORMAT,
  DEFAULT_QUALITY,
  DISCORD_AUDIO_BITRATES,
  DISCORD_AV1_PRESET,
  DISCORD_MAX_BYTES,
  DISCORD_TARGET_BYTES,
  DISCORD_TIERS,
  HIGH_AV1_CRF,
  HIGH_H264_CRF,
  VIDEO_FORMATS,
  VIDEO_QUALITIES,
  balancedPlan,
  discordPlan,
  highPlan,
  maxSizeText,
  planReadoutLabel,
  qualityPlan,
  retryPlan,
} from "../src/video/budget.js";
import { runWithBudgetRedo } from "../src/video/exportRedo.js";
import {
  VIDEO_FRAME,
  VIDEO_LAYOUT,
  highwaySlots,
  reviveScene,
  reviveTempoMap,
  serializeScene,
  serializeTrack,
  videoHighwaysTop,
} from "../src/video/serialization.js";
import { buildVideoSongParts, buildBeatTimes, buildBarTimes, defaultVideoPartChoices, highestAvailableDifficulty, loadVideoSheetSettings, saveVideoSheetSettings, normalizeVideoSheetSettings } from "../src/video/videoParts.js";
import { probeVideoEncoderSupport } from "../src/video/encoder.js";
import { HighwayCore } from "../src/highway/highwayCore.js";
import { createProjection } from "../src/highway/projection.js";

// ---- frame times are deterministic ----
{
  const times = frameTimes(57.25, 87.25, VIDEO_FPS);
  assert.equal(times.length, 1800);
  assert.equal(frameCountForDuration(30, VIDEO_FPS), 1800);
  assert.equal(outputDurationFor(30, VIDEO_FPS), 30);
  for (let i = 0; i < times.length; i += 1) {
    assert.equal(times[i], 57.25 + i / VIDEO_FPS, `frame ${i} time`);
  }
  assert.deepEqual(frameTimes(57.25, 87.25, VIDEO_FPS), times, "frame times repeat identically");
  const shifted = frameTimes(0, 30, VIDEO_FPS);
  for (let i = 0; i < 10; i += 1) assert.ok(Math.abs((times[i] - shifted[i]) - 57.25) < 1e-9);
  // A duration that is not a whole number of frames still lands deterministically.
  const odd = frameTimes(1.234, 28.644, VIDEO_FPS);
  assert.equal(odd.length, frameCountForDuration(27.41, VIDEO_FPS));
  assert.deepEqual(frameTimes(1.234, 28.644, VIDEO_FPS), odd);
  assert.ok(odd[odd.length - 1] < 28.644);
  assert.ok(odd[odd.length - 1] >= 28.644 - 1 / VIDEO_FPS);
}

// ---- time inputs and names ----
{
  assert.equal(parseTimeInput("0:57.0", 228), 57);
  assert.equal(parseTimeInput("1:24.4", 228), 84.4);
  assert.equal(parseTimeInput("84.4", 228), 84.4);
  assert.equal(parseTimeInput("3:00", 228), 180);
  assert.equal(parseTimeInput("1:60", 228), null);
  assert.equal(parseTimeInput("abc", 228), null);
  assert.equal(parseTimeInput("5:00", 228), 228, "typed time clamps to the song");
  assert.equal(formatPreciseTime(57), "0:57.0");
  assert.equal(formatPreciseTime(84.44), "1:24.4");
  assert.equal(formatPreciseTime(59.96), "1:00.0");
  assert.equal(formatClipLength(27.4), "27.4 s");
  assert.equal(formatClipRange(57.0, 84.4), "0m57-1m24");
  assert.equal(formatClipRange(0, 228.01), "0m00-3m48");
  assert.equal(defaultExportFileName({ artist: "Artist", title: "Title", start: 57, end: 84.4 }), "Artist - Title 0m57-1m24.mp4");
  assert.equal(
    defaultExportFileName({ artist: "Artist", title: "Title", start: 57, end: 84.4, preset: "discord" }),
    "Artist - Title 0m57-1m24 Discord.mp4"
  );
  assert.equal(
    defaultExportFileName({ artist: "Artist", title: "Title", start: 57, end: 84.4, preset: "high" }),
    "Artist - Title 0m57-1m24 High quality.mp4"
  );
  assert.equal(
    defaultExportFileName({ artist: "Artist", title: "Title", start: 57, end: 84.4, preset: "balanced" }),
    "Artist - Title 0m57-1m24 Balanced.mp4"
  );
  assert.equal(
    defaultExportFileName({ artist: "Artist", title: "Title", start: 57, end: 84.4, preset: "balanced", format: "av1" }),
    "Artist - Title 0m57-1m24 Balanced.mp4"
  );
  assert.equal(
    defaultExportFileName({ artist: "Artist", title: "Title", start: 57, end: 84.4, preset: "balanced", format: "h264" }),
    "Artist - Title 0m57-1m24 Balanced H.264.mp4"
  );
  assert.equal(
    defaultExportFileName({ artist: "Artist", title: "Title", start: 57, end: 84.4, preset: "high", format: "h264" }),
    "Artist - Title 0m57-1m24 High quality H.264.mp4"
  );
  assert.equal(
    defaultExportFileName({ artist: "Artist", title: "Title", start: 57, end: 84.4, preset: "discord", format: "h264" }),
    "Artist - Title 0m57-1m24 Discord H.264.mp4"
  );
  assert.notEqual(
    defaultExportFileName({ artist: "Artist", title: "Title", start: 57, end: 84.4, preset: "discord" }),
    defaultExportFileName({ artist: "Artist", title: "Title", start: 57, end: 84.4, preset: "high" }),
    "the same range in both presets gets different file names"
  );
  assert.equal(defaultExportFileName({ artist: "", title: "A/B: C?", start: 0, end: 61, preset: "discord" }), "A-B- C 0m00-1m01 Discord.mp4");
  assert.equal(sanitizeFileName("  ..  "), "Video");
  assert.deepEqual(chooseTimeTicks(228, 8), [0, 30, 60, 90, 120, 150, 180, 228]);
  assert.equal(formatTickLabel(228), "3:48");
  assert.equal(snapToNearest([0, 0.5, 1.0, 1.5], 0.74), 0.5);
  assert.equal(snapToNearest([0, 0.5, 1.0, 1.5], 0.74, true), 0.74);
}

// ---- audio window and sync ----
{
  // Chart time t is source audio time t + chartOffset - leadIn.
  const plain = clipAudioWindow({ start: 57, end: 87, chartOffset: 0, leadIn: 0, fps: 60 });
  assert.equal(plain.offset, 0);
  assert.equal(plain.rawStart, 57);
  assert.equal(plain.sourceStart, 57);
  assert.equal(plain.silence, 0);
  assert.equal(plain.duration, 30);
  // A known note at chart time 60 with a chart offset and lead-in lands on
  // source time 60 + offset - leadIn; the mux starts the audio at
  // range.start + offset - leadIn exactly.
  const shifted = clipAudioWindow({ start: 57, end: 87, chartOffset: 0.25, leadIn: 0.1, fps: 60 });
  const noteTime = 60;
  const sourceNoteTime = noteTime + shifted.offset;
  assert.ok(Math.abs(sourceNoteTime - (noteTime + 0.25 - 0.1)) < 1e-12);
  assert.ok(Math.abs(shifted.sourceStart - (57 + 0.25 - 0.1)) < 1e-12, "audio start offset is range.start + offset");
  assert.equal(shifted.silence, 0);
  assert.equal(shifted.duration, 30);
  // A range that starts in the lead-in gets leading silence and starts the
  // source at 0.
  const lead = clipAudioWindow({ start: 0, end: 10, chartOffset: 0, leadIn: 1.5, fps: 60 });
  assert.equal(lead.rawStart, -1.5);
  assert.equal(lead.sourceStart, 0);
  assert.equal(lead.silence, 1.5);
  assert.equal(lead.duration, 10);
  // Negative chart offsets shift the other way.
  const negative = clipAudioWindow({ start: 2, end: 12, chartOffset: -0.5, leadIn: 0, fps: 60 });
  assert.equal(negative.rawStart, 1.5);
  assert.equal(negative.sourceStart, 1.5);
  // The duration is a whole number of frames, matching the video exactly.
  const odd = clipAudioWindow({ start: 1.234, end: 28.644, chartOffset: 0, leadIn: 0, fps: 60 });
  assert.equal(odd.duration, frameCountForDuration(27.41, 60) / 60);
}

// ---- waveform peaks and audio trimming ----
{
  const rate = 48000;
  const length = rate * 2;
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const envelope = i < rate ? 0.2 : 0.8;
    left[i] = Math.sin((i / rate) * Math.PI * 2 * 440) * envelope;
    right[i] = left[i];
  }
  const fakeBuffer = {
    numberOfChannels: 2,
    length,
    sampleRate: rate,
    getChannelData: (channel) => (channel === 0 ? left : right),
  };
  const peaks = computeWaveformPeaks(fakeBuffer, 0, 2, 40);
  assert.equal(peaks.length, 40);
  assert.ok(peaks.every((value) => value >= 0 && value <= 1));
  assert.ok(Math.max(...peaks) === 1, "peaks normalise");
  // The quiet half is visibly quieter than the loud half.
  const quiet = peaks.slice(0, 20).reduce((a, b) => a + b, 0) / 20;
  const loud = peaks.slice(20).reduce((a, b) => a + b, 0) / 20;
  assert.ok(quiet < loud, "waveform follows the audio's amplitude");
  assert.deepEqual(computeWaveformPeaks(fakeBuffer, 0, 2, 40), peaks);

  const clip = clipAudioWindow({ start: 0.5, end: 1.5, chartOffset: 0, leadIn: 0, fps: 60 });
  const channels = trimChartAudio(fakeBuffer, clip, 2);
  assert.equal(channels.length, 2);
  assert.equal(channels[0].length, rate);
  assert.equal(channels[0][0], left[rate / 2], "clip starts at the source offset");
  assert.equal(channels[1][rate - 1], right[Math.round(1.5 * rate) - 1]);

  // Leading silence for a clip that starts before the source.
  const silenced = trimChartAudio(fakeBuffer, clipAudioWindow({ start: 0, end: 1, chartOffset: 0, leadIn: 0.5, fps: 60 }), 2);
  assert.equal(silenced[0].length, rate);
  assert.ok(silenced[0].slice(0, rate / 2 - 2).every((value) => value === 0), "lead-in silence is silent");
  assert.equal(silenced[0][Math.round(rate * 0.6)], left[Math.round(rate * 0.1)], "source starts after the silence");

  // Past the end of the source is silence, never stale samples.
  const past = trimChartAudio(fakeBuffer, clipAudioWindow({ start: 1.8, end: 2.4, chartOffset: 0, leadIn: 0, fps: 60 }), 2);
  assert.equal(past[0].length, Math.round(0.6 * rate));
  assert.ok(past[0].slice(Math.round(0.25 * rate)).every((value) => value === 0));
}

// ---- quality presets, formats and the size ceiling ----
{
  const high = highPlan(30);
  assert.equal(high.width, 2560);
  assert.equal(high.height, 1440);
  assert.equal(high.fps, 60);
  assert.equal(high.format, "av1");
  assert.equal(high.codec, "av1");
  assert.equal(high.crf, HIGH_AV1_CRF);
  assert.equal(high.av1Preset, 8);
  assert.equal(high.twoPass, false);
  assert.equal(high.audioBitrate, 256_000);
  assert.equal(high.intermediateWidth, 2560);
  assert.equal(high.intermediateHeight, 1440);
  assert.equal(high.intermediateBitrate, 50_000_000);
  assert.equal(planReadoutLabel(high), "1440p · 60 fps");
  assert.ok(high.maxBytes > 0 && high.maxBytes <= 9_120_000 * 30 / 8 + 1);
  assert.equal(maxSizeText(high.maxBytes), "35 MB", "shown ceiling rounds up to whole MB");

  const balanced = balancedPlan(30);
  assert.equal(balanced.width, 1920);
  assert.equal(balanced.height, 1080);
  assert.equal(balanced.fps, 60);
  assert.equal(balanced.format, "av1");
  assert.equal(balanced.crf, BALANCED_AV1_CRF);
  assert.equal(planReadoutLabel(balanced), "1080p · 60 fps");
  assert.equal(balanced.maxBytes, Math.floor(5_450_000 * 30 / 8));
  assert.equal(balanced.maxBytes, qualityPlan("balanced", 30).maxBytes);
  assert.equal(maxSizeText(balanced.maxBytes), "21 MB");
  assert.equal(maxSizeText(20_000_000), "20 MB");
  assert.ok(balanced.maxVideoBitrate < balanced.maxBytes * 8 / 30, "video cap leaves room for audio in the ceiling");
  assert.equal(DEFAULT_QUALITY, "balanced");
  assert.equal(DEFAULT_FORMAT, "av1");
  assert.deepEqual([...VIDEO_QUALITIES], ["discord", "balanced", "high"]);
  assert.deepEqual([...VIDEO_FORMATS], ["av1", "h264"]);

  // The ceiling follows the clip length linearly; a lower test ceiling lowers
  // both the displayed maximum and the encoder's rate cap.
  assert.equal(balancedPlan(175).maxBytes, Math.floor(5_450_000 * 175 / 8));
  assert.equal(highPlan(175).maxBytes, Math.floor(9_120_000 * 175 / 8));
  assert.equal(maxSizeText(balancedPlan(174.869).maxBytes), "120 MB", "2:55 Balanced shows up to 120 MB");
  assert.equal(maxSizeText(highPlan(174.869).maxBytes), "200 MB", "2:55 High quality shows up to 200 MB");
  const lowCeiling = balancedPlan(30, { maxBytes: 3_000_000 });
  assert.equal(lowCeiling.maxBytes, 3_000_000);
  assert.ok(lowCeiling.maxVideoBitrate < balanced.maxVideoBitrate, "lower ceiling lowers the encoder cap");
  assert.equal(highPlan(30, { maxBytes: 2_000_000 }).maxBytes, 2_000_000);

  // H.264 uses x264 settings; Balanced/High are single-pass capped CRF,
  // Discord is two-pass bitrate.
  const balancedH264 = balancedPlan(30, { format: "h264" });
  assert.equal(balancedH264.format, "h264");
  assert.equal(balancedH264.crf, BALANCED_H264_CRF);
  assert.equal(balancedH264.x264Preset, "medium");
  assert.equal(balancedH264.av1Preset, null);
  assert.equal(balancedH264.twoPass, false);
  const highH264 = highPlan(30, { format: "h264" });
  assert.equal(highH264.crf, HIGH_H264_CRF);
  assert.equal(highH264.width, 2560);
  assert.equal(highH264.x264Preset, "medium");
  assert.equal(highH264.intermediateWidth, 2560);
  assert.equal(highH264.intermediateHeight, 1440);
  assert.equal(highH264.intermediateBitrate, 50_000_000);
  for (const plan of [balanced, balancedH264, high, highH264, discordPlan(175), discordPlan(175, { format: "h264" })]) {
    assert.equal(plan.intermediateWidth, 2560, "every quality renders a 1440p intermediate");
    assert.equal(plan.intermediateHeight, 1440);
    assert.equal(plan.intermediateBitrate, 50_000_000, "every quality gets a 1440p-clean intermediate bitrate");
  }
  const highH264Low = highPlan(30, { format: "h264", maxBytes: 2_000_000 });
  assert.ok(highH264Low.maxVideoBitrate < highH264.maxVideoBitrate);

  assert.equal(DISCORD_MAX_BYTES, 20_000_000);
  assert.equal(DISCORD_TARGET_BYTES, 19_600_000);
  for (const format of ["av1", "h264"]) {
    const full = discordPlan(175, { format });
    assert.equal(full.maxBytes, 20_000_000, "the full song keeps Discord's 20 MB maximum");
    assert.ok(full.estimatedBytes <= 20_000_000, "the full song stays within 20,000,000 bytes");
  }

  // Short Discord clips are capped CRF with a length/quality cap, never a
  // bitrate target: a clip lands where CRF 30/23 puts it, at or below
  // Balanced's size, instead of spending the whole 20 MB. Long AV1 clips whose
  // budget sets the cap probe CRF 30's size before choosing capped CRF or the
  // budget bitrate.
  const short = discordPlan(15);
  const balancedShort = balancedPlan(15);
  assert.equal(short.preset, "discord");
  assert.equal(short.format, "av1");
  assert.equal(short.codec, "av1");
  assert.equal(short.av1Preset, DISCORD_AV1_PRESET);
  assert.equal(short.fps, 60);
  assert.equal(short.resolutionLabel, "1080p");
  assert.equal(short.width, 1920);
  assert.equal(short.height, 1080);
  assert.equal(short.audioBitrate, 128_000);
  assert.equal(short.crf, BALANCED_AV1_CRF, "Discord AV1 is capped CRF 30");
  assert.equal(short.twoPass, false);
  assert.equal(short.probeCrf, false, "a short clip capped under Balanced needs no AV1 size probe");
  assert.ok(short.maxVideoBitrate < balancedShort.maxVideoBitrate, "Discord short cap sits under Balanced's");
  assert.ok(short.estimatedBytes <= balancedShort.maxBytes, "short Discord clip is planned no bigger than Balanced");
  assert.ok(short.estimatedBytes < DISCORD_TARGET_BYTES - 2_000_000, "short clip does not waste the budget");
  assert.ok(short.estimatedBytes <= DISCORD_MAX_BYTES);
  assert.equal(short.soft, false);
  assert.equal(short.maxBytes, DISCORD_MAX_BYTES);
  assert.equal(maxSizeText(short.maxBytes), "20 MB", "Discord's shown maximum is always 20 MB");
  assert.ok(short.webVideoBitrate < balancedShort.videoBitrate, "web Discord is capped under Balanced's bitrate");

  const shortH264 = discordPlan(15, { format: "h264" });
  const balancedShortH264 = balancedPlan(15, { format: "h264" });
  assert.equal(shortH264.crf, BALANCED_H264_CRF, "Discord H.264 probes CRF 23");
  assert.equal(shortH264.x264Preset, "slower");
  assert.equal(shortH264.twoPass, false);
  assert.equal(shortH264.probeCrf, true, "Discord H.264 decides single-pass CRF vs two-pass from the probe");
  assert.ok(shortH264.maxVideoBitrate < balancedShortH264.maxVideoBitrate);
  assert.ok(shortH264.estimatedBytes <= balancedShortH264.maxBytes);
  assert.ok(shortH264.webVideoBitrate < balancedShortH264.videoBitrate);

  const discordH264 = discordPlan(175, { format: "h264" });
  assert.equal(discordH264.format, "h264");
  assert.equal(discordH264.codec, "h264");
  assert.equal(discordH264.crf, BALANCED_H264_CRF);
  assert.equal(discordH264.probeCrf, true);
  assert.equal(discordH264.twoPass, false, "the final encode only switches to two-pass if the probe/redo says so");
  assert.equal(discordH264.x264Preset, "slower");
  assert.equal(discordH264.av1Preset, null);
  assert.equal(discordH264.maxBytes, DISCORD_MAX_BYTES);
  assert.equal(discordH264.videoBitrate, discordPlan(175).videoBitrate);
  assert.equal(discordH264.resolutionLabel, "540p");
  assert.equal(discordH264.width, 960);
  assert.equal(discordPlan(175).resolutionLabel, "1080p", "AV1 stays at 1080p for the same budget");
  assert.equal(discordPlan(30, { format: "h264" }).resolutionLabel, "1080p");
  assert.equal(discordPlan(60, { format: "h264" }).resolutionLabel, "720p");
  assert.equal(discordPlan(175).twoPass, false);
  assert.equal(discordPlan(90).probeCrf, true, "a mid-length Discord AV1 clip probes whether CRF 30 fits the budget");
  assert.equal(discordPlan(90).crf, BALANCED_AV1_CRF);
  assert.equal(discordPlan(175).probeCrf, false, "a whole song never fits CRF 30, so it skips the probe");
  assert.equal(discordPlan(175).crf, null, "a whole song encodes at the budget bitrate while frames arrive");

  const mid = discordPlan(30);
  assert.equal(mid.fps, 60);
  assert.equal(mid.resolutionLabel, "1080p");
  assert.equal(mid.width, 1920);
  assert.equal(mid.height, 1080);
  assert.equal(mid.audioBitrate, 128_000);
  assert.equal(mid.crf, BALANCED_AV1_CRF);
  assert.equal(mid.probeCrf, false, "a 30 s clip's short-clip cap governs, so it stays capped CRF");
  assert.ok(mid.videoBitrate < DISCORD_TIERS[0].maxBitrate);
  assert.ok(mid.estimatedBytes <= DISCORD_TARGET_BYTES);
  assert.ok(mid.estimatedBytes <= DISCORD_MAX_BYTES);

  const long = discordPlan(60);
  assert.equal(long.fps, 60);
  assert.equal(long.resolutionLabel, "1080p");
  assert.equal(long.width, 1920);
  assert.equal(long.height, 1080);
  assert.equal(long.audioBitrate, 128_000);
  assert.ok(long.estimatedBytes <= DISCORD_TARGET_BYTES);
  assert.ok(long.videoBitrate < mid.videoBitrate, "longer clip spends fewer bits per second");
  assert.equal(long.probeCrf, true, "a 60 s clip's budget sets the cap and probes CRF 30's size");
  assert.equal(long.soft, false);

  // AV1 arguments: SVT-AV1 preset 8, 8-bit yuv420p, GOP 300, AAC, faststart,
  // piped while frames arrive or reading the kept intermediate on a redo.
  const av1Pipe = buildAv1Args({
    stdin: true, audioPath: "/tmp/a.wav", sourceStart: 57.15, silence: 0,
    duration: 30, fps: 60, width: 960, height: 540, videoBitrate: 785_000, audioBitrate: 96_000, preset: 8,
    metadata: { title: "T", artist: "A" }, outputPath: "/tmp/o.mp4",
  }).join(" ");
  assert.ok(av1Pipe.includes("-f h264") && av1Pipe.includes("-i pipe:0"));
  assert.ok(av1Pipe.includes("-c:v libsvtav1") && av1Pipe.includes("-preset 8"));
  assert.ok(av1Pipe.includes("-vf scale=960:540:flags=lanczos"), "AV1 scales the 1440p intermediate with Lanczos");
  assert.ok(av1Pipe.includes("-b:v 785000") && av1Pipe.includes("-g 300"));
  assert.ok(av1Pipe.includes("-pix_fmt yuv420p") && av1Pipe.includes("-c:a aac"));
  assert.ok(av1Pipe.includes("-progress pipe:1") && av1Pipe.includes("-movflags +faststart"));
  assert.ok(av1Pipe.includes("atrim=duration=30") && !av1Pipe.includes("-shortest"));
  assert.ok(av1Pipe.includes("-ss 57.15") && av1Pipe.includes("-t 30"));
  const av1File = buildAv1Args({
    videoPath: "/tmp/video.h264", stdin: false, audioPath: "/tmp/a.wav", sourceStart: 0,
    silence: 0, duration: 5, fps: 60, videoBitrate: 500_000, audioBitrate: 128_000,
    preset: 8, metadata: {}, outputPath: "/tmp/o.mp4",
  }).join(" ");
  assert.ok(!av1File.includes("pipe:0") && av1File.includes("-i /tmp/video.h264"));

  // Capped CRF AV1: SVT-AV1 capped CRF with maxrate and no overshoot allowed.
  const av1Crf = buildAv1Args({
    stdin: false, videoPath: "/tmp/video.h264", audioPath: "/tmp/a.wav", duration: 30, fps: 60,
    crf: 30, maxRate: 5_260_000, videoBitrate: 4_500_000, audioBitrate: 128_000, preset: 8,
    metadata: {}, outputPath: "/tmp/o.mp4",
  }).join(" ");
  assert.ok(av1Crf.includes("-crf 30") && !av1Crf.includes("-b:v"));
  assert.ok(av1Crf.includes("-maxrate 5260000") && av1Crf.includes("-svtav1-params mbr-overshoot-pct=0"));

  // H.264 x264 arguments: capped CRF single pass, and two-pass bitrate.
  const x264Crf = buildX264Args({
    stdin: false, videoPath: "/tmp/video.h264", audioPath: "/tmp/a.wav", duration: 30, fps: 60,
    width: 960, height: 540, crf: 23, maxRate: 5_260_000, audioBitrate: 128_000, preset: "medium",
    metadata: { title: "T", artist: "A" }, outputPath: "/tmp/o.mp4",
  }).join(" ");
  assert.ok(x264Crf.includes("-c:v libx264") && x264Crf.includes("-preset medium"));
  assert.ok(x264Crf.includes("-vf scale=960:540:flags=lanczos"));
  assert.ok(x264Crf.includes("-crf 23") && x264Crf.includes("-maxrate 5260000") && x264Crf.includes("-bufsize 10520000"));
  assert.ok(x264Crf.includes("-pix_fmt yuv420p") && x264Crf.includes("-c:a aac"));
  assert.ok(x264Crf.includes("-progress pipe:1") && x264Crf.includes("-movflags +faststart"));
  assert.ok(x264Crf.includes("-ss 0") === false);
  const x264Pass1 = buildX264Args({
    videoPath: "/tmp/video.h264", audioPath: "/tmp/a.wav", duration: 30, fps: 60,
    width: 960, height: 540, videoBitrate: 800_000, audioBitrate: 96_000, twoPass: true, pass: 1,
    passlogfile: "/tmp/log", metadata: {}, outputPath: "/tmp/o.mp4",
  }).join(" ");
  assert.ok(x264Pass1.includes("-pass 1") && x264Pass1.includes("-passlogfile /tmp/log"));
  assert.ok(x264Pass1.includes("-vf scale=960:540:flags=lanczos"));
  assert.ok(x264Pass1.includes("-f null") && x264Pass1.includes("-an"));
  assert.ok(!x264Pass1.includes("-c:a") && !x264Pass1.includes("/tmp/o.mp4"));
  const x264Pass2 = buildX264Args({
    videoPath: "/tmp/video.h264", audioPath: "/tmp/a.wav", duration: 30, fps: 60,
    width: 960, height: 540, videoBitrate: 800_000, audioBitrate: 96_000, twoPass: true, pass: 2,
    passlogfile: "/tmp/log", metadata: {}, outputPath: "/tmp/o.mp4",
  }).join(" ");
  assert.ok(x264Pass2.includes("-pass 2") && x264Pass2.includes("-b:v 800000"));
  assert.ok(x264Pass2.includes("-vf scale=960:540:flags=lanczos"));
  assert.ok(x264Pass2.includes("-c:a aac") && x264Pass2.endsWith("/tmp/o.mp4"));

  // The Discord H.264 probe: a cheap video-only CRF 23 pass over the saved
  // intermediate scaled to the output size.
  const probeArgs = buildH264ProbeArgs({
    videoPath: "/tmp/video.h264", duration: 30, fps: 60, width: 960, height: 540,
    crf: 23, outputPath: "/tmp/probe.mp4",
  }).join(" ");
  assert.ok(probeArgs.includes("-i /tmp/video.h264") && probeArgs.includes("-vf scale=960:540:flags=lanczos"));
  assert.ok(probeArgs.includes("-c:v libx264") && probeArgs.includes("-preset veryfast") && probeArgs.includes("-crf 23"));
  assert.ok(probeArgs.includes("-an") && probeArgs.includes("-t 30") && probeArgs.endsWith("/tmp/probe.mp4"));

  // The Discord AV1 size probe reuses the cheap x264 probe at 720p and decides
  // whether CRF 30 fits under the budget, needs the full-size probe, or uses
  // the budget bitrate.
  const av1ProbeArgs = buildAv1ProbeArgs({
    videoPath: "/tmp/video.h264", duration: 60, fps: 60, outputPath: "/tmp/av1-probe.mp4",
  }).join(" ");
  assert.ok(av1ProbeArgs.includes("-i /tmp/video.h264") && av1ProbeArgs.includes("-vf scale=1280:720:flags=lanczos"));
  assert.ok(av1ProbeArgs.includes("-c:v libx264") && av1ProbeArgs.includes("-preset veryfast") && av1ProbeArgs.includes("-crf 23"));
  assert.ok(av1ProbeArgs.includes("-an") && av1ProbeArgs.includes("-t 60") && av1ProbeArgs.endsWith("/tmp/av1-probe.mp4"));
  const verdictBase = { durationSec: 60, audioBitrate: 128_000, maxBytes: DISCORD_TARGET_BYTES, outputHeight: 1080 };
  assert.equal(av1CrfProbeVerdict({ ...verdictBase, probeBytes: 1_000_000 }), "fits");
  assert.equal(av1CrfProbeVerdict({ ...verdictBase, probeBytes: 20_000_000 }), "over");
  assert.equal(av1CrfProbeVerdict({ ...verdictBase, probeBytes: 9_000_000 }), "uncertain");
  assert.equal(av1CrfProbeVerdict({ ...verdictBase, probeBytes: 11_500_000, full: true }), "fits");
  assert.equal(av1CrfProbeVerdict({ ...verdictBase, probeBytes: 17_000_000, full: true }), "over");
  assert.equal(av1CrfProbeVerdict({ ...verdictBase, outputHeight: 720, probeBytes: 4_000_000 }), "fits");
  assert.equal(av1CrfProbeVerdict({ ...verdictBase, outputHeight: 720, probeBytes: 20_000_000 }), "over");

  // The redo plan lands under the budget it is given, and matches the
  // main-process retry for Discord and for Balanced/High.
  const retried = retryPlan(mid, { maxBytes: DISCORD_MAX_BYTES, actualBytes: 23_000_000 });
  assert.equal(retried.fps, 60);
  assert.equal(retried.width, mid.width);
  assert.equal(retried.crf, BALANCED_AV1_CRF, "Discord AV1 redo keeps capped CRF 30 and lowers the cap");
  assert.equal(retried.twoPass, false);
  assert.ok(retried.videoBitrate < mid.videoBitrate);
  assert.ok(retried.maxVideoBitrate === retried.videoBitrate);
  assert.ok(retried.estimatedBytes < mid.estimatedBytes);
  const retriedLow = retryPlan(mid, { maxBytes: 5_000_000, actualBytes: 6_000_000 });
  assert.ok(retriedLow.estimatedBytes <= 5_000_000);
  assert.ok(retriedLow.audioBitrate >= 64_000);
  const mainRetry = retryAv1Plan(mid, { maxBytes: DISCORD_MAX_BYTES, actualBytes: 23_000_000 });
  assert.equal(mainRetry.videoBitrate, retried.videoBitrate);
  assert.equal(mainRetry.audioBitrate, retried.audioBitrate);
  assert.equal(mainRetry.crf, retried.crf);
  const discordH264RetryPlan = retryPlan(shortH264, { maxBytes: 8_000_000, actualBytes: 9_000_000 });
  assert.equal(discordH264RetryPlan.crf, null, "Discord H.264 redo switches to two-pass bitrate");
  assert.equal(discordH264RetryPlan.twoPass, true);
  assert.equal(discordH264RetryPlan.probeCrf, false);
  assert.ok(discordH264RetryPlan.videoBitrate < shortH264.videoBitrate);
  for (const quality of ["balanced", "high"]) {
    for (const format of ["av1", "h264"]) {
      const plan = qualityPlan(quality, 30, { format });
      const actual = plan.maxBytes + 2_500_000;
      const budgetRetry = retryPlan(plan, { maxBytes: plan.maxBytes, actualBytes: actual });
      const mainPlanRetry = retryFinalPlan({ ...plan, maxBytes: plan.maxBytes }, { maxBytes: plan.maxBytes, actualBytes: actual });
      if (format === "av1") {
        assert.equal(budgetRetry.crf, plan.crf, "AV1 retries keep capped CRF at the corrected max rate");
      } else {
        assert.equal(budgetRetry.crf, null, "H.264 retries switch to a corrected bitrate");
      }
      assert.equal(budgetRetry.format, format);
      assert.equal(budgetRetry.audioBitrate, plan.audioBitrate);
      assert.equal(budgetRetry.videoBitrate, mainPlanRetry.videoBitrate, "main retry matches planner retry");
      assert.equal(budgetRetry.videoBitrate, mainPlanRetry.maxVideoBitrate);
      assert.equal(mainPlanRetry.crf, budgetRetry.crf);
      assert.ok(budgetRetry.videoBitrate * 30 / 8 + budgetRetry.audioBitrate * 30 / 8 <= plan.maxBytes);
      assert.equal(budgetRetry.twoPass, format === "h264");
      assert.equal(maxSizeText(budgetRetry.maxBytes), maxSizeText(plan.maxBytes));
    }
  }
  const discordH264Retry = retryFinalPlan(
    { ...discordH264, durationSec: 175, maxBytes: DISCORD_MAX_BYTES },
    { maxBytes: DISCORD_MAX_BYTES, actualBytes: 21_500_000 }
  );
  assert.equal(discordH264Retry.twoPass, true);
  assert.equal(discordH264Retry.crf, null);
  assert.equal(discordH264Retry.probeCrf, false);
  assert.ok(discordH264Retry.videoBitrate < discordH264.videoBitrate);
  const discordH264BudgetRetry = retryPlan(discordH264, { maxBytes: DISCORD_MAX_BYTES, actualBytes: 21_500_000 });
  assert.equal(discordH264BudgetRetry.videoBitrate, discordH264Retry.videoBitrate, "Discord H.264 retry matches planner");
  assert.equal(discordH264BudgetRetry.crf, null);
  assert.equal(discordH264BudgetRetry.twoPass, true);

  // Disk-space estimate grows with clip length and the intermediate bitrate.
  const shortEstimate = estimateTempBytes({ intermediateBitrate: 24_000_000, duration: 30, maxBytes: 20_000_000 });
  const longEstimate = estimateTempBytes({ intermediateBitrate: 24_000_000, duration: 300, maxBytes: 20_000_000 });
  const highEstimate = estimateTempBytes({ intermediateBitrate: 50_000_000, duration: 30, maxBytes: 35_000_000 });
  assert.ok(longEstimate > shortEstimate && longEstimate >= 24_000_000 * 300 / 8);
  assert.ok(highEstimate > shortEstimate && highEstimate >= 50_000_000 * 30 / 8);
}

// ---- the size redo loop (with a fake attempt; the Electron test does a real encode) ----
{
  const plan = discordPlan(30);
  const made = [];
  const runAttempt = async (attemptPlan, options) => {
    made.push(attemptPlan);
    assert.equal(options.maxBytes, 7_000_000, "the redo passes its budget to the attempt");
    if (made.length === 1) return { sizeBytes: 11_000_000 };
    if (made.length === 2) return { sizeBytes: 8_000_000 };
    return { sizeBytes: 6_900_000 };
  };
  const out = await runWithBudgetRedo({ runAttempt, plan, maxBytes: 7_000_000 });
  assert.equal(out.attempts.length, 3, "over-budget Discord encodes are redone up to 3 tries");
  assert.equal(made.length, 3);
  assert.ok(made[1].videoBitrate < made[0].videoBitrate, "the retry lowers the bitrate");
  assert.ok(made[2].videoBitrate < made[1].videoBitrate, "each retry lowers the bitrate again");
  assert.equal(out.result.sizeBytes, 6_900_000);
  assert.ok(out.result.sizeBytes <= 7_000_000, "the last file lands under the budget");

  // Under budget: no second attempt.
  let calls = 0;
  const once = await runWithBudgetRedo({
    runAttempt: async () => { calls += 1; return { sizeBytes: 5_000_000 }; },
    plan,
    maxBytes: 7_000_000,
  });
  assert.equal(calls, 1);
  assert.equal(once.attempts.length, 1);

  // Still over after three tries: never deliver it; fail plainly.
  let overCalls = 0;
  await assert.rejects(
    runWithBudgetRedo({
      runAttempt: async () => { overCalls += 1; return { sizeBytes: 9_000_000 }; },
      plan,
      maxBytes: 7_000_000,
    }),
    (error) => error?.code === "videoTooLarge" && /7 MB/.test(error.message) && error.attempts.length === 3
  );
  assert.equal(overCalls, 3);

  // Balanced/High use their own ceiling (shown max) and retry the same way;
  // under the ceiling they never redo.
  for (const quality of ["balanced", "high"]) {
    const steady = qualityPlan(quality, 30, { format: "h264" });
    const limit = steady.maxBytes;
    const sizes = [limit + 5_000_000, limit + 1_500_000, limit - 100_000];
    const seen = [];
    const result = await runWithBudgetRedo({
      runAttempt: async (attemptPlan, options) => {
        seen.push(attemptPlan);
        assert.equal(options.maxBytes, limit);
        return { sizeBytes: sizes[seen.length - 1] };
      },
      plan: steady,
      maxBytes: limit,
    });
    assert.equal(seen.length, 3);
    assert.equal(seen[1].crf, null);
    assert.ok(seen[1].videoBitrate * 30 / 8 + seen[1].audioBitrate * 30 / 8 <= limit + 1);
    assert.ok(seen[2].videoBitrate < seen[1].videoBitrate, "each retry lowers the corrected bitrate");
    assert.ok(result.result.sizeBytes <= limit);
    let steadyCalls = 0;
    await runWithBudgetRedo({
      runAttempt: async () => { steadyCalls += 1; return { sizeBytes: Math.floor(limit / 2) }; },
      plan: steady,
      maxBytes: limit,
    });
    assert.equal(steadyCalls, 1);
    await assert.rejects(
      runWithBudgetRedo({
        runAttempt: async () => ({ sizeBytes: limit + 9_000_000 }),
        plan: steady,
        maxBytes: limit,
      }),
      (error) => error?.code === "videoTooLarge" && error.maxBytes === limit && error.message.includes(maxSizeText(limit))
    );
  }
}

// ---- remembered quality and format ----
{
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  try {
    assert.deepEqual(
      { quality: normalizeVideoSheetSettings({}).quality, format: normalizeVideoSheetSettings({}).format },
      { quality: "balanced", format: "av1" },
      "missing settings default to Balanced + AV1"
    );
    assert.deepEqual(
      { quality: normalizeVideoSheetSettings({ quality: "bogus", format: "vp9" }).quality, format: normalizeVideoSheetSettings({ quality: "bogus", format: "vp9" }).format },
      { quality: "balanced", format: "av1" }
    );
    saveVideoSheetSettings("song-a", { quality: "high", format: "h264", range: { start: 1, end: 2 } });
    assert.equal(loadVideoSheetSettings("song-a").quality, "high");
    assert.equal(loadVideoSheetSettings("song-a").format, "h264");
    assert.deepEqual(loadVideoSheetSettings("song-a").range, { start: 1, end: 2 });
    saveVideoSheetSettings("song-a", { quality: "discord", format: "av1" });
    assert.equal(loadVideoSheetSettings("song-a").quality, "discord");
    assert.equal(loadVideoSheetSettings("song-a").format, "av1");
    // Old stored records without format load as AV1; invalid quality falls back.
    store.set("autochart.videoExport.song-old", JSON.stringify({ quality: "high" }));
    assert.equal(loadVideoSheetSettings("song-old").quality, "high");
    assert.equal(loadVideoSheetSettings("song-old").format, "av1");
  } finally {
    delete globalThis.localStorage;
  }
}

// ---- layout: song info off grows the highways into the freed space ----
{
  assert.equal(videoHighwaysTop({ hasVocals: true, songInfo: true }), VIDEO_LAYOUT.highwaysTop);
  assert.equal(videoHighwaysTop({ hasVocals: false, songInfo: true }), VIDEO_LAYOUT.highwaysTop);
  assert.equal(videoHighwaysTop({ hasVocals: true, songInfo: false }), VIDEO_LAYOUT.vocalHeight);
  assert.equal(videoHighwaysTop({ hasVocals: false, songInfo: false }), 0);
  assert.ok(VIDEO_FRAME.height - videoHighwaysTop({ hasVocals: true, songInfo: false })
    > VIDEO_FRAME.height - videoHighwaysTop({ hasVocals: true, songInfo: true }), "highways grow taller without song info");
  assert.ok(VIDEO_FRAME.height - videoHighwaysTop({ hasVocals: false, songInfo: false })
    > VIDEO_FRAME.height - videoHighwaysTop({ hasVocals: true, songInfo: false }), "no vocals frees the vocals band too");
}

// ---- serialization round trip ----
{
  const tempoMapLike = {
    segments: [
      { tick: 0, time: 0, bpm: 120, secondsPerTick: 60 / (120 * 192) },
      { tick: 384, time: 1, bpm: 60, secondsPerTick: 60 / (60 * 192) },
    ],
    timeSignatures: [{ tick: 0, numerator: 4, denominator: 4 }],
    tickToSeconds: (tick) => (tick <= 384 ? tick / 384 : 1 + (tick - 384) / 192),
    secondsToTick: (seconds) => (seconds <= 1 ? seconds * 384 : 384 + (seconds - 1) * 192),
  };
  const track = {
    instrument: "guitar",
    song: { offset: 0, resolution: 192 },
    tempoMap: tempoMapLike,
    notes: [{ tick: 0, time: 0, endTime: 0.5, sustain: 192, frets: [1], open: false }],
    starPower: [{ tick: 0, length: 384, kind: 2 }],
    solos: [{ startTick: 0, endTick: 384 }],
    fills: [],
    rolls: [],
  };
  const serialized = serializeTrack(track);
  const clone = structuredClone(serialized);
  const revived = reviveTempoMap(clone.tempoMap);
  for (const tick of [0, 96, 192, 384, 768, 1536]) {
    assert.ok(Math.abs(revived.tickToSeconds(tick) - tempoMapLike.tickToSeconds(tick)) < 1e-9);
  }
  for (const seconds of [0, 0.25, 1, 1.5, 3]) {
    assert.ok(Math.abs(revived.secondsToTick(seconds) - tempoMapLike.secondsToTick(seconds)) < 1e-9);
  }
  const scene = serializeScene({
    chartOffset: 0.1,
    videoOffset: 0.2,
    range: { start: 10, end: 40 },
    songInfo: { show: true, title: "Song", artist: "Artist", waveform: [0.2, 0.8] },
    bgVideoOn: false,
    lanes: [{ key: "guitar:expert:1", id: "guitar", kind: "highway", track }],
  });
  assert.doesNotThrow(() => structuredClone(scene), "the scene is structured-clone safe (no functions)");
  const revivedScene = reviveScene(structuredClone(scene));
  assert.equal(revivedScene.range.end, 40);
  assert.equal(revivedScene.lanes[0].track.notes[0].frets[0], 1);
  assert.equal(typeof revivedScene.lanes[0].track.tempoMap.tickToSeconds, "function");
  assert.equal(revivedScene.songInfo.waveform.length, 2);
}

// ---- web capability probe (disabled, not hidden, options) ----
{
  const saved = globalThis.VideoEncoder;
  try {
    globalThis.VideoEncoder = {
      isConfigSupported: async (config) => ({ supported: !String(config.codec).startsWith("av01") }),
    };
    const plans = ["discord", "balanced", "high"].map((q) => qualityPlan(q, 175, { format: "av1" }));
    const support = await probeVideoEncoderSupport(plans);
    assert.equal(support.has("balanced:av1"), false, "a browser without AV1 WebCodecs reports AV1 unsupported");
    assert.equal(support.has("balanced:h264"), true);
    assert.equal(support.has("high:h264"), true);
    assert.equal(support.has("discord:h264"), true);
    globalThis.VideoEncoder = {
      isConfigSupported: async (config) => ({ supported: String(config.codec).startsWith("av01") }),
    };
    const av1Only = await probeVideoEncoderSupport(plans);
    assert.equal(av1Only.has("balanced:av1"), true);
    assert.equal(av1Only.has("balanced:h264"), false, "a browser without H.264 reports only AV1");
    delete globalThis.VideoEncoder;
    assert.equal((await probeVideoEncoderSupport(plans)).size, 0, "no VideoEncoder means no supported options");
  } finally {
    if (saved === undefined) delete globalThis.VideoEncoder;
    else globalThis.VideoEncoder = saved;
  }
}

// ---- clock override, fixed-size lane geometry and determinism knobs ----
{
  const canvas = { width: 0, height: 0 };
  let clock = 1000;
  const core = new HighwayCore(canvas, {
    now: () => clock,
    random: () => 0.25,
    fixedSize: { width: 1600, height: 900, dpr: 0.72 },
  });
  core.resize();
  assert.equal(canvas.width, 1152, "lane backing size follows dpr");
  assert.equal(canvas.height, 648);
  assert.equal(core.cssWidth, 1600);
  assert.equal(core.cssHeight, 900);
  assert.equal(core._dpr, 0.72);
  assert.equal(core.random(), 0.25);
  assert.equal(core.stemFading(), false);
  core.reduceMotion = false;
  core.setStemGraph({ frameSeconds: 0.05, nFrames: 4 }, 0, "ribbon", null);
  assert.equal(core.stemFading(), true, "a fresh stem fade uses the overridden clock");
  clock += 100000;
  assert.equal(core.stemFading(), false, "the clock override advances the stem fade");

  // The projection geometry is independent of output resolution: a 720p and a
  // 1440p lane draw the same board, just at different backing sizes.
  const small = new HighwayCore({ width: 0, height: 0 }, { fixedSize: { width: 533.33, height: 512, dpr: 0.8 } });
  small.resize();
  const large = new HighwayCore({ width: 0, height: 0 }, { fixedSize: { width: 533.33, height: 512, dpr: 1.6 } });
  large.resize();
  assert.equal(small.proj.width, large.proj.width);
  assert.equal(small.proj.halfWidthNear, large.proj.halfWidthNear);
  assert.equal(small.proj.strikeY, large.proj.strikeY);

  // A single highway's bigger caps widen the board without changing the lane height.
  const big = new HighwayCore({ width: 0, height: 0 }, { fixedSize: { width: 1600, height: 512, dpr: 1 }, maxAspect: 2, maxDesignWidth: 1100 });
  big.resize();
  const normal = new HighwayCore({ width: 0, height: 0 }, { fixedSize: { width: 1600, height: 512, dpr: 1 } });
  normal.resize();
  assert.ok(big.proj.halfWidthNear > normal.proj.halfWidthNear);
  assert.equal(big.proj.height, normal.proj.height);

  // Layout slots: three side-by-side, two centred, one full-width.
  assert.equal(highwaySlots(3).length, 3);
  assert.deepEqual(highwaySlots(1)[0], { x: (1600 - 1600 * 0.66) / 2, width: 1600 * 0.66 });
  assert.equal(createProjection(1600, 900).laneCount, 5);
}

// ---- parts of the final chart ----
{
  const track = { instrument: "guitar", song: { offset: 0.25, resolution: 192 }, tempoMap: { tickToSeconds: (t) => t / 384, timeSignatures: [] }, notes: [], starPower: [], solos: [] };
  const songParts = buildVideoSongParts(
    { finalSlotVersions: { expert: { id: "g1", track, meta: { leadInSilenceMs: 1500 } }, hard: null, medium: null, easy: null } },
    {
      drums: { slots: { expert: "d1", easy: "" }, takes: [{ id: "d1", track: { ...track, instrument: "drums" } }] },
      bass: { slots: {}, takes: [] },
      vocals: { slots: { expert: "v1", hard: "v1" }, takes: [{ id: "v1", track: { ...track, instrument: "vocals", vocals: {} } }] },
      lyricTrack: null,
    }
  );
  assert.deepEqual(songParts.map((part) => part.id), ["guitar", "drums", "vocals"]);
  assert.deepEqual(Object.keys(songParts[0].tracks), ["expert"]);
  assert.equal(songParts[0].takeIds.expert, "g1");
  assert.equal(songParts[0].leadIns.expert, 1.5, "the take's lead-in is read for the audio offset");
  assert.equal(songParts[1].leadIns.expert, 0);
  assert.deepEqual(Object.keys(songParts[2].tracks), ["hard", "expert"]);
  const defaults = defaultVideoPartChoices(songParts);
  assert.equal(defaults.guitar.difficulty, "expert");
  assert.equal(highestAvailableDifficulty({ hard: {}, medium: {} }), "hard");
  assert.equal(buildBeatTimes(track, 2).length >= 2, true);
  assert.equal(buildBarTimes(track, 4).length >= 2, true);
}

console.log("Video export engine checks passed (deterministic frame times, audio sync window, AV1 budget, redo, layout, waveform, scene, clock override).");
