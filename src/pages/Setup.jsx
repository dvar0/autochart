import { useEffect, useRef, useState } from "react";
import { I } from "../icons.jsx";
import { FretStrip } from "../components/index.jsx";
import ProgressRing from "../components/ProgressRing.jsx";
import LanguagePicker from "../components/LanguagePicker.jsx";
import { FRET_COLORS } from "../data/notePalette.js";
import { formatSize, readyFilePathsFromSetup, setupDownloadBytes } from "../data/generationCatalog.js";
import { friendlyTarget } from "../data/hardwareModes.js";
import { chooseModelsFolder, getAppSettings, markSetupComplete, updateAppSettings } from "../services/appSettings.js";
import { installAssets, scanModelSetup, subscribeModelInstallEvents } from "../services/modelSetup.js";
import { SongFeed, StartHighway } from "./Start.jsx";
import { msg, t, tn } from "../i18n/index.js";
import { modelLabel } from "../data/humanLabels.js";

// The first thing a new install shows: what Autochart does, which Fretformer 3
// parts to start with, and a button to get them. The wait is when the rest
// gets introduced. When the download finishes, the app opens on Generate.
// Everything else (other models, other folders, hardware) is in Settings.

const SETUP_PARTS = [
  { id: "guitar", packId: "fretformer-3-guitar", label: msg("Guitar"), modelLabel: "Fretformer 3 Guitar" },
  { id: "bass", packId: "fretformer-3-bass", label: msg("Bass"), modelLabel: "Fretformer 3 Bass" },
  { id: "drums", packId: "fretformer-3-drums", label: msg("Drums"), modelLabel: "Fretformer 3 Drums" },
];

const VOCALS_VARIANTS = {
  large: {
    id: "large",
    packId: "vocals-large",
    generatorId: "autochart.fretformer.v3-vocals-large-onnx",
    label: msg("Large"),
    note: msg("More accurate"),
    modelLabel: "Vocals Large",
  },
  small: {
    id: "small",
    packId: "vocals-small",
    generatorId: "autochart.fretformer.v3-vocals-small-onnx",
    label: msg("Small"),
    note: msg("Faster, lighter"),
    modelLabel: "Vocals Small",
  },
};

const VOCALS_VARIANT_LIST = [VOCALS_VARIANTS.small, VOCALS_VARIANTS.large];

const FEATURES = [
  { icon: I.music, title: msg("Generate"), text: msg("Drop in a song and get a full chart.") },
  { icon: I.spark, title: msg("Inpaint"), text: msg("Pick some bars and generate just those again.") },
  { icon: I.pencil, title: msg("Edit and play"), text: msg("Move notes by hand, then play it in Clone Hero or YARG.") },
];

function failureFrom(error) {
  const detail = String(error?.message || error || "");
  const text = /ENOSPC|no space left/i.test(detail)
    ? t("This drive ran out of space. Free some up or change the location, then try again.")
    : t("The download stopped. Check your connection and try again. Finished files are kept.");
  return { text, detail };
}

function DownloadProgress({ progress, downloadState, modelName, size }) {
  const percent = Number.isFinite(progress?.percent) ? progress.percent : null;
  const packCount = downloadState?.packCount || 1;
  const activeModel = downloadState?.modelName || modelName;
  const activeSize = downloadState?.totalSizeText || size;
  const label = percent == null
    ? t("Getting ready")
    : percent >= 100
      ? t("Finishing up")
      : packCount > 1
        ? t("Downloading {model} ({current} of {total})", {
          model: activeModel,
          current: downloadState.packIndex,
          total: packCount,
        })
        : t("Downloading {model}", { model: activeModel });
  return (
    <div
      className="setup-progress"
      role="progressbar"
      aria-label={label}
      aria-valuemin="0"
      aria-valuemax="100"
      aria-valuenow={percent ?? undefined}
    >
      <ProgressRing value={percent} />
      <div>
        <b>{label}</b>
        <span>{percent == null ? " " : t("{percent}% of {size}", { percent, size: activeSize })}</span>
      </div>
    </div>
  );
}

