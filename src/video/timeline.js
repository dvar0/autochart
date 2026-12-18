// Deterministic timing helpers for video export. Frames are always sampled
// at start + i / fps (never from a wall clock), so the same range and preset
// produce the same timeline on every run.

export const VIDEO_FPS = 60;

export function frameCountForDuration(durationSec, fps = VIDEO_FPS) {
  const duration = Number(durationSec);
  if (!Number.isFinite(duration) || duration <= 0) return 1;
  return Math.max(1, Math.round(duration * fps));
}

export function outputDurationFor(durationSec, fps = VIDEO_FPS) {
  return frameCountForDuration(durationSec, fps) / fps;
}

// The song time of each frame: t_i = start + i / fps, for i = 0 .. n-1.
export function frameTimes(start, end, fps = VIDEO_FPS) {
  const from = Number(start) || 0;
  const duration = (Number(end) || 0) - from;
  const count = frameCountForDuration(duration, fps);
  const times = new Array(count);
  for (let i = 0; i < count; i += 1) times[i] = from + i / fps;
  return times;
}

// The source audio window for a chart-timeline clip [start, end].
//
// Chart time t is source audio time t + chartOffset - leadIn:
// - chartOffset is the chart's Offset (the chart's zero sits that far into the
//   audio, the same offset the player applies);
// - leadIn is the take's lead-in silence (the chart was made against
//   silence + source, so its zero is leadIn seconds before the source starts).
//
// `duration` is the video's exact length (a whole number of frames). A range
// that starts before the source audio (positive lead-in or negative offset)
// gets `silence` seconds of leading silence.
export function clipAudioWindow({ start = 0, end = 0, chartOffset = 0, leadIn = 0, fps = VIDEO_FPS } = {}) {
  const from = Number(start) || 0;
  const to = Number(end) || 0;
  const duration = frameCountForDuration(to - from, fps) / fps;
  const offset = (Number(chartOffset) || 0) - (Number(leadIn) || 0);
  const rawStart = from + offset;
  const sourceStart = Math.max(0, rawStart);
  const silence = Math.max(0, -rawStart);
  return { offset, rawStart, sourceStart, silence, duration, fps };
}

// "0:57.0", "1:24.4": minutes:seconds.d for the range boxes.
export function formatPreciseTime(seconds) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const tenths = Math.round(safe * 10 + 1e-6);
  const m = Math.floor(tenths / 600);
  const rem = tenths - m * 600;
  const s = Math.floor(rem / 10);
  const d = rem % 10;
  return `${m}:${String(s).padStart(2, "0")}.${d}`;
}

// Typed times: "1:24.4", "1:24", "84.4", "84". Null for anything else.
export function parseTimeInput(text, duration = Infinity) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const match = raw.match(/^(?:(\d+):)?(\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const minutes = match[1] ? Number(match[1]) : 0;
  const seconds = Number(match[2]);
  if (!Number.isFinite(minutes) || !Number.isFinite(seconds) || (match[1] && seconds >= 60)) return null;
  const total = minutes * 60 + seconds;
  if (!Number.isFinite(total) || total < 0) return null;
  const max = Number.isFinite(duration) && duration > 0 ? duration : total;
  return Math.max(0, Math.min(max, total));
}

// "0m57-1m24": the range part of the default file name.
export function formatClipRange(start, end) {
  const part = (value) => {
    const safe = Number.isFinite(value) && value > 0 ? Math.floor(value + 1e-6) : 0;
    return `${Math.floor(safe / 60)}m${String(safe % 60).padStart(2, "0")}`;
  };
  return `${part(start)}-${part(end)}`;
}

export function sanitizeFileName(name, fallback = "Video") {
  const clean = String(name || "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s-]+|[.\s-]+$/g, "");
  const limited = clean.slice(0, 140).trim();
  return limited || fallback;
}

// The quality's name in the default file name, so exports of the same range
// never overwrite each other. H.264 gets a suffix too, so both formats of the
// same quality can sit side by side; AV1 keeps the plain quality name.
const PRESET_FILE_NAMES = Object.freeze({ high: "High quality", balanced: "Balanced", discord: "Discord" });

export function defaultExportFileName({ artist = "", title = "", start = 0, end = 0, preset = "", format = "av1" } = {}) {
  const a = sanitizeFileName(artist, "");
  const t = sanitizeFileName(title, "");
  const named = [a, t].filter(Boolean).join(" - ");
  const range = formatClipRange(start, end);
  const presetName = PRESET_FILE_NAMES[preset] || sanitizeFileName(preset, "");
  const formatName = format === "h264" ? "H.264" : "";
  const tail = [presetName, formatName].filter(Boolean).join(" ");
  const suffix = tail ? ` ${tail}` : "";
  return sanitizeFileName(`${named || "Video"} ${range}${suffix}.mp4`, "Video.mp4");
}

// "27.4 s" under the transport.
export function formatClipLength(durationSec) {
  const safe = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  return `${safe.toFixed(1)} s`;
}

// Evenly spaced time labels under the song map, ending on the song's end.
export function chooseTimeTicks(durationSec, maxTicks = 8) {
  const duration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  if (!duration) return [0];
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 180, 300, 600, 900, 1800, 3600];
  let step = steps[steps.length - 1];
  for (const candidate of steps) {
    if (duration / candidate <= Math.max(1, maxTicks)) {
      step = candidate;
      break;
    }
  }
  const ticks = [];
  for (let at = 0; at < duration - 1e-3; at += step) {
    if (at > 0 && duration - at < step * 0.65) break;
    ticks.push(at);
  }
  ticks.push(duration);
  return ticks;
}

export function formatTickLabel(seconds) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const whole = Math.round(safe);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

// Nearest beat time (or the current time with Alt held).
export function snapToNearest(sortedTimes, time, altKey = false) {
  if (altKey || !sortedTimes?.length) return Math.max(0, time);
  let lo = 0;
  let hi = sortedTimes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedTimes[mid] < time) lo = mid + 1;
    else hi = mid;
  }
  let best = sortedTimes[lo];
  if (lo > 0 && Math.abs(sortedTimes[lo - 1] - time) <= Math.abs(best - time)) best = sortedTimes[lo - 1];
  return best;
}

