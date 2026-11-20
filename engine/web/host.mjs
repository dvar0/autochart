// The browser engine's runtime host (see engine/lib/onnx/runtime.mjs):
// onnxruntime-web with WebGPU when the browser has a usable adapter, else the
// multithreaded WebAssembly CPU backend. Graphs load from the model folder's
// URL (manifest.baseUrl). Same latch as the desktop: once WebGPU fails, the
// rest of the run stays on CPU.

import * as ort from "onnxruntime-web/webgpu";
import { installHost } from "../lib/onnx/runtime.mjs";
import { graphEntry, graphFile } from "../lib/onnx/manifest.mjs";
import { parseNpz } from "../lib/onnx/prefixTables.mjs";
import { fetchModelFile } from "./modelStore.mjs";

export { loadModelManifest as loadManifest } from "./modelStore.mjs";

let webgpuState = null; // null = not probed, "ok" | "unavailable"
let fallbackCallback = null;
const sessions = new Map();

function normalizeDevice(value) {
  const dev = String(value || "auto").trim().toLowerCase();
  return dev === "cpu" || dev === "wasm" ? "cpu" : dev === "webgpu" || dev === "gpu" ? "webgpu" : "auto";
}

async function probeWebgpu() {
  if (webgpuState) return webgpuState === "ok";
  let ok = false;
  try {
    const adapter = globalThis.navigator?.gpu ? await navigator.gpu.requestAdapter() : null;
    ok = Boolean(adapter) && !adapter.info?.isFallbackAdapter && !adapter.isFallbackAdapter;
  } catch {
    ok = false;
  }
  webgpuState = ok ? "ok" : "unavailable";
  return ok;
}

// Above this round trip, decoding on the CPU beats waiting on the GPU every token.
const SLOW_READBACK_MS = 20;

// How long the page waits to read a few bytes back from the GPU. The decoder
// reads its logits back once per token, so a browser that only notices
// finished GPU work on a timer (Firefox: about every 100 ms) decodes far
// faster on the CPU. Median of a few round trips; null without WebGPU.
async function measureReadbackMs() {
  if (!(await probeWebgpu())) return null;
  let device = null;
  try {
    const adapter = await navigator.gpu.requestAdapter();
    device = await adapter.requestDevice();
    const usage = globalThis.GPUBufferUsage;
    const src = device.createBuffer({ size: 256, usage: usage.COPY_SRC | usage.COPY_DST });
    const dst = device.createBuffer({ size: 256, usage: usage.MAP_READ | usage.COPY_DST });
    const times = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      device.queue.writeBuffer(src, 0, new Float32Array(64));
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(src, 0, dst, 0, 256);
      device.queue.submit([encoder.finish()]);
      await dst.mapAsync(globalThis.GPUMapMode.READ);
      dst.unmap();
      times.push(performance.now() - t0);
    }
    return times.sort((a, b) => a - b)[2];
  } catch {
    return null;
  } finally {
    try { device?.destroy(); } catch { /* ignore */ }
  }
}

// Firefox only notices finished GPU work on a ~100 ms timer, or when the page
// submits to a queue. While a readback is pending, the pump keeps submitting
// empty command buffers so it resolves in a few milliseconds instead.
const devices = new Set();
let pendingMaps = 0;
let pumping = false;

function trackDevices() {
  const adapterProto = globalThis.GPUAdapter?.prototype;
  if (!adapterProto || adapterProto.__autochartTracked) return;
  const requestDevice = adapterProto.requestDevice;
  adapterProto.requestDevice = async function (...args) {
    const device = await requestDevice.apply(this, args);
    devices.add(device);
    device.lost.then(() => devices.delete(device));
    return device;
  };
  adapterProto.__autochartTracked = true;
}

