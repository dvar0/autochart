// Main-thread side of an export attempt: starts the compositor/encoder worker,
// forwards its H.264 stream to the desktop main process (or receives the
// browser MP4 bytes / streams them to a picked file), tracks progress and
// supports cancel.
import VideoExportWorker from "./exportWorker.js?worker&inline";
import {
  beginVideoEncode,
  cancelVideoExport,
  finalizeVideoMux,
  getVideoProgress,
  writeVideoChunk,
} from "../services/videoExport.js";
import {
  clipAudioWindow,
  frameCountForDuration,
  trimChartAudio,
} from "./timeline.js";

function cancelError() {
  const error = new Error("Video export canceled.");
  error.code = "canceled";
  return error;
}

function logEncoder(info) {
  if (!info || typeof console === "undefined") return;
  const kbps = Math.round((Number(info.bitrate) || 0) / 1000);
  const mode = info.bitrateMode || "default";
  const acceleration = info.hardwareAcceleration || "unknown";
  const note = info.fallback ? " (fallback)" : "";
  console.info(
    `[video export] encoder ${info.codec} ${info.width}x${info.height}@${info.fps} ${kbps} kbps ${mode} bitrate, ${acceleration}${note}`
  );
}

// Runs one encode attempt (frames + container). Resolves to
// { path?, data?, name, sizeBytes, audioCodec?, streamed? }.
//
// `chartOffset` and `leadIn` place the clip's audio on the project's own
// source file: source time = chart time + chartOffset - leadIn. Desktop hands
// that window to the main process, which trims the project's audio file with
// FFmpeg right into the MP4; the browser trims the decoded source here.
export function runExportAttempt({
  mode,
  plan,
  scene,
  assets = {},
  fonts = [],
  decodedAudio = null,
  chartOffset = 0,
  leadIn = 0,
  outputPath = "",
  outputName = "",
  songId = "",
  fileHandle = null,
  metadata = {},
  maxBytes = null,
  onProgress,
}) {
  const range = scene.range;
  const fps = plan.fps;
  const frameCount = frameCountForDuration(range.end - range.start, fps);
  const clip = clipAudioWindow({
    start: range.start,
    end: range.end,
    chartOffset,
    leadIn,
    fps,
  });
  const channels = mode === "web" && decodedAudio
    ? trimChartAudio(decodedAudio, clip, 2)
    : null;
  let worker = null;
  let jobId = "";
  let finished = false;
  let cancelled = false;
  let rejectTask = null;
  let stopPolling = null;
  // On desktop every preset streams the worker's 1440p H.264 intermediate into
  // the bundled FFmpeg final encode (which scales it to the output size).
  // Discord H.264 is two-pass, so its final encode runs after the intermediate
  // is complete; all other pairs stream while frames arrive.
  const desktop = mode === "desktop";
  const desktopStreaming = desktop && !plan.twoPass && !plan.probeCrf;
  const desktopTwoPass = desktop && (Boolean(plan.twoPass) || Boolean(plan.probeCrf));

  const task = (async () => {
    if (mode === "desktop") {
      const job = await beginVideoEncode({
        path: outputPath,
        songId,
        preset: plan.preset,
        plan,
        clip: {
          sourceStart: clip.sourceStart,
          silence: clip.silence,
          duration: clip.duration,
        },
        fps: plan.fps,
        metadata,
        maxBytes,
      });
      jobId = job.jobId;
    }
    if (cancelled) {
      if (jobId) void cancelVideoExport(jobId);
      throw cancelError();
    }
    try {
      worker = new VideoExportWorker();
    } catch {
      if (jobId) void cancelVideoExport(jobId);
      throw new Error("The video encoder could not start.");
    }

    return await new Promise((resolve, reject) => {
      rejectTask = reject;
      let settled = false;
      let pollTimer = 0;
      let pollBusy = false;
      let lastAttempt = null;
      let lastPolledFraction = -1;
      stopPolling = () => {
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = 0;
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        stopPolling?.();
        // A failed desktop attempt must not leave the main process holding
        // its temp stream (or a running FFmpeg).
        if (jobId) void cancelVideoExport(jobId);
        reject(error);
      };
      const succeed = (result) => {
        if (settled) return;
        settled = true;
        stopPolling?.();
        resolve(result);
      };
      if (desktop && jobId) {
        // The main process reports real FFmpeg progress from `-progress`; a
        // streaming encode spans the whole export, while a two-pass encode
        // starts after the worker renders (its fraction is already offset past
        // the render phase).
        pollTimer = setInterval(async () => {
          if (cancelled || settled || pollBusy) return;
          pollBusy = true;
          try {
            const progress = await getVideoProgress(jobId);
            if (cancelled || settled || !progress || !Number.isFinite(progress.fraction)) return;
            const attempt = Number.isFinite(progress.attempt) ? progress.attempt : 0;
            const reset = lastAttempt !== null && attempt !== lastAttempt;
            lastAttempt = attempt;
            if (reset || progress.fraction > lastPolledFraction) {
              lastPolledFraction = progress.fraction;
              onProgress?.({
                fraction: progress.fraction,
                attempt,
                ...(reset ? { reset: true } : {}),
              });
            }
          } catch {
            // A transient poll failure is harmless; the next tick retries.
          } finally {
            pollBusy = false;
          }
        }, 120);
      }
      let chain = Promise.resolve();
      let finishing = false;
      worker.onerror = (event) => {
        fail(new Error(event?.message || "The video encoder stopped unexpectedly."));
      };
      worker.onmessage = (event) => {
        const data = event.data || {};
        if (cancelled) return;
        if (data.type === "ready") {
          logEncoder(data.encoder);
          return;
        }
        if (data.type === "progress") {
          if (desktopStreaming) return;
          const fraction = data.total ? Math.min(0.98, data.frame / data.total) : 0;
          if (desktopTwoPass) {
            // Rendering is the first 45% of a two-pass desktop export; with a
            // Discord probe before the final encode it is 40% for AV1 (probe
            // and final encode follow) or 20% for H.264 (probe, then final).
            const renderShare = plan.probeCrf ? (plan.format === "av1" ? 0.4 : 0.2) : 0.45;
            onProgress?.({ frame: data.frame, total: data.total, fraction: fraction * renderShare });
            return;
          }
          onProgress?.({ frame: data.frame, total: data.total, fraction });
          return;
        }
        if (data.type === "batch") {
          chain = chain.then(async () => {
            if (cancelled) return;
            try {
              await writeVideoChunk(jobId, data.data);
              worker?.postMessage({ type: "ack", id: data.id });
            } catch (error) {
              worker?.postMessage({ type: "ack", id: data.id, error: error?.message || String(error) });
              fail(error);
            }
          });
          return;
        }
        if (data.type === "encoded" && mode === "desktop") {
          if (finishing) return;
          finishing = true;
          chain
            .then(async () => {
              if (cancelled) throw cancelError();
              if (!desktop) onProgress?.({ fraction: 0.99 });
              const out = await finalizeVideoMux({
                jobId,
                clip: {
                  sourceStart: clip.sourceStart,
                  silence: clip.silence,
                  duration: clip.duration,
                },
                audioBitrate: plan.audioBitrate,
                fps: plan.fps,
                metadata,
              });
              succeed({
                path: out.path,
                name: out.name,
                sizeBytes: out.sizeBytes,
                audioCodec: out.audioCodec || "aac",
                elapsedMs: data.elapsedMs,
                ...(Array.isArray(out.attempts) ? { attempts: out.attempts } : {}),
              });
            })
            .catch(fail);
          return;
        }
        if (data.type === "mp4") {
          onProgress?.({ fraction: 1 });
          succeed({
            data: data.data,
            name: outputName,
            sizeBytes: data.data.byteLength,
            audioCodec: data.audioCodec,
            elapsedMs: data.elapsedMs,
            streamed: false,
          });
          return;
        }
        if (data.type === "mp4streamed") {
          onProgress?.({ fraction: 1 });
          succeed({
            name: outputName,
            sizeBytes: data.sizeBytes,
            audioCodec: data.audioCodec,
            elapsedMs: data.elapsedMs,
            streamed: true,
          });
          return;
        }
        if (data.type === "error") {
          fail(new Error(data.message || "Video export failed."));
          return;
        }
      };

      worker.postMessage({
        type: "start",
        mode,
        plan,
        scene,
        assets: {
          cover: assets.cover || null,
          backgroundVideo: assets.backgroundVideo || null,
        },
        fonts: fonts.map((font) => ({
          key: font.key,
          family: font.family,
          weight: font.weight,
          buffer: font.buffer,
        })),
        audio: mode === "web" && decodedAudio
          ? { sampleRate: decodedAudio.sampleRate, channels }
          : null,
        fileHandle: mode === "web" && fileHandle ? fileHandle : null,
        encoderBitrate: desktop
          ? (plan.intermediateBitrate || 12_000_000)
          : (plan.webVideoBitrate ?? plan.videoBitrate),
        encoderBitrateMode: desktop
          ? (plan.intermediateBitrateMode || "variable")
          : plan.bitrateMode,
        frameCount,
      });
    });
  })();

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    stopPolling?.();
    try {
      worker?.terminate();
    } catch {
      // worker already gone
    }
    rejectTask?.(cancelError());
    if (jobId) void cancelVideoExport(jobId);
  };

  return {
    promise: task.finally(() => {
      finished = true;
      stopPolling?.();
      try {
        worker?.terminate();
      } catch {
        // already gone
      }
    }),
    cancel,
    get finished() {
      return finished;
    },
  };
}
