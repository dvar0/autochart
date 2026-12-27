// A reopened export made with part stems ("Mute a part on a miss") holds its
// song audio as the song minus the charted parts, with each part in its own
// file. Summed, they are the song again (shared/stemSplit.js splits it
// linearly), so the reopened project gets the whole song back. Every file
// starts at the same point: the export's lead-in is in all of them.

import { decodeAudioFile, stereoAt } from "../../engine/web/audio.mjs";
import { electronFiles, electronLibrary, hasElectronLibrary } from "./runtimeBridge.js";
import { packedFileCapability } from "./packedFiles.js";

// The files summed into one, sample by sample, at the first one's rate.
export function sumStereo(decoded) {
  const rate = decoded[0].sampleRate;
  const parts = decoded.map((item) => (item.sampleRate === rate ? item : { ...stereoAt(item, rate), sampleRate: rate }));
  const frames = Math.max(...parts.map((item) => item.left.length));
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (const item of parts) {
    for (let i = 0; i < item.left.length; i += 1) {
      left[i] += item.left[i];
      right[i] += item.right[i];
    }
  }
  return { left, right, sampleRate: rate };
}

// 16-bit WAV, as the browser export writes its audio.
export function wavBlob({ left, right, sampleRate }) {
  const frames = left.length;
  const buffer = new ArrayBuffer(44 + frames * 4);
  const view = new DataView(buffer);
  const text = (at, value) => { for (let i = 0; i < value.length; i += 1) view.setUint8(at + i, value.charCodeAt(i)); };
  text(0, "RIFF"); view.setUint32(4, 36 + frames * 4, true); text(8, "WAVE");
  text(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 2, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 4, true); view.setUint16(32, 4, true); view.setUint16(34, 16, true);
  text(36, "data"); view.setUint32(40, frames * 4, true);
  const pcm = new Int16Array(buffer, 44, frames * 2);
  for (let i = 0; i < frames; i += 1) {
    pcm[2 * i] = Math.max(-1, Math.min(1, left[i])) * 0x7fff;
    pcm[2 * i + 1] = Math.max(-1, Math.min(1, right[i])) * 0x7fff;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

// Bounded source list shared with the desktop mixer (electron/main.cjs): a
// backing track, band stems and split drums/vocals can add up past the old
// song-plus-four-stems limit.
export const MAX_MIX_SOURCES = 16;

// The song audio and its part stems as one file for the project: on the
// desktop a FLAC the main process makes (handed back as a file capability the
// save takes), in the browser a WAV. Files picked from a .zip or another
// in-memory source have no disk path the main process can register, so they
// use the browser decoder (OfflineAudioContext) in Electron too.
export async function mixSongStems(songFile, stemFiles) {
  const files = [songFile, ...stemFiles];
  if (files.length > MAX_MIX_SOURCES) throw new Error(`A song mix can hold at most ${MAX_MIX_SOURCES} files.`);
  if (hasElectronLibrary() && electronLibrary().mixSongStems) {
    const tokens = [];
    let onDisk = true;
    for (const file of files) {
      let capability = null;
      try {
        capability = await electronFiles()?.registerLibraryAsset?.(file, "audio")
          || await packedFileCapability(file, "audio");
      } catch {
        capability = null;
      }
      if (!capability?.token) {
        onDisk = false;
        break;
      }
      tokens.push(capability.token);
    }
    if (onDisk) {
      const mixed = await electronLibrary().mixSongStems({ tokens });
      return { selectedFileToken: mixed.token, name: mixed.name, type: mixed.mime, size: mixed.size };
    }
  }
  const decoded = [];
  for (const file of files) {
    let bytes;
    try {
      bytes = await file.arrayBuffer();
    } catch (error) {
      const wrapped = new Error(`Could not read audio file "${file?.name || "audio"}".`);
      wrapped.cause = error;
      throw wrapped;
    }
    try {
      decoded.push(await decodeAudioFile(bytes));
    } catch (error) {
      const wrapped = new Error(`Could not decode audio file "${file?.name || "audio"}".`);
      wrapped.cause = error;
      throw wrapped;
    }
  }
  return new File([wavBlob(sumStereo(decoded))], "song.wav", { type: "audio/wav" });
}
