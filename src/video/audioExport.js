// Audio for the video sheet: decode the project's source audio once (for the
// preview transport, the waveform and the browser export), read asset bytes
// for cover/background, and create the preview playback context.
import { t } from "../i18n/index.js";

// Decodes the project's source audio (the same bytes the preview plays) to an
// AudioBuffer at the device's sample rate.
export async function decodeProjectAudio(project) {
  const Ctor = typeof AudioContext !== "undefined" ? AudioContext : (typeof window !== "undefined" ? window.AudioContext || window.webkitAudioContext : null);
  if (!Ctor) throw new Error(t("Audio decoding isn't available here."));
  let bytes = project?.audioBuffer || null;
  if (!bytes && project?.audioUrl) {
    const response = await fetch(project.audioUrl);
    if (!response.ok) throw new Error(t("The song audio couldn't be read."));
    bytes = await response.arrayBuffer();
  }
  if (!bytes) throw new Error(t("This song has no audio to play."));
  const ctx = new Ctor();
  try {
    const copy = bytes instanceof ArrayBuffer ? bytes.slice(0) : bytes;
    return await ctx.decodeAudioData(copy);
  } catch {
    throw new Error(t("The song audio couldn't be decoded."));
  } finally {
    try {
      ctx.close();
    } catch {
      // already closed
    }
  }
}

export async function fetchAssetBytes(url) {
  if (!url) return null;
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    return await response.arrayBuffer();
  } catch {
    return null;
  }
}

export async function fetchImageBytes(url) {
  return fetchAssetBytes(url);
}

export function createPlaybackContext() {
  const Ctor = typeof AudioContext !== "undefined" ? AudioContext : window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return null;
  return new Ctor();
}
