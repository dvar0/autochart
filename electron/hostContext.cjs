const fsSync = require("fs");
const path = require("path");

const settingsStore = require("./settingsStore.cjs");
const libraryStore = require("./libraryStore.cjs");

function resolveValue(value) {
  return typeof value === "function" ? value() : value;
}

function createHostContext({
  userDataPath,
  documentsPath,
  homePath,
  appDataPath,
  localAppDataPath,
  xdgCachePath,
  xdgDataPath,
  platform = process.platform,
}) {
  function userDataPathFn() {
    return resolveValue(userDataPath);
  }

  function appDocumentsPath() {
    return path.join(resolveValue(documentsPath), "Autochart");
  }

  function localAppDataRoot() {
    return resolveValue(localAppDataPath) || process.env.LOCALAPPDATA || resolveValue(userDataPath);
  }

  // The Windows default since the LocalAppData move: outside the folders
  // Controlled folder access protects.
  function localProjectsFolder() {
    return path.join(localAppDataRoot(), "Autochart", "Projects");
  }

  // An existing install keeps its library: while the old Documents projects
  // folder still holds projects, it stays the default for settings files that
  // never saved a projectsFolder. Checked once per process; a folder that
  // appears later is picked up on the next launch.
  let legacyProjectsFolderCache = null;
  function legacyProjectsFolder() {
    if (platform !== "win32") return "";
    if (legacyProjectsFolderCache === null) {
      let found = "";
      const legacy = path.join(appDocumentsPath(), "Projects");
      try {
        const entries = fsSync.readdirSync(legacy, { withFileTypes: true });
        if (entries.some((entry) => entry.isDirectory())) found = legacy;
      } catch {
        // Missing or unreadable: no existing library to preserve.
      }
      legacyProjectsFolderCache = found;
    }
    return legacyProjectsFolderCache;
  }

  function resolveDefaultSettings() {
    const home = resolveValue(homePath);
    const localAppData = localAppDataRoot();
    const roamingAppData = process.env.APPDATA || resolveValue(appDataPath);
    if (platform === "win32") {
      const cacheParentFolder = path.join(localAppData, "Autochart", "Cache");
      return {
        projectsFolder: legacyProjectsFolder() || localProjectsFolder(),
        modelsFolder: path.join(localAppData, "Autochart", "Models"),
        cacheParentFolder,
        cacheFolder: path.join(cacheParentFolder, settingsStore.CACHE_DIR_NAME),
        cloneHeroLibraryFolder: "",
      };
    }
    if (platform === "darwin") {
      const cacheParentFolder = path.join(home, "Library", "Caches", "Autochart");
      return {
        projectsFolder: path.join(appDocumentsPath(), "Projects"),
        modelsFolder: path.join(home, "Library", "Application Support", "Autochart", "Models"),
        cacheParentFolder,
        cacheFolder: path.join(cacheParentFolder, settingsStore.CACHE_DIR_NAME),
        cloneHeroLibraryFolder: "",
      };
    }
    const cacheParentFolder = path.join(
      resolveValue(xdgCachePath) || process.env.XDG_CACHE_HOME || path.join(home, ".cache"),
      "autochart"
    );
    return {
      projectsFolder: path.join(appDocumentsPath(), "Projects"),
      modelsFolder: path.join(
        resolveValue(xdgDataPath) || process.env.XDG_DATA_HOME || path.join(home, ".local", "share"),
        "autochart",
        "models"
      ),
      cacheParentFolder,
      cacheFolder: path.join(cacheParentFolder, settingsStore.CACHE_DIR_NAME),
      cloneHeroLibraryFolder: "",
    };
  }

  async function readSettings() {
    return settingsStore.readSettings(resolveValue(userDataPath), resolveDefaultSettings());
  }

  async function updateSettings(patch) {
    return settingsStore.updateSettings(resolveValue(userDataPath), patch, resolveDefaultSettings());
  }

  async function dismissSettingsRecovery() {
    return settingsStore.dismissSettingsRecovery(
      resolveValue(userDataPath),
      resolveDefaultSettings()
    );
  }

  async function dismissFolderAccessNotice() {
    return settingsStore.dismissFolderAccessNotice(
      resolveValue(userDataPath),
      resolveDefaultSettings()
    );
  }

  function settingsWithDefaults(settings) {
    return {
      ...settings,
      defaults: resolveDefaultSettings(),
    };
  }

  async function libraryContext() {
    const settings = await readSettings();
    return {
      userDataPath: resolveValue(userDataPath),
      projectsFolder: settings.projectsFolder,
      cacheFolder: settings.cacheFolder,
      legacyCacheFolder: settings.legacyCacheFolder,
    };
  }

  return {
    userDataPath: userDataPathFn,
    readSettings,
    updateSettings,
    dismissSettingsRecovery,
    dismissFolderAccessNotice,
    settingsWithDefaults,
    resolveDefaultSettings,
    localProjectsFolder,
    libraryContext,
    appDocumentsPath,
    settingsStore,
    libraryStore,
  };
}

module.exports = { createHostContext };