async function pump() {
  if (pumping) return;
  pumping = true;
  while (pendingMaps > 0) {
    for (const device of devices) {
      try { device.queue.submit([device.createCommandEncoder().finish()]); } catch { devices.delete(device); }
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  pumping = false;
}

function startReadbackPump() {
  const bufferProto = globalThis.GPUBuffer?.prototype;
  if (!bufferProto || bufferProto.__autochartPumped) return;
  const mapAsync = bufferProto.mapAsync;
  bufferProto.mapAsync = function (...args) {
    pendingMaps += 1;
    pump();
    return mapAsync.apply(this, args).finally(() => { pendingMaps -= 1; });
  };
  bufferProto.__autochartPumped = true;
}

// ONNX Runtime names the index type of each tensor over 4 dimensions as an
// alias of the same array type (alias input_0_indices_t = array<u32, 5>).
// Firefox's shader translator turns each alias into its own Metal type, so
// handing one to a function that takes another fails to compile on a Mac.
// Spelling the array type out instead keeps the shader identical in meaning.
const ARRAY_ALIAS = /\balias\s+(\w+)\s*=\s*(array<[^;]+>)\s*;/g;

function inlineArrayAliases(code) {
  const aliases = [...code.matchAll(ARRAY_ALIAS)];
  if (!aliases.length) return code;
  let out = code.replace(ARRAY_ALIAS, "");
  for (const [, name, type] of aliases) out = out.replace(new RegExp(`\\b${name}\\b`, "g"), type);
  return out;
}

function rewriteShaders() {
  const deviceProto = globalThis.GPUDevice?.prototype;
  if (!deviceProto || deviceProto.__autochartShaders) return;
  const createShaderModule = deviceProto.createShaderModule;
  deviceProto.createShaderModule = function (descriptor, ...rest) {
    const code = descriptor?.code;
    return createShaderModule.call(this, typeof code === "string" ? { ...descriptor, code: inlineArrayAliases(code) } : descriptor, ...rest);
  };
  deviceProto.__autochartShaders = true;
}

async function resolveDevice(requested) {
  const dev = normalizeDevice(requested);
  if (dev === "cpu") return "cpu";
  return (await probeWebgpu()) ? "webgpu" : "cpu";
}

function latchCpu(reason, log) {
  if (webgpuState === "unavailable") return;
  webgpuState = "unavailable";
  if (log) log(`[webHost] WebGPU session failed (${reason}); using CPU for the rest of this run`);
  if (fallbackCallback) fallbackCallback({ from: "webgpu", reason });
}

// A model that loaded on WebGPU can still fail when it runs (Firefox on a Mac
// can't build some of ONNX Runtime's shaders). The worker then runs the job
// again on the CPU (engine.worker.mjs).
export function isWebgpuRunFailure(err) {
  return webgpuState === "ok" && /webgpu|gpu/i.test(String(err?.message || err));
}

export function fallBackToCpu(reason) {
  latchCpu(reason, null);
}

function providers(device) {
  return device === "webgpu" ? ["webgpu"] : ["wasm"];
}

async function createSession(defaultSource, options = {}) {
  const device = await resolveDevice(options.device);
  // options.deviceSources { cpu, webgpu }: the graph's own file for a device
  const source = (options.deviceSources && options.deviceSources[device]) || defaultSource;
  // options.cpuGraph { name, rewrite(bytes) -> bytes | null }: a CPU session
  // loads the rewritten graph, or the file itself when there is none or it
  // fails to load.
  const cpuGraph = device === "webgpu" ? null : options.cpuGraph || null;
  const key = `${source}|${device}|${JSON.stringify(options.preferredOutputLocation || {})}${cpuGraph ? `|${cpuGraph.name}` : ""}`;
  if (sessions.has(key)) return sessions.get(key);
  const sessionOptions = {
    executionProviders: providers(device),
    graphOptimizationLevel: options.graphOptimizationLevel || "all",
  };
  if (device === "webgpu" && options.preferredOutputLocation) {
    sessionOptions.preferredOutputLocation = options.preferredOutputLocation;
  }
  const log = options.log || null;
  const file = source.split("/").pop();
  const t0 = performance.now();
  const bytes = await fetchModelFile(source);
  if (log) log(`    read ${file} (${Math.round(bytes.length / 1e6)} MB) in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  const rewritten = cpuGraph ? cpuGraph.rewrite(bytes) : null;
  let session;
  try {
    if (rewritten) {
      try {
        session = await ort.InferenceSession.create(rewritten, sessionOptions);
      } catch (err) {
        if (log) log(`    ${file}: ${cpuGraph.name} graph failed to load (${String(err?.message || err).split("\n")[0]}); using the graph as is`);
      }
    }
    if (!session) session = await ort.InferenceSession.create(bytes, sessionOptions);
    session.__resolvedDevice = device;
  } catch (err) {
    if (device !== "webgpu") throw err;
    latchCpu(String(err?.message || err).split("\n")[0], options.log || null);
    return createSession(defaultSource, { ...options, device: "cpu" });
  }
  sessions.set(key, session);
  return session;
}

function sessionDevice(session, fallback = null) {
  return session?.__resolvedDevice || fallback;
}

function graphSource(manifest, role, device = null) {
  return new URL(graphFile(graphEntry(manifest, role), device), manifest.baseUrl).href;
}

// Prefix tables ship stored (uncompressed) in the npz, so no inflater is needed.
async function loadTables(manifest, file) {
  return parseNpz(await fetchModelFile(new URL(file, manifest.baseUrl).href));
}

// A model folder file (cached whole by the model store), or a piece of it.
async function readModelBytes(manifest, file, offset = 0, length = null) {
  const bytes = await fetchModelFile(new URL(file, manifest.baseUrl).href);
  return length == null ? bytes : bytes.subarray(offset, offset + length);
}

// Frees every loaded model. The browser has far less memory than the desktop,
// so the engine drops each stage's models once the stage is done.
export async function releaseSessions(match = null) {
  for (const [key, session] of [...sessions]) {
    if (match && !match(key)) continue;
    sessions.delete(key);
    try { await session.release(); } catch { /* already gone */ }
  }
}

// STFT workers for Demucs (stftWorker.mjs). They pass plain buffers, so they
// work without cross-origin isolation too.
function startStftWorkers(count) {
  if (typeof Worker !== "function") return null;
  return Array.from({ length: count }, () => {
    const worker = new Worker(new URL("./stftWorker.mjs", import.meta.url), { type: "module", name: "autochart-stft" });
    return {
      post: (message, transfer) => worker.postMessage(message, transfer),
      listen(onMessage, onError) {
        worker.onmessage = ({ data }) => onMessage(data);
        worker.onerror = (event) => {
          event.preventDefault?.();
          onError(new Error(event.message || "worker error"));
        };
        worker.onmessageerror = () => onError(new Error("unreadable worker message"));
      },
      terminate: () => worker.terminate(),
    };
  });
}

export function setRuntimeFallbackCallback(fn) {
  fallbackCallback = typeof fn === "function" ? fn : null;
}

export async function installWebHost({ wasmPaths = null, threads = null } = {}) {
  // Node-placement notices ("some nodes were not assigned...") are expected.
  ort.env.logLevel = "error";
  if (wasmPaths) ort.env.wasm.wasmPaths = wasmPaths;
  if (threads) ort.env.wasm.numThreads = threads;
  installHost({
    createSession,
    createRawSession: async (source, sessionOptions) =>
      ort.InferenceSession.create(typeof source === "string" ? await fetchModelFile(source) : source, sessionOptions),
    tensor: (type, data, dims) => new ort.Tensor(type, data, dims),
    sessionDevice,
    graphSource,
    loadTables,
    readModelBytes,
    hardwareThreads: () => globalThis.navigator?.hardwareConcurrency || 1,
    startStftWorkers,
  });
  trackDevices();
  rewriteShaders();
  const webgpu = await probeWebgpu();
  let readbackMs = await measureReadbackMs();
  let slowReadbackMs = null;
  if (readbackMs != null && readbackMs > SLOW_READBACK_MS) {
    slowReadbackMs = readbackMs;
    startReadbackPump();
    readbackMs = await measureReadbackMs();
  }
  return {
    userAgent: globalThis.navigator?.userAgent || "",
    webgpu,
    readbackMs,
    slowReadbackMs,
    crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
  };
}

// The transcriber's device: the run's device, except CPU where reading back
// from the GPU is slow, even if the pump fixed the probe. The decoder reads
// back every token, and the pump only gets Firefox from 100 ms to a few: on
// an M2, Zen decodes a 2:30 song in 101 s on WebGPU and 33 s on the CPU
// (Chrome: 37 s). A run asking for "webgpu" explicitly keeps it.
export function transcriberDevice(requested, runtime) {
  const dev = normalizeDevice(requested);
  if (dev !== "auto") return dev;
  const slow = runtime.slowReadbackMs != null || (runtime.readbackMs != null && runtime.readbackMs > SLOW_READBACK_MS);
  return slow ? "cpu" : dev;
}

export { resolveDevice };
