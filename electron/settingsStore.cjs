const fs = require("fs/promises");
const path = require("path");
const { normalizeFeedbackAsk } = require("../shared/feedbackAsk.js");

const SETTINGS_NAME = "settings.json";
const SETTINGS_RECOVERY_NAME = "settings-recovery.json";
const FOLDER_ACCESS_NOTICE_NAME = "folder-access-notice.json";
const CACHE_DIR_NAME = "Autochart Cache";
const CACHE_PATH_VERSION = 2;
const settingsWriteQueues = new Map();
const PATH_KEYS = new Set([
  "projectsFolder",
  "modelsFolder",
  "cacheParentFolder",
  "cacheFolder",
  "cloneHeroLibraryFolder",
  "rb3XboxLibraryFolder",
  "rb3Ps3LibraryFolder",
]);
const INTERNAL_SETTINGS_KEYS = new Set([
  "cachePathVersion",
  "legacyCacheFolder",
  "cacheMigrationTarget",
  "defaults",
]);
const READ_ONLY_SETTINGS_KEYS = new Set(["settingsRecovery", "folderAccessNotice", "pathDefaults", "homeFolder"]);
const EXPORT_FORMAT_IDS = new Set(["folder", "sng", "zip", "rb3-xbox360", "rb3-ps3", "rb4-ps4", "ghwtde"]);
const LIBRARY_SAVE_FORMAT_IDS = new Set(["folder", "sng", "rb3-xbox360", "rb3-ps3"]);

const DEFAULT_SETTINGS = {
  setupComplete: false,
  projectsFolder: "",
  modelsFolder: "",
  cacheParentFolder: "",
  cacheFolder: "",
  cachePathVersion: CACHE_PATH_VERSION,
  legacyCacheFolder: "",
  cloneHeroLibraryFolder: "",
  // Save to Rock Band 3: Xenia's or the Xbox 360's songs folder, and RPCS3's
  // (or a PS3's) Rock Band 3 USRDIR.
  rb3XboxLibraryFolder: "",
  rb3Ps3LibraryFolder: "",
  hardwareMode: "auto",
  updateChannel: "stable",
  theme: "system",
  // "system" follows the computer's language; or "en", "es", "pt-BR".
  language: "system",
  // Generator new projects start on; empty follows the catalog default.
  defaultGeneratorId: "",
  // Vocals model new projects start on; empty follows the first that can run.
  defaultVocalsGeneratorId: "",
  // Lists beta generators (drafting with the Inpaint model) in the model picker.
  fillInDrafts: false,
  // "Keep going" on the slow-separation offer: don't offer Fretformer 2 Lite again.
  liteOfferDeclined: false,
  // Keep the separated stems after their mel tables are stored (see engine/lib/onnx/melTables.mjs).
  keepStems: false,
  // Exports write each charted part's sound as its own stem file, and song.ogg
  // as the song minus them, so the games can mute a part on a miss (stemExport.cjs).
  exportStems: false,
  // Default Export target and default "Save to Clone Hero / YARG" target
  // (src/data/exportFormats.js ids).
  exportFormat: "folder",
  librarySaveFormat: "folder",
  // Once a day, look for a newer release (electron/appUpdates.cjs).
  checkForUpdates: true,
  // The one-time usage counts notice was answered (components/UsageNoticeSheet.jsx).
  usageNoticeSeen: false,
  // Send anonymous usage counts (electron/usageCounts.cjs); on once the
  // notice has been shown.
  shareUsageCounts: true,
  // The feedback ask's state (shared/feedbackAsk.js; the renderer reads and
  // writes it through the settings bridge).
  feedbackAsk: null,
};

function settingsPath(userDataPath) {
  return path.join(userDataPath, SETTINGS_NAME);
}

function settingsRecoveryPath(userDataPath) {
  return path.join(userDataPath, SETTINGS_RECOVERY_NAME);
}

function folderAccessNoticePath(userDataPath) {
  return path.join(userDataPath, FOLDER_ACCESS_NOTICE_NAME);
}

