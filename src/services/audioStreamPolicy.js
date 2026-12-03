// Streaming playback policy for long songs. Normal songs keep the exact
// WebAudio AudioBuffer (decodeAudioData) path; anything past these thresholds
// plays through a streaming <audio> element instead, so a 1-2 hour file opens
// in milliseconds with a few MB of RAM instead of GBs of decoded PCM.

// Longer than this (seconds) or bigger than STREAM_AUDIO_MAX_BYTES (encoded
// bytes on disk), the song streams from a URL rather than being decoded whole.
export const STREAM_AUDIO_MAX_SECONDS = 15 * 60;
export const STREAM_AUDIO_MAX_BYTES = 32 * 1024 * 1024;

export function shouldStreamAudio({ size = 0, durationSeconds = 0 } = {}) {
  const bytes = Number(size);
  const seconds = Number(durationSeconds);
  if (Number.isFinite(bytes) && bytes > STREAM_AUDIO_MAX_BYTES) return true;
  if (Number.isFinite(seconds) && seconds > STREAM_AUDIO_MAX_SECONDS) return true;
  return false;
}

// Reads just the metadata of a streamable audio URL (a range request on the
// first bytes), resolving to its duration in seconds or 0 when unknown.
export function probeAudioUrlDuration(url, timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (!url || typeof Audio === "undefined") return resolve(0);
    const audio = new Audio();
    const finish = (seconds) => {
      clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      try { audio.removeAttribute("src"); audio.load(); } catch { /* detached */ }
      resolve(Number.isFinite(seconds) && seconds > 0 ? seconds : 0);
    };
    const timer = setTimeout(() => finish(0), timeoutMs);
    audio.preload = "metadata";
    audio.onloadedmetadata = () => finish(Number(audio.duration));
    audio.onerror = () => finish(0);
    audio.src = url;
  });
}
