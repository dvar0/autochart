// Windowed song audio for streaming (long) songs on desktop: the main process
// decodes the few seconds around the playhead with the bundled FFmpeg
// (engine:decodeAudioWindow), so a live stem stream can read the song without
// decoding it whole. Not available in the browser (no FFmpeg there; long
// songs play from a blob: URL and only get the drawn graph).
import { electronEngine, hasElectronEngine } from "./runtimeBridge.js";

export function canDecodeAudioWindows() {
  return hasElectronEngine() && Boolean(electronEngine()?.decodeAudioWindow);
}

// source: { kind: "project-asset", projectId, fileName } or
// { kind: "engine-cache", path }. startSeconds/durationSeconds: the window.
// Resolves with an ArrayBuffer of interleaved stereo float32 at 44,100 Hz.
export async function decodeAudioWindow(source, startSeconds, durationSeconds) {
  if (!canDecodeAudioWindows()) throw new Error("Windowed audio needs the desktop app.");
  return electronEngine().decodeAudioWindow({
    source,
    startSeconds: Number(startSeconds),
    durationSeconds: Number(durationSeconds),
    requestId: crypto.randomUUID(),
  });
}

// keep: [[fromSeconds, toSeconds], ...] — windows outside these ranges are
// killed in the main process (a seek supersedes them).
export async function cancelAudioWindows(source, keep) {
  if (!canDecodeAudioWindows()) return;
  try {
    await electronEngine().cancelAudioWindows({ source, keep });
  } catch {
    // Cancelling is best-effort.
  }
}
