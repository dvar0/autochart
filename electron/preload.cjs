const { contextBridge, ipcRenderer, webFrame, webUtils } = require("electron");

// Electron prefixes errors from ipcRenderer.invoke with the channel name.
const IPC_ERROR_PREFIX = /^Error invoking remote method '[^']+': (?:Error: )?/;

function invoke(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args).catch((error) => {
    const clean = new Error(String(error?.message || error || "").replace(IPC_ERROR_PREFIX, ""));
    if (error?.code !== undefined) clean.code = error.code;
    else if (/audio is locked/i.test(clean.message)) clean.code = "RB_AUDIO_LOCKED";
    else if (clean.message.startsWith("FOLDER_ACCESS_BLOCKED")) clean.code = "FOLDER_ACCESS_BLOCKED";
    if (error?.logPath !== undefined) clean.logPath = error.logPath;
    throw clean;
  });
}

function selectedFilePath(file) {
  try {
    return webUtils.getPathForFile(file);
  } catch {
    return "";
  }
}

function selectedFileMetadata(file, extra = {}) {
  const filePath = selectedFilePath(file);
  if (!filePath) return null;
  return {
    path: filePath,
    name: file.name || "",
    mime: file.type || "application/octet-stream",
    size: Number(file.size) || 0,
    lastModified: Number(file.lastModified) || 0,
    ...extra,
  };
}

// A page closing its own window (window.close()) destroys the window without
// its "close" event, so the hold that saves pending edits never runs. Ask main
// to close it instead, as the title bar's X does. The page world reaches this
// listener through a DOM event.
const CLOSE_WINDOW_EVENT = "autochart:close-window";
document.addEventListener(CLOSE_WINDOW_EVENT, () => ipcRenderer.send("window:closeWindow"));
void webFrame.executeJavaScript(
  `window.close = () => document.dispatchEvent(new CustomEvent(${JSON.stringify(CLOSE_WINDOW_EVENT)}));`
).catch(() => {});

