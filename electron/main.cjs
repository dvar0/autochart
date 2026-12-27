const { app, BrowserWindow, Menu, ipcMain, dialog, powerSaveBlocker, protocol, screen, shell } = require("electron");
const { installWindowFit } = require("./windowFit.cjs");
const { holdCloseForSaves, registerCloseGuardIpc } = require("./closeGuard.cjs");
const fs = require("fs/promises");
const fsSync = require("fs");
const path = require("path");
const { fileURLToPath } = require("url");
const libraryStore = require("./libraryStore.cjs");
const engineManager = require("./engineManager.cjs");
const { persistGeneratedTake, songSectionsWanted } = require("./generatedTake.cjs");
const hardwareProbe = require("./hardwareProbe.cjs");
const modelManager = require("./modelManager.cjs");
const settingsStore = require("./settingsStore.cjs");
const assetInstaller = require("./assetInstaller.cjs");
const runtimeSelection = require("./runtimeSelection.cjs");
const { createHostContext } = require("./hostContext.cjs");
const cacheOwnership = require("./cacheOwnership.cjs");
const { migrateLegacyCache } = require("./cacheMigration.cjs");
const { FileCapabilityRegistry } = require("./fileCapabilities.cjs");
const { resolveLibrarySavePayload } = require("./libraryPayload.cjs");
const { mixStemFiles, MAX_MIX_SOURCES } = require("./stemExport.cjs");
const rbImport = require("./rbImport.cjs");
const rbExport = require("./rbExport.cjs");
const { prepareVideoPreview, getVideoPreviewSource, cancelPreviewsUnderPath } = require("./videoPreview.cjs");
const {
  MEDIA_SCHEME,
  createMediaProtocolHandler,
  mediaAssetUrl,
} = require("./mediaProtocol.cjs");
const { normalizeMediaAssetRole, assertMediaAssetMetadata, mimeFromMediaFileName } = require("./mediaAssetPolicy.cjs");
const { safeFolderName, strictChildPath } = require("./pathSafety.cjs");
const { extractSngFile, readSngFileIndex } = require("./sngFile.cjs");
const {
  RELEASE_SMOKE_CHANNEL,
  createReleaseSmokePingHandler,
  resolveReleaseSmokePaths,
  waitForReleaseSmokeRenderer,
} = require("./releaseSmoke.cjs");
const { resolveNoticePath } = require("./noticePaths.cjs");
const folderAccess = require("./folderAccess.cjs");
const { windowDecoder } = require("./audioWindow.cjs");
const { retryWindowsTransient } = require("./windowsFs.cjs");
const appUpdatesModule = require("./appUpdates.cjs");
const usageCountsModule = require("./usageCounts.cjs");
const feedbackModule = require("./feedback.cjs");
const { createLyricsLookup } = require("./lyricsLookup.cjs");
const { registerVideoExportIpc } = require("./videoExport.cjs");
const fileCapabilities = new FileCapabilityRegistry();
const releaseSmokePaths = resolveReleaseSmokePaths();
const releaseSmokeSenderIds = new Set();
let lyricsLookup = null;
let videoExport = null;
const activeRb3Packs = new Map();

protocol.registerSchemesAsPrivileged([
  {
    scheme: MEDIA_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const isDev = !app.isPackaged;
const DEV_URL = process.env.VITE_DEV_SERVER_URL || "http://127.0.0.1:5173";

function enableNativeWayland() {
  if (process.platform !== "linux") return;
  if (process.env.AUTOCHART_WAYLAND === "0") return;

  const isWaylandSession =
    process.env.XDG_SESSION_TYPE === "wayland" || Boolean(process.env.WAYLAND_DISPLAY);
  if (!isWaylandSession) return;

  app.commandLine.appendSwitch("ozone-platform", "wayland");
  app.commandLine.appendSwitch("ozone-platform-hint", "wayland");
  app.commandLine.appendSwitch("enable-features", "WaylandWindowDecorations");
  // Chromium tells the compositor the color space of what it draws, and some
  // (Hyprland's auto HDR) switch the screen to HDR when such a window goes
  // fullscreen. The app draws plain sRGB, which compositors assume anyway.
  app.commandLine.appendSwitch("disable-features", "WaylandWpColorManagerV1");

  if (!app.isPackaged) {
    console.log("[electron] Native Wayland enabled via Ozone.");
  }
}

enableNativeWayland();

app.setName("Autochart");
const userDataOverride = releaseSmokePaths?.userData || process.env.AUTOCHART_USER_DATA;
if (userDataOverride) {
  const override = path.resolve(userDataOverride);
  fsSync.mkdirSync(override, { recursive: true });
  app.setPath("userData", override);
}
const hasSingleInstanceLock = app.requestSingleInstanceLock();

function focusPrimaryWindow() {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) {
    if (app.isReady()) createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", focusPrimaryWindow);
}

// Native menu. The stock Electron menu (Reload, Force Reload, Toggle
// DevTools, "Learn More → electronjs.org") screams dev build, so we ship a
// minimal one: macOS keeps a proper app/Edit/Window menu (the OS draws a menu
// bar no matter what, and Cmd+C/V/A need menu roles there); Windows/Linux get
// no menu bar in release builds — copy/paste/select-all still work natively in
// fields. In dev we keep a hidden, Alt-revealable menu with reload/devtools.
function buildAppMenu() {
  const isMac = process.platform === "darwin";
  const template = [];

  if (isMac) {
    template.push({
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    });
  }

  template.push({
    label: "Edit",
    submenu: [
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      ...(isMac ? [{ role: "pasteAndMatchStyle" }] : []),
      { role: "delete" },
      { type: "separator" },
      { role: "selectAll" },
    ],
  });

  const viewSubmenu = [
    { role: "togglefullscreen" },
    { type: "separator" },
    { role: "resetZoom" },
    { role: "zoomIn" },
    { role: "zoomOut" },
  ];
  if (isDev) {
    viewSubmenu.push({ type: "separator" }, { role: "reload" }, { role: "forceReload" }, { role: "toggleDevTools" });
  }
  template.push({ label: "View", submenu: viewSubmenu });

  template.push({
    label: "Window",
    submenu: isMac
      ? [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }]
      : [{ role: "minimize" }, { role: "close" }],
  });

  return Menu.buildFromTemplate(template);
}

function setupApplicationMenu() {
  const isMac = process.platform === "darwin";
  if (!isMac && !isDev) {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(buildAppMenu());
}

function resolveAppIconPath() {
  const iconPath = isDev
    ? path.join(__dirname, "..", "public", "app-icon.png")
    : path.join(__dirname, "..", "dist", "app-icon.png");
  return fsSync.existsSync(iconPath) ? iconPath : undefined;
}

function appOrigin() {
  if (isDev) return new URL(DEV_URL).origin;
  return "file://";
}

function isAllowedNavigationUrl(url) {
  if (isDev) {
    try {
      return new URL(url).origin === appOrigin();
    } catch {
      return false;
    }
  }
  if (!String(url || "").startsWith("file://")) return false;
  try {
    const distRoot = path.join(__dirname, "..", "dist");
    const target = fileURLToPath(url);
    const relative = path.relative(distRoot, target);
    return relative === "" || (relative && !relative.startsWith("..") && !path.isAbsolute(relative));
  } catch {
    return false;
  }
}

function openExternalIfSafe(url) {
  try {
    const protocol = new URL(url).protocol;
    if (protocol === "http:" || protocol === "https:" || protocol === "mailto:") {
      shell.openExternal(url).catch(() => {});
    }
  } catch {
    // Ignore malformed or non-external URLs.
  }
}


function setupWindowSecurity(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!isAllowedNavigationUrl(url)) openExternalIfSafe(url);
    return { action: "deny" };
  });

  // A page that reloads or goes away no longer wants its audio windows.
  win.webContents.on("did-start-navigation", (details) => {
    if (details?.isMainFrame && !details.isSameDocument) windowDecoder.cancelAll();
  });
  win.webContents.on("destroyed", () => windowDecoder.cancelAll());

  win.webContents.on("will-navigate", (event, url) => {
    if (isAllowedNavigationUrl(url)) return;
    event.preventDefault();
    openExternalIfSafe(url);
  });

  const session = win.webContents.session;
  // Play mode reads drum kits over Web MIDI (notes only, never SysEx). That is
  // the one permission the app's own page gets; everything else is denied.
  const appMidi = (permission, webContents, url) =>
    permission === "midi" && isAllowedNavigationUrl(url || webContents?.getURL?.() || "");
  session.setPermissionCheckHandler((webContents, permission, _origin, details) =>
    appMidi(permission, webContents, details?.requestingUrl));
  session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(appMidi(permission, webContents, details?.requestingUrl));
  });
}


const hostContext = createHostContext({
  userDataPath: () => app.getPath("userData"),
  documentsPath: () => releaseSmokePaths?.documents || app.getPath("documents"),
  homePath: () => releaseSmokePaths?.home || app.getPath("home"),
  localAppDataPath: () => releaseSmokePaths?.localAppData || "",
  xdgCachePath: () => releaseSmokePaths ? path.join(releaseSmokePaths.root, "xdg-cache") : "",
  xdgDataPath: () => releaseSmokePaths ? path.join(releaseSmokePaths.root, "xdg-data") : "",
});
const userDataPath = hostContext.userDataPath;
const resolveDefaultSettings = hostContext.resolveDefaultSettings;
const readStoredSettings = hostContext.readSettings;
const updateAppSettings = hostContext.updateSettings;
const settingsWithDefaults = hostContext.settingsWithDefaults;
const baseLibraryContext = hostContext.libraryContext;

