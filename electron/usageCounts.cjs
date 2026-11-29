// Desktop usage counts: the same anonymous events the browser version sends
// (shared/usageEvents.js), added to per-day totals on the server; single
// events are never stored. docs/privacy.md lists every event and field.
//
// Nothing is sent until the one-time notice was answered (usageNoticeSeen)
// and while Settings > Help improve Autochart is on (shareUsageCounts), and
// a packaged release-smoke run or an unpackaged development build sends
// nothing at all unless AUTOCHART_COUNTS_URL names an endpoint. Sending is
// fire-and-forget: never awaited, never retried, a failed count changes
// nothing. Runs cut short by quit or crash leave a small note in userData
// (usage-runs.json, only what the count would send) that the next start
// counts as interrupted and deletes; the last counted day for `active` lives
// in usage-state.json next to it.
const fsSync = require("fs");
const path = require("path");

const DEFAULT_ENDPOINT = "https://app.autochart.org/api/count";
const RUNS_NAME = "usage-runs.json";
const STATE_NAME = "usage-state.json";
const ACTIVE_INTERVAL_MS = 60 * 60 * 1000;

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

function archName(arch = process.arch) {
  return arch === "x64" || arch === "arm64" ? arch : "";
}

// Writes go through temp + rename so a crash can't leave half a file; every
// error is ignored (a lost note or day only loses one count).
function writeJsonAtomic(filePath, value) {
  const temporary = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
    fsSync.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
    fsSync.renameSync(temporary, filePath);
    return true;
  } catch {
    try { fsSync.rmSync(temporary, { force: true }); } catch { /* Nothing to clean up. */ }
    return false;
  }
}