contextBridge.exposeInMainWorld("autochart", {
  platform: process.platform,
  releaseSmoke: {
    ping: () => invoke("releaseSmoke:ping"),
  },
  files: {
    registerGenerationInput: async (file) => {
      const source = selectedFileMetadata(file);
      return source
        ? invoke("files:registerGenerationInput", source)
        : null;
    },
    registerLibraryAsset: async (file, role) => {
      const source = selectedFileMetadata(file, { role });
      return source
        ? invoke("files:registerLibraryAsset", source)
        : null;
    },
    registerSongPackage: async (file) => {
      const source = selectedFileMetadata(file);
      return source
        ? invoke("files:registerSongPackage", source)
        : null;
    },
    registerRbContainer: async (file) => {
      const source = selectedFileMetadata(file);
      return source
        ? invoke("files:registerRbContainer", source)
        : null;
    },
  },
  window: {
    setFullscreen: (next) => invoke("window:setFullscreen", next),
    isFullscreen: () => invoke("window:isFullscreen"),
    onFullscreenChange: (callback) => {
      const listener = (_event, active) => callback(Boolean(active));
      ipcRenderer.on("window:fullscreen-changed", listener);
      return () => ipcRenderer.removeListener("window:fullscreen-changed", listener);
    },
    // Closing the window waits (a few seconds at most) for `flush`, which
    // saves edits still waiting on their autosave.
    onCloseRequest: (flush) => {
      const listener = (_event, requestId) => {
        Promise.resolve()
          .then(flush)
          .catch(() => {})
          .then(() => ipcRenderer.send("window:closeReady", requestId));
      };
      ipcRenderer.on("window:closeRequest", listener);
      return () => ipcRenderer.removeListener("window:closeRequest", listener);
    },
  },
  video: {
    chooseSavePath: (payload) => invoke("video:chooseSavePath", payload),
    beginEncode: (payload) => invoke("video:beginEncode", payload),
    writeVideoChunk: (payload) => invoke("video:writeVideoChunk", payload),
    getProgress: (payload) => invoke("video:getProgress", payload),
    finalizeMux: (payload) => invoke("video:finalizeMux", payload),
    cancelExport: (payload) => invoke("video:cancelExport", payload),
    showInFolder: (payload) => invoke("video:showInFolder", payload),
  },
  library: {
    isAvailable: () => true,
    saveSong: (payload) => invoke("library:saveSong", payload),
    patchSong: (payload) => invoke("library:patchSong", payload),
    mixSongStems: (payload) => invoke("library:mixSongStems", payload),
    inspectRbContainer: (payload) => invoke("library:inspectRbContainer", payload),
    extractRbSong: (payload) => invoke("library:extractRbSong", payload),
    extractSongPackageFile: (payload) => invoke("library:extractSongPackageFile", payload),
    listSongs: () => invoke("library:listSongs"),
    getSong: (id) => invoke("library:getSong", id),
    getProjectDeletionDetails: (id) =>
      invoke("library:getProjectDeletionDetails", id),
    trashProject: (payload) => invoke("library:trashProject", payload),
    getAssetUrl: (songId, fileName) =>
      invoke("library:getAssetUrl", { songId, fileName }),
    prepareVideoPreview: (source) => invoke("library:prepareVideoPreview", source),
    getAssetSource: (songId, fileName) =>
      invoke("library:getAssetSource", { songId, fileName }),
    exportSong: (payload) => invoke("library:exportSong", payload),
    exportSongRb3: (payload) => invoke("library:exportSongRb3", payload),
    exportSongsRb3Pack: (payload) => invoke("library:exportSongsRb3Pack", payload),
    cancelRb3Pack: () => invoke("library:cancelRb3Pack"),
    onRb3PackProgress: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("library:rb3PackProgress", listener);
      return () => ipcRenderer.removeListener("library:rb3PackProgress", listener);
    },
    chooseExportFolder: (labels) => invoke("library:chooseExportFolder", labels),
    exportSongToChosenFolder: (payload) => invoke("library:exportSongToChosenFolder", payload),
    saveSongToCloneHeroLibrary: (payload) =>
      invoke("library:saveSongToCloneHeroLibrary", payload),
    saveSongToRb3Library: (payload) => invoke("library:saveSongToRb3Library", payload),
  },
  settings: {
    isAvailable: () => true,
    get: () => invoke("settings:get"),
    dismissRecovery: () => invoke("settings:dismissRecovery"),
    dismissFolderAccessNotice: () => invoke("settings:dismissFolderAccessNotice"),
    update: (patch) => invoke("settings:update", patch),
    chooseProjectsFolder: (labels) => invoke("settings:chooseProjectsFolder", labels),
    chooseModelsFolder: (labels) => invoke("settings:chooseModelsFolder", labels),
    chooseCacheFolder: (labels) => invoke("settings:chooseCacheFolder", labels),
    chooseCloneHeroLibraryFolder: (labels) =>
      invoke("settings:chooseCloneHeroLibraryFolder", labels),
    chooseRb3LibraryFolder: (format, labels) =>
      invoke("settings:chooseRb3LibraryFolder", format, labels),
    clearCloneHeroLibraryFolder: () =>
      invoke("settings:clearCloneHeroLibraryFolder"),
    resetPath: (key) => invoke("settings:resetPath", key),
    markSetupComplete: () => invoke("settings:markSetupComplete"),
    openPath: (key) => invoke("settings:openPath", key),
    clearCache: (expectedPath) => invoke("settings:clearCache", expectedPath),
  },
  notices: {
    open: (key) => invoke("notices:open", key),
  },
  folderAccess: {
    // Opens Windows Security's Controlled folder access page (fixed URL in
    // the main process; the page never sends one).
    openProtectionSettings: () => invoke("folderAccess:openProtectionSettings"),
  },
  updates: {
    isAvailable: () => true,
    get: () => invoke("updates:get"),
    check: () => invoke("updates:check"),
    download: () => invoke("updates:download"),
    image: () => invoke("updates:image"),
    install: () => invoke("updates:install"),
    dismiss: () => invoke("updates:dismiss"),
    markAnnounced: () => invoke("updates:markAnnounced"),
    markWhatsNewSeen: () => invoke("updates:markWhatsNewSeen"),
    openPage: () => invoke("updates:openPage"),
    onState: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("updates:state", listener);
      return () => ipcRenderer.removeListener("updates:state", listener);
    },
  },
  modelSetup: {
    isAvailable: () => true,
    scan: (options) => invoke("modelSetup:scan", { fresh: Boolean(options?.fresh) }),
    install: (packId) => invoke("modelSetup:install", typeof packId === "string" ? packId : ""),
    remove: (request) => invoke("modelSetup:remove", typeof request === "string" ? request : String(request?.packId || "")),
    onInstallEvent: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("modelSetup:installEvent", listener);
      return () => ipcRenderer.removeListener("modelSetup:installEvent", listener);
    },
  },
  lyrics: {
    isAvailable: () => true,
    request: (name, params) => invoke("lyrics:request", name, params),
    toRomaji: (text) => invoke("lyrics:toRomaji", text),
  },
  hardware: {
    isAvailable: () => true,
    probe: () => invoke("hardware:probe"),
  },
  // Usage counts from the page: one payload, fire and forget; the main
  // process checks the gate (electron/usageCounts.cjs).
  usage: {
    count: (payload) => {
      try {
        ipcRenderer.send("usage:count", payload);
      } catch {
        // Counting is best-effort.
      }
    },
  },
  // In-app feedback: one message at a time; the main process checks the
  // payload and sends it (electron/feedback.cjs).
  feedback: {
    isAvailable: () => true,
    send: (payload) => invoke("feedback:send", payload),
  },
  engine: {
    isAvailable: () => true,
    getManifest: () => invoke("engine:getManifest"),
    generateChart: (payload) => invoke("engine:generateChart", payload),
    inpaintChart: (payload) => invoke("engine:inpaintChart", payload),
    alignLyrics: (payload) => invoke("engine:alignLyrics", payload),
    cancelJob: (payload) => invoke("engine:cancelJob", payload),
    keepAwake: (on) => invoke("engine:keepAwake", Boolean(on)),
    prepareDemucs: (payload) => invoke("engine:prepareDemucs", payload),
    readDemucsStem: (payload) => invoke("engine:readDemucsStem", payload),
    readEngineCacheUrl: (payload) => invoke("engine:engineCacheUrl", payload),
    decodeAudioWindow: (payload) => invoke("engine:decodeAudioWindow", payload),
    cancelAudioWindows: (payload) => invoke("engine:cancelAudioWindows", payload),
    seedSeparation: (payload) => invoke("engine:seedSeparation", payload),
    onJobEvent: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on("engine:jobEvent", listener);
      return () => ipcRenderer.removeListener("engine:jobEvent", listener);
    },
  },
});