// Marks a failed write as a Controlled folder access block (EPERM/EACCES on
// Windows into a protected folder, or while it reads as on) so the renderer
// shows a plain explanation instead of the raw error. Other errors pass
// through untouched.
async function annotateWriteFailure(error, targetFolder) {
  return folderAccess.annotateWriteError(error, {
    targetFolder,
    getPath: (name) => app.getPath(name),
  });
}

// Before writing into a folder: a protected folder that refuses writes throws
// the marked error up front (a folder created there would hang, not fail).
async function assertWritableFolder(folder) {
  await folderAccess.assertFolderWritable(folder, { getPath: (name) => app.getPath(name) });
}

// Startup, before the library is used: if Windows Controlled folder access
// blocks writes to the projects folder, copy the projects to the LocalAppData
// default, switch the setting and leave a one-time notice. Best-effort; a
// failure here must never stop the app from starting.
async function recoverProjectsFolderFromFolderAccessBlock() {
  if (process.platform !== "win32") return;
  try {
    const settings = await readAppSettings();
    const result = await folderAccess.recoverBlockedProjectsFolder({
      settings,
      recoveryFolder: hostContext.localProjectsFolder(),
      getPath: (name) => app.getPath(name),
      listProjectIds: async (root) => {
        const songs = await libraryStore.listSongs({
          userDataPath: userDataPath(),
          projectsFolder: root,
        });
        return songs.map((song) => song.id);
      },
      copyProject: async (sourceDir, destDir) => {
        await fs.mkdir(destDir, { recursive: true });
        // A plain copy: the recovery must not share inodes with the
        // originals it leaves behind in the protected folder.
        await libraryStore.copyProjectContents(sourceDir, destDir, null, { copyAll: true });
      },
      saveSettings: (patch) => updateAppSettings(patch),
      writeNotice: (notice) => settingsStore.writeFolderAccessNotice(userDataPath(), notice),
    });
    if (result.switched) {
      console.warn(
        `[library] Windows blocked writes to ${result.from}; projects now live in ${result.to} ` +
        `(${result.copied.length} copied, ${result.failed.length} failed, ${result.skipped.length} already there).`
      );
    }
  } catch (error) {
    console.warn(`[library] Controlled folder access recovery failed: ${error.message || error}`);
  }
}

function settingsForRenderer(settings) {
  const visible = settingsWithDefaults(settings);
  // Read-only: lets Settings disable Reset at the default and shorten paths.
  visible.pathDefaults = Object.fromEntries(
    [...settingsStore.PATH_KEYS].map((key) => [key, visible.defaults?.[key] || ""])
  );
  visible.homeFolder = app.getPath("home");
  for (const key of settingsStore.INTERNAL_SETTINGS_KEYS) delete visible[key];
  return visible;
}

function dangerousCachePaths() {
  return [
    path.parse(app.getPath("home")).root,
    app.getPath("home"),
    app.getPath("userData"),
    app.getPath("documents"),
    app.getPath("appData"),
  ];
}

async function ensureCacheMigration(settings) {
  return migrateLegacyCache({
    settings,
    defaults: resolveDefaultSettings(),
    dangerousPaths: dangerousCachePaths(),
    persist: updateAppSettings,
  });
}

async function readAppSettings() {
  return ensureCacheMigration(await readStoredSettings());
}

async function libraryContext() {
  await readAppSettings();
  return baseLibraryContext();
}
async function prepareCacheDirectory(settings) {
  return cacheOwnership.prepareOwnedCacheDirectory(settings, dangerousCachePaths());
}

function sameResolvedPath(left, right) {
  const resolvedLeft = path.resolve(String(left || ""));
  const resolvedRight = path.resolve(String(right || ""));
  return process.platform === "win32"
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}



// The renderer sends the picker's title and button in the app's language;
// anything else falls back to the English.
function dialogLabels(labels, title, buttonLabel) {
  const pick = (value, fallback) => (typeof value === "string" && value.trim() && value.length <= 200 ? value : fallback);
  return { title: pick(labels?.title, title), buttonLabel: pick(labels?.buttonLabel, buttonLabel) };
}

async function chooseSettingsFolder(key, title, buttonLabel) {
  const defaults = resolveDefaultSettings();
  const current = await readAppSettings();
  const choosingCacheParent = key === "cacheFolder";
  const win = BrowserWindow.getFocusedWindow();
  const result = await dialog.showOpenDialog(win ?? undefined, {
    title,
    buttonLabel,
    properties: ["openDirectory", "createDirectory"],
    defaultPath: choosingCacheParent
      ? current.cacheParentFolder || defaults.cacheParentFolder
      : current[key] || defaults[key] || app.getPath("documents"),
  });

  if (result.canceled || !result.filePaths[0]) {
    return { canceled: true, settings: settingsForRenderer(current) };
  }

  const selectedPath = result.filePaths[0];
  if (choosingCacheParent) {
    const prospective = settingsStore.normalizeSettings(
      {
        ...current,
        cacheParentFolder: selectedPath,
        cachePathVersion: settingsStore.CACHE_PATH_VERSION,
      },
      defaults
    );
    await prepareCacheDirectory(prospective);
    const settings = await updateAppSettings({
      cacheParentFolder: selectedPath,
      cachePathVersion: settingsStore.CACHE_PATH_VERSION,
    });
    return { canceled: false, settings: settingsForRenderer(settings) };
  }

  const settings = await updateAppSettings({ [key]: selectedPath });
  return { canceled: false, settings: settingsForRenderer(settings) };
}

// "Check files" bumps this so a scan that asked for a fresh hash doesn't join
// one that already trusted the digest cache.
let modelScanGeneration = 0;
const modelScansInFlight = new Map();

function modelScanKey(settings, manifest, developmentAssetRoot) {
  return JSON.stringify({
    settings,
    engineRoot: manifest?.engineRoot || "",
    manifestPath: manifest?.manifestPath || "",
    developmentAssetRoot: developmentAssetRoot || "",
    generation: modelScanGeneration,
  });
}

async function scanModelSetup(settings = null, manifest = null) {
  const resolvedSettings = settings || (await readAppSettings());
  const resolvedManifest = manifest || (await engineManager.loadManifest());
  const hardware = await hardwareProbe.probeHardware(resolvedSettings);
  const scanSettings = settingsWithHardwareSelection(resolvedSettings, hardware);
  const developmentAssetRoot = isDev ? resolvedManifest.engineRoot : "";
  const key = modelScanKey(scanSettings, resolvedManifest, developmentAssetRoot);
  const existing = modelScansInFlight.get(key);
  if (existing) return existing;
  const pending = modelManager.scanModelSetup({
    settings: scanSettings,
    manifest: resolvedManifest,
    developmentAssetRoot,
  }).finally(() => {
    if (modelScansInFlight.get(key) === pending) modelScansInFlight.delete(key);
  });
  modelScansInFlight.set(key, pending);
  return pending;
}

function settingsWithHardwareSelection(settings, hardware) {
  return {
    ...settings,
    effectiveHardwareMode: hardware?.effectiveHardwareMode || hardware?.selectedMode || "",
    selectedRuntimePack: hardware?.selectedRuntimePack || "",
  };
}

async function readRuntimeSettings() {
  const settings = await readAppSettings();
  await prepareCacheDirectory(settings);
  const hardware = await hardwareProbe.probeHardware(settings);
  return settingsWithHardwareSelection(settings, hardware);
}

function normalizeExportPayload(payload) {
  if (typeof payload === "string") return { songId: payload };
  return payload || {};
}
async function resolveEnginePayload(event, payload = {}) {
  const source = payload.audio || {};
  let resolved;
  if (source.kind === "selected-file") {
    resolved = await fileCapabilities.consume(event.sender, source.token, {
      purpose: "generation",
    });
  } else if (source.kind === "project-asset") {
    resolved = await libraryStore.getMediaAssetSource(
      await libraryContext(),
      source.projectId,
      source.fileName,
      "audio"
    );
  } else {
    throw new Error("Generation audio requires a valid selected-file capability or saved project asset.");
  }
  return {
    ...payload,
    audio: {
      path: resolved.path,
      name: resolved.name,
      mime: String(source.mime || resolved.mime || "application/octet-stream"),
      size: resolved.size,
      lastModified: resolved.lastModified,
      device: resolved.device,
      inode: resolved.inode,
    },
  };
}

// ---- app updates (see electron/appUpdates.cjs) ----
let appUpdates = null;
let appUpdatesReady = null;
// Usage counts (electron/usageCounts.cjs): created once Electron is ready.
let usageCounts = null;
// In-app feedback (electron/feedback.cjs): created once Electron is ready.
let feedback = null;
// Automatic checks run in released builds, never in release smoke runs; a feed
// override (for testing a staged feed) turns them on in development too.
const updateFeedOverride = String(process.env.AUTOCHART_UPDATE_FEED_URL || "").trim();
const updatePreview = !app.isPackaged && process.env.AUTOCHART_UPDATE_PREVIEW === "1"
  ? require("./updatePreview.cjs").createUpdatePreview({
    runningVersion: process.env.AUTOCHART_UPDATE_PREVIEW_FROM || undefined,
    important: process.env.AUTOCHART_UPDATE_PREVIEW_IMPORTANT !== "0",
    platform: process.platform,
    arch: process.arch,
  })
  : null;
