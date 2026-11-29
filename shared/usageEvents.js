// The usage counts Autochart may send, and the fields each one may carry
// besides the common ones every count has. Shared by the browser version
// (src/web/usageCounts.js), the desktop app (electron/usageCounts.cjs) and
// the server that adds them up (cloudflare/usage-counts/worker.js), which
// drops anything not listed here. docs/privacy.md lists the same events in
// words: change both together.
// Old rows have no `app` field: they are the browser version. Desktop rows
// also carry `arch`; browser/device stay web-only.
export const COMMON_FIELDS = Object.freeze(["app", "version", "os", "arch", "browser", "device"]);

export const USAGE_EVENTS = Object.freeze({
  // Once per browser per UTC day, and once per desktop install per UTC day.
  active: [],
  generate_started: ["model", "difficulty", "part"],
  generate_finished: ["model", "difficulty", "part", "engine", "minutes", "length"],
  generate_failed: ["model", "difficulty", "part", "engine", "stage", "reason", "format"],
  inpaint_finished: ["model", "part", "difficulty", "engine", "minutes"],
  inpaint_failed: ["model", "part", "difficulty", "engine", "stage", "reason"],
  run_interrupted: ["kind", "model", "part", "stage", "engine", "length", "how"],
  exported: ["format", "parts"],
  take_exported: ["part", "difficulty", "source", "model"],
  edit_saved: ["part", "difficulty", "changes", "source", "model"],
  vocals_lyrics: ["kind", "language", "lyrics"],
  model_downloaded: ["model"],
  lite_offered: [],
  lite_switched: [],
  lite_declined: [],
});

// Every value is a short lowercase word, range or version: "webgpu", "2-5",
// "20+", "fretformer.v2-onnx", "0.2.0".
export const FIELD_VALUE = /^[a-z0-9][a-z0-9._+-]{0,39}$/;