function normalizePathSetting(value, key) {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return normalizePathSetting(value[0], key);
  if (value && typeof value === "object") {
    if (value.settings && value.settings[key] != null) {
      return normalizePathSetting(value.settings[key], key);
    }
    if (Array.isArray(value.filePaths)) return normalizePathSetting(value.filePaths[0], key);
    for (const prop of ["path", "filePath", "folderPath", "folder", "value"]) {
      if (typeof value[prop] === "string") return value[prop].trim();
    }
    return "";
  }
  return String(value || "").trim();
}
function assertRendererSettingsPatch(patch) {
  const next = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
  const protectedKeys = [...PATH_KEYS, ...INTERNAL_SETTINGS_KEYS, ...READ_ONLY_SETTINGS_KEYS];
  if (protectedKeys.some((key) => Object.prototype.hasOwnProperty.call(next, key))) {
    throw new Error("Storage and internal settings can only be changed by Autochart.");
  }
  return next;
}


function normalizeSettings(settings = {}, defaults = {}) {
  const next = { ...DEFAULT_SETTINGS, ...defaults, ...settings };
  next.setupComplete = Boolean(next.setupComplete);
  const requestedHardwareMode = String(next.hardwareMode || "").toLowerCase();
  next.hardwareMode = requestedHardwareMode === "macos"
    ? "cpu"
    : requestedHardwareMode === "coreml"
      ? "webgpu"
      : ["auto", "cuda", "cpu", "webgpu"].includes(requestedHardwareMode)
        ? requestedHardwareMode
        : DEFAULT_SETTINGS.hardwareMode;
  next.updateChannel = ["stable", "beta", "experimental"].includes(next.updateChannel)
    ? next.updateChannel
    : DEFAULT_SETTINGS.updateChannel;
  next.theme = ["system", "light", "dark"].includes(next.theme) ? next.theme : DEFAULT_SETTINGS.theme;
  next.language = ["system", "en", "es", "pt-BR"].includes(next.language) ? next.language : DEFAULT_SETTINGS.language;
  next.exportFormat = EXPORT_FORMAT_IDS.has(next.exportFormat) ? next.exportFormat : DEFAULT_SETTINGS.exportFormat;
  next.librarySaveFormat = LIBRARY_SAVE_FORMAT_IDS.has(next.librarySaveFormat)
    ? next.librarySaveFormat
    : DEFAULT_SETTINGS.librarySaveFormat;
  // Older versions saved their model download source here, which would keep
  // them on that revision's files after an update.
  delete next.assetBaseUrl;
  next.defaultGeneratorId = String(next.defaultGeneratorId || "").trim();
  next.defaultVocalsGeneratorId = String(next.defaultVocalsGeneratorId || "").trim();
  next.fillInDrafts = next.fillInDrafts === true;
  next.liteOfferDeclined = next.liteOfferDeclined === true;
  next.keepStems = next.keepStems === true;
  next.exportStems = next.exportStems === true;
  next.checkForUpdates = next.checkForUpdates !== false;
  next.usageNoticeSeen = next.usageNoticeSeen === true;
  next.shareUsageCounts = next.shareUsageCounts !== false;
  next.feedbackAsk = normalizeFeedbackAsk(next.feedbackAsk);

  const storedVersion = Number(settings.cachePathVersion) || 0;
  const legacyCacheFolder = normalizePathSetting(settings.cacheFolder, "cacheFolder");
  const defaultCacheParent = normalizePathSetting(
    defaults.cacheParentFolder || defaults.cacheFolder,
    "cacheParentFolder"
  );
  const hasLegacyCache = storedVersion < CACHE_PATH_VERSION &&
    Object.prototype.hasOwnProperty.call(settings, "cacheFolder") &&
    Boolean(legacyCacheFolder);
  if (hasLegacyCache) {
    next.cacheParentFolder = legacyCacheFolder;
    next.cacheFolder = legacyCacheFolder;
    next.legacyCacheFolder = legacyCacheFolder;
    next.cacheMigrationTarget = path.join(legacyCacheFolder, CACHE_DIR_NAME);
    next.cachePathVersion = 1;
  } else {
    next.cacheParentFolder = normalizePathSetting(
      settings.cacheParentFolder || defaultCacheParent,
      "cacheParentFolder"
    );
    next.cacheFolder = next.cacheParentFolder
      ? path.join(next.cacheParentFolder, CACHE_DIR_NAME)
      : "";
    next.legacyCacheFolder = normalizePathSetting(
      settings.legacyCacheFolder,
      "legacyCacheFolder"
    );
    next.cacheMigrationTarget = "";
    next.cachePathVersion = CACHE_PATH_VERSION;
  }

  for (const key of PATH_KEYS) {
    if (key !== "cacheParentFolder" && key !== "cacheFolder") {
      next[key] = normalizePathSetting(next[key], key);
    }
  }
  return next;
}