const automaticUpdateChecks = !releaseSmokePaths && process.env.AUTOCHART_UPDATE_CHECK !== "0" &&
  (app.isPackaged || Boolean(updateFeedOverride) || Boolean(updatePreview));

function sendUpdateState(state) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send("updates:state", state);
  }
}

function startAppUpdates() {
  appUpdates = appUpdatesModule.createAppUpdates({
    userDataPath: userDataPath(),
    currentVersion: app.getVersion(),
    target: `${process.platform}-${process.arch}`,
    installMode: appUpdatesModule.detectInstallMode({ packaged: app.isPackaged, platform: process.platform }),
    ...(updateFeedOverride ? { feedUrl: updateFeedOverride } : {}),
    fetchText: (url, maxBytes) => assetInstaller.downloadText(url, { maxBytes }),
    downloadFile: assetInstaller.downloadFile,
    readSettings: readAppSettings,
    onChange: sendUpdateState,
    ...(updatePreview ? {
      currentVersion: updatePreview.currentVersion,
      installMode: updatePreview.installMode,
      publicKey: updatePreview.publicKey,
      fetchText: updatePreview.fetchText,
      downloadFile: updatePreview.downloadFile,
      downloadImage: updatePreview.downloadImage,
    } : {}),
  });
  appUpdatesReady = appUpdates.init().catch((error) => {
    console.warn(`[updates] ${error.message || error}`);
  });
  if (!automaticUpdateChecks) return;
  const checkLater = () => appUpdatesReady.then(() => appUpdates.check()).catch(() => {});
  setTimeout(checkLater, updatePreview ? 3_000 : 15_000).unref?.();
  setInterval(checkLater, 6 * 60 * 60 * 1000).unref?.();
}

async function updatesReady() {
  await appUpdatesReady;
  return appUpdates;
}

// Hands the verified download to the platform's installer and quits.
async function installDownloadedUpdate() {
  const updates = await updatesReady();
  const mode = updates.installMode();
  const file = await updates.readyFile();
  if (updatePreview) {
    await dialog.showMessageBox(BrowserWindow.getAllWindows()[0], {
      type: "info",
      title: "Update preview",
      message: updatePreview.installMessage,
      detail: "This is the development preview, so nothing was installed.",
    });
    return { ok: true };
  }
  if (mode === "replace") {
    const appImage = process.env.APPIMAGE;
    await appUpdatesModule.replaceAppImage(file, appImage);
    appUpdatesModule.relaunchAppImage(appImage, process.argv.slice(1));
    app.exit(0);
    return { ok: true };
  }
  if (mode === "installer") {
    const child = require("child_process").spawn(file, [], { detached: true, stdio: "ignore" });
    child.unref();
    setTimeout(() => app.quit(), 500);
    return { ok: true };
  }
  if (mode === "dmg") {
    const error = await shell.openPath(file);
    if (error) throw new Error(error);
    setTimeout(() => app.quit(), 1500);
    return { ok: true };
  }
  throw new Error("This copy of Autochart updates from the download page.");
}

function registerUpdateHandlers() {
  ipcMain.handle("updates:get", async () => (await updatesReady()).snapshot());
  ipcMain.handle("updates:check", async () => (await updatesReady()).check({ manual: true }));
  ipcMain.handle("updates:download", async () => (await updatesReady()).fetchUpdate());
  ipcMain.handle("updates:image", async () => (await updatesReady()).imageDataUrl());
  ipcMain.handle("updates:install", async () => installDownloadedUpdate());
  ipcMain.handle("updates:dismiss", async () => (await updatesReady()).dismiss());
  ipcMain.handle("updates:markAnnounced", async () => (await updatesReady()).markAnnounced());
  ipcMain.handle("updates:markWhatsNewSeen", async () => (await updatesReady()).markWhatsNewSeen());
  ipcMain.handle("updates:openPage", async () => {
    const url = (await updatesReady()).pageUrl();
    if (!url) return false;
    await shell.openExternal(url);
    return true;
  });
}

// Projects a generation is running for (count of runs), so a delete can't
// trash a project mid-run.
const generatingProjects = new Map();

