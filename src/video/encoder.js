// WebCodecs video encoder shared by the export worker's desktop (H.264 High
// Annex B stream muxed by FFmpeg) and browser (AV1 or H.264/AVC muxed in JS)
// paths.

export const KEYFRAME_SECONDS = 2;

// High profile with the lowest level that fits the output size (avc1.640028
// for 720p/540p, 64002a for 1080p60, 640032 for 1440p60).
export function avcCodecString(width, height) {
  if (width > 1920 || height > 1080) return "avc1.640032";
  if (width > 1280 || height > 720) return "avc1.64002a";
  return "avc1.640028";
}

// AV1 Main profile, 8-bit (av01...), a level that covers the export sizes.
export function av1CodecStrings(width, height) {
  if (width > 1920 || height > 1080) return ["av01.0.12M.08", "av01.0.09M.08"];
  if (width > 1280 || height > 720) return ["av01.0.09M.08", "av01.0.08M.08"];
  return ["av01.0.08M.08", "av01.0.04M.08"];
}

function cloneDescription(description) {
  if (!description) return null;
  if (description instanceof ArrayBuffer) return description.slice(0);
  if (ArrayBuffer.isView(description)) {
    const copy = new Uint8Array(description.byteLength);
    copy.set(new Uint8Array(description.buffer, description.byteOffset, description.byteLength));
    return copy.buffer;
  }
  return description;
}

// Every supported configuration in order of preference: hardware first
// (prefer-hardware), then the browser's default choice, then software. Within
// one acceleration mode the requested bitrate mode is tried before the
// encoder's default, since not every encoder accepts a fixed bitrate mode.
export async function videoEncoderCandidates({ width, height, fps, bitrate, bitrateMode = null, annexb = true, codec = "avc" }) {
  if (typeof VideoEncoder === "undefined") return [];
  const hardwareOptions = ["prefer-hardware", "no-preference", "prefer-software"];
  const modes = bitrateMode ? [bitrateMode, null] : [null];
  const out = [];
  if (codec === "av1") {
    for (const hardwareAcceleration of hardwareOptions) {
      let found = false;
      for (const codecString of av1CodecStrings(width, height)) {
        for (const mode of modes) {
          const config = {
            codec: codecString,
            width,
            height,
            bitrate: Math.max(100_000, Math.round(bitrate)),
            framerate: fps,
            latencyMode: "quality",
            hardwareAcceleration,
          };
          if (mode) config.bitrateMode = mode;
          try {
            const support = await VideoEncoder.isConfigSupported(config);
            if (support?.supported) {
              out.push({ config: support.config || config, hardwareAcceleration, bitrateMode: mode || null, codec: "av1" });
              found = true;
              break;
            }
          } catch {
            // Try the next candidate.
          }
        }
        if (found) break;
      }
    }
    return out;
  }
  const codecString = avcCodecString(width, height);
  const avcFormat = annexb ? "annexb" : "avc";
  for (const hardwareAcceleration of hardwareOptions) {
    for (const mode of modes) {
      const config = {
        codec: codecString,
        width,
        height,
        bitrate: Math.max(100_000, Math.round(bitrate)),
        framerate: fps,
        latencyMode: "quality",
        hardwareAcceleration,
        avc: { format: avcFormat },
      };
      if (mode) config.bitrateMode = mode;
      try {
        const support = await VideoEncoder.isConfigSupported(config);
        if (support?.supported) {
          out.push({ config: support.config || config, hardwareAcceleration, bitrateMode: mode || null });
          break;
        }
      } catch {
        // Try the next candidate.
      }
    }
  }
  return out;
}

export class VideoEncoderSession {
  constructor({ width, height, fps, bitrate, bitrateMode = null, annexb = true, codec = "avc", fallbackCodec = null, onChunk }) {
    this.width = width;
    this.height = height;
    this.fps = fps;
    this.bitrate = bitrate;
    this.bitrateMode = bitrateMode;
    this.annexb = annexb;
    this.codec = codec;
    this.fallbackCodec = fallbackCodec;
    this.onChunk = onChunk;
    this.encoder = null;
    this.config = null;
    this.info = null;
    this.error = null;
    this.keyEvery = Math.max(1, Math.round(fps * KEYFRAME_SECONDS));
  }

