// The Separation stage's stem graphs: each stem's stored mel table (see
// engine/lib/onnx/melTables.mjs) drawn as a colored spectrogram, plus the mix
// as the stems' summed power (stemTables.js). The images are drawn in the
// stem look worker (stemLook.js stemLookStack), so even a long song's tables
// never block or bloat this thread. Every separation keeps its tables, so the
// graphs show even after its stems were deleted.
import { decodeMelTables } from "../../../engine/lib/onnx/melTables.mjs";
import { readEngineCacheFile } from "../../services/generation.js";
import { stemPowers } from "../../../shared/stemTables.js";
import { stemLookStack } from "./stemLook.js";

// The tables' frame rate: hop 512 at 22,050 Hz.
export const MEL_FRAME_SECONDS = 512 / 22050;

// rows: the stem set's rows (stemSets.js); one set per tables file.
// Resolves to { seconds, channels, images: { [row id | "mix"]: url } }, drawn
// off this thread; a row the tables lack (an older separation) has no image.
export function loadStemMelGraphs(path, rows, mixColor) {
  return stemLookStack(path, rows, mixColor);
}

// The full-resolution powers on this thread, for live stem playback (which
// plays the song through the stem's mask). Only a caller with the song's
// decoded bytes should ask: a streaming (long) song has none, so its powers
// can never be used and are never loaded.
const powersCache = new Map(); // path -> Promise<powers>
export function loadStemPowers(path, rowIds) {
  if (!powersCache.has(path)) {
    const pending = readEngineCacheFile(path)
      .then((bytes) => decodeMelTables(new Uint8Array(bytes)))
      .then((tables) => stemPowers(tables, rowIds));
    pending.catch(() => powersCache.delete(path));
    powersCache.set(path, pending);
    while (powersCache.size > 2) powersCache.delete(powersCache.keys().next().value);
  }
  return powersCache.get(path);
}