async function readRecoveryNotice(userDataPath) {
  try {
    const raw = await fs.readFile(settingsRecoveryPath(userDataPath), "utf8");
    const notice = JSON.parse(raw);
    if (!notice || typeof notice !== "object" || typeof notice.backupPath !== "string") {
      throw new Error("Invalid settings recovery record.");
    }
    return {
      occurredAt: String(notice.occurredAt || ""),
      backupPath: notice.backupPath,
      message: "Autochart preserved an unreadable settings file and restored safe defaults.",
    };
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    console.error(`Could not read Autochart settings recovery record: ${error.message || error}`);
    return null;
  }
}

async function withRecoveryNotice(settings, userDataPath) {
  const settingsRecovery = await readRecoveryNotice(userDataPath);
  return settingsRecovery ? { ...settings, settingsRecovery } : settings;
}

// The one-time notice that Windows Controlled folder access moved the projects
// folder (electron/folderAccess.cjs writes the record; Settings shows it).
async function readFolderAccessNotice(userDataPath) {
  try {
    const raw = await fs.readFile(folderAccessNoticePath(userDataPath), "utf8");
    const notice = JSON.parse(raw);
    if (!notice || typeof notice !== "object" || typeof notice.folder !== "string") {
      throw new Error("Invalid folder access notice record.");
    }
    const ids = (value) => (Array.isArray(value) ? value.map(String) : []);
    return {
      occurredAt: String(notice.occurredAt || ""),
      fromFolder: String(notice.fromFolder || ""),
      folder: notice.folder,
      place: String(notice.place || ""),
      copied: ids(notice.copied),
      failed: ids(notice.failed),
      skipped: ids(notice.skipped),
    };
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    console.error(`Could not read Autochart folder access notice: ${error.message || error}`);
    return null;
  }
}

async function withFolderAccessNotice(settings, userDataPath) {
  const resolved = await settings;
  const folderAccessNotice = await readFolderAccessNotice(userDataPath);
  return folderAccessNotice ? { ...resolved, folderAccessNotice } : resolved;
}

