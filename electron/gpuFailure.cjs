"use strict";

// Which failed engine runs are worth one more try on the CPU: the graphics
// driver took the engine down with it, or the engine reported a GPU error it
// couldn't carry on from.

// A crash inside native code, as opposed to the engine giving up by itself
// (exit code 1). SIGKILL and SIGTERM come from outside the engine.
const CRASH_SIGNALS = new Set(["SIGSEGV", "SIGABRT", "SIGBUS", "SIGILL", "SIGFPE", "SIGTRAP"]);
const CRASH_EXIT_CODES = new Set([132, 133, 134, 135, 136, 139]);
// Windows ends a crashed process with its exception code (0xC0000005 is an
// access violation), and abort() with 3. These three aren't crashes: a DLL
// that is missing or didn't load, and Ctrl+C.
const WINDOWS_NOT_CRASHES = new Set([0xc0000135, 0xc0000142, 0xc000013a]);

function isNativeCrash(code, signal, platform = process.platform) {
  if (signal) return CRASH_SIGNALS.has(signal);
  if (!Number.isInteger(code)) return false;
  if (platform === "win32") {
    const status = code >>> 0;
    if (status >= 0x80000000) return !WINDOWS_NOT_CRASHES.has(status);
    return code === 3 || code === 134;
  }
  return CRASH_EXIT_CODES.has(code);
}

const GPU_NAME = /\b(?:webgpu|cuda|cudnn|dawn|vulkan|d3d12|dxgi|metal|gpu)\b/i;
const GPU_TROUBLE = /\b(?:failed|failure|error|unavailable|unsupported|out of memory|lost|hung|removed|exceeds?)\b/i;
const DEVICE_LOST = /\bdevice (?:was |is )?(?:lost|hung|removed)\b/i;
// A model step that failed while running. The same step usually runs on the CPU.
const MODEL_RUN_FAILED = /\bOrtRun\b|\bnon-zero status code returned while running\b/i;
const NOT_THE_GPU = /\b(?:ENOENT|EACCES|EPERM|ENOSPC|checksum|sha256|download)\b/i;

function isGpuError(message) {
  const text = String(message || "");
  if (!text || NOT_THE_GPU.test(text)) return false;
  return DEVICE_LOST.test(text) || MODEL_RUN_FAILED.test(text) || (GPU_NAME.test(text) && GPU_TROUBLE.test(text));
}

// Follows a run's events for where the current step's models run. A step that
// says it is on the CPU has nothing to gain from a second try there; one that
// hasn't said yet might be on the GPU. Steps differ within one run.
function createGpuUse({ cpuOnly = false } = {}) {
  let stage = "";
  let device = "";
  return {
    see(event) {
      // Without CUDA, later steps can still run on WebGPU.
      if (event?.type === "runtime_fallback" && event.from !== "cuda") cpuOnly = true;
      if (event?.type !== "stage" || event.status === "failed") return;
      if (event.stage !== stage || event.status === "completed") device = "";
      stage = event.stage;
      if (event.device && event.status !== "completed") device = String(event.device).toLowerCase();
    },
    get possible() {
      return !cpuOnly && device !== "cpu";
    },
  };
}

module.exports = { createGpuUse, isGpuError, isNativeCrash };
