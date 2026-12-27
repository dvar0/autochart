// The browser engine's runtime host (see engine/lib/onnx/runtime.mjs):
// onnxruntime-web with WebGPU when the browser has a usable adapter, else the
// multithreaded WebAssembly CPU backend. Graphs load from the model folder's
// URL (manifest.baseUrl). Same latch as the desktop: once WebGPU fails, the
// rest of the run stays on CPU.

import * as ort from "onnxruntime-web/webgpu";
import { installHost } from "../lib/onnx/runtime.mjs";
import { graphEntry, graphFile } from "../lib/onnx/manifest.mjs";
import { isVocalLmModel } from "../lib/onnx/vocalLm.mjs";
import { parseNpz } from "../lib/onnx/prefixTables.mjs";
import { componentLabelOf, fetchModelFile, graphFileUrl, hasExternalData } from "./modelStore.mjs";

export { loadModelManifest as loadManifest } from "./modelStore.mjs";

let webgpuState = null; // null = not probed, "ok" | "unavailable"
// Whether the adapter has "shader-f16". The vocals transcriber's graphs cast
// to float16 (cast_in_inputs_embeds), and without it ONNX Runtime fails the
// run with "Program Cast requires f16 but the device does not support it".
let webgpuShaderF16 = false;
let fallbackCallback = null;
// The progress of a graph downloaded while the run is already going (the CPU
// builds of a WebGPU fallback), reported the way the run's first download is.
let downloadReporter = null;
const sessions = new Map();
// Model files a stage reads pieces of (the vocals model's embedding rows),
// held whole until the stage's models are released.
const heldFiles = new Map();

function heldModelFile(url) {
  if (!heldFiles.has(url)) heldFiles.set(url, fetchModelFile(url));
  return heldFiles.get(url);
}

// A graph whose weights sit beside it in <graph>.data loads them with it.
async function externalDataOf(source, onProgress = null) {
  if (!(await hasExternalData(source))) return null;
  const url = `${source}.data`;
  const data = await (heldFiles.get(url) || fetchModelFile(url, { onProgress }));
  return [{ path: `${decodeURIComponent(new URL(source).pathname.split("/").pop())}.data`, data }];
}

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
    webgpuShaderF16 = ok && Boolean(adapter.features?.has?.("shader-f16"));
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
    // its own device, destroyed after (not the one the engine keeps)
    device = await (ownRequestDevice || adapter.requestDevice).call(adapter);
    devices.add(device);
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
    if (device) devices.delete(device);
    try { device?.destroy(); } catch { /* ignore */ }
  }
}

// Firefox only notices finished GPU work on a ~100 ms timer, or when the page
// submits to a queue. While a readback is pending, the pump keeps submitting
// empty command buffers so it resolves in a few milliseconds instead.
const devices = new Set();
let pendingMaps = 0;
let pumping = false;
// Set when a device runs out of memory. ONNX Runtime then fails with a bare
// "WebGPU validation failed" (the next command uses the buffer that couldn't
// be made), so the out-of-memory error itself is caught here.
let outOfMemory = false;
// The browser's own words for the first GPU error since the last
// takeWebgpuError (ONNX Runtime's message doesn't say what went wrong).
let firstGpuError = "";

// ONNX Runtime destroys its device when the last model is released and asks
// for a new one with the next. Firefox doesn't give a destroyed device's
// memory back until the page closes (on an 8 GB laptop the stem model's
// ~2 GB stayed taken, and the beat model after it ran out), so the engine
// keeps the first device and hands it out again: memory it freed is reused.
let keptDevice = null;
let ownRequestDevice = null;

