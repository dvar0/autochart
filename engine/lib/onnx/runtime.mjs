// The stage modules run on two ONNX Runtimes: onnxruntime-node with model files
// on disk (the desktop engine, sessionLoader.cjs) and onnxruntime-web with
// downloaded models (the browser engine, engine/web/). Each installs a host
// before running a stage; stages reach the runtime only through these calls.
//
// A host provides:
//   createSession(source, { device, preferredOutputLocation, cpuGraph, gpuGraph, threads, log }) -> session
//     (cpuGraph { name, rewrite(bytes) }: a CPU session loads rewrite's graph
//     when it returns one; gpuGraph { name, rewrite(bytes), preferredOutputLocation }
//     the same for a WebGPU session, where the host supports it;
//     browserGpuGraph { name, rewrite(bytes) }: the same for the browser's
//     WebGPU sessions only, where GPU memory is short; threads: a CPU
//     session's own thread count, where the host can set one)
//   createRawSession(source, sessionOptions) -> session, with no device policy
//   tensor(type, data, dims) -> ort.Tensor
//   sessionDevice(session, fallback) -> "cpu" | "webgpu" | ...
//   graphSource(manifest, role, device?) -> what createSession loads for that
//     graph (on that device, for a graph with deviceFiles); createSession
//     then takes options.deviceSources(device) -> that device's source, asked
//     only for the device the session lands on (and the CPU on a fallback),
//     so a device's file that was never downloaded is never looked for
//   loadTables(manifest, file) -> Map of the npz's arrays (see parseNpz)
//   readModelBytes(manifest, file, offset?, length?) -> Uint8Array of a model
//     folder file (the whole file, or length bytes from offset)
// and may provide:
//   hardwareThreads() -> logical CPU count
//   startStftWorkers(count) -> worker adapters (see workerPool.mjs), or null
//     where workers can't start; each runs stftTasks.mjs

import { graphEntry, graphDevices } from "./manifest.mjs";

let host = null;
const sessionResetListeners = new Set();

export function installHost(next) {
  host = next;
}

export function onSessionReset(fn) {
  sessionResetListeners.add(fn);
  return () => sessionResetListeners.delete(fn);
}

export function notifySessionReset() {
  for (const fn of sessionResetListeners) {
    try { fn(); } catch { /* ignore */ }
  }
}

function current() {
  if (!host) throw new Error("No ONNX runtime host is installed.");
  return host;
}

export function createSession(source, options = {}) {
  return current().createSession(source, options);
}

export function createRawSession(source, sessionOptions) {
  return current().createRawSession(source, sessionOptions);
}

export function tensor(type, data, dims) {
  return current().tensor(type, data, dims);
}

// fetches (optional): output tensors to write into, by name (null lets the
// session allocate that output).
export function runSession(session, inputs, fetches = null) {
  return fetches ? session.run(inputs, fetches) : session.run(inputs);
}

export function sessionDevice(session, fallback = null) {
  return current().sessionDevice(session, fallback);
}

export function graphPath(manifest, role) {
  return current().graphSource(manifest, role);
}

// createSession for a manifest graph: one with a file per device
// (deviceFiles) loads the file for the device its session lands on.
export function createGraphSession(manifest, role, options = {}) {
  const h = current();
  const devices = graphDevices(graphEntry(manifest, role));
  const deviceSources = devices.length
    ? (device) => (devices.includes(device) ? h.graphSource(manifest, role, device) : null)
    : null;
  return h.createSession(h.graphSource(manifest, role), deviceSources ? { ...options, deviceSources } : options);
}

export function loadTables(manifest, file) {
  return current().loadTables(manifest, file);
}

export function readModelBytes(manifest, file, offset = 0, length = null) {
  return current().readModelBytes(manifest, file, offset, length);
}

export function hardwareThreads() {
  const h = current();
  return h.hardwareThreads ? h.hardwareThreads() : 1;
}

// Null when the host has no workers: the caller stays on its own thread.
export function startStftWorkers(count) {
  const h = current();
  if (!h.startStftWorkers || !(count > 0)) return null;
  try {
    return h.startStftWorkers(count) || null;
  } catch {
    return null;
  }
}