export default function Setup({ onDone }) {
  const [settings, setSettings] = useState(null);
  const [setup, setSetup] = useState(null);
  const [checking, setChecking] = useState(true);
  const [busy, setBusy] = useState("");
  const [failure, setFailure] = useState(null);
  const [progress, setProgress] = useState(null);
  const [downloadState, setDownloadState] = useState(null);
  const [started, setStarted] = useState(false);
  const [selected, setSelected] = useState({ guitar: true, bass: false, drums: false, vocals: false });
  const [vocalsSize, setVocalsSize] = useState("small");
  const [clockStart] = useState(() => performance.now());
  const downloadStateRef = useRef(null);

  const load = async () => {
    setChecking(true);
    setFailure(null);
    try {
      const [nextSettings, nextSetup] = await Promise.all([getAppSettings(), scanModelSetup()]);
      setSettings(nextSettings);
      setSetup(nextSetup);
    } catch (error) {
      setFailure({ text: t("Autochart couldn't check its files. Try again."), detail: String(error?.message || error) });
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => subscribeModelInstallEvents((event) => {
    const active = downloadStateRef.current;
    if (!active || active.packCount <= 1) {
      setProgress(event);
      return;
    }
    const packFraction = Number.isFinite(event?.percent) ? Math.max(0, Math.min(1, event.percent / 100)) : 0;
    const percent = active.totalWeight > 0
      ? Math.round(((active.doneWeight + active.currentWeight * packFraction) / active.totalWeight) * 100)
      : null;
    setProgress({ ...event, percent });
  }), []);

  const packsById = new Map((setup?.packs || []).map((pack) => [pack.id, pack]));
  const readyPaths = readyFilePathsFromSetup(setup);
  const activeVocals = VOCALS_VARIANTS[vocalsSize] || VOCALS_VARIANTS.small;
  const selectedEntries = [
    ...SETUP_PARTS.filter((part) => selected[part.id]),
    ...(selected.vocals ? [activeVocals] : []),
  ];
  const selectedPackIds = selectedEntries.map((entry) => entry.packId);
  const nonVocalSelectedPackIds = SETUP_PARTS.filter((part) => selected[part.id]).map((part) => part.packId);
  const packsToDownload = selectedEntries.filter((entry) => !packsById.get(entry.packId)?.ready);
  const neededBytes = setupDownloadBytes(packsToDownload.map((entry) => entry.packId), readyPaths);
  const size = formatSize(neededBytes);
  const downloading = busy === "downloading";
  const browserOnly = Boolean(setup?.browserOnly);
  const unsupported = !browserOnly && (setup?.combinedStatus === "unsupported" || setup?.supportedPlatform === false);
  const selectedReady = selectedEntries.length > 0 && packsToDownload.length === 0;
  const hasReadyModel = Boolean(setup?.generationReady);
  const damaged = packsToDownload.some((entry) => ["partial", "corrupt"].includes(packsById.get(entry.packId)?.status));
  const anyCorrupt = packsToDownload.some((entry) => packsById.get(entry.packId)?.status === "corrupt");

  // Deduplicated bytes needed on top of already-installed files (and shared
  // audio stays counted once across the selected parts).
  const freeBytes = setup?.modelsFolderFreeBytes;
  const outOfRoom = !selectedReady && !damaged && neededBytes > 0 && Number.isFinite(freeBytes) && freeBytes < neededBytes;
  // A pack whose Hugging Face repo revision isn't pinned yet stays disabled
  // with a quiet reason instead of failing on click.
  const notDownloadable = !browserOnly && !unsupported && packsToDownload.some((entry) => packsById.get(entry.packId)?.downloadable === false);
  const modelName = packsToDownload.length === 1 ? modelLabel(packsToDownload[0].modelLabel) : "Fretformer 3";
  const facts = !setup || unsupported || browserOnly
    ? ""
    : [
      neededBytes > 0 ? t("{size} download", { size }) : "",
      Number.isFinite(freeBytes) ? t("{size} free", { size: formatSize(freeBytes) }) : "",
    ].filter(Boolean).join(" · ");

  const finish = async () => {
    setBusy("finish");
    setFailure(null);
    try {
      await markSetupComplete();
      onDone?.();
    } catch (error) {
      setFailure({ text: t("Autochart couldn't finish setting up. Try again."), detail: String(error?.message || error) });
    } finally {
      setBusy("");
    }
  };

  const download = async () => {
    if (!packsToDownload.length) return;
    const queue = packsToDownload.slice();
    const cumulative = [];
    let previous = 0;
    for (let index = 0; index < queue.length; index += 1) {
      const total = setupDownloadBytes(queue.slice(0, index + 1).map((entry) => entry.packId), readyPaths);
      cumulative.push(Math.max(1, total - previous));
      previous = total;
    }
    const totalWeight = cumulative.reduce((sum, weight) => sum + weight, 0) || 1;
    const totalSizeText = size || formatSize(neededBytes);

    setBusy("downloading");
    setStarted(true);
    setFailure(null);
    setProgress({ phase: "starting", percent: null });
    try {
      if (selected.vocals) {
        const updated = await updateAppSettings({ defaultVocalsGeneratorId: activeVocals.generatorId });
        if (updated) setSettings(updated);
      }
      let doneWeight = 0;
      for (let index = 0; index < queue.length; index += 1) {
        const entry = queue[index];
        const nextState = {
          packIndex: index + 1,
          packCount: queue.length,
          modelName: modelLabel(entry.modelLabel),
          doneWeight,
          currentWeight: cumulative[index],
          totalWeight,
          totalSizeText,
        };
        downloadStateRef.current = nextState;
        setDownloadState(nextState);
        const result = await installAssets(entry.packId);
        if (result?.settings) setSettings(result.settings);
        doneWeight += cumulative[index];
      }
      const nextSetup = await scanModelSetup();
      setSetup(nextSetup);
      if (!nextSetup?.generationReady) throw new Error(t("The downloaded files didn't pass their check."));
      await markSetupComplete();
      onDone?.();
    } catch (error) {
      setFailure(failureFrom(error));
      setSetup(await scanModelSetup().catch(() => null) || setup);
    } finally {
      downloadStateRef.current = null;
      setDownloadState(null);
      setBusy("");
    }
  };

  const changeLocation = async () => {
    setBusy("folder");
    setFailure(null);
    try {
      const result = await chooseModelsFolder();
      if (result?.settings) setSettings(result.settings);
      else if (result) setSettings(result);
      setSetup(await scanModelSetup());
    } catch (error) {
      setFailure({ text: t("That folder can't be used. Pick another one."), detail: String(error?.message || error) });
    } finally {
      setBusy("");
    }
  };

  const togglePart = (id) => {
    setFailure(null);
    setSelected((current) => ({ ...current, [id]: !current[id] }));
  };

  const partNote = (packId, checked) => {
    if (packsById.get(packId)?.ready) return { text: t("Ready"), ready: true };
    if (checked) return { text: t("Selected"), ready: false };
    const before = setupDownloadBytes(selectedPackIds, readyPaths);
    const after = setupDownloadBytes([...selectedPackIds, packId], readyPaths);
    const delta = Math.max(0, after - before);
    const formatted = formatSize(delta);
    return { text: formatted ? (selectedPackIds.length ? `+${formatted}` : formatted) : "", ready: false };
  };

  const vocalsVariantNote = (variant) => {
    if (packsById.get(variant.packId)?.ready) return { text: t("Ready"), ready: true };
    const before = setupDownloadBytes(nonVocalSelectedPackIds, readyPaths);
    const after = setupDownloadBytes([...nonVocalSelectedPackIds, variant.packId], readyPaths);
    const delta = Math.max(0, after - before);
    const formatted = formatSize(delta);
    return { text: formatted ? (nonVocalSelectedPackIds.length ? `+${formatted}` : formatted) : "", ready: false };
  };

  const downloadLabel = (() => {
    if (!packsToDownload.length) return t("Download");
    if (packsToDownload.length === 1) {
      return size
        ? t("Download {model} · {size}", { model: modelLabel(packsToDownload[0].modelLabel), size })
        : t("Download {model}", { model: modelLabel(packsToDownload[0].modelLabel) });
    }
    return tn(
      packsToDownload.length,
      "Download {count} part · {size}",
      "Download {count} parts · {size}",
      { size }
    );
  })();

  const action = (() => {
    if (!setup) return failure ? { label: t("Try again"), run: load } : { label: t("Checking…"), disabled: true };
    if (browserOnly) return { label: t("Open Browser Preview"), run: finish };
    if (unsupported) return { label: t("Not available here"), disabled: true };
    if (selectedReady) return { label: t("Start charting"), icon: I.music, run: finish };
    if (selectedEntries.length === 0) {
      return hasReadyModel
        ? { label: t("Start charting"), icon: I.music, run: finish }
        : { label: t("Download"), icon: I.download, disabled: true };
    }
    if (notDownloadable) return { label: downloadLabel, icon: I.download, disabled: true };
    if (outOfRoom) return { label: downloadLabel, icon: I.download, disabled: true };
    if (failure) return { label: t("Try again"), run: download };
    if (damaged) return { label: anyCorrupt ? t("Repair download") : t("Finish download"), icon: I.download, run: download };
    return { label: downloadLabel, icon: I.download, run: download };
  })();

  const hint = (() => {
    if (failure || downloading) return null;
    if (browserOnly) return t("This preview can't download models or make charts.");
    if (unsupported) return setup?.message || t("{target} isn't supported.", { target: friendlyTarget(setup) });
    if (selectedEntries.length === 0 && !hasReadyModel) return t("Pick at least one part to start with.");
    if (notDownloadable) return t("Not available to download yet.");
    if (outOfRoom) return t("Needs {needed} free. This drive has {free}.", { needed: size || formatSize(neededBytes), free: formatSize(freeBytes) });
    if (damaged) return anyCorrupt
      ? t("Some files are damaged. Only those get downloaded again.")
      : t("Part of it is already here. Only the rest gets downloaded.");
    return null;
  })();
  const warned = Boolean(failure) || unsupported || outOfRoom;
  const pickLocked = Boolean(busy) || downloading;
  const ActionIcon = action.icon;
  const vocalsRowNote = partNote(activeVocals.packId, selected.vocals);

  return (
    <div className="start-page setup-page">
      <LanguagePicker className="setup-language" />
      <div className="start-head">
        <div className="setup-wordmark">
          <span className="logo-star"><I.star /></span>
          <span className="wordmark">AUTOCHART</span>
          <FretStrip className="setup-wordmark-strip" />
        </div>
        <h1 className="start-title">{t("Chart any song")}</h1>
        <p className="start-sub">{t("Get guitar, bass, drums and vocals charts for Clone Hero and YARG, right on this computer.")}</p>
        <div className="start-feed-wrap">
          <SongFeed startAt={clockStart} />
          <StartHighway startAt={clockStart} />
        </div>

        <section className="setup-model" aria-label={t("Model")}>
          <div className="setup-model-head">
            <b>Fretformer 3</b>
            {selectedReady
              ? <span className="setup-model-ready"><I.check /> {t("Ready")}</span>
              : <span className="setup-model-facts">{facts}</span>}
          </div>
          <p>{t("Pick the parts to start with. You can add or remove models anytime in Settings.")}</p>

          {!browserOnly && !unsupported && (
            <>
              <div className="setup-parts" role="group" aria-label={t("Instruments")}>
                {SETUP_PARTS.map((part) => {
                  const checked = selected[part.id];
                  const note = partNote(part.packId, checked);
                  return (
                    <button
                      key={part.id}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      disabled={pickLocked}
                      className={"setup-part" + (checked ? " is-on" : "") + (note.ready ? " is-ready" : "")}
                      onClick={() => togglePart(part.id)}
                    >
                      <span className="setup-check" aria-hidden="true">{checked && <I.tick />}</span>
                      <span className="setup-part-copy">
                        <b>{t(part.label)}</b>
                        <span className={"setup-part-size" + (note.ready ? " is-ready" : "")}>{note.text}</span>
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="setup-beta">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={selected.vocals}
                  disabled={pickLocked}
                  className={"setup-part setup-beta-row" + (selected.vocals ? " is-on" : "") + (vocalsRowNote.ready ? " is-ready" : "")}
                  onClick={() => togglePart("vocals")}
                >
                  <span className="setup-check" aria-hidden="true">{selected.vocals && <I.tick />}</span>
                  <span className="setup-beta-label">
                    <b>{t("Vocals")}</b>
                    <span className="model-tag beta">{t("Beta")}</span>
                  </span>
                  <span className={"setup-part-size" + (vocalsRowNote.ready ? " is-ready" : "")}>{vocalsRowNote.text}</span>
                </button>
                <p className="setup-beta-warn">
                  {t("Pitched notes and lyrics. Uses more memory and runs slower than the other models, especially Large without a GPU.")}
                </p>
                {selected.vocals && (
                  <div className="setup-vocals-sizes" role="radiogroup" aria-label={t("Vocals model size")}>
                    {VOCALS_VARIANT_LIST.map((variant) => {
                      const active = vocalsSize === variant.id;
                      const variantNote = vocalsVariantNote(variant);
                      return (
                        <button
                          key={variant.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          disabled={pickLocked}
                          className={"setup-vocal-opt" + (active ? " is-on" : "")}
                          onClick={() => {
                            setFailure(null);
                            setVocalsSize(variant.id);
                          }}
                        >
                          <span className="setup-vocal-top">
                            <b>{t(variant.label)}</b>
                            <span className={"setup-part-size" + (variantNote.ready ? " is-ready" : "")}>{variantNote.text}</span>
                          </span>
                          <small>{t(variant.note)}</small>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}

          {!browserOnly && (
            <div className="setup-model-where">
              <span title={settings?.modelsFolder || ""}>{settings?.modelsFolder || " "}</span>
              <button type="button" className="start-link" onClick={changeLocation} disabled={Boolean(busy) || checking || unsupported}>
                <I.folder /> {t("Change location")}
              </button>
            </div>
          )}
        </section>

        <div className="setup-action">
          {downloading ? (
            <DownloadProgress progress={progress} downloadState={downloadState} modelName={modelName} size={size} />
          ) : (
            <button
              type="button"
              className="btn-primary start-cta"
              onClick={action.run}
              disabled={Boolean(action.disabled) || Boolean(busy)}
              aria-describedby="setup-action-reason"
            >
              {ActionIcon && <ActionIcon />} {action.label}
            </button>
          )}
        </div>

        <div
          id="setup-action-reason"
          className={"start-hint" + (warned ? " is-error" : "")}
          role={warned ? "alert" : "status"}
          aria-live={warned ? "assertive" : "polite"}
        >
          {failure?.text || hint}
        </div>
        <div className="setup-failure-slot">
          {failure?.detail && (
            <details className="setup-failure">
              <summary>{t("Details")}</summary>
              <p>{failure.detail}</p>
            </details>
          )}
        </div>

        <ul className={"setup-features" + (started ? " is-shown" : "")} aria-hidden={!started}>
          {FEATURES.map((feature, index) => {
            const Icon = feature.icon;
            return (
              <li key={feature.title} className="release-feature">
                <span className="release-feature-icon" style={{ "--gem": FRET_COLORS[index] }} aria-hidden="true"><Icon /></span>
                <span className="release-feature-copy">
                  <b>{t(feature.title)}</b>
                  <span>{t(feature.text)}</span>
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
