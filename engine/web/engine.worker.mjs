// The browser engine runs in a worker so the page stays responsive. Messages:
//   in:  { type: "job", id, kind: "generate" | "prepareDemucs" | "inpaint", job, wasmPaths, modelSource? }
//        (modelSource: the one base every model folder is fetched from, see setModelSource)
//        { type: "generate", id, modelUrl, wasmPaths, device, transcriberDevice?, settings, knobNames, metadata, audio }
//        (the second is scripts/web-spike's bare pipeline run)
//   out: { type: "event", id, event } ... then { type: "result", id, result } or { type: "error", id, message }
// One job runs at a time; the page cancels a job by terminating the worker.

import {
  installWebHost, loadManifest, setRuntimeFallbackCallback, setModelDownloadReporter, transcriberDevice, releaseSessions, isWebgpuRunFailure, fallBackToCpu,
  takeWebgpuOutOfMemory, takeWebgpuError, dropWebgpuDevice,
} from "./host.mjs";
import { generateChart } from "./generate.mjs";
import { setModelSource } from "./modelStore.mjs";
import { runGenerate, runPrepareDemucs, runInpaint } from "./jobs.mjs";

const JOBS = { generate: runGenerate, prepareDemucs: runPrepareDemucs, inpaint: runInpaint };

let runtimePromise = null;

// A graph the run loads but never downloaded (the CPU builds a fallback
// needs) comes in while the run is going: its download is reported on the
// stage the run is on, as the run's first download is.
function reportModelDownloads(post) {
  let stage = "queued";
  let lastPercent = -1;
  const emit = (event) => {
    if (event?.type === "stage" && event.stage) stage = event.stage;
    post(event);
  };
  const report = ({ loaded, total, file, label, done = false }) => {
    // The graph came in: the step goes back to what it was doing.
    if (done) {
      if (lastPercent < 0) return;
      lastPercent = -1;
      emit({ type: "download_done", stage });
      return;
    }
    const percent = total ? Math.floor((loaded / total) * 100) : 0;
    if (percent === lastPercent) return;
    lastPercent = percent;
    emit({
      type: "stage", stage, status: "running", progress: total ? loaded / total : 0, downloading: true,
      downloadedBytes: loaded, downloadBytes: total, downloadLabel: label || "",
    });
    emit({ type: "log", stage, stream: "stdout", downloading: true, message: `Downloading models: ${percent}% (${file})` });
  };
  setModelDownloadReporter(report);
  return emit;
}

// A job whose WebGPU run fails starts over on the CPU, like the desktop
// engine's fallback. Stems a finished separation stored are reused.
async function runJob(run, job, post, runtime) {
  const emit = reportModelDownloads(post);
  try {
    return await run(job, emit, runtime);
  } catch (err) {
    if (String(job.device).toLowerCase() === "cpu" || !isWebgpuRunFailure(err)) throw err;
    const outOfMemory = await takeWebgpuOutOfMemory();
    const gpuError = takeWebgpuError();
    const reason = outOfMemory ? "the GPU ran out of memory" : String(err?.message || err).split("\n")[0] + (gpuError ? `; ${gpuError}` : "");
    emit({ type: "log", stream: "stdout", message: `WebGPU failed in this browser (${reason}). Running again on the CPU.` });
    await releaseSessions();
    if (outOfMemory) dropWebgpuDevice();
    fallBackToCpu(reason, outOfMemory ? { outOfMemory } : {});
    // Awaited, or the finally clears the reporter before the CPU run loads
    // its graphs and its downloads go unreported.
    return await run({ ...job, device: "cpu", transcriberDevice: "cpu" }, emit, runtime);
  } finally {
    setModelDownloadReporter(null);
  }
}

function transferablesOf(result) {
  const buffers = new Set();
  for (const stem of result.stems || []) buffers.add(stem.left.buffer).add(stem.right.buffer);
  return [...buffers];
}

async function spikeGenerate(data, post, runtime) {
  const manifest = await loadManifest(data.modelUrl);
  return generateChart({
    manifest,
    audio: data.audio,
    settings: data.settings,
    knobNames: data.knobNames,
    device: data.device,
    transcriberDevice: transcriberDevice(data.transcriberDevice || data.device, runtime),
    metadata: data.metadata,
    onEvent: post,
  });
}

// A production build bundles onnxruntime-web into this file, so its CPU
// threads start as copies of this worker named "em-pthread". Those must keep
// ONNX Runtime's own message handler, or no thread starts and the first model
// load waits forever.
const isRuntimeThread = String(self.name || "").startsWith("em-pthread");

if (!isRuntimeThread) self.onmessage = async ({ data }) => {
  if (data?.type !== "job" && data?.type !== "generate") return;
  const { id } = data;
  const post = (event) => self.postMessage({ type: "event", id, event });
  try {
    if (data.modelSource !== undefined) setModelSource(data.modelSource);
    runtimePromise ??= installWebHost({ wasmPaths: data.wasmPaths });
    const runtime = await runtimePromise;
    post({ type: "runtime", ...runtime });
    setRuntimeFallbackCallback((fallback) => post({ type: "runtime_fallback", to: "cpu", ...fallback }));
    if (data.type === "generate") {
      const result = await spikeGenerate(data, post, runtime);
      self.postMessage({ type: "result", id, result }, transferablesOf(result));
      return;
    }
    const run = JOBS[data.kind];
    if (!run) throw new Error(`Unknown engine job: ${data.kind}`);
    const result = await runJob(run, { ...data.job, jobId: id }, post, runtime);
    self.postMessage({ type: "result", id, result });
  } catch (err) {
    self.postMessage({ type: "error", id, message: String(err?.message || err), code: err?.code || "", stack: String(err?.stack || "") });
  }
};
