// Offline video export worker: renders the compositor frame by frame at
// t = start + i / fps, encodes H.264 High with WebCodecs, and either streams
// an Annex B stream back for the desktop FFmpeg mux or muxes an MP4 in JS
// (browser build) with mediabunny. All rendering and encoding stays off the
// page's UI thread.
import {
  AudioSample,
  AudioSampleSource,
  BufferTarget,
  EncodedPacket,
  EncodedVideoPacketSource,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
} from "mediabunny";
import { VideoCompositor } from "./compositor.js";
import { registerWorkerFonts } from "./fontsWorker.js";
import { VideoEncoderSession, joinChunks } from "./encoder.js";
import { VIDEO_FPS, frameCountForDuration } from "./timeline.js";

const BATCH_BYTES = 1_500_000;
const ENCODER_QUEUE_LIMIT = 4;
const STREAM_CHUNK_BYTES = 4 * 1024 * 1024;

function post(message, transfer = []) {
  self.postMessage(message, transfer);
}

let pendingAcks = new Map();
let nextAckId = 1;

self.onmessage = (event) => {
  const data = event.data || {};
  if (data.type === "start") {
    runExport(data).catch((error) => {
      post({ type: "error", message: error?.message || String(error) });
    });
  } else if (data.type === "ack") {
    const waiter = pendingAcks.get(data.id);
    if (!waiter) return;
    pendingAcks.delete(data.id);
    if (data.error) waiter.reject(new Error(data.error));
    else waiter.resolve();
  }
};

function sendBatch(bytes) {
  if (!bytes.length) return Promise.resolve();
  const id = nextAckId++;
  return new Promise((resolve, reject) => {
    pendingAcks.set(id, { resolve, reject });
    const copy = bytes.slice();
    post({ type: "batch", id, data: copy.buffer }, [copy.buffer]);
  });
}

async function pickAudioCodec({ sampleRate, numberOfChannels, bitrate }) {
  if (typeof AudioEncoder === "undefined") throw new Error("Audio encoding isn't available here.");
  const candidates = [
    { codec: "aac", webCodec: "mp4a.40.2" },
    { codec: "opus", webCodec: "opus" },
  ];
  for (const candidate of candidates) {
    try {
      const config = {
        codec: candidate.webCodec,
        sampleRate: candidate.codec === "opus" ? Math.min(48000, sampleRate) : sampleRate,
        numberOfChannels,
        bitrate: Math.max(32_000, Math.round(bitrate)),
      };
      const support = await AudioEncoder.isConfigSupported(config);
      if (support?.supported) return candidate.codec;
    } catch {
      // try the next codec
    }
  }
  throw new Error("No audio encoder is available in this browser.");
}

// Set up the browser MP4 output before encoding starts, so encoded packets
// can stream straight into it: a file the user picked (StreamTarget over the
// file handle's writable) or the in-memory fallback.
async function openWebOutput(payload, videoCodec = "avc") {
  const plan = payload.plan;
  const audio = payload.audio || { channels: [], sampleRate: 48000 };
  const channels = audio.channels || [];
  const sampleRate = audio.sampleRate || 48000;
  const numberOfChannels = Math.max(1, channels.length || 1);
  const audioCodec = await pickAudioCodec({ sampleRate, numberOfChannels, bitrate: plan.audioBitrate });
  const fileHandle = payload.fileHandle || null;
  let target;
  let format;
  let writable = null;
  let streamedSize = 0;
  try {
    if (fileHandle) {
      writable = await fileHandle.createWritable();
      target = new StreamTarget(writable, { chunked: true, chunkSize: STREAM_CHUNK_BYTES });
      target.on("write", ({ end }) => {
        if (end > streamedSize) streamedSize = end;
      });
      format = new Mp4OutputFormat({ fastStart: false });
    } else {
      target = new BufferTarget();
      format = new Mp4OutputFormat({ fastStart: "in-memory" });
    }
    const output = new Output({ format, target });
    const videoSource = new EncodedVideoPacketSource(videoCodec === "av1" ? "av1" : "avc");
    output.addVideoTrack(videoSource, { frameRate: plan.fps });
    const audioSource = new AudioSampleSource({
      codec: audioCodec,
      quality: new Quality({ bitrate: plan.audioBitrate }),
    });
    output.addAudioTrack(audioSource, { sampleRate, numberOfChannels });
    await output.start();
    return {
      output,
      videoSource,
      audioSource,
      audioCodec,
      channels,
      sampleRate,
      numberOfChannels,
      streamed: Boolean(fileHandle),
      writable,
      size: () => streamedSize || target.buffer?.byteLength || 0,
      buffer: () => target.buffer,
      abort: async () => {
        try {
          await output.cancel();
        } catch {
          // already failed or finalized
        }
        if (writable) {
          try {
            await writable.abort();
          } catch {
            // already closed or aborted
          }
        }
      },
    };
  } catch (error) {
    if (writable) {
      try {
        await writable.abort();
      } catch {
        // already closed or aborted
      }
    }
    throw error;
  }
}

