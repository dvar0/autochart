"use strict";

// ONNX session loader: EP selection (cpu/webgpu/cuda/auto), provider probes + runtime latches.
// gpu-buffer preferredOutputLocation is WebGPU-only; CUDA throws BatchOrCopyMLValue if pinned.
// Loading this module installs it as the stage modules' runtime host (runtime.mjs).

const ort = require("onnxruntime-node");
const os = require("os");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { Worker } = require("worker_threads");
const { graphPath, loadNpz } = require("./modelsManifest.cjs");
const { installHost, notifySessionReset } = require("./runtime.mjs");

async function releaseSession(session) {
  if (!session) return;
  try {
    if (typeof session.release === "function") await session.release();
    else if (typeof session.dispose === "function") await session.dispose();
  } catch { /* ignore */ }
}

function defaultThreads() {
  try {
    const observed = (os.availableParallelism && os.availableParallelism()) || (os.cpus().length || 2);
    return Math.max(1, Math.floor(observed / 2));
  } catch {
    return 2;
  }
}

const KNOWN_DEVICES = new Set(["cpu", "webgpu", "cuda", "auto"]);

function normalizeDevice(value) {
  const dev = String(value || "cpu").trim().toLowerCase();
  if (dev === "gpu") return "webgpu";
  if (KNOWN_DEVICES.has(dev)) return dev;
  return "cpu";
}

let autoDeviceResolution = null; // cached auto probe: "webgpu" | "cpu"; explicit cuda/cpu/webgpu skip
let windowsGraphicsProbe = null;

function softwareOnlyWindowsAdapters(adapters) {
  if (!Array.isArray(adapters) || adapters.length === 0) return false;
  return adapters.every((adapter) =>
    /^Microsoft (?:Hyper-V Video|Basic (?:Display Adapter|Render Driver)|Remote Display Adapter)$/i.test(
      String(adapter?.Name || "").trim()
    )
  );
}

async function windowsSoftwareGraphicsReason() {
  if (process.platform !== "win32") return "";
  if (!windowsGraphicsProbe) {
    windowsGraphicsProbe = new Promise((resolve) => {
      const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      execFile(powershell, [
        "-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_VideoController | Select-Object Name | ConvertTo-Json -Compress",
      ], { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 }, (error, stdout) => {
        // A successful WebGPU session can still be software-rendered. If the
        // inventory fails, do not let the provider probe bypass this safeguard.
        const unavailable = "Windows display-adapter inventory is unavailable; using CPU to avoid software WebGPU.";
        if (error) return resolve(error.killed
          ? "Windows display-adapter inventory timed out; using CPU to avoid software WebGPU."
          : unavailable);
        try {
          const value = JSON.parse(stdout);
          const adapters = Array.isArray(value) ? value : [value];
          if (!adapters.length || adapters.some((adapter) =>
            typeof adapter?.Name !== "string" || !adapter.Name.trim()
          )) return resolve(unavailable);
          resolve(softwareOnlyWindowsAdapters(adapters)
            ? "Windows reports only software display adapters; using CPU instead of software WebGPU."
            : "");
        } catch { resolve(unavailable); }
      });
    });
  }
  return windowsGraphicsProbe;
}

// Latch CPU after any runtime WebGPU failure (e.g. ELECTRON_RUN_AS_NODE / no adapter).
let webgpuRuntimeUnavailable = false;
// CUDA is optional too: hardware discovery can find a GPU while ORT cannot
// load its provider or matching cuDNN. Keep the rest of that job on CPU.
let cudaRuntimeUnavailable = false;

// One-time structured signal for the engine entry to emit as a runtime_fallback
// event when a GPU EP first fails and the job latches to CPU. Registered once
// per process (per job) via setRuntimeFallbackCallback; fires at most once.
let runtimeFallbackCallback = null;
let runtimeFallbackEmitted = false;

function setRuntimeFallbackCallback(fn) {
  runtimeFallbackCallback = typeof fn === "function" ? fn : null;
}

function resetAutoDeviceResolution() {
  autoDeviceResolution = null;
  windowsGraphicsProbe = null;
  webgpuRuntimeUnavailable = false;
  cudaRuntimeUnavailable = false;
  runtimeFallbackEmitted = false;
}

function getAutoDeviceResolution() {
  return autoDeviceResolution;
}

function sessionDevice(session, fallback = null) {
  const explicit = normalizeDevice(session?.__resolvedDevice);
  if (session?.__resolvedDevice && explicit !== "cpu") return explicit;
  const reported = session?.executionProvider || session?.executionProviders || session?._executionProvider;
  const provider = Array.isArray(reported) ? reported[0] : reported;
  if (provider) return normalizeDevice(provider);
  return session?.__resolvedDevice ? explicit : fallback;
}

