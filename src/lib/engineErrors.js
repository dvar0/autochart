import { t } from "../i18n/index.js";

export const ENGINE_WINDOWS_VC_RUNTIME = "ENGINE_WINDOWS_VC_RUNTIME";

function runtimeFailureLogPath(source) {
  if (source.logPath) return String(source.logPath);
  const message = String(source.message || "");
  const marker = " See ";
  const index = message.lastIndexOf(marker);
  if (index >= 0) {
    return message.slice(index + marker.length).replace(/\.$/, "");
  }
  return t("the engine log");
}

// Turns an engine failure into the text the person sees. Only the specific
// Windows C++ runtime load failure is translated here; other engine errors
// keep their own message untouched.
export function engineFailureMessage(error, fallback = "") {
  const source = error && typeof error === "object" ? error : { message: error };
  const message = String(source.message || "");
  const runtimeFailure = source.code === ENGINE_WINDOWS_VC_RUNTIME ||
    source.errorCode === ENGINE_WINDOWS_VC_RUNTIME ||
    /Microsoft Visual C\+\+ runtime file is missing or failed to load/i.test(message);
  if (runtimeFailure) {
    return t(
      "Autochart's engine couldn't start because a Microsoft Visual C++ runtime file is missing or failed to load. Install or repair the latest Microsoft Visual C++ Redistributable (x64), then try again. Log: {log}",
      { log: runtimeFailureLogPath(source) }
    );
  }
  return String(message || fallback || t("Generation failed."));
}
