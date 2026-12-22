import { useEffect, useRef, useState } from "react";
import LanguagePicker from "../components/LanguagePicker.jsx";
import ExportMenu from "../components/ExportMenu.jsx";
import { msg, rich, t, tn, useLanguage } from "../i18n/index.js";
import { modelLabel } from "../data/humanLabels.js";
import { I } from "../icons.jsx";
import { formatSize } from "../data/generationCatalog.js";
import { formatById, formatsFor, hasFormatChoice, normalizeFormatId } from "../data/exportFormats.js";
import { DeviceReadout, UNCHECKED_DEVICE, browserLabel, deviceFromProbe, memoryText } from "../components/DeviceFacts.jsx";
import { askConfirm } from "../components/ConfirmDialog.jsx";
import InstallProgress from "../components/InstallProgress.jsx";
import {
  friendlyTarget,
  hardwareModeCaveat,
  hardwareModeForPlatform,
  hardwareModesForPlatform,
  humanizeStatus,
  humanizeRuntime,
  humanizeSupportLabel,
  normalizeHardwareMode,
} from "../data/hardwareModes.js";
import { CATALOG_DEFAULT_GENERATOR_ID, MODEL_FAMILIES, MODEL_GENERATIONS, defaultGeneratorIdFrom, isBetaGenerator, partGeneratorFrom, partPickKey, pickAfterRemoval } from "../data/modelFamilies.js";
import {
  chooseCacheFolder,
  chooseCloneHeroLibraryFolder,
  chooseLibraryFolder,
  chooseModelsFolder,
  chooseProjectsFolder,
  clearCacheFolder,
  dismissFolderAccessNotice,
  dismissSettingsRecoveryNotice,
  getAppSettings,
  openSettingsPath,
  resetSettingsPath,
  updateAppSettings,
} from "../services/appSettings.js";
import { listGenerators } from "../services/generation.js";
import { queueSongsUsingGenerators } from "../services/generationQueue.js";
import {
  activeModelInstalls, installAssets, probeHardware, removeModelDownloads, scanModelSetup, subscribeModelInstallEvents,
} from "../services/modelSetup.js";
import { NOTICE_LINKS, openNotice } from "../services/notices.js";
import { SITE_LINKS } from "../data/siteLinks.js";
import { electronPlatform, isWebApp } from "../services/runtimeBridge.js";

const EMPTY_SETTINGS = {
  setupComplete: false,
  cloneHeroLibraryFolder: "",
  rb3XboxLibraryFolder: "",
  rb3Ps3LibraryFolder: "",
  projectsFolder: "",
  modelsFolder: "",
  cacheParentFolder: "",
  cacheFolder: "",
  hardwareMode: "auto",
  defaultGeneratorId: "",
  fillInDrafts: false,
  keepStems: false,
  exportStems: false,
  exportFormat: "",
  librarySaveFormat: "folder",
  pathDefaults: null,
  homeFolder: "",
  settingsRecovery: null,
  folderAccessNotice: null,
};

const FOLDER_ROWS = [
  { key: "cloneHeroLibraryFolder", title: msg("Clone Hero / YARG songs"), choose: chooseCloneHeroLibraryFolder },
  { key: "rb3XboxLibraryFolder", title: msg("Rock Band 3 · Xbox 360 songs"), choose: () => chooseLibraryFolder(formatById("rb3-xbox360")) },
  { key: "rb3Ps3LibraryFolder", title: msg("Rock Band 3 · PS3 songs"), choose: () => chooseLibraryFolder(formatById("rb3-ps3")) },
  { key: "projectsFolder", title: msg("Projects"), choose: chooseProjectsFolder },
  { key: "cacheFolder", title: msg("Cache"), choose: chooseCacheFolder },
  { key: "modelsFolder", title: msg("Model files"), choose: chooseModelsFolder },
];

const KEEP_STEMS_HELP = msg("Charts only need a few MB from each separation, so the separated stems (hundreds of MB a song) are deleted afterwards. Turn this on to keep them. Playing stems separates the song again when they're gone.");

const EXPORT_STEMS_HELP = msg("Saves each charted part's sound in its own file, so Clone Hero and YARG can quiet it when you miss. Hitting every note sounds the same as the original.");

const FILL_IN_DRAFTS_HELP = msg("Inpaint normally redoes the bars you pick. Turn this on to also use it in Generate to write a whole chart, and to pick it for new projects. It's still experimental.");

// Why a downloaded model can't be taken away from here.
const REMOVE_BLOCKED_TEXT = { linked: msg("Linked from a development folder") };

// In the browser: total bytes a model line would still download, from the
// browser's cache, else the size it's listed with.
function webDownloadSize(family, generatorsById) {
  const setup = generatorsById.get(family.generatorId)?.setup || {};
  const mb = setup.downloadMb || family.downloadMb || 0;
  return mb ? formatSize(mb * 1e6) : "";
}

const NOTICE_BUTTONS = [
  { key: "releaseNotes", label: msg("Release notes") },
  { key: "thirdParty", label: msg("Licenses") },
  { key: "ffmpegLicense", label: msg("FFmpeg license") },
  { key: "privacy", label: msg("Privacy") },
];

// Last values the page saw. Revisits render these immediately and refresh them
// in the background instead of waiting on the model scan again.
const lastLoaded = { settings: null, setup: null, hardware: null, manifest: null };

function shortPath(value, home) {
  if (!value) return "";
  if (home && (value === home || value.startsWith(home + "/") || value.startsWith(home + "\\"))) {
    return "~" + value.slice(home.length);
  }
  return value;
}

function gpuName(hardware) {
  const name = hardware?.nvidia?.detected ? hardware.nvidia.gpus?.[0]?.name || "" : "";
  return name.replace(/^NVIDIA\s+(GeForce\s+)?/i, "");
}

function performanceSummary(hardware, unsupported) {
  if (unsupported) return t("{platform} is unsupported.", { platform: friendlyTarget(hardware) });
  if (!hardware) return t("Checking hardware…");
  const device = hardware.selectedMode === "cpu" ? hardware.cpu : gpuName(hardware);
  const mode = hardware.selectedModeLabel;
  return device ? t("Using {mode} · {device}", { mode, device }) : t("Using {mode}", { mode });
}