function registerIpcHandlers() {
  videoExport = registerVideoExportIpc({
    app, ipcMain, dialog, shell, BrowserWindow,
    // The scene's audio is the project's own audio file (the mix the player
    // plays), resolved here in the main process; the renderer never sends
    // audio bytes over IPC.
    resolveAudioPath: async (songId) => {
      const context = await libraryContext();
      const record = await libraryStore.getSong(context, songId);
      const audioName = record?.assets?.audio;
      if (!audioName) throw new Error("This project has no audio file to export.");
      const source = await libraryStore.getMediaAssetSource(context, songId, audioName, "audio");
      return source.path;
    },
  });
  registerCloseGuardIpc();
  ipcMain.handle(
    RELEASE_SMOKE_CHANNEL,
    createReleaseSmokePingHandler(releaseSmokePaths, releaseSmokeSenderIds)
  );

  ipcMain.handle("window:setFullscreen", (event, next) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return false;
    const fullscreen = Boolean(next);
    win.setFullScreen(fullscreen);
    return fullscreen;
  });

  ipcMain.handle("window:isFullscreen", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return Boolean(win?.isFullScreen());
  });

  ipcMain.handle("settings:get", async () => {
    const settings = await readAppSettings();
    return settingsForRenderer(settings);
  });

  ipcMain.handle("settings:dismissRecovery", async () => {
    return settingsForRenderer(await hostContext.dismissSettingsRecovery());
  });

  ipcMain.handle("settings:dismissFolderAccessNotice", async () => {
    return settingsForRenderer(await hostContext.dismissFolderAccessNotice());
  });

  // The one button on the Controlled folder access error: opens Windows
  // Security's ransomware protection page. The URL is fixed here, never
  // renderer-provided.
  ipcMain.handle("folderAccess:openProtectionSettings", async () => {
    await shell.openExternal("windowsdefender://RansomwareProtection");
    return { ok: true };
  });

  ipcMain.handle("settings:update", async (_event, patch = {}) => {
    const settings = await updateAppSettings(
      settingsStore.assertRendererSettingsPatch(patch)
    );
    appUpdates?.setEnabled(settings.checkForUpdates);
    // The notice answered or the switch flipped: the day counts right away.
    usageCounts?.onSettingsChanged(settings);
    return settingsForRenderer(settings);
  });

  ipcMain.handle("settings:chooseProjectsFolder", async (_event, labels) => {
    const text = dialogLabels(labels, "Choose Autochart projects folder", "Use this folder");
    return chooseSettingsFolder("projectsFolder", text.title, text.buttonLabel);
  });

  ipcMain.handle("settings:chooseModelsFolder", async (_event, labels) => {
    const text = dialogLabels(labels, "Choose chart generation files folder", "Use this folder");
    return chooseSettingsFolder("modelsFolder", text.title, text.buttonLabel);
  });

  ipcMain.handle("settings:chooseCacheFolder", async (_event, labels) => {
    const text = dialogLabels(labels, "Choose a parent folder for Autochart cache storage", "Use this folder");
    return chooseSettingsFolder("cacheFolder", text.title, text.buttonLabel);
  });

  ipcMain.handle("settings:chooseCloneHeroLibraryFolder", async (_event, labels) => {
    const text = dialogLabels(labels, "Choose Clone Hero songs folder", "Use this folder");
    return chooseSettingsFolder("cloneHeroLibraryFolder", text.title, text.buttonLabel);
  });

  // Rock Band 3 songs folders (Save to Rock Band 3), one per console.
  const RB3_LIBRARY_FOLDER_KEYS = { "rb3-xbox360": "rb3XboxLibraryFolder", "rb3-ps3": "rb3Ps3LibraryFolder" };
  ipcMain.handle("settings:chooseRb3LibraryFolder", async (_event, format, labels) => {
    const key = RB3_LIBRARY_FOLDER_KEYS[format];
    if (!key) throw new Error("Unknown Rock Band 3 library.");
    const text = dialogLabels(labels, "Choose Rock Band 3 songs folder", "Use this folder");
    return chooseSettingsFolder(key, text.title, text.buttonLabel);
  });

  ipcMain.handle("settings:clearCloneHeroLibraryFolder", async () => {
    const settings = await updateAppSettings({
      cloneHeroLibraryFolder: "",
    });
    return settingsForRenderer(settings);
  });

  ipcMain.handle("settings:resetPath", async (_event, key) => {
    if (key === "cacheFolder" || key === "cacheParentFolder") {
      const defaults = resolveDefaultSettings();
      const current = await readAppSettings();
      const prospective = settingsStore.normalizeSettings(
        {
          ...current,
          cacheParentFolder: defaults.cacheParentFolder,
          cachePathVersion: settingsStore.CACHE_PATH_VERSION,
        },
        defaults
      );
      await prepareCacheDirectory(prospective);
    }
    const settings = await settingsStore.resetPath(userDataPath(), key, resolveDefaultSettings());
    return settingsForRenderer(settings);
  });

  ipcMain.handle("settings:markSetupComplete", async () => {
    modelManager.assertSetupReadyForCompletion(await scanModelSetup());
    const settings = await settingsStore.markSetupComplete(userDataPath(), resolveDefaultSettings());
    return settingsForRenderer(settings);
  });

  ipcMain.handle("settings:openPath", async (_event, key) => {
    if (!settingsStore.PATH_KEYS.has(key)) throw new Error("Unknown settings path.");
    const settings = await readAppSettings();
    const target = settings[key];
    if (!target) throw new Error("No folder is configured.");
    await fs.mkdir(target, { recursive: true });
    const error = await shell.openPath(target);
    if (error) throw new Error(error);
    return { ok: true, path: target };
  });

  ipcMain.handle("notices:open", async (_event, key) => {
    const target = resolveNoticePath(path.join(__dirname, ".."), key);
    const error = await shell.openPath(target);
    if (error) throw new Error(error);
    return { ok: true, notice: key };
  });

  ipcMain.handle("settings:clearCache", async (_event, expectedPath) => {
    const settings = await readAppSettings();
    await prepareCacheDirectory(settings);
    const cleared = await cacheOwnership.clearOwnedCacheDirectory(
      settings,
      expectedPath,
      dangerousCachePaths()
    );
    return {
      settings: settingsForRenderer(settings),
      path: cleared.path,
    };
  });

  ipcMain.handle("modelSetup:scan", async (_event, options = {}) => {
    // "Check files" re-verifies every file instead of trusting cached digests.
    if (options?.fresh) {
      modelManager.clearDigestCache();
      modelScanGeneration += 1;
    }
    return scanModelSetup();
  });

  async function installModelPack(event, options = {}) {
    const settings = await readRuntimeSettings();
    const installOptions = {
      ...options,
      onProgress: (payload) => {
        if (!event.sender.isDestroyed?.()) event.sender.send("modelSetup:installEvent", payload);
      },
    };
    const install = await assetInstaller.installAssets(settings, {
      ...installOptions,
      isBusy: () => engineManager.hasActiveJobs(),
    });
    modelScanGeneration += 1;
    const setup = await scanModelSetup(settings);
    return { install, setup, settings: settingsForRenderer(setup?.settings || settings) };
  }

  ipcMain.handle("modelSetup:install", async (event, packId = "") => {
    return installModelPack(event, typeof packId === "string" && packId ? { packId } : {});
  });

  // Removes a part's model and whatever no remaining model needs.
  ipcMain.handle("modelSetup:remove", async (_event, packId = "") => {
    const settings = await readRuntimeSettings();
    const removal = await assetInstaller.removeModelPack(settings, {
      packId: typeof packId === "string" ? packId : "",
      isBusy: () => engineManager.hasActiveJobs(),
    });
    modelManager.clearDigestCache();
    modelScanGeneration += 1;
    const setup = await scanModelSetup(settings);
    return { removal, setup, settings: settingsForRenderer(setup?.settings || settings) };
  });

  // Answers instead of throwing, so the reason (offline, busy) reaches the page.
  ipcMain.handle("lyrics:toRomaji", async (_event, text) => {
    const { lyricsToRomaji } = require("./jaRomaji.cjs");
    return lyricsToRomaji(text);
  });
  ipcMain.handle("lyrics:request", async (_event, name, params = {}) => {
    lyricsLookup ||= createLyricsLookup({ version: app.getVersion() });
    try {
      return { ok: true, data: await lyricsLookup.request(String(name || ""), params && typeof params === "object" ? params : {}) };
    } catch (error) {
      return { ok: false, code: error.code || "failed", message: String(error.message || error), retryAfter: error.retryAfter || 0 };
    }
  });

  ipcMain.handle("hardware:probe", async () => {
    return hardwareProbe.probeHardware(await readAppSettings());
  });

  // Renderer counts (edit sessions, timed-lyrics takes): one payload from a
  // known window, fire and forget; the gate is checked in usageCounts.
  ipcMain.on("usage:count", (event, payload) => {
    if (!BrowserWindow.fromWebContents(event.sender)) return;
    const data = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    const { event: name, ...fields } = data;
    usageCounts?.count(String(name || ""), fields);
  });

  // In-app feedback: one message from a known window. Unlike the counts it
  // isn't gated by the usage-counts switch — sending it is the person's own
  // request. electron/feedback.cjs checks the payload and sends it (a dev
  // build with no endpoint override only logs it).
  ipcMain.handle("feedback:send", async (event, payload) => {
    if (!BrowserWindow.fromWebContents(event.sender)) throw new Error("Unknown sender.");
    return feedback.send(payload);
  });

  // Media made or taken out of a package for an import, which the project save
  // then copies in. Files left from earlier opens are cleared.
  async function importWorkFolder() {
    const folder = path.join(app.getPath("userData"), "stem-mix");
    await fs.mkdir(folder, { recursive: true });
    const folderStat = await fs.lstat(folder);
    if (!folderStat.isDirectory() || folderStat.isSymbolicLink()) {
      throw new Error("Autochart's stem mix folder isn't a plain folder.");
    }
    for (const name of await fs.readdir(folder)) {
      const file = path.join(folder, name);
      const stat = await fs.lstat(file).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > 60 * 60 * 1000) await fs.rm(file, { force: true, recursive: true });
    }
    return folder;
  }
  const unpackedMedia = new Set();
  async function removeUnpacked(paths) {
    for (const file of paths) {
      if (unpackedMedia.delete(file)) await fs.rm(path.dirname(file), { recursive: true, force: true }).catch(() => {});
    }
  }
  function savedSourcePaths({ assets } = {}) {
    const all = [assets?.audio, assets?.albumArt, assets?.background, ...(assets?.stemSources || []).map((stem) => stem.asset)];
    return all.map((asset) => asset?.[libraryStore.SOURCE_ASSET]?.path).filter(Boolean);
  }

  ipcMain.handle("library:saveSong", async (event, payload) => {
    const context = await libraryContext();
    let resolvedPayload;
    try {
      resolvedPayload = await resolveLibrarySavePayload(
        fileCapabilities,
        event.sender,
        payload
      );
      await assertWritableFolder(context.projectsFolder);
      return await libraryStore.saveSong(context, resolvedPayload);
    } catch (err) {
      const annotated = await annotateWriteFailure(err, context.projectsFolder);
      const error = new Error(annotated.message || "Failed to save song to library.");
      if (annotated?.code !== undefined) error.code = annotated.code;
      throw error;
    } finally {
      await removeUnpacked(savedSourcePaths(resolvedPayload));
    }
  });

  ipcMain.handle("library:listSongs", async () => {
    return libraryStore.listSongSummaries(await libraryContext(), { coverUrl: mediaAssetUrl });
  });

  ipcMain.handle("library:patchSong", async (event, payload) => {
    const context = await libraryContext();
    let resolvedPayload;
    try {
      resolvedPayload = await resolveLibrarySavePayload(fileCapabilities, event.sender, payload);
      await assertWritableFolder(context.projectsFolder);
      return await libraryStore.patchSong(context, resolvedPayload);
    } catch (err) {
      throw await annotateWriteFailure(err, context.projectsFolder);
    } finally {
      await removeUnpacked(savedSourcePaths(resolvedPayload));
    }
  });

  ipcMain.handle("library:getSong", async (_event, id) => {
    return libraryStore.getSong(await libraryContext(), id);
  });

  ipcMain.handle("library:getProjectDeletionDetails", async (_event, id) => {
    return libraryStore.getProjectDeletionDetails(await libraryContext(), id);
  });

  ipcMain.handle("library:trashProject", async (_event, payload = {}) => {
    if (generatingProjects.has(payload.id)) {
      throw new Error("This song is being charted. Stop it before deleting it.");
    }
    const context = await libraryContext();
    // After the project's pending saves and exports' snapshots, so none of
    // them lands half in the trash or brings the folder back.
    return libraryStore.withProjectWrite(context, payload.id, async () => {
      const details = await libraryStore.getProjectDeletionDetails(context, payload.id);
      if (
        !payload.expectedPath ||
        !sameResolvedPath(payload.expectedPath, details.path) ||
        payload.expectedTitle !== details.title
      ) {
        throw new Error("The confirmed project details no longer match the project being deleted.");
      }
      await Promise.all([
        windowDecoder.cancelUnderPath(details.path),
        cancelPreviewsUnderPath(details.path),
      ]);
      await retryWindowsTransient(() => shell.trashItem(details.path), {
        retryUncodedTrashError: true,
        delays: [50, 150, 350],
        verify: async () => {
          const current = await libraryStore.getProjectDeletionDetails(context, payload.id);
          if (
            !sameResolvedPath(current.path, details.path) ||
            current.title !== details.title
          ) {
            throw new Error("The confirmed project details no longer match the project being deleted.");
          }
        },
      });
      libraryStore.forgetSummary(payload.id);
      return { ok: true, path: details.path, disposition: "trash" };
    });
  });

  ipcMain.handle("library:getAssetUrl", async (_event, { songId, fileName }) => {
    const source = await libraryStore.getMediaAssetSource(
      await libraryContext(),
      songId,
      fileName
    );
    return mediaAssetUrl(songId, source.name, `${source.size}-${source.lastModified}`);
  });
  ipcMain.handle("files:registerGenerationInput", async (event, source = {}) => {
    return fileCapabilities.register(event.sender, source.path, {
      ...source,
      purpose: "generation",
    });
  });
  ipcMain.handle("library:prepareVideoPreview", async (event, input = {}) => {
    const context = await libraryContext();
    let source;
    if (input.kind === "selected-file") {
      source = await fileCapabilities.consume(event.sender, input.token, { purpose: "library:background-video" });
      assertMediaAssetMetadata("background-video", source);
    } else if (input.kind === "project-asset") {
      source = await libraryStore.getMediaAssetSource(context, input.projectId, input.fileName, "background-video");
    } else {
      throw new Error("A selected video or declared project background is required.");
    }
    const cache = await prepareCacheDirectory(await readAppSettings());
    return prepareVideoPreview(source, cache.path);
  });
  ipcMain.handle("files:registerLibraryAsset", async (event, source = {}) => {
    const role = normalizeMediaAssetRole(source.role);
    return fileCapabilities.register(event.sender, source.path, {
      ...source,
      purpose: `library:${role}`,
    });
  });
  ipcMain.handle("files:registerSongPackage", async (event, source = {}) => {
    if (path.extname(String(source.path || "")).toLowerCase() !== ".sng") throw new Error("That isn't a .sng song file.");
    return fileCapabilities.register(event.sender, source.path, {
      ...source,
      purpose: "library:song-package",
    });
  });
  // One media file out of a .sng, for the project save or the stem mix.
  ipcMain.handle("library:extractSongPackageFile", async (event, payload = {}) => {
    const source = await fileCapabilities.consume(event.sender, payload.token, { purpose: "library:song-package" });
    const role = normalizeMediaAssetRole(payload.role);
    const name = String(payload.name || "");
    const entry = (await readSngFileIndex(source.path)).files.find((file) => file.name === name);
    if (!entry) throw new Error("That file isn't in the .sng.");
    const mime = mimeFromMediaFileName(name);
    assertMediaAssetMetadata(role, { name, mime, size: entry.size });
    const folder = await fs.mkdtemp(path.join(await importWorkFolder(), "sng-"));
    const dest = strictChildPath(folder, path.posix.basename(name));
    try {
      await extractSngFile(source.path, name, dest);
      const capability = await fileCapabilities.register(event.sender, dest, { mime, purpose: `library:${role}` });
      unpackedMedia.add(await fs.realpath(dest));
      return { token: capability.token };
    } catch (err) {
      await fs.rm(folder, { recursive: true, force: true });
      throw err;
    }
  });
  ipcMain.handle("files:registerRbContainer", async (event, source = {}) => {
    if (!source?.path) throw new Error("Rock Band file has no filesystem path.");
    return fileCapabilities.register(event.sender, source.path, {
      ...source,
      purpose: "library:rb-container",
    });
  });
  ipcMain.handle("library:inspectRbContainer", async (event, payload = {}) => {
    const source = await fileCapabilities.consume(event.sender, payload.token, { purpose: "library:rb-container" });
    return rbImport.inspectRbContainer(source.path);
  });
  ipcMain.handle("library:extractRbSong", async (event, payload = {}) => {
    const source = await fileCapabilities.consume(event.sender, payload.token, { purpose: "library:rb-container" });
    const folder = await importWorkFolder();
    const result = await rbImport.extractRbSong(source.path, payload.songIndex, { tempDir: folder });
    try {
      const audioCapability = await fileCapabilities.register(event.sender, result.audio.path, {
        mime: result.audio.mime,
        purpose: "library:audio",
      });
      let stemCapability = null;
      if (result.stemSource) {
        stemCapability = await fileCapabilities.register(event.sender, result.stemSource.path, {
          mime: result.stemSource.mime,
          purpose: "library:audio",
        });
      }
      return {
        ...result,
        audio: {
          token: audioCapability.token,
          name: result.audio.name,
          mime: result.audio.mime,
          size: result.audio.size,
        },
        stemSource: stemCapability
          ? {
              token: stemCapability.token,
              name: result.stemSource.name,
              mime: result.stemSource.mime,
              size: result.stemSource.size,
            }
          : null,
      };
    } catch (err) {
      await fs.rm(result.audio.path, { force: true }).catch(() => {});
      if (result.stemSource) await fs.rm(result.stemSource.path, { force: true }).catch(() => {});
      throw err;
    }
  });
  // A reopened export made with part stems: its song audio and stem files
  // (picked with the folder) summed back into the whole song, in a file the
  // project save then copies in.
  ipcMain.handle("library:mixSongStems", async (event, payload = {}) => {
    const tokens = Array.isArray(payload.tokens) ? payload.tokens : [];
    if (tokens.length < 2 || tokens.length > MAX_MIX_SOURCES) {
      throw new Error(`A song and its audio tracks are required (2 to ${MAX_MIX_SOURCES} files).`);
    }
    const sources = [];
    for (const token of tokens) {
      const source = await fileCapabilities.consume(event.sender, token, { purpose: "library:audio" });
      assertMediaAssetMetadata("audio", source);
      sources.push(source.path);
    }
    const folder = await importWorkFolder();
    const dest = path.join(folder, `song-${require("crypto").randomUUID()}.flac`);
    try {
      await mixStemFiles(sources, dest);
      const capability = await fileCapabilities.register(event.sender, dest, { mime: "audio/flac", purpose: "library:audio" });
      return { token: capability.token, name: "song.flac", mime: "audio/flac", size: (await fs.stat(dest)).size };
    } catch (err) {
      await fs.rm(dest, { force: true });
      throw err;
    } finally {
      await removeUnpacked(sources);
    }
  });
  ipcMain.handle("library:getAssetSource", async (_event, { songId, fileName }) => {
    const source = await libraryStore.getMediaAssetSource(
      await libraryContext(),
      songId,
      fileName,
      "audio"
    );
    return {
      kind: "project-asset",
      projectId: songId,
      fileName: source.name,
      name: source.name,
      size: source.size,
      lastModified: source.lastModified,
      mime: source.mime,
    };
  });

  // An export landed: count it and its takes, from the same record the
  // export wrote (fire and forget; a failed read counts nothing).
  function countSongExport(context, songId, format) {
    libraryStore.getSong(context, songId)
      .then((record) => usageCounts?.recordExport(record, format))
      .catch(() => {});
  }

  const isRb3Ps3ExportFormat = (format) => format === "rb3-ps3";
  const isRb3ExportFormat = (format) => format === "rb3-con" || format === "rb3-xbox360" || isRb3Ps3ExportFormat(format);
  const rb3ShortName = async (song) => {
    const { sanitizeRbShortName } = await import("../shared/rbSong.js");
    return sanitizeRbShortName(song.meta?.title || song.id, song.meta?.artist || "", song.id || "");
  };
  const rb3SaveName = async (name) => {
    const { sanitizeRbSaveName } = await import("../shared/rbSong.js");
    return sanitizeRbSaveName(name);
  };
  // A PS3 pack folder that is free in `parent` (and not already taken in
  // this export run): an export never overwrites a pack folder.
  const freePackFolderName = async (parent, base, taken = null) => {
    let name = base;
    for (let n = 2; ; n += 1) {
      if (!taken?.has(name.toLowerCase())) {
        try {
          await fs.lstat(path.join(parent, name));
        } catch (err) {
          if (err?.code === "ENOENT") return name;
          throw err;
        }
      }
      name = `${base} (${n})`;
    }
  };
  const exportSongRb3Ps3WithDialog = async (event, payload = {}) => {
    const { songId, versionId, albumArt, tiers, fillMissing = false, labels } = normalizeExportPayload(payload);
    if (!songId) throw new Error("No project selected to export.");
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
    const context = await libraryContext();
    const song = await libraryStore.getSong(context, songId);
    const result = await dialog.showOpenDialog(win ?? undefined, {
      ...dialogLabels(labels, "Choose folder for Rock Band 3 PS3 export", "Export here"),
      properties: ["openDirectory", "createDirectory"],
      defaultPath: app.getPath("documents"),
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    const selectedRoot = await fs.realpath(path.resolve(result.filePaths[0]));
    const name = await freePackFolderName(selectedRoot, `${await rb3ShortName(song)}_rb3ps3`);
    const dest = strictChildPath(selectedRoot, name);
    let out;
    try {
      await assertWritableFolder(selectedRoot);
      out = await rbExport.exportSongToRb3Ps3Folder(context, songId, dest, { versionId, albumArt, tiers, fillMissing });
    } catch (err) {
      throw await annotateWriteFailure(err, selectedRoot);
    }
    countSongExport(context, songId, "rb3-ps3");
    return {
      canceled: false,
      path: out.path,
      format: out.format,
      filled: out.filled || [],
      message: `Exported to ${out.path}`,
    };
  };
  const exportSongRb3WithDialog = async (event, payload = {}) => {
    if (isRb3Ps3ExportFormat(normalizeExportPayload(payload).format)) {
      return exportSongRb3Ps3WithDialog(event, payload);
    }
    const { songId, versionId, albumArt, tiers, fillMissing = false, labels } = normalizeExportPayload(payload);
    if (!songId) throw new Error("No project selected to export.");
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
    const context = await libraryContext();
    const song = await libraryStore.getSong(context, songId);
    const defaultName = await rb3SaveName(`${await rb3ShortName(song)}_rb3con`);
    const result = await dialog.showSaveDialog(win ?? undefined, {
      ...dialogLabels(labels, "Save Rock Band 3 package", "Save"),
      defaultPath: path.join(app.getPath("documents"), defaultName),
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    let out;
    try {
      await assertWritableFolder(path.dirname(result.filePath));
      out = await rbExport.exportSongToRb3Con(context, songId, result.filePath, { versionId, albumArt, tiers, fillMissing });
    } catch (err) {
      throw await annotateWriteFailure(err, path.dirname(result.filePath));
    }
    countSongExport(context, songId, "rb3-con");
    return {
      canceled: false,
      path: out.path,
      format: out.format,
      filled: out.filled || [],
      message: `Exported to ${out.path}`,
    };
  };

  ipcMain.handle("library:exportSongRb3", async (event, payload = {}) => exportSongRb3WithDialog(event, payload));

  ipcMain.handle("library:exportSongsRb3Pack", async (event, payload = {}) => {
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (!items.length) throw new Error("No songs selected to pack.");
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
    const context = await libraryContext();
    const isPs3 = isRb3Ps3ExportFormat(payload.format);
    let destPath;
    let chosenRoot;
    if (isPs3) {
      const picked = await dialog.showOpenDialog(win ?? undefined, {
        ...dialogLabels(payload.labels, "Choose folder for Rock Band 3 PS3 export", "Export here"),
        properties: ["openDirectory", "createDirectory"],
        defaultPath: app.getPath("documents"),
      });
      if (picked.canceled || !picked.filePaths[0]) return { canceled: true };
      chosenRoot = await fs.realpath(path.resolve(picked.filePaths[0]));
      const name = await freePackFolderName(chosenRoot, "autochart_pack_rb3ps3");
      destPath = strictChildPath(chosenRoot, name);
    } else {
      const result = await dialog.showSaveDialog(win ?? undefined, {
        ...dialogLabels(payload.labels, "Save Rock Band 3 pack", "Save"),
        defaultPath: path.join(app.getPath("documents"), await rb3SaveName("autochart_pack_rb3con")),
      });
      if (result.canceled || !result.filePath) return { canceled: true };
      destPath = result.filePath;
      chosenRoot = path.dirname(result.filePath);
    }
    const previous = activeRb3Packs.get(event.sender.id);
    if (previous) previous.controller.abort();
    const controller = new AbortController();
    const sender = event.sender;
    const abortOnDestroy = () => controller.abort();
    if (sender.isDestroyed()) controller.abort();
    else sender.once("destroyed", abortOnDestroy);
    activeRb3Packs.set(sender.id, { controller });
    const onProgress = (progress) => {
      if (!sender.isDestroyed()) sender.send("library:rb3PackProgress", progress);
    };
    try {
      let out;
      try {
        await assertWritableFolder(chosenRoot);
        out = isPs3
          ? await rbExport.exportSongsToRb3Ps3Pack(context, items, destPath, {
            fillMissing: payload.fillMissing === true,
            signal: controller.signal,
            onProgress,
          })
          : await rbExport.exportSongsToRb3Pack(context, items, destPath, {
            fillMissing: payload.fillMissing === true,
            signal: controller.signal,
            onProgress,
          });
      } catch (err) {
        throw await annotateWriteFailure(err, chosenRoot);
      }
      if (isPs3) {
        for (const song of out.exported) countSongExport(context, song.songId, "rb3-ps3");
      } else {
        for (const song of out.exported) countSongExport(context, song.songId, "rb3-pack");
      }
      return {
        canceled: false,
        path: out.path,
        format: out.format,
        exported: out.exported,
        failed: out.failed,
        size: out.size,
      };
    } finally {
      sender.removeListener("destroyed", abortOnDestroy);
      if (activeRb3Packs.get(sender.id)?.controller === controller) activeRb3Packs.delete(sender.id);
    }
  });

  ipcMain.handle("library:cancelRb3Pack", async (event) => {
    const active = activeRb3Packs.get(event.sender.id);
    if (!active) return { ok: true, canceled: false };
    active.controller.abort();
    return { ok: true, canceled: true };
  });

  // Export as one .sng, saved where the user says.
  const exportSongSngWithDialog = async (event, { songId, versionId, albumArt, tiers, labels }) => {
    if (!songId) throw new Error("No project selected to export.");
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow();
    const context = await libraryContext();
    const song = await libraryStore.getSong(context, songId);
    const result = await dialog.showSaveDialog(win ?? undefined, {
      ...dialogLabels(labels, "Save song file", "Save"),
      defaultPath: path.join(app.getPath("documents"), libraryStore.sngFileName(song)),
      filters: [{ name: ".sng", extensions: ["sng"] }],
      properties: ["createDirectory", "showOverwriteConfirmation"],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    // The dialog asked before replacing the name it returned. An ending added
    // here makes another name, so nothing but this song's own file is replaced.
    const named = path.extname(result.filePath).toLowerCase() === ".sng";
    const dest = named ? result.filePath : `${result.filePath}.sng`;
    const settings = await readAppSettings();
    let out;
    try {
      await assertWritableFolder(path.dirname(dest));
      out = await libraryStore.exportSongToSng(context, songId, dest, { versionId, albumArt, tiers, exportStems: settings.exportStems === true, replace: named });
    } catch (err) {
      throw await annotateWriteFailure(err, path.dirname(dest));
    }
    countSongExport(context, songId, "sng");
    return { canceled: false, path: out.path, format: out.format, message: `Exported to ${out.path}` };
  };

  ipcMain.handle("library:exportSong", async (event, payload) => {
    const normalized = normalizeExportPayload(payload);
    if (isRb3ExportFormat(normalized.format)) return exportSongRb3WithDialog(event, normalized);
    if (normalized.format === "sng") return exportSongSngWithDialog(event, normalized);
    const { songId, versionId, albumArt, tiers, labels } = normalized;
    if (!songId) throw new Error("No project selected to export.");
    const win = BrowserWindow.getFocusedWindow();
    const context = await libraryContext();
    const song = await libraryStore.getSong(context, songId);
    const defaultName = safeFolderName(song.meta?.title);

    const result = await dialog.showOpenDialog(win ?? undefined, {
      ...dialogLabels(labels, "Choose folder for Clone Hero export", "Export here"),
      properties: ["openDirectory", "createDirectory"],
      defaultPath: path.join(app.getPath("documents"), defaultName),
    });

    if (result.canceled || !result.filePaths[0]) {
      return { canceled: true };
    }

    const selectedRoot = await fs.realpath(path.resolve(result.filePaths[0]));
    const dest = strictChildPath(selectedRoot, defaultName);
    const settings = await readAppSettings();
    let out;
    try {
      await assertWritableFolder(selectedRoot);
      out = await libraryStore.exportSongToFolder(context, songId, dest, { versionId, albumArt, tiers, exportStems: settings.exportStems === true });
    } catch (err) {
      throw await annotateWriteFailure(err, dest);
    }
    countSongExport(context, songId, "folder");
    return {
      canceled: false,
      path: out.path,
      format: out.format,
      message: `Exported to ${out.path}`,
    };
  });

  // Export all picks once. The renderer holds a grant, never a path.
  let exportGrant = null;
  ipcMain.handle("library:chooseExportFolder", async (event, labels) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win ?? undefined, {
      ...dialogLabels(labels, "Choose folder for Clone Hero export", "Export here"),
      properties: ["openDirectory", "createDirectory"],
      defaultPath: app.getPath("documents"),
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    const folder = await fs.realpath(path.resolve(result.filePaths[0]));
    exportGrant = { id: require("crypto").randomUUID(), sender: event.sender, folder, taken: new Set() };
    return { canceled: false, grant: exportGrant.id, path: folder };
  });

  ipcMain.handle("library:exportSongToChosenFolder", async (event, payload = {}) => {
    const { songId, versionId, albumArt, tiers, fillMissing = false, grant, format } = normalizeExportPayload(payload);
    if (!songId) throw new Error("No project selected to export.");
    if (!exportGrant || exportGrant.id !== grant || exportGrant.sender !== event.sender) {
      throw new Error("Choose the export folder again.");
    }
    const context = await libraryContext();
    if (isRb3ExportFormat(format)) {
      const song = await libraryStore.getSong(context, songId);
      const shortName = await rb3ShortName(song);
      if (isRb3Ps3ExportFormat(format)) {
        const name = await freePackFolderName(exportGrant.folder, `${shortName}_rb3ps3`, exportGrant.taken);
        exportGrant.taken.add(name.toLowerCase());
        const dest = path.join(exportGrant.folder, name);
        let out;
        try {
          await assertWritableFolder(exportGrant.folder);
          out = await rbExport.exportSongToRb3Ps3Folder(context, songId, dest, { versionId, albumArt, tiers, fillMissing });
        } catch (err) {
          throw await annotateWriteFailure(err, exportGrant.folder);
        }
        countSongExport(context, songId, "rb3-ps3");
        return { path: out.path, format: out.format, filled: out.filled || [] };
      }
      let name = await rb3SaveName(`${shortName}_rb3con`);
      for (let n = 2; exportGrant.taken.has(name.toLowerCase()); n += 1) name = await rb3SaveName(`${shortName}_${n}_rb3con`);
      exportGrant.taken.add(name.toLowerCase());
      const dest = path.join(exportGrant.folder, name);
      let out;
      try {
        await assertWritableFolder(exportGrant.folder);
        out = await rbExport.exportSongToRb3Con(context, songId, dest, { versionId, albumArt, tiers, fillMissing });
      } catch (err) {
        throw await annotateWriteFailure(err, exportGrant.folder);
      }
      countSongExport(context, songId, "rb3-con");
      return { path: out.path, format: out.format, filled: out.filled || [] };
    }
    const settings = await readAppSettings();
    let out;
    try {
      await assertWritableFolder(exportGrant.folder);
      out = await libraryStore.exportSongIntoFolder(context, songId, exportGrant.folder, exportGrant.taken, {
        versionId, albumArt, tiers, exportStems: settings.exportStems === true, format: format === "sng" ? "sng" : "folder",
      });
    } catch (err) {
      throw await annotateWriteFailure(err, exportGrant.folder);
    }
    countSongExport(context, songId, format === "sng" ? "sng" : "folder");
    return { path: out.path, format: out.format };
  });

  ipcMain.handle("library:saveSongToRb3Library", async (_event, payload = {}) => {
    const { songId, versionId, albumArt, tiers, format } = normalizeExportPayload(payload);
    if (!songId) throw new Error("No project selected to save.");
    const key = RB3_LIBRARY_FOLDER_KEYS[format];
    if (!key) throw new Error("Unknown Rock Band 3 library.");
    const settings = await readAppSettings();
    if (!settings[key]) {
      throw Object.assign(new Error("Choose a Rock Band 3 library folder in Settings first."), { details: { format } });
    }
    const context = await libraryContext();
    const song = await libraryStore.getSong(context, songId);
    const folder = await rbExport.resolveRb3SongsFolder(format, settings[key]);
    let out;
    try {
      // Checked before the mkdir, which never returns where Windows blocks it.
      await assertWritableFolder(folder);
      await fs.mkdir(folder, { recursive: true });
      const options = { versionId, albumArt, tiers, fillMissing: true };
      if (format === "rb3-ps3") {
        out = await rbExport.saveSongToRb3Ps3Library(context, songId, folder, options);
      } else {
        const name = await rb3SaveName(`${await rb3ShortName(song)}_rb3con`);
        out = await rbExport.exportSongToRb3Con(context, songId, path.join(folder, name), options);
      }
    } catch (err) {
      throw await annotateWriteFailure(err, folder);
    }
    countSongExport(context, songId, format === "rb3-ps3" ? "rb3-ps3-library" : "rb3-con-library");
    return { path: out.path, format: out.format, filled: out.filled || [] };
  });

  ipcMain.handle("library:saveSongToCloneHeroLibrary", async (_event, payload = {}) => {
    const { songId, versionId, albumArt, tiers, format } = normalizeExportPayload(payload);
    if (!songId) throw new Error("No project selected to save.");

    const settings = await readAppSettings();
    if (!settings.cloneHeroLibraryFolder) {
      throw new Error("Choose a Clone Hero / YARG library folder in Settings first.");
    }

    let out;
    try {
      await assertWritableFolder(settings.cloneHeroLibraryFolder);
      out = await libraryStore.saveSongToCloneHeroLibrary(
        await libraryContext(),
        songId,
        settings.cloneHeroLibraryFolder,
        { versionId, albumArt, tiers, exportStems: settings.exportStems === true, format: format === "sng" ? "sng" : "folder" }
      );
    } catch (err) {
      throw await annotateWriteFailure(err, settings.cloneHeroLibraryFolder);
    }
    countSongExport(await libraryContext(), songId, format === "sng" ? "sng" : "library");
    return {
      path: out.path,
      format: out.format,
      ...(out.otherCopy ? { otherCopy: out.otherCopy } : {}),
      message: `Saved Autochart copy to Clone Hero / YARG library: ${out.path}`,
    };
  });

  ipcMain.handle("engine:getManifest", async () => {
    const settings = await readAppSettings();
    const loaded = await engineManager.loadManifest();
    if (!loaded.available) return loaded;
    const manifest = loaded;
    const scan = await scanModelSetup(settings, manifest);
    return {
      ...modelManager.decorateManifest(manifest, scan),
      preferences: {
        defaultGeneratorId: settings.defaultGeneratorId || "",
        defaultVocalsGeneratorId: settings.defaultVocalsGeneratorId || "",
        fillInDrafts: settings.fillInDrafts === true,
        liteOfferDeclined: settings.liteOfferDeclined === true,
      },
    };
  });

  async function runEngineCommand(
    event,
    payload,
    { command, requireGeneratorId = false, fallbackError, beforeResolve },
    run
  ) {
    runtimeSelection.assertSupportedTarget(process.platform, process.arch);
    try {
      if (beforeResolve) beforeResolve(payload);
      const enginePayload = await resolveEnginePayload(event, payload);
      const settings = await readRuntimeSettings();
      const manifest = await engineManager.loadManifest();
      if (!manifest.available) throw new Error(manifest.error || "Autochart engine is unavailable.");
      const catalog = await modelManager.loadCatalog(manifest);
      const scan = await scanModelSetup(settings, manifest);
      const generatorId = requireGeneratorId
        ? enginePayload.generatorId
        : enginePayload.generatorId || manifest.generators?.[0]?.id;
      const setup = modelManager.readinessForCommand(scan, catalog, generatorId, {
        command,
        ...(command === "generate" ? { generation: enginePayload.generation } : {}),
      });
      if (!setup?.ready) {
        throw new Error(setup?.message || modelManager.generatorFailureMessage(generatorId, scan));
      }
      return await run({ enginePayload, settings });
    } catch (err) {
      const error = new Error(err.message || fallbackError);
      if (err?.code !== undefined) error.code = err.code;
      if (err?.logPath !== undefined) error.logPath = err.logPath;
      throw error;
    }
  }

  ipcMain.handle("engine:generateChart", (event, payload) =>
    runEngineCommand(
      event,
      payload,
      { command: "generate", fallbackError: "Chart generation failed." },
      async ({ enginePayload, settings }) => {
        const projectId = payload.audio?.kind === "project-asset" ? payload.audio.projectId : null;
        const projectContext = projectId ? await libraryContext() : null;
        if (projectId) generatingProjects.set(projectId, (generatingProjects.get(projectId) || 0) + 1);
        let saved;
        try {
          const songSections = projectId ? await songSectionsWanted(projectContext, projectId, payload) : false;
          const result = await engineManager.generateChart(userDataPath(), event.sender, { ...enginePayload, songSections }, { settings });
          if (projectId) {
            try {
              await assertWritableFolder(projectContext.projectsFolder);
              saved = await persistGeneratedTake(projectContext, projectId, result, payload);
            } catch (err) {
              throw await annotateWriteFailure(err, projectContext.projectsFolder);
            }
          } else {
            saved = result;
          }
        } finally {
          if (projectId) {
            const left = generatingProjects.get(projectId) - 1;
            if (left > 0) generatingProjects.set(projectId, left);
            else generatingProjects.delete(projectId);
          }
        }
        if (saved.savedVersion && !event.sender.isDestroyed()) {
          event.sender.send("engine:jobEvent", { type: "project_saved", jobId: saved.jobId, projectId });
        }
        return saved;
      }
    )
  );

  // Inpaint: new notes for picked bars of a take. Nothing is saved here;
  // the edit screen puts the notes in its draft.
  ipcMain.handle("engine:inpaintChart", (event, payload) =>
    runEngineCommand(
      event,
      payload,
      {
        command: "generate",
        requireGeneratorId: true,
        fallbackError: "Inpaint failed.",
        beforeResolve: (raw) => {
          if (!raw?.inpaint) throw new Error("Inpaint needs bars to rewrite.");
        },
      },
      async ({ enginePayload, settings }) => {
        const result = await engineManager.generateChart(userDataPath(), event.sender, enginePayload, { settings });
        if (result.status !== "completed") return { jobId: result.jobId, status: result.status };
        return { jobId: result.jobId, status: result.status, chartText: result.chartText, inpaint: result.inpaint };
      }
    )
  );

  // Word by word: an LRC's timed lines aligned to the song's vocal.
  // Nothing is saved here; the Lyrics tab makes its take from the times.
  ipcMain.handle("engine:alignLyrics", (event, payload) =>
    runEngineCommand(
      event,
      payload,
      {
        command: "align-lyrics",
        requireGeneratorId: true,
        fallbackError: "Matching the singing failed.",
        beforeResolve: (raw) => {
          if (!raw?.alignLyrics) throw new Error("Matching needs lyrics with times.");
        },
      },
      async ({ enginePayload, settings }) =>
        engineManager.alignLyrics(userDataPath(), event.sender, enginePayload, { settings })
    )
  );

  let queueSleepBlock = null;
  ipcMain.handle("engine:keepAwake", (_event, on) => {
    if (on && queueSleepBlock == null) queueSleepBlock = powerSaveBlocker.start("prevent-app-suspension");
    if (!on && queueSleepBlock != null) {
      powerSaveBlocker.stop(queueSleepBlock);
      queueSleepBlock = null;
    }
  });

  ipcMain.handle("engine:cancelJob", async (event, payload) => {
    return engineManager.cancelJob(payload?.jobId, event.sender);
  });

  ipcMain.handle("engine:prepareDemucs", (event, payload) =>
    runEngineCommand(
      event,
      payload,
      { command: "prepare-demucs", fallbackError: "Demucs preparation failed." },
      ({ enginePayload, settings }) =>
        engineManager.prepareDemucs(userDataPath(), event.sender, enginePayload, { settings })
    )
  );

  ipcMain.handle("engine:seedSeparation", async (event, payload = {}) => {
    const enginePayload = await resolveEnginePayload(event, payload);
    const settings = await readAppSettings();
    await prepareCacheDirectory(settings);
    return engineManager.seedSeparation(userDataPath(), enginePayload, { settings });
  });

  ipcMain.handle("engine:readDemucsStem", async (_event, payload = {}) => {
    try {
      const settings = await readAppSettings();
      await prepareCacheDirectory(settings);
      const buf = await engineManager.readDemucsStem(
        userDataPath(),
        payload.path || payload.stemPath,
        { settings }
      );
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    } catch (err) {
      throw new Error(err.message || "Could not read Demucs stem.");
    }
  });

  // A Range-capable autochart-media://cache/... URL for an engine cache file
  // (cached padded lead-in audio), validated against the canonical cache
  // roots like readDemucsStem, so long takes stream instead of crossing IPC
  // as a raw ArrayBuffer. Also reports the file's size and name.
  ipcMain.handle("engine:engineCacheUrl", async (_event, payload = {}) => {
    try {
      const settings = await readAppSettings();
      await prepareCacheDirectory(settings);
      return await engineManager.engineCacheUrl(
        userDataPath(),
        payload.path || payload.stemPath,
        { settings }
      );
    } catch (err) {
      throw new Error(err.message || "Could not stream engine cache audio.");
    }
  });

  // Decodes a time window of a project's audio (or an engine-cache audio
  // file) to stereo float32 at 44,100 Hz with the bundled FFmpeg, for live
  // stem playback on streaming (long) songs. The source is resolved with the
  // same boundary rules as the media/cache handlers: a declared project
  // asset, or a file inside the canonical engine cache roots — never an
  // arbitrary path from the renderer.
  async function resolveAudioWindowSource(source = {}) {
    const kind = String(source.kind || "");
    if (kind === "project-asset") {
      const projectId = String(source.projectId || "");
      const fileName = String(source.fileName || "");
      if (!projectId || !fileName) throw new Error("A project audio asset is required.");
      const asset = await libraryStore.getMediaAssetSource(await libraryContext(), projectId, fileName, "audio");
      return { scope: `project:${asset.path}`, path: asset.path };
    }
    if (kind === "engine-cache") {
      const settings = await readAppSettings();
      await prepareCacheDirectory(settings);
      const { canonicalFile } = await engineManager.resolveEngineCacheFile(
        userDataPath(),
        String(source.path || ""),
        { settings },
        "Engine cache audio"
      );
      return { scope: `cache:${canonicalFile}`, path: canonicalFile };
    }
    throw new Error("Unknown audio window source.");
  }

  ipcMain.handle("engine:decodeAudioWindow", async (_event, payload = {}) => {
    try {
      const resolved = await resolveAudioWindowSource(payload.source || {});
      const buf = await windowDecoder.decode(resolved.scope, resolved.path, payload.startSeconds, payload.durationSeconds);
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    } catch (err) {
      throw new Error(err.message || "Could not decode the audio window.");
    }
  });

  // Kills the queued and running window decodes of one source that fall
  // outside the keep ranges (seconds), so a seek supersedes stale windows.
  ipcMain.handle("engine:cancelAudioWindows", async (_event, payload = {}) => {
    try {
      const resolved = await resolveAudioWindowSource(payload.source || {});
      const keep = Array.isArray(payload.keep) ? payload.keep : [];
      windowDecoder.cancel(resolved.scope, keep);
      return { ok: true };
    } catch (err) {
      throw new Error(err.message || "Could not cancel audio windows.");
    }
  });
}

// Set while a quit runs: each window's close holds for its saves
// (closeGuard.cjs), then quits the app again.
let quitRequested = false;

function createWindow() {
  const iconPath = resolveAppIconPath();
  // Default to the ~1280x800 design size, but never open larger than the
  // user's actual screen (small laptops).
  const { workArea } = screen.getPrimaryDisplay();
  const win = new BrowserWindow({
    width: Math.min(1280, workArea.width),
    height: Math.min(800, workArea.height),
    minWidth: Math.min(820, workArea.width),
    minHeight: Math.min(640, workArea.height),
    title: "Autochart",
    ...(iconPath ? { icon: iconPath } : {}),
    // Match the app's dark window plane so there's no white flash before the
    // renderer paints; reveal the window only once it has content.
    backgroundColor: "#14111b",
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // On Wayland a hidden window never paints, so ready-to-show can wait
  // forever; the page finishing its load shows it too.
  const reveal = () => {
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  };
  win.once("ready-to-show", reveal);
  win.webContents.once("did-finish-load", reveal);

  const sendFullscreenState = () => {
    if (!win.isDestroyed()) {
      win.webContents.send("window:fullscreen-changed", win.isFullScreen());
    }
  };
  win.on("enter-full-screen", sendFullscreenState);
  win.on("leave-full-screen", sendFullscreenState);

  setupWindowSecurity(win);
  holdCloseForSaves(win, {
    waitForWrites: () => libraryStore.waitForProjectWrites(),
    isQuitting: () => quitRequested,
    quit: () => app.quit(),
  });

  installWindowFit(win);

  if (releaseSmokePaths) {
    const releaseSmokeSenderId = win.webContents.id;
    releaseSmokeSenderIds.add(releaseSmokeSenderId);
    win.webContents.once("destroyed", () => {
      releaseSmokeSenderIds.delete(releaseSmokeSenderId);
    });
    win.webContents.once("did-finish-load", () => {
      writeReleaseSmokeReadyMarker(win).catch((error) => {
        console.error(`[electron] Release smoke readiness failed: ${error.message || error}`);
      });
    });
  }

  if (isDev) {
    win.loadURL(DEV_URL);
    if (process.env.AUTOCHART_DEVTOOLS === "1") {
      win.webContents.openDevTools({ mode: "detach" });
    }
  } else {
    win.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  }
}

function registerMediaProtocol() {
  protocol.handle(
    MEDIA_SCHEME,
    createMediaProtocolHandler({
      getPreviewSource: getVideoPreviewSource,
      getSource: async (songId, fileName) =>
        libraryStore.getMediaAssetSource(await libraryContext(), songId, fileName),
      // Engine cache media (cached padded analysis audio, Demucs stems) gets
      // the same Range-capable streaming as project assets, resolved against
      // the canonical engine cache roots with the readDemucsStem boundary.
      getCacheSource: async (relPath) =>
        engineManager.engineCacheMediaSource(userDataPath(), relPath, {
          settings: await readAppSettings(),
        }),
    })
  );
}

async function writeReleaseSmokeReadyMarker(win) {
  if (!releaseSmokePaths) return;
  await waitForReleaseSmokeRenderer(win);
  const marker = path.join(userDataPath(), "release-smoke-ready.json");
  const temporary = `${marker}.tmp-${process.pid}-${Date.now()}`;
  await fs.mkdir(userDataPath(), { recursive: true });
  try {
    await fs.writeFile(
      temporary,
      `${JSON.stringify({
        schemaVersion: 1,
        product: "Autochart",
        version: app.getVersion(),
        platform: process.platform,
        architecture: process.arch,
        processId: process.pid,
        readyAt: new Date().toISOString(),
      }, null, 2)}\n`,
      { encoding: "utf8", flag: "wx", mode: 0o600 }
    );
    await fs.rename(temporary, marker);
    console.log(`[electron] Release smoke renderer ready: ${marker}`);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

if (hasSingleInstanceLock) {
  app.whenReady().then(async () => {
    // Before the library is used: recover from a Controlled folder access
    // block on the projects folder (Windows only; no-op elsewhere).
    await recoverProjectsFolderFromFolderAccessBlock();
    modelManager.setDigestCacheFile(path.join(userDataPath(), "model-digest-cache.json"));
    setupApplicationMenu();
    registerIpcHandlers();
    registerUpdateHandlers();
    startAppUpdates();
    // Usage counts start with the app; their gate reads the settings fresh
    // each time, so nothing goes out before the notice was answered.
    usageCounts = usageCountsModule.createUsageCounts({
      readSettings: readStoredSettings,
      userDataPath: userDataPath(),
      releaseSmoke: Boolean(releaseSmokePaths),
    });
    usageCountsModule.setActive(usageCounts);
    usageCounts.start();
    feedback = feedbackModule.createFeedback();
    feedbackModule.setActive(feedback);
    registerMediaProtocol();
    createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else focusPrimaryWindow();
    });
  });

  // Quitting closes each window, which holds for its saves (see
  // holdCloseForSaves) and quits again once they land. A run still going ends
  // with the app: its engine child is killed instead of outliving it.
  app.on("before-quit", () => {
    quitRequested = true;
    windowDecoder.cancelAll();
    engineManager.cancelAllJobs();
    videoExport?.cancelAll().catch(() => {});
  });

  // Let a running video export kill its FFmpeg and remove its temp files
  // before the process exits.
  let videoQuitReady = false;
  let videoQuitPending = null;
  app.on("will-quit", (event) => {
    if (!videoExport || videoQuitReady) return;
    event.preventDefault();
    if (!videoQuitPending) {
      videoQuitPending = videoExport.cancelAll().catch(() => {}).finally(() => {
        videoQuitReady = true;
        videoQuitPending = null;
        // On macOS a quit asked for while this one is still being called off is
        // ignored, and the app would stay open with no window.
        setImmediate(() => app.quit());
      });
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
