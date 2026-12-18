// Desktop bridge for video export: native save dialog, incremental temp writes
// of the encoded H.264 stream, the FFmpeg mux, cancel and Show in folder.
import { getAutochartBridge, isWebApp } from "./runtimeBridge.js";

function videoBridge() {
  return getAutochartBridge()?.video || null;
}

export function hasNativeVideoExport() {
  return !isWebApp() && Boolean(videoBridge());
}

export async function chooseVideoSavePath(defaultName) {
  const bridge = videoBridge();
  if (!bridge?.chooseSavePath) return { canceled: true };
  return bridge.chooseSavePath({ defaultName });
}

export async function beginVideoEncode(payload) {
  return videoBridge().beginEncode(payload);
}

export async function writeVideoChunk(jobId, data) {
  return videoBridge().writeVideoChunk({ jobId, data });
}

export async function getVideoProgress(jobId) {
  return videoBridge()?.getProgress?.({ jobId }) || null;
}

export async function finalizeVideoMux(payload) {
  return videoBridge().finalizeMux(payload);
}

export async function cancelVideoExport(jobId) {
  try {
    await videoBridge()?.cancelExport?.({ jobId });
  } catch {
    // best effort cleanup
  }
}

export async function showVideoInFolder(path) {
  return videoBridge()?.showInFolder?.({ path });
}