// Waveform bars for the song-info credit: `buckets` peak magnitudes of the
// clip range, normalised to 0..1, read from the decoded AudioBuffer.
export function computeWaveformPeaks(audioBuffer, startSec, endSec, buckets = 40) {
  const count = Math.max(1, Math.floor(buckets));
  const peaks = new Array(count).fill(0);
  if (!audioBuffer?.numberOfChannels || !audioBuffer.length) return peaks;
  const rate = audioBuffer.sampleRate;
  const data = audioBuffer.getChannelData(0);
  const total = audioBuffer.length;
  // The window is on the source timeline and may start before the source
  // (lead-in silence): buckets outside the buffer stay silent.
  const from = (Number(startSec) || 0) * rate;
  const to = (Number(endSec) || 0) * rate;
  const span = to - from;
  if (!(span > 0)) return peaks;
  const per = span / count;
  for (let b = 0; b < count; b += 1) {
    const a = Math.max(0, Math.floor(from + b * per));
    const z = Math.min(total, Math.ceil(from + (b + 1) * per));
    if (z <= a) continue;
    let peak = 0;
    // Sampling a stride per bucket is plenty for a small waveform and keeps
    // scrubbing the range cheap even on long songs.
    const step = Math.max(1, Math.floor((z - a) / 64));
    for (let i = a; i < z; i += step) {
      const v = Math.abs(data[i] || 0);
      if (v > peak) peak = v;
    }
    peaks[b] = peak;
  }
  const max = Math.max(0.0001, ...peaks);
  return peaks.map((value) => value / max);
}

// Copies a clip out of a decoded AudioBuffer as float channels (up to stereo),
// using the source window from `clipAudioWindow`: leading silence when the
// clip starts before the source, silence past its end, exact frame length.
export function trimChartAudio(audioBuffer, clip, maxChannels = 2) {
  const rate = audioBuffer.sampleRate;
  const frames = Math.max(1, Math.round(clip.duration * rate));
  const silenceFrames = Math.min(frames, Math.max(0, Math.round(clip.silence * rate)));
  const sourceStart = Math.max(0, Math.round(clip.sourceStart * rate));
  const sourceLength = audioBuffer.length || 0;
  const channels = Math.max(1, Math.min(maxChannels || 2, audioBuffer.numberOfChannels || 1));
  const count = Math.max(0, Math.min(frames - silenceFrames, sourceLength - sourceStart));
  const out = [];
  for (let c = 0; c < channels; c += 1) {
    const source = audioBuffer.getChannelData(Math.min(c, audioBuffer.numberOfChannels - 1));
    const target = new Float32Array(frames);
    if (count > 0) target.set(source.subarray(sourceStart, sourceStart + count), silenceFrames);
    out.push(target);
  }
  if (audioBuffer.numberOfChannels === 1 && channels === 2) {
    out[1].set(out[0]);
  }
  return out;
}