// Bundled EP != usable GPU at runtime.
function webgpuBackendBundled() {
  try {
    const backends = ort.listSupportedBackends();
    return Array.isArray(backends) && backends.some((b) => b && b.name === "webgpu" && b.bundled);
  } catch {
    return false;
  }
}

async function probeWebgpuAvailable(probeGraphPath, { log = null } = {}) {
  if (!probeGraphPath) {
    return false;
  }
  if (process.env.ELECTRON_RUN_AS_NODE === "1") {
    if (log) log(`[sessionLoader] WebGPU is disabled under ELECTRON_RUN_AS_NODE`);
    return false;
  }
  if (!webgpuBackendBundled()) {
    if (log) log(`[sessionLoader] WebGPU backend not bundled`);
    return false;
  }
  const softwareReason = await windowsSoftwareGraphicsReason();
  if (softwareReason) {
    if (log) log(`[sessionLoader] ${softwareReason}`);
    return false;
  }
  try {
    const probe = await ort.InferenceSession.create(probeGraphPath, {
      executionProviders: ["webgpu"],
      graphOptimizationLevel: "all",
    });
    const actualDevice = sessionDevice(probe, "webgpu");
    await releaseSession(probe);
    if (actualDevice !== "webgpu") {
      if (log) log(`[sessionLoader] WebGPU probe initialized ${actualDevice || "an unknown provider"}`);
      return false;
    }
    if (log) log(`[sessionLoader] WebGPU probe succeeded`);
    return true;
  } catch (err) {
    if (log) log(`[sessionLoader] WebGPU probe failed (${err && err.message ? err.message : err})`);
    return false;
  }
}

async function probeWebgpu(probeGraphPath, { log = null } = {}) {
  if (autoDeviceResolution) return autoDeviceResolution;
  const available = await probeWebgpuAvailable(probeGraphPath, { log: null });
  autoDeviceResolution = available ? "webgpu" : "cpu";
  if (log) log(`[sessionLoader] WebGPU probe ${available ? "succeeded; auto -> webgpu" : "failed; auto -> cpu"}`);
  return autoDeviceResolution;
}

async function resolveDevice(requested, probeGraphPath, opts = {}) {
  const dev = normalizeDevice(requested);
  if (process.env.ELECTRON_RUN_AS_NODE === "1" && dev !== "cpu") return "cpu";
  if (webgpuRuntimeUnavailable) return "cpu";
  if (dev === "cuda" && cudaRuntimeUnavailable) return "cpu";
  if (dev === "webgpu" || dev === "auto") {
    const softwareReason = await windowsSoftwareGraphicsReason();
    if (softwareReason) {
      latchRuntimeFallback("webgpu", softwareReason, opts.log || null);
      return "cpu";
    }
  }
  if (dev === "cpu" || dev === "webgpu" || dev === "cuda") return dev;
  return probeWebgpu(probeGraphPath, opts);
}

const sessionCache = new Map();
const rawSessions = new Set();

async function createRawSession(source, sessionOptions) {
  const session = await ort.InferenceSession.create(source, sessionOptions);
  rawSessions.add(session);
  return session;
}

function cacheKey(onnxPath, resolvedDevice, preferredOutputLocation, cpuGraph = null, gpuGraph = null, threads = 0) {
  const graph = resolvedDevice === "cpu" ? cpuGraph : resolvedDevice === "webgpu" ? gpuGraph : null;
  const variant = graph ? `|${graph.name}` : "";
  const pool = resolvedDevice === "cpu" && threads > 0 ? `|t${threads}` : "";
  return `${onnxPath}|${resolvedDevice}|${JSON.stringify(preferredOutputLocation || {})}${variant}${pool}`;
}

// options.cpuGraph { name, rewrite(bytes) -> bytes | null }: a CPU session
// loads the rewritten graph, or the file itself when there is none or it
// fails to load.
async function createCpuSession(onnxPath, sessionOptions, options) {
  const rewritten = options.cpuGraph ? options.cpuGraph.rewrite(await fs.promises.readFile(onnxPath)) : null;
  if (rewritten) {
    try {
      return await ort.InferenceSession.create(rewritten, sessionOptions);
    } catch (err) {
      if (options.log) options.log(`[sessionLoader] ${path.basename(onnxPath)}: ${options.cpuGraph.name} graph failed to load (${String(err && err.message || err).split("\n")[0]}); using the graph as is`);
    }
  } else if (options.cpuGraph && options.log) {
    options.log(`[sessionLoader] ${path.basename(onnxPath)}: no ${options.cpuGraph.name} rewrite; using the graph as is`);
  }
  return ort.InferenceSession.create(onnxPath, sessionOptions);
}