// Audio samples in one-second slices, packed f32-planar.
async function feedWebAudio(webOutput, plan) {
  const { audioSource, channels, sampleRate, numberOfChannels } = webOutput;
  const framesPerSlice = Math.round(sampleRate);
  const totalFrames = channels[0]?.length || 0;
  for (let offset = 0; offset < totalFrames; offset += framesPerSlice) {
    const count = Math.min(framesPerSlice, totalFrames - offset);
    const packed = new Float32Array(count * numberOfChannels);
    for (let c = 0; c < numberOfChannels; c += 1) {
      const source = channels[c];
      if (source) packed.set(source.subarray(offset, offset + count), c * count);
    }
    const sample = new AudioSample({
      data: packed,
      format: "f32-planar",
      numberOfChannels,
      sampleRate,
      timestamp: offset / sampleRate,
    });
    try {
      await audioSource.add(sample);
    } finally {
      sample.close();
    }
  }
}

async function runExport(payload) {
  const plan = payload.plan;
  const fps = plan.fps || VIDEO_FPS;
  const range = payload.scene.range;
  const frameCount = payload.frameCount || frameCountForDuration(range.end - range.start, fps);
  const desktop = payload.mode === "desktop";
  // Every quality renders at 2560x1440: desktop encodes that as its H.264
  // intermediate and lets FFmpeg scale to the output size with Lanczos; the
  // browser draws it onto the output-size canvas with high-quality smoothing
  // and encodes that. High quality is already 1440p and skips the scale.
  const intermediateWidth = Math.max(2, Math.round(Number(plan.intermediateWidth) || plan.width));
  const intermediateHeight = Math.max(2, Math.round(Number(plan.intermediateHeight) || plan.height));
  const renderAtIntermediate = desktop || intermediateWidth > plan.width || intermediateHeight > plan.height;
  const renderWidth = renderAtIntermediate ? intermediateWidth : plan.width;
  const renderHeight = renderAtIntermediate ? intermediateHeight : plan.height;
  const encodeWidth = desktop ? renderWidth : plan.width;
  const encodeHeight = desktop ? renderHeight : plan.height;
  const webScaled = !desktop && (encodeWidth !== renderWidth || encodeHeight !== renderHeight);
  await registerWorkerFonts(payload.fonts || []);
  const compositor = new VideoCompositor({
    width: renderWidth,
    height: renderHeight,
    scene: payload.scene,
    assets: {
      cover: payload.assets?.cover || null,
      backgroundVideo: payload.assets?.backgroundVideo || null,
    },
  });
  await compositor.prepare();
  const startedAt = Date.now();

  // Background video frames for the exact export times: one optimized pass
  // that decodes each source frame once.
  let backgroundFrames = null;
  if (compositor.backgroundActive && compositor.backgroundVideo?.canvasesAt) {
    const times = [];
    const duration = Number(compositor.backgroundVideo.duration) || 0;
    for (let i = 0; i < frameCount; i += 1) {
      const mediaTime = compositor.backgroundMediaTime(range.start + i / fps);
      let time = Math.max(0, mediaTime);
      if (duration > 0.01) time = ((time % duration) + duration) % duration;
      times.push(time);
    }
    backgroundFrames = compositor.backgroundVideo.canvasesAt(times);
  }

  let webOutput = null;
  let batchParts = [];
  let batchBytes = 0;
  let lastProgress = 0;
  let sequence = 0;
  let packetChain = Promise.resolve();
  let packetError = null;
  const tryWebAv1 = !desktop && (plan.format || plan.codec) === "av1" && plan.webCodec !== "avc";
  const encoderBitrate = Number(payload.encoderBitrate) > 0
    ? Number(payload.encoderBitrate)
    : (desktop ? plan.videoBitrate : (plan.webVideoBitrate ?? plan.videoBitrate));
  const encoderBitrateMode = payload.encoderBitrateMode !== undefined
    ? payload.encoderBitrateMode
    : (plan.bitrateMode || null);
  let scaledCanvas = null;
  let scaledContext = null;
  if (webScaled) {
    scaledCanvas = new OffscreenCanvas(encodeWidth, encodeHeight);
    scaledContext = scaledCanvas.getContext("2d");
    scaledContext.imageSmoothingEnabled = true;
    scaledContext.imageSmoothingQuality = "high";
  }
  const encoder = new VideoEncoderSession({
    width: encodeWidth,
    height: encodeHeight,
    fps,
    bitrate: encoderBitrate,
    bitrateMode: encoderBitrateMode,
    annexb: desktop,
    codec: tryWebAv1 ? "av1" : "avc",
    fallbackCodec: tryWebAv1 ? "avc" : null,
    onChunk: (chunk) => {
      if (desktop) {
        batchParts.push(chunk.data);
        batchBytes += chunk.data.length;
        return;
      }
      const timestamp = chunk.timestamp / 1_000_000;
      const duration = (chunk.duration || Math.round(1_000_000 / fps)) / 1_000_000;
      const packet = new EncodedPacket(
        chunk.data,
        chunk.type === "key" ? "key" : "delta",
        timestamp,
        duration,
        sequence++
      );
      const config = chunk.decoderConfig;
      const meta = config?.codec
        ? {
            decoderConfig: {
              codec: config.codec,
              codedWidth: config.codedWidth,
              codedHeight: config.codedHeight,
              ...(config.description ? { description: config.description } : {}),
            },
          }
        : undefined;
      packetChain = packetChain.then(() => webOutput?.videoSource.add(packet, meta)).catch((error) => {
        packetError = packetError || error;
      });
    },
  });

  const flushBatch = async () => {
    if (!batchParts.length) return;
    const joined = joinChunks(batchParts);
    batchParts = [];
    batchBytes = 0;
    await sendBatch(joined);
  };

  let succeeded = false;
  try {
    const encoderInfo = await encoder.start();
    if (!desktop) webOutput = await openWebOutput(payload, encoderInfo.codecFamily === "av1" ? "av1" : "avc");
    post({
      type: "ready",
      frameCount,
      startedAt,
      encoder: encoderInfo,
      ...(webOutput ? { audioCodec: webOutput.audioCodec } : {}),
    });
    if (webOutput) await feedWebAudio(webOutput, plan);
    for (let i = 0; i < frameCount; i += 1) {
      const t = range.start + i / fps;
      let backgroundFrame;
      if (backgroundFrames) {
        const next = await backgroundFrames.next();
        backgroundFrame = (!next.done && next.value?.canvas) || null;
      }
      await compositor.draw(t, { reset: i === 0, backgroundFrame });
      if (scaledCanvas) {
        scaledContext.drawImage(compositor.canvas, 0, 0, encodeWidth, encodeHeight);
        encoder.encodeFrame(scaledCanvas, i);
      } else {
        encoder.encodeFrame(compositor.canvas, i);
      }
      await encoder.waitForQueue(ENCODER_QUEUE_LIMIT);
      if (desktop && batchBytes >= BATCH_BYTES) {
        await flushBatch();
      }
      if (!desktop && i % 12 === 0) {
        await packetChain;
        if (packetError) throw packetError;
      }
      if (i === 0 || i === frameCount - 1 || Date.now() - lastProgress >= 180) {
        lastProgress = Date.now();
        post({ type: "progress", frame: i + 1, total: frameCount });
      }
    }
    await encoder.flush();
    if (desktop) {
      await flushBatch();
      post({ type: "encoded", frameCount, elapsedMs: Date.now() - startedAt });
    } else {
      await packetChain;
      if (packetError) throw packetError;
      post({ type: "progress", frame: frameCount, total: frameCount });
      await webOutput.output.finalize();
      succeeded = true;
      const elapsedMs = Date.now() - startedAt;
      if (webOutput.streamed) {
        post({
          type: "mp4streamed",
          sizeBytes: webOutput.size(),
          audioCodec: webOutput.audioCodec,
          elapsedMs,
        });
      } else {
        const buffer = webOutput.buffer();
        post({ type: "mp4", data: buffer, audioCodec: webOutput.audioCodec, elapsedMs }, [buffer]);
      }
    }
  } catch (error) {
    if (webOutput && !succeeded) await webOutput.abort();
    throw error;
  } finally {
    try {
      await backgroundFrames?.return?.();
    } catch {
      // background decode already finished
    }
    encoder.close();
    compositor.dispose();
  }
}
