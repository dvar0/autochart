// Sending in-app feedback (Help and feedback → Send feedback, or the corner
// ask). Desktop: one message through the preload bridge; the main process
// checks it and sends it (electron/feedback.cjs). Browser version:
// POST /api/feedback, which the app's Worker forwards to the usage-counts
// Worker. Unlike usage counts, feedback is a direct request by the person,
// so it never depends on the counts switch. docs/privacy.md lists what goes.
import { getAutochartBridge, isWebApp } from "./runtimeBridge.js";
import { currentLanguage } from "../i18n/index.js";

const WEB_ENDPOINT = "/api/feedback";
// The browser build's own version (vite.web.config.js); the desktop app's
// version comes from the main process instead.
const WEB_VERSION = typeof __AUTOCHART_VERSION__ === "string" ? __AUTOCHART_VERSION__ : "";

// Sends one message. `includeSystem` adds the running version and OS (the
// sheet's switch); `version` is the caller's copy, used on the web.
export async function sendFeedback({ kind, text, contact = "", includeSystem = true, version = "" }) {
  const contactText = String(contact || "").trim();
  const lang = currentLanguage().toLowerCase();
  const bridge = getAutochartBridge();
  if (!isWebApp() && bridge?.feedback?.send) {
    return bridge.feedback.send({ kind, text, contact: contactText, lang, withSystem: includeSystem === true });
  }
  const body = { kind, text, client: "web", lang };
  if (contactText) body.contact = contactText;
  if (includeSystem) {
    const appVersion = version || WEB_VERSION;
    if (appVersion) body.version = appVersion;
    body.os = "browser";
  }
  try {
    const res = await fetch(WEB_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status === 204) return { ok: true };
    return { ok: false, status: res.status };
  } catch (error) {
    return { ok: false, error: String(error?.message || error || "network") };
  }
}