function readJson(filePath) {
  try {
    return JSON.parse(fsSync.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function removeFile(filePath) {
  try {
    fsSync.rmSync(filePath, { force: true });
  } catch {
    // Nothing to clean up.
  }
}

let eventsPromise = null;
function loadEvents() {
  eventsPromise ||= import("../shared/usageEvents.js");
  return eventsPromise;
}

let fieldsPromise = null;
function loadFields() {
  fieldsPromise ||= import("../shared/usageFields.js");
  return fieldsPromise;
}

// Builds one desktop counts sender. `options` exists so the tests can run the
// gate without Electron: settings (read fresh each count), fetchImpl, the
// endpoint, whether sending is allowed at all, and the userData folder.
function createUsageCounts(options = {}) {
  const electron = electronApi();
  const envEndpoint = process.env.AUTOCHART_COUNTS_URL;
  const state = {
    // An empty AUTOCHART_COUNTS_URL disables; the default endpoint is used
    // when the variable isn't set.
    endpoint: options.endpoint != null ? options.endpoint : envEndpoint != null ? envEndpoint : DEFAULT_ENDPOINT,
    version: options.version || (electron.app ? electron.app.getVersion() : ""),
    os: options.os || osName(),
    arch: options.arch != null ? options.arch : archName(),
    // Packaged runs only (release smoke is packaged too and stays out), or
    // the counts endpoint the environment names for testing a dev build.
    allowed: options.allowed != null
      ? options.allowed
      : Boolean(process.env.AUTOCHART_COUNTS_URL) || Boolean(electron.app?.isPackaged && !options.releaseSmoke),
    readSettings: options.readSettings || (async () => ({})),
    fetchImpl: options.fetchImpl || ((...args) => {
      const { net } = electronApi();
      if (!net?.fetch) return Promise.reject(new Error("No transport for usage counts."));
      return net.fetch(...args);
    }),
    userDataPath: options.userDataPath || (electron.app ? electron.app.getPath("userData") : ""),
    now: options.now || (() => new Date().toISOString().slice(0, 10)),
  };

  let eventsCache = null;
  let timer = null;

  // The full gate, shared by every count: where to send, whether this run
  // may send at all, and what the person chose. A closed gate remembers
  // nothing either.
  async function gate() {
    if (!state.endpoint || !state.allowed) return null;
    let settings = null;
    try {
      settings = await state.readSettings();
    } catch {
      return null;
    }
    if (!settings || settings.usageNoticeSeen !== true || settings.shareUsageCounts === false) return null;
    return settings;
  }

  async function count(event, fields = {}) {
    if (!await gate()) return;
    if (!eventsCache) {
      try {
        eventsCache = await loadEvents();
      } catch {
        return;
      }
    }
    // hasOwn, so a name borrowed from Object.prototype ("constructor", sent
    // by a broken caller) counts nothing instead of throwing.
    const events = eventsCache?.USAGE_EVENTS;
    if (!events || !Object.hasOwn(events, event)) return;
    const allowedFields = events[event];
    const body = {
      event,
      app: "desktop",
      version: state.version,
      os: state.os,
      ...(state.arch ? { arch: state.arch } : {}),
    };
    for (const key of allowedFields) {
      const value = String(fields[key] ?? "").toLowerCase();
      if (eventsCache.FIELD_VALUE.test(value)) body[key] = value;
    }
    try {
      state.fetchImpl(state.endpoint, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "text/plain" },
      }).catch(() => {});
    } catch {
      // Counting is best-effort.
    }
  }

  async function countActiveDay() {
    if (!await gate()) return;
    const today = state.now();
    const statePath = path.join(state.userDataPath, STATE_NAME);
    const saved = readJson(statePath);
    if (saved && saved.day === today) return;
    if (!writeJsonAtomic(statePath, { day: today })) return;
    count("active");
  }

  // Runs still noted when the app starts were cut short by a quit or crash.
  async function countInterruptedRuns() {
    if (!state.userDataPath) return;
    const runsPath = path.join(state.userDataPath, RUNS_NAME);
    const saved = readJson(runsPath);
    if (!saved || typeof saved !== "object") return;
    removeFile(runsPath);
    for (const note of Object.values(saved)) {
      if (!note || typeof note !== "object") continue;
      count("run_interrupted", {
        kind: note.kind === "inpaint" ? "inpaint" : "generate",
        model: note.model,
        part: note.part,
        stage: note.stage,
        engine: note.engine,
        length: note.length,
        how: "closed",
      });
    }
  }

  function runsPath() {
    return path.join(state.userDataPath, RUNS_NAME);
  }

  // Keeps a run's note fresh while it works. Writes nothing when this run
  // could never send (a dev build with no endpoint): the notes would only
  // pile up.
  function noteRun(jobId, note) {
    if (!state.endpoint || !state.allowed || !state.userDataPath || !jobId || !note) return;
    const saved = readJson(runsPath());
    const next = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    next[jobId] = note;
    writeJsonAtomic(runsPath(), next);
  }

  function forgetRun(jobId) {
    if (!state.userDataPath || !jobId) return;
    const saved = readJson(runsPath());
    if (!saved || !Object.prototype.hasOwnProperty.call(saved, jobId)) return;
    delete saved[jobId];
    if (Object.keys(saved).length) writeJsonAtomic(runsPath(), saved);
    else removeFile(runsPath());
  }

  // A model pack finished downloading (files actually fetched): one count
  // per chart-model generator in it, named like the browser's.
  async function modelPack(generatorIds) {
    if (!Array.isArray(generatorIds) || !generatorIds.length) return;
    const { modelName } = await loadFields();
    for (const generatorId of [...new Set(generatorIds.map(String).filter(Boolean))]) {
      count("model_downloaded", { model: modelName(generatorId) });
    }
  }

  // What an export counted as: one `exported`, then one `take_exported` per
  // filled slot, decided from the same slots the export writes.
  async function recordExport(record, format) {
    if (!record) return;
    const { exportCounts } = await loadFields();
    const counts = exportCounts(record, { format });
    count("exported", counts.exported);
    for (const take of counts.takes) count("take_exported", take);
  }

  function start() {
    void countActiveDay();
    void countInterruptedRuns();
    if (!timer) {
      timer = setInterval(() => void countActiveDay(), ACTIVE_INTERVAL_MS);
      timer.unref?.();
    }
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  // A settings write just landed (the notice answered, the switch flipped):
  // the day counts right away, not on the next hour tick.
  function onSettingsChanged() {
    void countActiveDay();
  }

  return { count, countActiveDay, countInterruptedRuns, noteRun, forgetRun, modelPack, recordExport, start, stop, onSettingsChanged };
}

// The app's instance, created by main.cjs once Electron is ready; engine and
// installer modules reach it here. Unset (tests, plain node) means nothing
// anywhere counts.
let active = null;

module.exports = {
  createUsageCounts,
  setActive(instance) {
    active = instance;
  },
  usage() {
    return active;
  },
};