function trackDevices() {
  const adapterProto = globalThis.GPUAdapter?.prototype;
  if (!adapterProto || adapterProto.__autochartTracked) return;
  const requestDevice = adapterProto.requestDevice;
  ownRequestDevice = requestDevice;
  adapterProto.requestDevice = async function (...args) {
    if (keptDevice) return keptDevice;
    const device = await requestDevice.apply(this, args);
    devices.add(device);
    keptDevice = device;
    const destroy = device.destroy;
    device.destroy = () => {};
    device.__autochartDestroy = () => destroy.call(device);
    device.lost.then(() => {
      devices.delete(device);
      if (keptDevice === device) keptDevice = null;
    });
    device.addEventListener?.("uncapturederror", ({ error }) => {
      if (error?.constructor?.name === "GPUOutOfMemoryError" || /out of memory/i.test(String(error?.message))) outOfMemory = true;
      if (!firstGpuError) firstGpuError = `${error?.constructor?.name || "GPUError"}: ${String(error?.message || "").split("\n")[0]}`.slice(0, 300);
    });
    return device;
  };
  adapterProto.__autochartTracked = true;
}

// Whether WebGPU ran out of memory since the last call. The browser reports
// it as an event that can come after the failed run, so this waits for the
// device's queue first.
export async function takeWebgpuOutOfMemory() {
  if (!outOfMemory && keptDevice) {
    try { await keptDevice.queue.onSubmittedWorkDone(); } catch { /* lost */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const was = outOfMemory;
  outOfMemory = false;
  return was;
}

// After running out of memory the kept device fails the next model with a
// bare validation error (Firefox), so the next stage gets a new device.
export function dropWebgpuDevice() {
  const device = keptDevice;
  keptDevice = null;
  if (device) devices.delete(device);
  try { device?.__autochartDestroy?.(); } catch { /* gone */ }
}

export function takeWebgpuError() {
  const error = firstGpuError;
  firstGpuError = "";
  return error;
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

function latchCpu(reason, log, extra = {}) {
  if (webgpuState === "unavailable") return;
  webgpuState = "unavailable";
  if (log) log(`[webHost] WebGPU session failed (${reason}); using CPU for the rest of this run`);
  if (fallbackCallback) fallbackCallback({ from: "webgpu", reason, ...extra });
}

// A model that loaded on WebGPU can still fail when it runs (Firefox on a Mac
// can't build some of ONNX Runtime's shaders). The worker then runs the job
// again on the CPU (engine.worker.mjs).
export function isWebgpuRunFailure(err) {
  return webgpuState === "ok" && /webgpu|gpu|requires f16/i.test(String(err?.message || err));
}

// Whether WebGPU is usable and has "shader-f16" (false without WebGPU).
export async function webgpuHasShaderF16() {
  return (await probeWebgpu()) && webgpuShaderF16;
}

// extra { outOfMemory: true }: the GPU ran out of memory (the page says so
// instead of showing the runtime's error).
export function fallBackToCpu(reason, extra = {}) {
  latchCpu(reason, null, extra);
}

function providers(device) {
  return device === "webgpu" ? ["webgpu"] : ["wasm"];
}

// ONNX Runtime's WebGPU provider builds one session at a time ("another
// WebGPU EP inference session is being created"), and some stages load their
// graphs together, so WebGPU sessions are built in turn.
let webgpuTurn = Promise.resolve();
function inWebgpuTurn(device, build) {
  if (device !== "webgpu") return build();
  const run = webgpuTurn.then(build, build);
  webgpuTurn = run.catch(() => {});
  return run;
}

async function createSession(defaultSource, options = {}) {
  const device = await resolveDevice(options.device);
  // options.deviceSources(device): the graph's own file for the device it
  // lands on, asked only for that device (see runtime.mjs)
  const sources = options.deviceSources;
  const source = (typeof sources === "function" ? sources(device) : sources?.[device]) || defaultSource;
  // options.cpuGraph / browserGpuGraph { name, rewrite(bytes) -> bytes | null }:
  // a CPU / WebGPU session loads the rewritten graph, or the file itself when
  // there is none or it fails to load.
  const graphRewrite = (device === "webgpu" ? options.browserGpuGraph : options.cpuGraph) || null;
  const key = `${source}|${device}|${JSON.stringify(options.preferredOutputLocation || {})}${graphRewrite ? `|${graphRewrite.name}` : ""}`;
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
  const label = componentLabelOf(source);
  const t0 = performance.now();
  const onProgress = downloadReporter
    ? (progress) => downloadReporter({ ...progress, file: decodeURIComponent(file), label })
    : null;
  let bytes;
  let externalData;
  try {
    bytes = await fetchModelFile(source, { onProgress });
    externalData = await externalDataOf(source, onProgress);
  } finally {
    // Says the download ended (nothing happens if none was reported).
    if (onProgress) downloadReporter?.({ done: true });
  }
  if (externalData) sessionOptions.externalData = externalData;
  const megabytes = Math.round((bytes.length + (externalData?.[0].data.length || 0)) / 1e6);
  if (log) log(`    read ${file} (${megabytes} MB) in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  const rewritten = graphRewrite ? graphRewrite.rewrite(bytes) : null;
  let session;
  try {
    if (rewritten) {
      try {
        session = await inWebgpuTurn(device, () => ort.InferenceSession.create(rewritten, sessionOptions));
      } catch (err) {
        if (log) log(`    ${file}: ${graphRewrite.name} graph failed to load (${String(err?.message || err).split("\n")[0]}); using the graph as is`);
      }
    }
    if (!session) session = await inWebgpuTurn(device, () => ort.InferenceSession.create(bytes, sessionOptions));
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

// A graph's file: from its component's folder, or the model folder's own.
function graphSource(manifest, role, device = null) {
  const entry = graphEntry(manifest, role);
  return graphFileUrl(manifest, entry, graphFile(entry, device));
}

// The device a run's graphs load on: what it asks for, or WebGPU when "auto"
// and the browser has a usable adapter (and it hasn't failed this session).
export async function runDevice(requested) {
  const dev = normalizeDevice(requested);
  if (dev !== "auto") return dev;
  return (await probeWebgpu()) ? "webgpu" : "cpu";
}

// Prefix tables ship stored (uncompressed) in the npz, so no inflater is needed.
async function loadTables(manifest, file) {
  return parseNpz(await fetchModelFile(new URL(file, manifest.baseUrl).href));
}

// A model folder file (cached whole by the model store), or a piece of it.
// A file read in pieces stays in memory until the stage's models are released.
async function readModelBytes(manifest, file, offset = 0, length = null) {
  const url = new URL(file, manifest.baseUrl).href;
  if (length == null) return fetchModelFile(url);
  const bytes = await heldModelFile(url);
  return bytes.subarray(offset, offset + length);
}

// Frees every loaded model. The browser has far less memory than the desktop,
// so the engine drops each stage's models once the stage is done.
export async function releaseSessions(match = null) {
  if (!match) heldFiles.clear();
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

// onProgress({ loaded, total, file }) while a graph downloads mid-run; null
// stops reporting.
export function setModelDownloadReporter(fn) {
  downloadReporter = typeof fn === "function" ? fn : null;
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
  const shaderF16 = webgpu ? webgpuShaderF16 : null;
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
    shaderF16,
    crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
  };
}

// The transcriber's device: the run's device, except CPU where reading back
// from the GPU is slow, even if the pump fixed the probe. The decoder reads
// back every token, and the pump only gets Firefox from 100 ms to a few: on
// an M2, Zen decodes a 2:30 song in 101 s on WebGPU and 33 s on the CPU
// (Chrome: 37 s). A run asking for "webgpu" explicitly keeps it.
// Also CPU for the vocals models when the GPU lacks "shader-f16" (see
// skipsWebgpuForF16); guitar, bass and drums stay on WebGPU.
function slowReadback(runtime) {
  return runtime?.slowReadbackMs != null || (runtime?.readbackMs != null && runtime.readbackMs > SLOW_READBACK_MS);
}

export function transcriberDevice(requested, runtime, manifest = null) {
  const dev = normalizeDevice(requested);
  if (dev !== "auto") return dev;
  if (slowReadback(runtime) || skipsWebgpuForF16(requested, runtime, manifest)) return "cpu";
  return dev;
}

// Whether auto mode keeps this model off WebGPU only because the GPU has no
// "shader-f16": the vocals models' graphs cast to float16, the others don't.
export function skipsWebgpuForF16(requested, runtime, manifest) {
  return normalizeDevice(requested) === "auto" && Boolean(runtime?.webgpu) && runtime.shaderF16 === false
    && !slowReadback(runtime) && isVocalLmModel(manifest);
}

export { resolveDevice };