// options.gpuGraph { name, rewrite(bytes) -> bytes | null, preferredOutputLocation }:
// the same for a WebGPU session, whose rewritten graph pins its own outputs.
async function createWebgpuSession(onnxPath, sessionOptions, options) {
  const gpuGraph = options.gpuGraph;
  const rewritten = gpuGraph ? gpuGraph.rewrite(await fs.promises.readFile(onnxPath)) : null;
  if (rewritten) {
    try {
      return await ort.InferenceSession.create(rewritten, {
        ...sessionOptions,
        preferredOutputLocation: gpuGraph.preferredOutputLocation || sessionOptions.preferredOutputLocation,
      });
    } catch (err) {
      if (options.log) options.log(`[sessionLoader] ${path.basename(onnxPath)}: ${gpuGraph.name} graph failed to load (${String(err && err.message || err).split("\n")[0]}); using the graph as is`);
    }
  } else if (gpuGraph && options.log) {
    options.log(`[sessionLoader] ${path.basename(onnxPath)}: no ${gpuGraph.name} rewrite; using the graph as is`);
  }
  return ort.InferenceSession.create(onnxPath, sessionOptions);
}
function isAcceleratedDevice(device) {
  return device === "webgpu" || device === "cuda";
}

function latchRuntimeFallback(device, reason, log) {
  if (device === "webgpu") {
    webgpuRuntimeUnavailable = true;
    autoDeviceResolution = "cpu";
  } else if (device === "cuda") {
    cudaRuntimeUnavailable = true;
  }
  if (log) {
    const labels = { cuda: "CUDA", webgpu: "WebGPU" };
    log(`[sessionLoader] ${labels[device]} session failed (${reason}); falling back to CPU for the rest of this run`);
  }
  if (!runtimeFallbackEmitted) {
    runtimeFallbackEmitted = true;
    if (runtimeFallbackCallback) runtimeFallbackCallback({ from: device, reason });
  }
}

// options.deviceSources(device): the graph's own file for a device (graphFile
// in manifest.mjs), or null; the device's session loads it instead. Asked only
// for the device the session lands on, and for the CPU on a fallback.
function deviceSourceOf(options, device) {
  const sources = options.deviceSources;
  if (!sources) return null;
  return typeof sources === "function" ? sources(device) : sources[device] || null;
}

async function createSession(defaultPath, options = {}) {
  const requestedDevice = normalizeDevice(options.device);
  const resolvedDevice = await resolveDevice(requestedDevice, defaultPath, { log: options.log || null });
  const onnxPath = deviceSourceOf(options, resolvedDevice) || defaultPath;
  const key = cacheKey(onnxPath, resolvedDevice, options.preferredOutputLocation, options.cpuGraph, options.gpuGraph, options.threads);
  const cached = sessionCache.get(key);
  if (cached) return cached;

  const sessionOptions = {
    executionProviders: [resolvedDevice],
    graphOptimizationLevel: options.graphOptimizationLevel || "all",
    // Idle threads sleep instead of spinning. Spinning threads fight every
    // other busy thread on the machine (and each other across sessions): with
    // the CPU loaded, charting ran 2-4x slower. Results are the same.
    extra: { session: { intra_op: { allow_spinning: "0" }, inter_op: { allow_spinning: "0" } } },
  };
  // options.threads: a CPU session's own thread count (default: one per core)
  if (resolvedDevice === "cpu" && options.threads > 0) sessionOptions.intraOpNumThreads = options.threads;
  if (resolvedDevice === "webgpu" && options.preferredOutputLocation) {
    sessionOptions.preferredOutputLocation = options.preferredOutputLocation;
  }
  let session;
  try {
    session = resolvedDevice === "cpu"
      ? await createCpuSession(onnxPath, sessionOptions, options)
      : resolvedDevice === "webgpu"
        ? await createWebgpuSession(onnxPath, sessionOptions, options)
        : await ort.InferenceSession.create(onnxPath, sessionOptions);
  } catch (err) {
    if (isAcceleratedDevice(resolvedDevice)) {
      const reason = err && err.message ? String(err.message).split("\n")[0] : String(err);
      latchRuntimeFallback(resolvedDevice, reason, options.log || null);
      const cpuPath = deviceSourceOf(options, "cpu") || defaultPath;
      const cpuKey = cacheKey(cpuPath, "cpu", options.preferredOutputLocation, options.cpuGraph, null, options.threads);
      const cachedCpu = sessionCache.get(cpuKey);
      if (cachedCpu) return cachedCpu;
      const cpuOptions = { ...sessionOptions, executionProviders: ["cpu"] };
      session = await createCpuSession(cpuPath, cpuOptions, options);
      sessionCache.set(cpuKey, session);
      try { session.__resolvedDevice = "cpu"; } catch { /* ignore */ }
      return session;
    }
    throw err;
  }
  const actualDevice = sessionDevice(session, resolvedDevice);
  if (isAcceleratedDevice(resolvedDevice) && actualDevice !== resolvedDevice) {
    await releaseSession(session);
    latchRuntimeFallback(
      resolvedDevice,
      `session initialized ${actualDevice || "an unknown provider"}`,
      options.log || null
    );
    return createSession(defaultPath, { ...options, device: "cpu" });
  }
  const actualKey = cacheKey(onnxPath, actualDevice, options.preferredOutputLocation, options.cpuGraph, options.gpuGraph, options.threads);
  sessionCache.set(actualKey, session);
  try {
    session.__resolvedDevice = actualDevice;
  } catch { /* ignore */ }
  return session;
}

