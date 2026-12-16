"use strict";

// Native ONNX runtime load failures on Windows are usually a missing or
// outdated Visual C++ runtime DLL (for example msvcp140_atomic_wait.dll on
// Windows 10): Node reports "A dynamic link library (DLL) initialization
// routine failed" or an ERR_DLOPEN_FAILED module-load error. Classify only
// those specific native-load failures; an unrelated engine error or exit code
// must never be blamed on the runtime.
const ENGINE_WINDOWS_VC_RUNTIME = "ENGINE_WINDOWS_VC_RUNTIME";
const WINDOWS_VC_RUNTIME_FAILURE =
  "Autochart's engine couldn't start because a Microsoft Visual C++ runtime file is missing or failed to load. " +
  "Install or repair the latest Microsoft Visual C++ Redistributable (x64), then try again.";
const RUNTIME_HINT = /(?:\bmsvcp140(?:_[a-z0-9_]+)?\.dll\b|\bvcruntime140(?:_1)?\.dll\b|\bonnxruntime(?:_binding\.node|\.dll)\b|\bonnxruntime-node\b)/i;

function runtimeFailureText(error, extra) {
  if (error?.code === ENGINE_WINDOWS_VC_RUNTIME) return "";
  return [
    error?.code ? String(error.code) : "",
    error?.message ? String(error.message) : typeof error === "string" ? error : "",
    extra?.stderr ? String(extra.stderr) : "",
  ].filter(Boolean).join("\n");
}

function classifyEngineRuntimeError(error, { stderr = "" } = {}) {
  if (error?.code === ENGINE_WINDOWS_VC_RUNTIME) return { code: ENGINE_WINDOWS_VC_RUNTIME };
  const text = runtimeFailureText(error, { stderr });
  if (!text) return null;
  const dlopen = /(?:^|\W)ERR_DLOPEN_FAILED(?:\W|$)/.test(text);
  const hint = RUNTIME_HINT.test(text);
  const dllInit = /(?:dynamic link library(?:\s*\(DLL\))?|DLL) initialization routine failed/i.test(text);
  const missingModule = /(?:the )?specified module could not be found|module could not be found/i.test(text);
  const entryPoint = /procedure entry point .+ could not be located in the dynamic link library/i.test(text);
  const badImage = /is not a valid Win32 application|could not be located in the dynamic link library/i.test(text);
  if (dllInit) return { code: ENGINE_WINDOWS_VC_RUNTIME };
  if (entryPoint) return { code: ENGINE_WINDOWS_VC_RUNTIME };
  if ((dlopen || hint) && (missingModule || badImage)) return { code: ENGINE_WINDOWS_VC_RUNTIME };
  if (hint && /0xc000007b|status_dll_not_found|status_entrypoint_not_found/i.test(text)) {
    return { code: ENGINE_WINDOWS_VC_RUNTIME };
  }
  return null;
}

module.exports = {
  ENGINE_WINDOWS_VC_RUNTIME,
  WINDOWS_VC_RUNTIME_FAILURE,
  classifyEngineRuntimeError,
};