async function writeFolderAccessNotice(userDataPath, notice) {
  await fs.mkdir(userDataPath, { recursive: true });
  const filePath = folderAccessNoticePath(userDataPath);
  const temporaryPath = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    await fs.writeFile(temporaryPath, `${JSON.stringify(notice, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await fs.rename(temporaryPath, filePath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true });
    throw error;
  }
}

async function preserveCorruptSettings(userDataPath, error) {
  const sourcePath = settingsPath(userDataPath);
  const stamp = new Date().toISOString().replace(/[^0-9A-Za-z]/g, "");
  const backupPath = path.join(
    userDataPath,
    `${SETTINGS_NAME}.corrupt-${stamp}-${process.pid}-${Math.random().toString(36).slice(2, 10)}`
  );
  try {
    await fs.rename(sourcePath, backupPath);
  } catch (renameError) {
    if (renameError?.code === "ENOENT") return readRecoveryNotice(userDataPath);
    throw new Error(`Could not preserve unreadable Autochart settings: ${renameError.message}`, {
      cause: renameError,
    });
  }

  const notice = {
    occurredAt: new Date().toISOString(),
    backupPath,
    reason: String(error?.message || "Settings JSON was invalid."),
  };
  const recoveryPath = settingsRecoveryPath(userDataPath);
  const temporaryPath = `${recoveryPath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    await fs.writeFile(temporaryPath, `${JSON.stringify(notice, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await fs.rename(temporaryPath, recoveryPath);
  } catch (writeError) {
    await fs.rm(temporaryPath, { force: true });
    throw new Error(
      `Settings were preserved at ${backupPath}, but the recovery record could not be written: ${writeError.message}`,
      { cause: writeError }
    );
  }
  console.error(`Unreadable Autochart settings were preserved at ${backupPath}.`);
  return readRecoveryNotice(userDataPath);
}

async function readSettings(userDataPath, defaults = {}) {
  let raw;
  try {
    raw = await fs.readFile(settingsPath(userDataPath), "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw new Error(`Could not read Autochart settings: ${error.message}`, { cause: error });
    }
    return withFolderAccessNotice(withRecoveryNotice(normalizeSettings({}, defaults), userDataPath), userDataPath);
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Settings must contain a JSON object.");
    }
    return withFolderAccessNotice(withRecoveryNotice(normalizeSettings(parsed, defaults), userDataPath), userDataPath);
  } catch (error) {
    const recovery = await preserveCorruptSettings(userDataPath, error);
    const next = normalizeSettings({}, defaults);
    return withFolderAccessNotice(recovery ? { ...next, settingsRecovery: recovery } : next, userDataPath);
  }
}

function withSettingsWriteLock(userDataPath, action) {
  const key = path.resolve(userDataPath);
  const previous = settingsWriteQueues.get(key) || Promise.resolve();
  const pending = previous.catch(() => {}).then(action);
  settingsWriteQueues.set(key, pending);
  return pending.finally(() => {
    if (settingsWriteQueues.get(key) === pending) settingsWriteQueues.delete(key);
  });
}

async function writeSettingsUnlocked(userDataPath, settings, defaults = {}) {
  await fs.mkdir(userDataPath, { recursive: true });
  const filePath = settingsPath(userDataPath);
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const persistedSettings = { ...settings };
  for (const key of READ_ONLY_SETTINGS_KEYS) delete persistedSettings[key];
  const next = normalizeSettings(persistedSettings, defaults);
  try {
    await fs.writeFile(tmpPath, JSON.stringify(next, null, 2));
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true });
    throw err;
  }
  return withRecoveryNotice(next, userDataPath);
}

async function updateSettings(userDataPath, patch, defaults = {}) {
  return withSettingsWriteLock(userDataPath, async () => {
    const current = await readSettings(userDataPath, defaults);
    return writeSettingsUnlocked(userDataPath, { ...current, ...patch }, defaults);
  });
}

async function resetPath(userDataPath, key, defaults = {}) {
  if (!PATH_KEYS.has(key)) throw new Error(`Unknown settings path: ${key}`);
  if (key === "cacheFolder" || key === "cacheParentFolder") {
    return updateSettings(
      userDataPath,
      {
        cacheParentFolder: defaults.cacheParentFolder || defaults.cacheFolder || "",
        cachePathVersion: CACHE_PATH_VERSION,
      },
      defaults
    );
  }
  return updateSettings(userDataPath, { [key]: defaults[key] || "" }, defaults);
}

async function markSetupComplete(userDataPath, defaults = {}) {
  return updateSettings(userDataPath, { setupComplete: true }, defaults);
}

async function dismissSettingsRecovery(userDataPath, defaults = {}) {
  await fs.rm(settingsRecoveryPath(userDataPath), { force: true });
  return readSettings(userDataPath, defaults);
}

async function dismissFolderAccessNotice(userDataPath, defaults = {}) {
  await fs.rm(folderAccessNoticePath(userDataPath), { force: true });
  return readSettings(userDataPath, defaults);
}

module.exports = {
  INTERNAL_SETTINGS_KEYS,
  assertRendererSettingsPatch,
  CACHE_DIR_NAME,
  CACHE_PATH_VERSION,
  DEFAULT_SETTINGS,
  FOLDER_ACCESS_NOTICE_NAME,
  PATH_KEYS,
  READ_ONLY_SETTINGS_KEYS,
  dismissFolderAccessNotice,
  dismissSettingsRecovery,
  normalizeSettings,
  readFolderAccessNotice,
  readSettings,
  resetPath,
  markSetupComplete,
  updateSettings,
  writeFolderAccessNotice,
};