const USAGE_COUNTS_HELP = msg("Anonymous usage stats");

const UPDATE_CHECK_HELP = msg("Once a day, Autochart checks GitHub for a newer version. Nothing about you or your songs is sent.");

// One status for a family's generators: ready, missing, partial (some files),
// or repair (a file failed verification).
function familyStatus(family, generatorsById, manifestLoaded) {
  if (!manifestLoaded) return "checking";
  const statuses = [family.generatorId, family.inpaintGeneratorId]
    .filter(Boolean)
    .map((id) => generatorsById.get(id)?.setup?.status || "missing");
  if (statuses.includes("unsupported")) return "unsupported";
  if (statuses.some((status) => status === "corrupt" || status === "partial")) return "repair";
  if (statuses.every((status) => status === "ready")) return "ready";
  return statuses.some((status) => status === "ready") ? "partial" : "missing";
}

// The browser version downloads each model the first time it's used, and the
// Inpaint model separately, so a family is ready once its own model is in the
// browser.
function webFamilyStatus(family, generatorsById, manifestLoaded) {
  if (!manifestLoaded) return "checking";
  const setup = generatorsById.get(family.generatorId)?.setup;
  if (!setup || setup.status === "unsupported") return "unsupported";
  return setup.downloaded ? "ready" : "missing";
}

function StatusPill({ status, label = "" }) {
  const value = status || "missing";
  return <span className={`setup-status ${value}`}>{label ? t(label) : humanizeStatus(value)}</span>;
}