  _startWith(candidate, codec = this.codec) {
    let rejectError = null;
    this.error = null;
    const errorPromise = new Promise((_, reject) => {
      rejectError = reject;
    });
    this._errorPromise = errorPromise.catch(() => {});
    const encoder = new VideoEncoder({
      output: (chunk, metadata) => {
        if (this.error) return;
        try {
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          const decoderConfig = metadata?.decoderConfig;
          this.onChunk?.({
            data,
            type: chunk.type,
            timestamp: chunk.timestamp,
            duration: chunk.duration,
            decoderConfig: decoderConfig
              ? {
                  codec: decoderConfig.codec,
                  codedWidth: decoderConfig.codedWidth,
                  codedHeight: decoderConfig.codedHeight,
                  description: cloneDescription(decoderConfig.description),
                }
              : null,
          });
        } catch (error) {
          rejectError(error);
        }
      },
      error: (error) => {
        this.error = error;
        rejectError(error);
      },
    });
    encoder.configure(candidate.config);
    this.encoder = encoder;
    this.config = candidate.config;
    this.codec = codec;
    this.info = {
      codec: candidate.config.codec,
      codecFamily: codec,
      width: this.width,
      height: this.height,
      fps: this.fps,
      bitrate: candidate.config.bitrate || this.bitrate,
      bitrateMode: candidate.bitrateMode || candidate.config.bitrateMode || null,
      hardwareAcceleration: candidate.hardwareAcceleration,
      hardware: candidate.hardwareAcceleration === "prefer-hardware",
      fallback: candidate.hardwareAcceleration !== "prefer-hardware",
    };
  }

  async start() {
    const codecs = [this.codec];
    if (this.fallbackCodec && this.fallbackCodec !== this.codec) codecs.push(this.fallbackCodec);
    let lastError = null;
    for (const codec of codecs) {
      const candidates = await videoEncoderCandidates({
        codec,
        width: this.width,
        height: this.height,
        fps: this.fps,
        bitrate: this.bitrate,
        bitrateMode: this.bitrateMode,
        annexb: this.annexb,
      });
      for (const candidate of candidates) {
        try {
          this._startWith(candidate, codec);
          return this.info;
        } catch (error) {
          lastError = error;
          if (this.encoder) {
            try {
              this.encoder.close();
            } catch {
              // already closed
            }
          }
          this.encoder = null;
        }
      }
    }
    throw lastError || new Error(codecs[0] === "avc"
      ? "H.264 video encoding isn't available on this device."
      : "Video encoding isn't available on this device.");
  }

  get queueSize() {
    return this.encoder?.encodeQueueSize || 0;
  }

  encodeFrame(canvas, index) {
    if (this.error) throw this.error;
    const timestamp = Math.round((index * 1_000_000) / this.fps);
    const duration = Math.round(1_000_000 / this.fps);
    const frame = new VideoFrame(canvas, { timestamp, duration });
    try {
      this.encoder.encode(frame, { keyFrame: index % this.keyEvery === 0 });
    } finally {
      frame.close();
    }
  }

  // Wait until the encoder's queue drains to `limit`, so frames never pile up
  // in the encoder. Uses the encoder's dequeue event when present.
  async waitForQueue(limit = 4) {
    const encoder = this.encoder;
    if (!encoder) return;
    while (!this.error && encoder.encodeQueueSize > limit) {
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          try {
            encoder.removeEventListener?.("dequeue", finish);
          } catch {
            // ignore
          }
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 25);
        try {
          encoder.addEventListener?.("dequeue", finish);
        } catch {
          // The timer covers it.
        }
      });
    }
    if (this.error) throw this.error;
  }

  async flush() {
    if (!this.encoder) return;
    await this.encoder.flush();
    try {
      this.encoder.close();
    } catch {
      // already closed
    }
    if (this.error) throw this.error;
  }

  close() {
    try {
      this.encoder?.close?.();
    } catch {
      // already closed
    }
    this.encoder = null;
  }
}

// Which video codecs this browser's WebCodecs can encode for the given plans.
// Returns a set of "<quality>:<format>" keys; used to disable (not hide)
// options the browser can't do on the web version.
export async function probeVideoEncoderSupport(plans) {
  const supported = new Set();
  if (typeof VideoEncoder === "undefined") return supported;
  for (const plan of plans || []) {
    for (const format of ["av1", "h264"]) {
      const codec = format === "av1" ? "av1" : "avc";
      try {
        const candidates = await videoEncoderCandidates({
          codec,
          width: plan.width,
          height: plan.height,
          fps: plan.fps,
          bitrate: plan.webVideoBitrate ?? plan.videoBitrate,
          bitrateMode: plan.bitrateMode || "variable",
          annexb: false,
        });
        if (candidates.length) supported.add(`${plan.quality || plan.preset}:${format}`);
      } catch {
        // Not supported.
      }
    }
  }
  return supported;
}

// Concatenates byte chunks into a single Uint8Array.
export function joinChunks(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