// Where Node has Float16Array, onnxruntime-common turns fp16 data into one,
// which onnxruntime-node's binding reads as empty: fp16 inputs keep their
// Uint16Array.
function tensor(type, data, dims) {
  const t = new ort.Tensor(type, data, dims);
  if (type === "float16" && data instanceof Uint16Array && !(t.data instanceof Uint16Array)) t.cpuData = data;
  return t;
}
async function runSession(session, inputs) {
  return session.run(inputs);
}

function hardwareThreads() {
  try {
    return (os.availableParallelism && os.availableParallelism()) || os.cpus().length || 1;
  } catch {
    return 1;
  }
}

function startStftWorkers(count) {
  const file = path.join(__dirname, "stftWorker.cjs");
  return Array.from({ length: count }, () => {
    const worker = new Worker(file);
    return {
      post: (message, transfer) => worker.postMessage(message, transfer),
      listen(onMessage, onError) {
        worker.on("message", onMessage);
        worker.on("error", onError);
        worker.on("exit", (code) => { if (code) onError(new Error(`exited with code ${code}`)); });
      },
      terminate: () => worker.terminate(),
    };
  });
}

// Model folder files read in pieces (the vocal model's embedding rows): one
// open handle per file.
const modelFiles = new Map();
async function readModelBytes(manifest, file, offset = 0, length = null) {
  const full = path.join(manifest.folder, file);
  if (length == null) return new Uint8Array(await fs.promises.readFile(full));
  let handle = modelFiles.get(full);
  if (!handle) {
    handle = fs.promises.open(full, "r");
    modelFiles.set(full, handle);
  }
  const out = new Uint8Array(length);
  const { bytesRead } = await (await handle).read(out, 0, length, offset);
  if (bytesRead !== length) throw new Error(`${file}: read ${bytesRead} of ${length} bytes at ${offset}`);
  return out;
}

function clearSessionCache() {
  sessionCache.clear();
  rawSessions.clear();
  notifySessionReset();
  resetAutoDeviceResolution();
}

// Release every live ONNX session (cached and raw) and close open model file
// handles. Dropping the last WebGPU session tears down the Dawn/Vulkan device
// cleanly before process exit, so driver background compiler threads finish
// before libc static destructors run.
async function releaseAllSessions() {
  const sessions = new Set([...sessionCache.values(), ...rawSessions]);
  sessionCache.clear();
  rawSessions.clear();
  notifySessionReset();
  for (const session of sessions) {
    await releaseSession(session);
  }
  const handles = Array.from(modelFiles.values());
  modelFiles.clear();
  for (const pending of handles) {
    try { await (await pending).close(); } catch { /* ignore */ }
  }
  resetAutoDeviceResolution();
}

installHost({
  createSession,
  createRawSession,
  tensor,
  sessionDevice,
  graphSource: graphPath,
  loadTables: async (manifest, file) => loadNpz(path.join(manifest.folder, file)),
  readModelBytes,
  hardwareThreads,
  startStftWorkers,
});

module.exports = {
  createSession,
  tensor,
  runSession,
  clearSessionCache,
  releaseAllSessions,
  normalizeDevice,
  resolveDevice,
  probeWebgpu,
  probeWebgpuAvailable,
  webgpuBackendBundled,
  getAutoDeviceResolution,
  resetAutoDeviceResolution,
  setRuntimeFallbackCallback,
  sessionDevice,
  startStftWorkers,
};