// A settings row's default-format dropdown: the same format menu as the
// split buttons, in default-picking mode (Video isn't a default).
function FormatSelect({ kind, platform, value, onChange, disabled }) {
  useLanguage();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const formats = formatsFor(kind, platform);
  const current = formats.find((format) => format.id === value) || formats[0];
  if (!current) return null;
  return (
    <>
      <button
        type="button"
        ref={triggerRef}
        className="export-select"
        onClick={() => setOpen((next) => !next)}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        title={kind === "library" ? t("Choose save format") : t("Choose export format")}
      >
        <span>{t(current.label)}</span>
        {current.ext && !current.film && <span className="export-select-ext">{current.ext}</span>}
        <I.chev aria-hidden="true" />
      </button>
      {open && (
        <ExportMenu
          kind={kind}
          platform={platform}
          mode="default"
          defaultId={current.id}
          includeVideo={false}
          anchorRef={triggerRef}
          triggerRef={triggerRef}
          onDefault={onChange}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

// The browser's models count as usable before they're downloaded (they
// download on first use), so its pill says what's actually in the browser.
function webModelFilesPill(setup) {
  if (!setup) return { status: "checking" };
  const statuses = Object.values(setup.generatorReadiness || {});
  if (statuses.some((status) => status.downloaded)) return { status: "ready", label: msg("Downloaded") };
  if (statuses.some((status) => status.status === "partial")) return { status: "partial", label: msg("Partly downloaded") };
  return { status: "missing", label: msg("Not downloaded") };
}

// A model's status line. The main process words it in English, so model
// statuses are said again here in the current language.
const MODEL_STATUS_TEXT = {
  ready: msg("{model} is ready."),
  missing: msg("{model} is missing."),
  corrupt: msg("{model} needs repair."),
  unsupported: msg("{model} is not supported on this platform."),
  partial: msg("{model} is partly installed."),
};

function componentMessage(component) {
  const text = component.kind === "chart-model" && MODEL_STATUS_TEXT[component.status];
  return text ? t(text, { model: component.label }) : component.message || component.kind;
}

function ComponentCard({ component }) {
  const files = Array.isArray(component.files) ? component.files : [];
  return (
    <div className="setup-component">
      <div className="setup-component-main">
        <div>
          <h3>{component.label}</h3>
          <p>{componentMessage(component)}</p>
        </div>
        <StatusPill status={component.status} />
      </div>
      <div className="setup-component-meta">
        <span>{component.kind}</span>
        {component.version && <span>{component.version}</span>}
        {component.license && <span>{component.license}</span>}
      </div>
      {files.length > 0 && (
        <details className="setup-details">
          <summary>{t("Exact files")}</summary>
          <div className="setup-file-list">
            {files.map((file, index) => (
              <div key={`${file.path}-${index}`} className="setup-file-row">
                <StatusPill status={file.status} />
                <span>{file.resolvedPath || file.path}</span>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

// What the browser version can see of the device. Browsers don't name the
// processor, and some don't name the graphics card.
function WebHardwareDetails({ hardware }) {
  const webgpu = hardware.webgpuAvailable
    ? hardware.selectedMode === "webgpu" ? t("Available") : t("Available, set to processor")
    : t("Not available");
  const gpu = hardware.webgpuAvailable ? hardware.gpuDetails || t("Not named by this browser") : t("Not reachable");
  const threads = hardware.cpuCount ? tn(hardware.cpuCount, "{count} thread", "{count} threads") : t("Not reported");
  return (
    <div className="hardware-details">
      <div><span>{t("Browser")}</span><b>{browserLabel()}</b></div>
      <div><span>WebGPU</span><b>{webgpu}</b></div>
      <div><span>GPU</span><b>{gpu}</b></div>
      <div><span>CPU</span><b>{hardware.crossOriginIsolated ? threads : t("{threads}, one used (page not isolated)", { threads })}</b></div>
      <div><span>{t("Memory")}</span><b>{memoryText(hardware.totalMemoryMb ? hardware.totalMemoryMb / 1024 : null)}</b></div>
      <div><span>{t("Runtime")}</span><b>{humanizeRuntime(hardware.selectedRuntimePack)}</b></div>
    </div>
  );
}

// Model file checks, hardware, and the folders the scan looked in. Opens over
// the page so the main cards keep their layout.
function DiagnosticsSheet({ setup, hardware, busy, onCheck, onClose }) {
  const components = setup?.components || [];
  const chartComponents = components.filter((component) => component.kind === "chart-model");
  const runtimeComponents = components.filter((component) => component.kind === "runtime");
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <>
      <div className="settings-sheet-scrim" onClick={onClose} aria-hidden="true" />
      <section className="settings-sheet" role="dialog" aria-label={t("Diagnostics")}>
        <header className="ms-head">
          <h2>{t("Diagnostics")}</h2>
          <button type="button" className="ms-close" onClick={onClose} aria-label={t("Close diagnostics")} title={t("Close (Esc)")}>
            <I.plus />
          </button>
        </header>
        <div className="settings-sheet-body">
          <div className="advanced-row">
            <div>
              <b>{t("Model files")}</b>
              <small>{isWebApp() ? t("Checks which model files this browser has.") : t("Checks every installed file against its checksum.")}</small>
            </div>
            <div className="advanced-row-actions">
              {isWebApp()
                ? <StatusPill {...webModelFilesPill(setup)} />
                : <StatusPill status={setup ? setup.combinedStatus || setup.standardPack?.status || "missing" : "checking"} />}
              <button
                className="settings-secondary"
                onClick={onCheck}
                disabled={Boolean(busy)}
                title={busy ? t("Wait for the current settings operation to finish.") : t("Check the model files again")}
              >
                <I.spark /> {busy === "loading" ? t("Checking…") : t("Check files")}
              </button>
            </div>
          </div>
          {[...chartComponents, ...runtimeComponents].map((component) => (
            <ComponentCard key={component.id} component={component} />
          ))}
          {hardware && isWebApp() && <WebHardwareDetails hardware={hardware} />}
          {hardware && !isWebApp() && (
            <div className="hardware-details">
              <div><span>{t("Platform")}</span><b>{friendlyTarget(hardware)}</b></div>
              {hardware.supportLabel && <div><span>{t("Support")}</span><b>{humanizeSupportLabel(hardware.supportLabel)}</b></div>}
              <div><span>CPU</span><b>{hardware.cpu || t("Unknown")}</b></div>
              <div><span>GPU</span><b>{hardware.nvidia?.detected ? hardware.nvidia.gpus.map((gpu) => gpu.name).join(", ") : t("Not detected")}</b></div>
              <div><span>{t("Runtime")}</span><b>{humanizeRuntime(hardware.selectedRuntimePack)}</b></div>
              <div><span>{t("Provider")}</span><b>{humanizeStatus(hardware.providerStatus)}</b></div>
            </div>
          )}
          {setup?.sourceRoots?.length > 0 && (
            <div className="setup-file-list">
              <b className="settings-sheet-label">{t("Folders checked")}</b>
              {setup.sourceRoots.map((root) => (
                <div className="setup-file-row" key={root}>
                  <span>{root}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </>
  );
}

export default function Settings() {
  const [settings, setSettingsState] = useState(() => lastLoaded.settings || EMPTY_SETTINGS);
  const [setup, setSetupState] = useState(() => lastLoaded.setup);
  const [hardware, setHardwareState] = useState(() => lastLoaded.hardware);
  const [manifest, setManifestState] = useState(() => lastLoaded.manifest);
  const setSettings = (next) => setSettingsState((current) => {
    const value = typeof next === "function" ? next(current) : next;
    lastLoaded.settings = value;
    return value;
  });
  const setSetup = (value) => {
    lastLoaded.setup = value;
    setSetupState(value);
  };
  const setHardware = (value) => {
    lastLoaded.hardware = value;
    setHardwareState(value);
  };
  const setManifest = (value) => {
    lastLoaded.manifest = value;
    setManifestState(value);
  };
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [installProgress, setInstallProgress] = useState(null);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [openGroups, setOpenGroups] = useState({});
  const platform = isWebApp() ? "web" : "desktop";

  // Each source fills in as soon as it answers; settings are instant, the
  // model scan is the slow one. Only an explicit rescan blocks the controls.
  const loadAll = async ({ fresh = false } = {}) => {
    if (fresh) setBusy("loading");
    setMessage("");
    try {
      await Promise.all([
        getAppSettings().then((next) => setSettings({ ...EMPTY_SETTINGS, ...next })),
        scanModelSetup({ fresh }).then(setSetup),
        probeHardware().then(setHardware),
      ]);
      // After the scan so a fresh check's digests are reused here.
      setManifest(await listGenerators());
    } catch (err) {
      setMessage({ text: err.message || t("Could not load settings."), tone: "error" });
    } finally {
      if (fresh) setBusy("");
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  useEffect(() => subscribeModelInstallEvents(setInstallProgress), []);

  const refreshModels = async () => {
    const [nextSetup, nextHardware] = await Promise.all([scanModelSetup(), probeHardware()]);
    setSetup(nextSetup);
    setHardware(nextHardware);
    const nextManifest = await listGenerators();
    setManifest(nextManifest);
    return nextManifest;
  };

  const runAction = async (label, action) => {
    setBusy(label);
    setMessage("");
    try {
      const result = await action();
      if (result?.settings) setSettings({ ...EMPTY_SETTINGS, ...result.settings });
      else if (result && ("projectsFolder" in result || "setupComplete" in result)) {
        setSettings({ ...EMPTY_SETTINGS, ...result });
      }
      if (label !== "opening") await refreshModels();
      setMessage(
        result?.canceled || label === "opening"
          ? ""
          : label === "clear-cache"
            ? t("Cache cleared.")
            : t("Settings updated.")
      );
    } catch (err) {
      setMessage({ text: err.message || t("Settings action failed."), tone: "error" });
    } finally {
      setBusy("");
    }
  };

  const confirmAndClearCache = async () => {
    const cachePath = settings.cacheFolder;
    if (!cachePath) return;
    const confirmed = await askConfirm({
      title: t("Clear the cache?"),
      body: t("This deletes Autochart's separations and analysis for good. Your projects stay."),
      detail: cachePath,
      confirmLabel: t("Clear cache"),
      danger: true,
    });
    if (confirmed) {
      void runAction("clear-cache", () => clearCacheFolder(cachePath));
    }
  };

  // The mode only matters to the next run, so the pick shows at once and saves
  // quietly; then the hardware check reruns so the card shows where runs go.
  // Only the latest pick's check is shown when they overlap.
  const hardwareModeSeq = useRef(0);
  const updateHardwareMode = async (mode) => {
    const previous = settings;
    const hardwareMode = normalizeHardwareMode(mode);
    const seq = ++hardwareModeSeq.current;
    setSettings((current) => ({ ...current, hardwareMode }));
    setMessage("");
    try {
      const next = await updateAppSettings({ hardwareMode });
      if (seq !== hardwareModeSeq.current) return;
      setSettings({ ...EMPTY_SETTINGS, ...next });
      const nextHardware = await probeHardware();
      if (seq === hardwareModeSeq.current) setHardware(nextHardware);
      // In the browser the mode picks which builds download, so the Models
      // card's statuses and sizes change with it.
      if (isWebApp() && seq === hardwareModeSeq.current) {
        const nextSetup = await scanModelSetup();
        const nextManifest = await listGenerators();
        if (seq === hardwareModeSeq.current) {
          setSetup(nextSetup);
          setManifest(nextManifest);
        }
      }
    } catch (err) {
      if (seq !== hardwareModeSeq.current) return;
      setSettings(previous);
      setMessage({ text: err.message || t("Could not update hardware mode."), tone: "error" });
    }
  };

  // Model preferences save quietly: the selected row and the switch show the result.
  const updateModelPreference = async (patch) => {
    const previous = settings;
    setSettings((current) => ({ ...current, ...patch }));
    try {
      const next = await updateAppSettings(patch);
      setSettings({ ...EMPTY_SETTINGS, ...next });
    } catch (err) {
      setSettings(previous);
      setMessage({ text: err.message || t("Could not save the model setting."), tone: "error" });
    }
  };

  const installModels = async (family) => {
    setBusy(`installing-${family.id}`);
    setMessage("");
    setInstallProgress({ phase: "starting", percent: 0, message: t("Preparing download.") });
    try {
      const result = await installAssets(family.packId);
      if (result?.settings) setSettings({ ...EMPTY_SETTINGS, ...result.settings });
      if (result?.setup) setSetup(result.setup);
      await refreshModels();
      setInstallProgress((current) => ({ ...(current || {}), phase: "complete", percent: 100 }));
      setMessage(t("Model installed."));
    } catch (err) {
      setInstallProgress((current) => ({ ...(current || {}), phase: "failed" }));
      setMessage({ text: err.message || t("Could not install the model."), tone: "error" });
    } finally {
      setBusy("");
    }
  };

  // A download started on another screen shows its progress here instead of
  // offering the same download again.
  useEffect(() => {
    const active = activeModelInstalls();
    const downloadable = [...MODEL_FAMILIES, ...MODEL_GENERATIONS.flatMap((group) => group.boxes.flatMap((box) => box.lines))];
    const model = downloadable.find((item) => item.packId && active.includes(item.packId));
    if (model) void installModels(model);
  }, []);

  // Browser version: models and separations live in the browser's storage, which
  // phones run short of, so they can be removed here.
  const removeDownloads = async (request, question, family = null) => {
    // The picks as this page shows them now: an empty saved pick still names a
    // model, so the pick a removal moves has to be compared as shown.
    const picked = { defaultGeneratorId, defaultVocalsGeneratorId: vocalsGeneratorId };
    const confirmed = await askConfirm({ title: t("Remove downloads?"), body: question, confirmLabel: t("Remove"), danger: true });
    if (!confirmed) return;
    setBusy(request.all ? "removing-all" : `removing-${request.packId}`);
    setMessage("");
    try {
      const result = await removeModelDownloads(request);
      if (result?.setup) setSetup(result.setup);
      const nextManifest = await refreshModels();
      // A pick that named the model that just left moves to one that can run.
      if (family) {
        const patch = pickAfterRemoval(family, settings, nextManifest?.generators || [], picked);
        // Generate remembers a vocals part pick of its own: it would still
        // name the model that left.
        if (patch.defaultVocalsGeneratorId) {
          try { localStorage.removeItem(partPickKey("vocals")); } catch { /* nothing remembered */ }
        }
        if (Object.keys(patch).length) await updateModelPreference(patch);
      }
      setInstallProgress(null);
      setMessage(t("Removed."));
    } catch (err) {
      setMessage({ text: err.message || t("Could not remove the models."), tone: "error" });
    } finally {
      setBusy("");
    }
  };

  const removeFamily = (family) => {
    // Songs waiting in the queue still need the model: it goes after they run.
    const queued = queueSongsUsingGenerators([family.generatorId, family.inpaintGeneratorId].filter(Boolean));
    if (queued) {
      setMessage({
        text: tn(
          queued,
          "{count} song in the queue uses {model}. Remove it after it finishes.",
          "{count} songs in the queue use {model}. Remove it after they finish.",
          { model: modelLabel(family.label) }
        ),
        tone: "info",
      });
      return;
    }
    if (!web) {
      const pack = (setup?.packs || []).find((item) => item.id === family.packId);
      const bytes = Number(pack?.freeBytes) || 0;
      void removeDownloads(
        { packId: family.packId },
        bytes
          ? t("{model} leaves this computer, freeing {size}. Charts you made with it stay.", { model: modelLabel(family.label), size: formatSize(bytes) })
          : t("{model} leaves this computer. Charts you made with it stay.", { model: modelLabel(family.label) }),
        family
      );
      return;
    }
    // What removing the whole download frees (its Inpaint model too).
    const bytes = generatorsById.get(family.generatorId)?.setup?.bytes || 0;
    void removeDownloads(
      { packId: family.packId },
      bytes
        ? t("{model} leaves this browser, freeing {size}. It downloads again the next time you use it.", { model: modelLabel(family.label), size: formatSize(bytes) })
        : t("{model} leaves this browser. It downloads again the next time you use it.", { model: modelLabel(family.label) })
    );
  };

  // Under a megabyte is only the models' small manifest files.
  const storedTotal = (setup?.cachedBytes || 0) + (setup?.stemBytes || 0);
  const storedBytes = storedTotal >= 1e6 ? storedTotal : 0;

  const removeAll = () => {
    const parts = [
      setup?.cachedBytes >= 1e6 ? t("models {size}", { size: formatSize(setup.cachedBytes) }) : "",
      setup?.stemBytes >= 1e6 ? t("separations {size}", { size: formatSize(setup.stemBytes) }) : "",
    ].filter(Boolean).join(", ");
    void removeDownloads(
      { all: true },
      parts
        ? t("Models and separations leave this browser ({sizes}). They come back the next time you generate. Your songs and charts stay.", { sizes: parts })
        : t("Models and separations leave this browser. They come back the next time you generate. Your songs and charts stay.")
    );
  };

  const openBundledNotice = async (key) => {
    try {
      const opened = await openNotice(key);
      if (!opened) {
        setMessage({ text: t("Notices are available in the desktop app."), tone: "info" });
      }
    } catch (err) {
      setMessage({ text: err.message || t("Could not open the notice."), tone: "error" });
    }
  };

  const generators = manifest?.generators || [];
  const generatorsById = new Map(generators.map((generator) => [generator.id, generator]));
  const manifestLoaded = Boolean(manifest);
  const preferences = { ...manifest?.preferences, defaultGeneratorId: settings.defaultGeneratorId, fillInDrafts: settings.fillInDrafts };
  const defaultGeneratorId = defaultGeneratorIdFrom(generators, preferences);
  const isReady = (generatorId) => Boolean(generatorsById.get(generatorId)?.setup?.ready);
  const web = isWebApp();

  const unsupported = setup?.combinedStatus === "unsupported" || hardware?.supportedPlatform === false;
  const targetPlatform = setup?.platform || hardware?.platform || electronPlatform();
  const hardwareModes = hardwareModesForPlatform(targetPlatform);
  const aboutLinks = (
    <>
      {NOTICE_BUTTONS.map((notice) => (
        <button key={notice.key} className="settings-secondary" onClick={() => openBundledNotice(notice.key)}>
          {t(notice.label)}
        </button>
      ))}
      <a className="settings-secondary" href={NOTICE_LINKS.ffmpeg} target="_blank" rel="noreferrer">
        {t("FFmpeg legal")}
      </a>
    </>
  );
  const selectedHardwareMode = hardwareModeForPlatform(settings.hardwareMode, targetPlatform);
  const home = settings.homeFolder;

  const messageText = typeof message === "string" ? message : message?.text;
  const messageTone = typeof message === "object" ? message.tone : "success";

  const familyAction = (family) => {
    const status = (web ? webFamilyStatus : familyStatus)(family, generatorsById, manifestLoaded);
    const pack = (setup?.packs || []).find((item) => item.id === family.packId);
    const downloadable = web || Boolean(pack && pack.downloadable !== false);
    const size = web
      ? webDownloadSize(family, generatorsById)
      : pack
        ? formatSize(pack.missingBytes ?? pack.downloadBytes)
        : "";
    // Every model that's on this computer can be taken away here, and the
    // button stays in place (disabled) when it can't be: a development
    // checkout's link, or files somewhere Autochart doesn't remove from.
    const removable = web ? status === "ready" : Boolean(pack?.removable);
    const showsRemove = removable || (!web && Boolean(pack) && status === "ready");
    const removeTitle = removable
      ? web ? t("Remove {model} from this browser", { model: modelLabel(family.label) }) : t("Remove {model}", { model: modelLabel(family.label) })
      : t(REMOVE_BLOCKED_TEXT[pack?.removeBlocked] || "Remove {model}", { model: modelLabel(family.label) });
    const removeButton = showsRemove ? (
      <button
        type="button"
        className="settings-secondary model-remove"
        onClick={() => removeFamily(family)}
        disabled={Boolean(busy) || !removable}
        aria-label={t("Remove {model}", { model: modelLabel(family.label) })}
        title={removeTitle}
      >
        <I.trash />
      </button>
    ) : null;
    if (status === "checking") return <StatusPill status="checking" />;
    if (status === "unsupported") return <StatusPill status="unsupported" />;
    if (status === "ready") {
      return (
        <>
          <StatusPill status="ready" />
          {removeButton}
        </>
      );
    }
    const installing = busy === `installing-${family.id}`;
    const spaceShort = web && generatorsById.get(family.generatorId)?.setup?.spaceShort;
    const label = installing
      ? t("Installing…")
      : spaceShort
        ? t("Not enough space")
        : status === "missing"
          ? size ? t("Download · {size}", { size }) : t("Download")
          : t("Repair");
    const reason = spaceShort
      ? t("Needs {needed} MB, about {free} MB is free on this device.", { needed: spaceShort.neededMb, free: spaceShort.freeMb })
      : !downloadable
        ? t("Not available to download yet.")
        : busy && !installing
          ? t("Wait for the current settings operation to finish.")
          : "";
    return (
      <>
        <button
          className={(downloadable && !family.experimental ? "btn-primary" : "settings-secondary") + " model-action"}
          onClick={() => installModels(family)}
          disabled={!downloadable || Boolean(spaceShort) || Boolean(busy)}
          aria-describedby={`settings-install-reason-${family.id}`}
          title={reason || t("Download {model}", { model: family.label })}
        >
          {label}
        </button>
        <span id={`settings-install-reason-${family.id}`} className="sr-only">{reason}</span>
        {removeButton}
      </>
    );
  };

  // Without a manifest to ask (loading, or no engine) every desktop model is listed.
  const listedLine = (line) => !(web && line.desktopOnly)
    && (generators.length ? generatorsById.has(line.generatorId) : !web);
  const lineName = (line) => (line.name ? t(line.name) : line.shortLabel);
  const vocalsGeneratorId = partGeneratorFrom(generators, "vocals", settings.defaultVocalsGeneratorId)?.id;

  const lineAction = (line) => {
    if (!isBetaGenerator(line.generatorId)) return familyAction(line);
    const installed = isReady(line.generatorId);
    const downloaded = web ? generatorsById.get(line.generatorId)?.setup?.downloaded : installed;
    // In the browser it downloads the first time Inpaint runs.
    if (downloaded) return <StatusPill status="ready" />;
    if (installed) return null;
    const parent = MODEL_FAMILIES.find((item) => item.id === line.familyId);
    return <span className="model-row-note">{t("With {model}", { model: parent.label })}</span>;
  };

  // A model line is picked by clicking it: the guitar models and the vocals
  // models each have one pick. One that isn't ready (or Inpaint while "Write
  // whole charts" is off) can't be picked yet. A group with one model to pick
  // has no pick: its line only shows the model's download.
  // Picking keeps every box as it's shown: a folded box that opened for the
  // old pick stays open instead of snapping shut under the pointer.
  const pickChart = (generatorId) => {
    const shown = {};
    for (const group of MODEL_GENERATIONS) {
      for (const box of group.boxes) {
        if (box.folded) shown[box.id] = box.lines.some((line) => line.generatorId === defaultGeneratorId);
      }
    }
    setOpenGroups((current) => ({ ...shown, ...current }));
    return updateModelPreference({ defaultGeneratorId: generatorId });
  };
  const linePick = (line, group, selectable) => {
    if (line.fixed || !selectable) return null;
    const enabled = isReady(line.generatorId) && (!isBetaGenerator(line.generatorId) || settings.fillInDrafts);
    const reason = !isReady(line.generatorId)
      ? t("Download {model} first", { model: modelLabel(line.label) })
      : enabled ? t("Start new projects with {model}", { model: modelLabel(line.label) }) : t("Turn on Write whole charts first");
    return {
      enabled,
      reason,
      selected: (group.part ? vocalsGeneratorId : defaultGeneratorId) === line.generatorId,
      pick: () => (group.part ? pickVocals(line.generatorId) : pickChart(line.generatorId)),
    };
  };
  const pickVocals = (generatorId) => {
    try { localStorage.removeItem(partPickKey("vocals")); } catch { /* nothing remembered */ }
    return updateModelPreference({ defaultVocalsGeneratorId: generatorId });
  };

  const modelLine = (line, group, selectable) => {
    const pick = linePick(line, group, selectable);
    const beta = isBetaGenerator(line.generatorId);
    return (
      <div
        className={"model-line" + (pick ? " pickable" : "") + (pick?.selected ? " selected" : "") + (pick && !pick.enabled ? " locked" : "")}
        key={line.id}
      >
        {/* Covers the whole line so a click anywhere picks it; the line's own
            buttons sit above it. */}
        {pick && (
          <button
            type="button"
            role="radio"
            aria-checked={pick.selected}
            aria-label={modelLabel(line.label)}
            className="model-pick"
            onClick={pick.pick}
            disabled={!pick.enabled}
            title={pick.reason}
          />
        )}
        {pick && <span className="model-radio" aria-hidden="true" />}
        <span className={`model-badge ${line.id}${line.badge.length > 1 ? " wide" : ""}`} aria-hidden="true">{line.badge}</span>
        <div className="model-row-copy">
          <div className="model-row-name">
            <b>{lineName(line)}</b>
            {(line.recommended || line.experimental || pick?.selected) && (
              <span className="model-tags">
                {line.recommended && <span className="model-tag recommended">{t("Recommended")}</span>}
                {line.experimental && <span className="model-tag beta">{t("Experimental")}</span>}
                {pick?.selected && <span className="model-tag default">{t("Default")}</span>}
              </span>
            )}
          </div>
          {beta ? (
            <div className="model-row-option">
              <span id="settings-fill-in-drafts">{t("Write whole charts")}</span>
              <span className="model-tag beta">{t("Beta")}</span>
              <i
                className="ms-info"
                role="img"
                aria-label={t(FILL_IN_DRAFTS_HELP)}
                title={t(FILL_IN_DRAFTS_HELP)}
              >
                <I.info />
              </i>
              <button
                type="button"
                role="switch"
                aria-checked={settings.fillInDrafts}
                aria-labelledby="settings-fill-in-drafts"
                className={"model-switch" + (settings.fillInDrafts ? " on" : "")}
                onClick={() => setFillInDrafts(!settings.fillInDrafts)}
              >
                <span className="model-switch-knob" aria-hidden="true" />
              </button>
            </div>
          ) : line.about && <small>{t(line.about)}</small>}
        </div>
        <div className="model-row-action">{lineAction(line)}</div>
      </div>
    );
  };

  const modelGroup = (group) => {
    const boxes = group.boxes
      .map((box) => ({ ...box, lines: box.lines.filter(listedLine) }))
      .filter((box) => box.lines.length);
    if (!boxes.length) return null;
    // Only a group with more than one model to pick has a default to pick.
    const selectable = boxes.flatMap((box) => box.lines).filter((line) => !line.fixed).length > 1;
    const titleId = `settings-models-${group.id}`;
    return (
      <div className="model-gen" key={group.id}>
        <div className="model-gen-head">
          <b id={titleId}>{t(group.label)}</b>
          {group.beta && <span className="model-tag beta">{t("Beta")}</span>}
          {group.info && (
            <i className="ms-info" role="img" aria-label={t(group.info)} title={t(group.info)}>
              <I.info />
            </i>
          )}
          {selectable && <span className="model-gen-hint">{t("Default for new projects")}</span>}
        </div>
        <div
          className="model-gen-list"
          role={selectable ? "radiogroup" : undefined}
          aria-labelledby={selectable ? titleId : undefined}
        >
          {boxes.map((box) => {
            // A folded box starts open while it holds the picked chart model.
            const holdsPick = box.lines.some((line) => line.generatorId === defaultGeneratorId);
            const folded = box.folded && !(openGroups[box.id] ?? holdsPick);
            const listId = `settings-models-${box.id}-list`;
            return (
              <div className="model-box" key={box.id}>
                {box.folded && (
                  <button
                    type="button"
                    className="model-fold"
                    aria-expanded={!folded}
                    aria-controls={listId}
                    onClick={() => setOpenGroups((current) => ({ ...current, [box.id]: folded }))}
                  >
                    <span className="model-fold-name">{t(box.label)}</span>
                    <span className="model-fold-state">{folded ? t("Show") : t("Hide")} <I.chev aria-hidden="true" /></span>
                  </button>
                )}
                <div
                  className={"model-lines" + (box.across && box.lines.length > 1 ? " across" : "")}
                  id={listId}
                  hidden={folded}
                >
                  {box.lines.map((line) => modelLine(line, group, selectable))}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  const setFillInDrafts = (on) => {
    const patch = { fillInDrafts: on };
    // Turning drafting off moves new projects back to the recommended model.
    if (!on && isBetaGenerator(defaultGeneratorId)) {
      patch.defaultGeneratorId = manifest?.preferences?.catalogDefaultGeneratorId || CATALOG_DEFAULT_GENERATOR_ID;
    }
    void updateModelPreference(patch);
  };

  return (
    <div className="ac-body settings-page">
      <main className="settings-main">
        <header className="page-head settings-head">
          <h1 className="page-title">{t("Settings")}</h1>
          <div className="settings-head-actions">
            <LanguagePicker />
            <button className="settings-secondary" onClick={() => setDiagnosticsOpen(true)} title={t("Model files and hardware")}>
              <I.info /> {t("Diagnostics")}
            </button>
          </div>
        </header>

        {settings.settingsRecovery && (
          <section className="settings-card settings-recovery" role="status">
            <div>
              <h2 className="settings-card-title">{t("Your settings were reset")}</h2>
              <p className="settings-card-sub">
                {rich("The old settings file couldn't be read. It's saved at <code>{path}</code>.", { code: (text) => <code>{text}</code> }, { path: settings.settingsRecovery.backupPath })}
              </p>
            </div>
            <button
              className="settings-secondary"
              disabled={Boolean(busy)}
              onClick={() => runAction("dismiss-recovery", dismissSettingsRecoveryNotice)}
            >
              {t("Dismiss")}
            </button>
          </section>
        )}

        {settings.folderAccessNotice && (
          <section className="settings-card settings-recovery" role="status">
            <div>
              <h2 className="settings-card-title">{t("Your projects moved")}</h2>
              <p className="settings-card-sub">
                {t("Windows blocked Autochart from saving in {place}, so your projects now live in {folder}.", {
                  place: settings.folderAccessNotice.place || settings.folderAccessNotice.fromFolder,
                  folder: settings.folderAccessNotice.folder,
                })}
              </p>
              {settings.folderAccessNotice.failed?.length > 0 && (
                <p className="settings-card-sub">
                  {t("Some projects couldn't be copied. Their originals are still in {folder}.", { folder: settings.folderAccessNotice.fromFolder })}
                </p>
              )}
            </div>
            <button
              className="settings-secondary"
              disabled={Boolean(busy)}
              onClick={() => runAction("dismiss-folder-access", dismissFolderAccessNotice)}
            >
              {t("Dismiss")}
            </button>
          </section>
        )}

        <div className={"settings-grid" + (isWebApp() ? " is-web" : "")}>
          <div className="settings-col">
          <section className="settings-card settings-models" aria-labelledby="settings-models-title">
            <div className="settings-card-head">
              <h2 className="settings-card-title" id="settings-models-title">{t("Models")}</h2>
            </div>

            <div className="model-list">
              {MODEL_GENERATIONS.map(modelGroup)}
            </div>

            {(busy.startsWith("installing-") || installProgress) && <InstallProgress progress={installProgress} />}

            {web && (
              <div className="model-storage">
                <span>{storedBytes ? t("{size} on this device", { size: formatSize(storedBytes) }) : t("Nothing downloaded yet")}</span>
                <button
                  type="button"
                  className="settings-secondary"
                  onClick={removeAll}
                  disabled={Boolean(busy) || !storedBytes}
                  title={t("Remove every model and separated stem from this browser")}
                >
                  <I.trash /> {t("Remove all")}
                </button>
              </div>
            )}
          </section>
          </div>

          <div className="settings-col">
          {/* The browser keeps its files in its own storage: no folders to pick. */}
          {!isWebApp() && <section className="settings-card settings-folders" aria-labelledby="settings-folders-title">
            <div className="settings-card-head">
              <h2 className="settings-card-title" id="settings-folders-title">{t("Folders")}</h2>
            </div>
            <div className="folder-list">
              {FOLDER_ROWS.map((row) => {
                const value = settings[row.key];
                const atDefault = settings.pathDefaults ? value === (settings.pathDefaults[row.key] || "") : false;
                return (
                  <div className="folder-row" key={row.key}>
                    <div className="folder-row-copy">
                      <b>{t(row.title)}</b>
                      <button
                        type="button"
                        className={"folder-path" + (value ? "" : " empty")}
                        onClick={() => runAction("opening", () => openSettingsPath(row.key))}
                        disabled={Boolean(busy) || !value}
                        title={value ? t("Open {path}", { path: value }) : ""}
                      >
                        {value ? shortPath(value, home) : t("Not set")}
                      </button>
                    </div>
                    <div className="folder-row-actions">
                      {row.key === "cacheFolder" && (
                        <button
                          className="folder-link"
                          onClick={confirmAndClearCache}
                          disabled={Boolean(busy) || !value}
                          title={t("Delete separations and analysis")}
                        >
                          {t("Clear")}
                        </button>
                      )}
                      <button
                        className="folder-link"
                        onClick={() => runAction(`reset-${row.key}`, () => resetSettingsPath(row.key))}
                        disabled={Boolean(busy) || atDefault}
                        title={atDefault ? t("Already the default") : t("Go back to the default folder")}
                      >
                        {t("Reset")}
                      </button>
                      <button
                        className="settings-secondary"
                        onClick={() => runAction(row.key, row.choose)}
                        disabled={Boolean(busy)}
                        title={t("Choose another folder")}
                      >
                        {t("Change")}
                      </button>
                    </div>
                  </div>
                );
              })}
              <div className="folder-option">
                <span id="settings-keep-stems">{t("Keep separated stems")}</span>
                <i className="ms-info" role="img" aria-label={t(KEEP_STEMS_HELP)} title={t(KEEP_STEMS_HELP)}>
                  <I.info />
                </i>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.keepStems}
                  aria-labelledby="settings-keep-stems"
                  className={"model-switch" + (settings.keepStems ? " on" : "")}
                  onClick={() => void updateModelPreference({ keepStems: !settings.keepStems })}
                >
                  <span className="model-switch-knob" aria-hidden="true" />
                </button>
              </div>
            </div>
          </section>}

          <section className="settings-card settings-perf" aria-labelledby="settings-perf-title">
            <div className="settings-card-head">
              <h2 className="settings-card-title" id="settings-perf-title">{t("Performance")}</h2>
              {!isWebApp() && (
                <span className="settings-card-hint" title={hardwareModeCaveat(settings.hardwareMode, targetPlatform)}>
                  {performanceSummary(hardware, unsupported)}
                </span>
              )}
            </div>
            <div
              className="perf-modes"
              role="radiogroup"
              aria-labelledby="settings-perf-title"
              style={{ gridTemplateColumns: `repeat(${hardwareModes.length}, minmax(0, 1fr))` }}
            >
              {hardwareModes.map((mode) => (
                <button
                  key={mode.value}
                  role="radio"
                  aria-checked={selectedHardwareMode === mode.value}
                  className={selectedHardwareMode === mode.value ? "active" : ""}
                  onClick={() => updateHardwareMode(mode.value)}
                  disabled={Boolean(busy) || unsupported}
                >
                  {mode.label}
                </button>
              ))}
            </div>
            {isWebApp()
              ? <DeviceReadout device={hardware ? deviceFromProbe(hardware) : UNCHECKED_DEVICE} />
              : hardware?.fallbackReason && <p className="settings-card-sub warn">{hardware.fallbackReason}</p>}
          </section>

          <section className="settings-card settings-export" aria-labelledby="settings-export-title">
            <div className="settings-card-head">
              <h2 className="settings-card-title" id="settings-export-title">{t("Export")}</h2>
            </div>
            <div className="folder-list">
              {/* A default to pick only where there's more than one format. */}
              {hasFormatChoice("export", platform, { defaults: true }) && <div className="folder-option export-option">
                <span id="settings-export-format">{t("Export")}</span>
                <FormatSelect
                  kind="export"
                  platform={platform}
                  value={normalizeFormatId(settings.exportFormat, "export", platform)}
                  onChange={(id) => void updateModelPreference({ exportFormat: id })}
                  disabled={Boolean(busy)}
                />
              </div>}
              {hasFormatChoice("library", platform, { defaults: true }) && <div className="folder-option export-option">
                <span id="settings-library-format">{t("Save")}</span>
                <FormatSelect
                  kind="library"
                  platform={platform}
                  value={normalizeFormatId(settings.librarySaveFormat, "library", platform)}
                  onChange={(id) => void updateModelPreference({ librarySaveFormat: id })}
                  disabled={Boolean(busy)}
                />
              </div>}
              <div className="folder-option export-option">
                <span id="settings-export-stems">{t("Mute a part on a miss")}</span>
                <i className="ms-info" role="img" aria-label={t(EXPORT_STEMS_HELP)} title={t(EXPORT_STEMS_HELP)}>
                  <I.info />
                </i>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.exportStems}
                  aria-labelledby="settings-export-stems"
                  className={"model-switch" + (settings.exportStems ? " on" : "")}
                  onClick={() => void updateModelPreference({ exportStems: !settings.exportStems })}
                >
                  <span className="model-switch-knob" aria-hidden="true" />
                </button>
              </div>
            </div>
          </section>
          </div>

        {/* About is quiet text, not a card that looks like a setting. */}
        <footer className="settings-about-foot" aria-label={t("About")}>
          <div className="about-line">
          <span>{web ? t("Your songs and charts stay in this browser.") : t("Your songs and charts stay on this computer.")}</span>
          <div className="about-switches">
            <div className="folder-option">
              <span id="settings-usage-counts">{t("Help improve Autochart")}</span>
              <i className="ms-info" role="img" aria-label={t(USAGE_COUNTS_HELP)} title={t(USAGE_COUNTS_HELP)}>
                <I.info />
              </i>
              <button
                type="button"
                role="switch"
                aria-checked={settings.shareUsageCounts !== false}
                aria-labelledby="settings-usage-counts"
                className={"model-switch" + (settings.shareUsageCounts !== false ? " on" : "")}
                onClick={() => void updateModelPreference({ shareUsageCounts: settings.shareUsageCounts === false })}
              >
                <span className="model-switch-knob" aria-hidden="true" />
              </button>
            </div>
            {!web && (
              <div className="folder-option">
                <span id="settings-check-updates">{t("Check for updates")}</span>
                <i className="ms-info" role="img" aria-label={t(UPDATE_CHECK_HELP)} title={t(UPDATE_CHECK_HELP)}>
                  <I.info />
                </i>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.checkForUpdates !== false}
                  aria-labelledby="settings-check-updates"
                  className={"model-switch" + (settings.checkForUpdates !== false ? " on" : "")}
                  onClick={() => void updateModelPreference({ checkForUpdates: settings.checkForUpdates === false })}
                >
                  <span className="model-switch-knob" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
          </div>
          <div className="about-links">
            <a className="settings-secondary" href={SITE_LINKS.repo} target="_blank" rel="noreferrer">GitHub</a>
            {aboutLinks}
          </div>
        </footer>
        </div>

        {diagnosticsOpen && (
          <DiagnosticsSheet
            setup={setup}
            hardware={hardware}
            busy={busy}
            onCheck={() => loadAll({ fresh: true })}
            onClose={() => setDiagnosticsOpen(false)}
          />
        )}

        {messageText && (
          <div
            className={`${messageTone === "error" ? "play-error" : "play-info"} settings-message`}
            role={messageTone === "error" ? "alert" : "status"}
            aria-live={messageTone === "error" ? "assertive" : "polite"}
          >
            {messageText}
          </div>
        )}
      </main>
    </div>
  );
}
