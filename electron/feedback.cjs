// In-app feedback (Help and feedback → Send feedback): one message at a time
// to the usage-counts Worker's /api/feedback, sent from the main process
// through the preload bridge. Unlike the usage counts, feedback is a direct
// request by the person, so it never depends on the counts switch.
//
// The endpoint defaults to https://app.autochart.org/api/feedback;
// AUTOCHART_FEEDBACK_URL overrides it (an empty value disables sending).
// Unpackaged development builds with no override don't post anywhere: the
// message is logged and reported as sent, so the UI can be tried without
// touching the real server. docs/privacy.md says what is sent.
const { FIELD_VALUE } = require("../shared/usageEvents.js");

const DEFAULT_ENDPOINT = "https://app.autochart.org/api/feedback";
const KINDS = new Set(["idea", "problem", "other"]);
const MAX_TEXT = 4000;
const MAX_CONTACT = 200;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

// Electron is only there in the app; plain node (the tests) gets nothing.
function electronApi() {
  try {
    const api = require("electron");
    return api && typeof api === "object" ? api : {};
  } catch {
    return {};
  }
}

function osName(platform = process.platform) {
  return { win32: "windows", darwin: "mac", linux: "linux" }[platform] || platform || "other";
}

// Builds one feedback sender. `options` exists so the tests can run without
// Electron: the endpoint, the version and os to report, whether unpackaged
// builds only log, and the transport.
function createFeedback(options = {}) {
  const electron = electronApi();
  const envEndpoint = process.env.AUTOCHART_FEEDBACK_URL;
  const state = {
    endpoint: options.endpoint != null ? options.endpoint : envEndpoint != null ? envEndpoint : DEFAULT_ENDPOINT,
    version: options.version || (electron.app ? electron.app.getVersion() : ""),
    os: options.os || osName(),
    // Unpackaged builds only send when the environment names an endpoint.
    devLocal: options.devLocal != null
      ? options.devLocal
      : !electron.app?.isPackaged && !process.env.AUTOCHART_FEEDBACK_URL,
    fetchImpl: options.fetchImpl || ((...args) => {
      const { net } = electronApi();
      if (!net?.fetch) return Promise.reject(new Error("No transport for feedback."));
      return net.fetch(...args);
    }),
  };

  // The renderer's payload, checked here too: kind, text, contact, lang and
  // whether to include the version and system. Version and os come from this
  // process, never from the page.
  function checkPayload(payload) {
    const data = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    const kind = data.kind;
    if (typeof kind !== "string" || !KINDS.has(kind)) return null;
    const text = typeof data.text === "string" ? data.text.trim() : "";
    if (!text || text.length > MAX_TEXT) return null;
    let contact = "";
    if (data.contact != null && data.contact !== "") {
      if (typeof data.contact !== "string") return null;
      contact = data.contact.trim();
      if (!contact || contact.length > MAX_CONTACT || CONTROL_CHARS.test(contact)) return null;
    }
    let lang = "";
    if (data.lang != null && data.lang !== "") {
      if (typeof data.lang !== "string" || !FIELD_VALUE.test(data.lang)) return null;
      lang = data.lang;
    }
    return { kind, text, contact, lang, withSystem: data.withSystem === true };
  }

  async function send(payload) {
    const fields = checkPayload(payload);
    if (!fields) return { ok: false, error: "invalid" };
    const body = { kind: fields.kind, text: fields.text, client: "desktop", lang: fields.lang };
    if (fields.contact) body.contact = fields.contact;
    if (fields.withSystem) {
      if (state.version) body.version = state.version;
      body.os = state.os;
    }
    if (state.devLocal) {
      console.log(`[feedback] (dev build, not sent) ${fields.kind}: ${fields.text}${fields.contact ? ` (reply to ${fields.contact})` : ""}`);
      return { ok: true, dev: true };
    }
    // An empty AUTOCHART_FEEDBACK_URL turns sending off.
    if (!state.endpoint) return { ok: false, error: "disabled" };
    try {
      const res = await state.fetchImpl(state.endpoint, {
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

  return { send };
}

// The app's instance, created by main.cjs once Electron is ready. Unset
// (tests, plain node) means nothing anywhere sends.
let active = null;

module.exports = {
  createFeedback,
  setActive(instance) {
    active = instance;
  },
  feedback() {
    return active;
  },
};
