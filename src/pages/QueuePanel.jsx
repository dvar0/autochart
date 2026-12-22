import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { AlbumArt } from "../components/index.jsx";
import SongCover from "../components/SongCover.jsx";
import { GENERATION_DIFFICULTIES } from "../data/generationSettings.js";
import { PART_BY_ID, isBetaGenerator } from "../data/modelFamilies.js";
import useCoverAccent from "../hooks/useCoverAccent.js";
import { isMissingLibraryFolderError } from "../hooks/useLibraryFolderGate.js";
import { I } from "../icons.jsx";
import { listGenerators } from "../services/generation.js";
import {
  QUEUE_PARTS,
  clearFinishedQueue,
  clearQueue,
  exportQueue,
  getQueue,
  partRunState,
  queuePartAvailable,
  queuePartGenerator,
  queueSummary,
  removeFromQueue,
  retryQueueItem,
  runPercent,
  saveQueueToGame,
  setQueueManifest,
  setQueueOpen,
  setQueuePartSettings,
  setQueueSettings,
  startQueue,
  stopQueue,
  subscribeQueue,
  togglePauseAfterSong,
  toggleQueueItemPart,
} from "../services/generationQueue.js";
import { subscribeModelInstalls } from "../services/modelSetup.js";
import { generatorDifficultyIds } from "../services/projectRun.js";
import { PartIcon } from "./generate/parts.jsx";
import LyricsPopover from "./queue/LyricsPopover.jsx";
import PartSettingsPopover from "./queue/PartSettingsPopover.jsx";
import { t, tn } from "../i18n/index.js";
import { modelLabel } from "../data/humanLabels.js";
import ExportMenu from "../components/ExportMenu.jsx";
import { defaultFormatId, formatsFor, libraryFormat } from "../data/exportFormats.js";
import useExportFormatDefault from "../hooks/useExportFormatDefault.js";
import { isWebApp } from "../services/runtimeBridge.js";

const DIFF_LETTERS = { easy: "E", medium: "M", hard: "H", expert: "X" };
const DIFF_TONE_CLASS = { easy: "e", medium: "m", hard: "h", expert: "x" };
const NO_SONG = { artSeed: null };
const RING_CIRCUMFERENCE = 2 * Math.PI * 12.5;
// A popover keeps this far from the panel's edges.
const POP_GAP = 10;
// The vocals model menu's last choice: no model, lyrics with times only.
const TIMED_VOCALS = "timed";

function lyricsChipState(item, queue) {
  const vocalsCfg = queue.settings.parts.vocals;
  const vocalsOn = Boolean(vocalsCfg?.enabled && queuePartAvailable("vocals", queue) && !item.disabledParts.includes("vocals"));
  if (!vocalsOn) return { kind: "na", label: t("Vocals off"), interactive: false };
  const lyr = item.lyrics || {};
  if (lyr.status === "loading") return { kind: "loading", label: t("Looking up lyrics…"), interactive: true };
  if (lyr.status === "multiple") {
    const count = lyr.results?.length || 0;
    return { kind: "warn", label: tn(count, "{count} match · pick one", "{count} matches · pick one"), interactive: true };
  }
  if (lyr.status === "found" && lyr.hasLyrics) {
    if (lyr.timed) return { kind: "ok", label: t("Lyrics with times"), interactive: true };
    return {
      kind: vocalsCfg.mode === "timed" ? "warn" : "plain",
      label: t("Lyrics, no times"),
      interactive: true,
    };
  }
  return {
    kind: "plain",
    label: vocalsCfg.mode === "timed" ? t("None found · skipped") : t("None found · model listens"),
    interactive: true,
  };
}

// Places a popover inside the panel, under the control that opened it or above
// it when there's no room below, never past the panel's edges.
function PanelPopover({ panelRef, anchor, onLost, children }) {
  const ref = useRef(null);
  const [top, setTop] = useState(null);
  useLayoutEffect(() => {
    const place = () => {
      const panel = panelRef.current;
      const pop = ref.current;
      if (!panel || !pop) return;
      if (!anchor?.isConnected) {
        onLost();
        return;
      }
      const box = panel.getBoundingClientRect();
      const at = anchor.getBoundingClientRect();
      const height = pop.offsetHeight;
      let next = at.bottom - box.top + 6;
      if (next + height > box.height - POP_GAP) next = at.top - box.top - 6 - height;
      setTop(Math.max(POP_GAP, Math.min(next, box.height - POP_GAP - height)));
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(ref.current);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [panelRef, anchor, onLost]);
  return (
    <div className="queue-pop-place" ref={ref} style={{ top: top ?? 0, visibility: top == null ? "hidden" : undefined }}>
      {children}
    </div>
  );
}

function PartBadge({ part, state, canToggle, onToggle }) {
  // A part the queue isn't making takes no room.
  if (state.status === "na") return null;
  const partLabel = t(PART_BY_ID[part].label);
  const title = state.status === "off"
    ? t("{part} off for this song", { part: partLabel })
    : state.status === "running"
      ? t("{part} · {percent}%", { part: partLabel, percent: state.percent })
      : state.status === "done"
        ? t("{part} done", { part: partLabel })
        : state.status === "skipped"
          ? t("{part} skipped", { part: partLabel })
          : state.status === "failed"
            ? t("{part} failed", { part: partLabel })
            : canToggle
              ? t("Turn {part} off for this song", { part: partLabel })
              : partLabel;

  const className = `q-pt is-${state.status}`;
  const dashOffset = RING_CIRCUMFERENCE * (1 - (state.percent || 0) / 100);
  const inner = (
    <>
      {state.status === "running" && (
        <svg className="q-pt-ring" viewBox="0 0 29 29" aria-hidden="true">
          <circle className="q-pt-ring-track" cx="14.5" cy="14.5" r="12.5" fill="none" strokeWidth="2.5" />
          <circle
            className="q-pt-ring-fill"
            cx="14.5"
            cy="14.5"
            r="12.5"
            fill="none"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 14.5 14.5)"
          />
        </svg>
      )}
      <PartIcon part={part} />
    </>
  );

  if (canToggle) {
    return (
      <button
        type="button"
        className={className}
        onClick={onToggle}
        title={title}
        aria-label={title}
        aria-pressed={state.status !== "off"}
      >
        {inner}
      </button>
    );
  }
  return (
    <span className={className} title={title} aria-label={title}>
      {inner}
    </span>
  );
}

function QueueSongRow({ item, song, queue, theme, locked, modelsLoading, lyricsOpen, onToggleLyrics, onOpen }) {
  const { tint } = useCoverAccent(song || NO_SONG, theme);
  const runningRun = item.runs.find((run) => run.status === "running") || null;
  const failedRuns = item.runs.filter((run) => run.status === "failed");
  const chip = lyricsChipState(item, queue);
  const canUseCpu = failedRuns.some((run) => run.canUseCpu);

  let sub;
  if (runningRun) {
    const partName = t(PART_BY_ID[runningRun.part]?.label || runningRun.part);
    const stageText = t(item.stage || "Charting");
    const pct = runPercent(item, runningRun);
    const step = pct > 0 ? t("{part} · {stage} {percent}%", { part: partName, stage: stageText, percent: pct }) : t("{part} · {stage}", { part: partName, stage: stageText });
    sub = <small className="is-st">{item.onCpu ? t("{step} on CPU", { step }) : step}</small>;
  } else if (failedRuns.length) {
    const first = failedRuns[0];
    const partName = t(PART_BY_ID[first.part]?.label || first.part);
    sub = (
      <small className="is-err" role="alert">
        <span>{t("{part} failed: {error}", { part: partName, error: first.error })}</span>
        {canUseCpu && (
          <button
            type="button"
            className="q-retry"
            onClick={() => retryQueueItem(item.songId, { cpu: true })}
            disabled={modelsLoading}
            title={modelsLoading ? t("Checking models…") : undefined}
          >
            {t("Retry on CPU")}
          </button>
        )}
        <button
          type="button"
          className="q-retry"
          onClick={() => retryQueueItem(item.songId)}
          disabled={modelsLoading}
          title={modelsLoading ? t("Checking models…") : undefined}
        >
          {t("Retry")}
        </button>
      </small>
    );
  } else if (item.saveError) {
    sub = <small className="is-err" role="alert">{item.saveError}</small>;
  } else if (item.saved) {
    sub = <small>{item.artist ? `${item.artist} · ${t("Saved")}` : t("Saved")}</small>;
  } else {
    sub = <small>{item.artist || t("No artist")}</small>;
  }

  return (
    <li
      className={"q-row" + (runningRun ? " is-run" : failedRuns.length || item.saveError ? " is-failed" : "")}
      style={runningRun ? { "--q-tint": tint } : undefined}
      data-song-id={item.songId}
    >
      <button
        type="button"
        className="q-row-cover"
        onClick={() => onOpen(item.songId)}
        title={t("Open {title}", { title: item.title })}
      >
        {song ? <SongCover song={song} /> : <AlbumArt seed={item.title} label={item.artist} />}
      </button>

      <div className="q-row-copy">
        <button
          type="button"
          className="q-row-title"
          onClick={() => onOpen(item.songId)}
          title={t("Open {title}", { title: item.title })}
        >
          {item.title}
        </button>
        {sub}
      </div>

      <button
        type="button"
        className="q-row-x"
        onClick={() => removeFromQueue([item.songId])}
        disabled={Boolean(runningRun) || locked}
        aria-label={t("Remove {title} from the queue", { title: item.title })}
        title={t("Remove from the queue")}
      >
        <I.close />
      </button>

      <div className="q-row-foot">
        {chip.interactive ? (
          <button
            type="button"
            className={"q-lyr" + (chip.kind === "ok" ? " is-ok" : chip.kind === "warn" ? " is-warn" : "") + (lyricsOpen ? " is-sel" : "")}
            onClick={(event) => onToggleLyrics(event.currentTarget)}
            aria-expanded={lyricsOpen}
            title={chip.label}
          >
            {chip.kind === "loading" ? <span className="q-lyr-spin" aria-hidden="true" /> : <I.music aria-hidden="true" />}
            <span>{chip.label}</span>
          </button>
        ) : (
          <span className="q-lyr is-na" title={chip.label}><span>{chip.label}</span></span>
        )}
        <div className="q-parts">
          {QUEUE_PARTS.map((part) => {
            const pState = partRunState(item, part, queue);
            return (
              <PartBadge
                key={part}
                part={part}
                state={pState}
                canToggle={pState.status === "waiting" || pState.status === "off"}
                onToggle={() => toggleQueueItemPart(item.songId, part)}
              />
            );
          })}
        </div>
      </div>
    </li>
  );
}

// A part's model, picked where its name shows. Vocals can also go without a
// model, made from lyrics with times alone.
function ModelPick({ part, queue, modelsLoading }) {
  const cfg = queue.settings.parts[part];
  const choices = queue.choices[part] || [];
  const generator = queuePartGenerator(part, queue);
  const timed = part === "vocals" && cfg.mode === "timed";
  const value = timed ? TIMED_VOCALS : generator?.id || "";
  const label = timed
    ? t("No model · timed lyrics")
    : modelsLoading
    ? t("Checking models…")
    : modelLabel(generator?.label) || t(PART_BY_ID[part].noModel || "No model");
  const pick = (id) => {
    if (id === TIMED_VOCALS) setQueuePartSettings(part, { mode: "timed" });
    else setQueuePartSettings(part, part === "vocals" ? { mode: "sing", generatorId: id } : { generatorId: id });
  };
  // The menu opens whenever it has something other than the current pick.
  const options = choices.length + (part === "vocals" ? 1 : 0) + (value ? 0 : 1);
  return (
    <label className="q-model" title={label}>
      <span>{label}</span>
      <I.chev aria-hidden="true" />
      <select
        value={value}
        onChange={(event) => pick(event.target.value)}
        // The focus box is for the keyboard: a menu opened with the mouse
        // doesn't keep one once it closes.
        onPointerDown={(event) => { event.currentTarget.parentElement.dataset.pointer = ""; }}
        onBlur={(event) => { if (event.relatedTarget) delete event.currentTarget.parentElement.dataset.pointer; }}
        onKeyUp={(event) => { if (event.key === "Tab") delete event.currentTarget.parentElement.dataset.pointer; }}
        disabled={queue.running || modelsLoading || options < 2}
        aria-label={t("{part} model", { part: t(PART_BY_ID[part].label) })}
      >
        {!value && <option value="" disabled>{label}</option>}
        {choices.map((choice) => (
          <option key={choice.id} value={choice.id}>
            {choice.label}{isBetaGenerator(choice.id) ? ` · ${t("Beta")}` : ""}
          </option>
        ))}
        {part === "vocals" && <option value={TIMED_VOCALS}>{t("No model · timed lyrics")}</option>}
      </select>
    </label>
  );
}

function PartRow({ part, queue, settingsOpen, onToggleSettings, modelsLoading }) {
  const { running, settings } = queue;
  const cfg = settings.parts[part];
  const generator = queuePartGenerator(part, queue);
  const available = queuePartAvailable(part, queue);
  const on = Boolean(cfg.enabled && available);
  const partLabel = t(PART_BY_ID[part].label);
  const supported = generator ? generatorDifficultyIds(generator) : [];
  const difficulties = GENERATION_DIFFICULTIES.filter((opt) => supported.includes(opt.id));
  const disabledReason = modelsLoading
    ? t("Checking models…")
    : !available
    ? generator
      ? t("{model} isn't ready yet.", { model: modelLabel(generator.label) })
      : t(PART_BY_ID[part].noModelInstalled || "No model is installed.")
    : "";

  // The gear holds sampling and style, for a model that reads either.
  const hasSettings = Boolean(generator && (generator.capabilities?.sampling !== false || generator.capabilities?.descriptorKnobs));

  const toggleDifficulty = (diffId) => {
    const current = cfg.difficulties;
    const active = current.includes(diffId);
    if (active && current.length === 1) return;
    setQueuePartSettings(part, { difficulties: active ? current.filter((d) => d !== diffId) : [...current, diffId] });
  };

  return (
    <div className={"q-part" + (on ? " on" : "") + (available || modelsLoading ? "" : " is-unavailable")} data-part={part} title={disabledReason || undefined}>
      <span className="q-part-tile" aria-hidden="true"><PartIcon part={part} /></span>
      <b className="q-part-name">{partLabel}</b>
      <ModelPick part={part} queue={queue} modelsLoading={modelsLoading} />
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={partLabel}
        className={"model-switch" + (on ? " on" : "")}
        onClick={() => setQueuePartSettings(part, { enabled: !cfg.enabled })}
        disabled={running || modelsLoading || !available}
      >
        <span className="model-switch-knob" aria-hidden="true" />
      </button>
      {part !== "vocals" && (
        <div className="q-part-foot">
          <div className="q-diffs" role="group" aria-label={t("Difficulties to chart")}>
            {difficulties.map((option) => {
              const active = cfg.difficulties.includes(option.id);
              return (
                <button
                  key={option.id}
                  type="button"
                  className={active ? DIFF_TONE_CLASS[option.id] : ""}
                  onClick={() => toggleDifficulty(option.id)}
                  disabled={running || !on || difficulties.length < 2}
                  aria-pressed={active}
                  title={t(option.name)}
                >
                  {DIFF_LETTERS[option.id]}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className={"q-part-gear" + (settingsOpen ? " is-sel" : "")}
            onClick={(event) => onToggleSettings(event.currentTarget)}
            disabled={!hasSettings}
            aria-expanded={settingsOpen}
            aria-label={t("{part} settings", { part: partLabel })}
            title={t("{part} settings", { part: partLabel })}
          >
            <I.gear aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}

export default function QueuePanel({ songs, folderGate, onOpen, onAddAll, canAddAll, onRbMissing, theme = "light" }) {
  const queue = useSyncExternalStore(subscribeQueue, getQueue);
  const summary = queueSummary(queue);
  const { running, stopping, saving, settings, items } = queue;
  const panelRef = useRef(null);
  const exportBtnRef = useRef(null);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  // The open popover: { kind: "part" | "lyrics", id, anchor }.
  const [pop, setPop] = useState(null);
  const [problem, setProblem] = useState("");
  const [listFailed, setListFailed] = useState(false);
  const closePop = useCallback(() => setPop(null), []);
  const togglePop = (kind, id, anchor) => setPop((prev) => (prev?.kind === kind && prev.id === id ? null : { kind, id, anchor }));

  useEffect(() => {
    let alive = true;
    const refresh = () => listGenerators().then((next) => {
      if (!alive) return;
      setQueueManifest(next);
      setListFailed(false);
    }).catch((error) => {
      if (!alive) return;
      setListFailed(true);
      setProblem(error?.message || t("The engine didn't respond."));
    });
    refresh();
    const stopInstalls = subscribeModelInstalls(() => refresh());
    return () => {
      alive = false;
      stopInstalls();
    };
  }, []);

  const modelsLoading = !queue.manifestLoaded && !listFailed;
  const anyPartEnabled = QUEUE_PARTS.some((part) => settings.parts[part]?.enabled && queuePartAvailable(part, queue));
  const hasFinished = items.some((item) =>
    item.runs.length > 0
    && !item.runs.some((run) => run.status === "waiting" || run.status === "running" || run.status === "failed")
  );
  const lyricsItem = pop?.kind === "lyrics" ? items.find((item) => item.songId === pop.id) : null;

  const platform = isWebApp() ? "web" : "desktop";
  // Save finished and Auto-save go to the default Save format's game.
  const [libraryFormatId] = useExportFormatDefault("library", platform);
  const libraryName = libraryFormat(libraryFormatId, platform)?.libraryName || "";

  const toggleSaveWhenDone = (trigger) => {
    if (settings.saveWhenDone) setQueueSettings({ saveWhenDone: false });
    else folderGate.run(() => setQueueSettings({ saveWhenDone: true }), trigger);
  };

  // Every save goes through the songs-folder prompt when no folder is set.
  const saveFinished = (trigger) => {
    setProblem("");
    const save = () => saveQueueToGame().catch((error) => {
      if (isMissingLibraryFolderError(error)) folderGate.request(save, error.format);
      else setProblem(error?.message || t("Could not save to {library}.", { library: libraryName }));
    });
    return folderGate.run(save, trigger);
  };

  const batchChoices = formatsFor("batch", platform);
  const exportableCount = items.filter((item) => !item.runs.some((run) => run.status === "running")
    && (item.runs.some((run) => run.status === "done") || songs.get(item.songId)?.hasChart === true)).length;
  const startExport = (formatId) => {
    setProblem("");
    setExportMenuOpen(false);
    exportQueue(formatId).then((result) => {
      if (result?.needsDifficulties) {
        onRbMissing?.({
          ...result,
          onExported: async (next) => { if (next?.message) setProblem(""); },
        });
      }
    }).catch((error) => setProblem(error?.message || t("The export didn't finish.")));
  };
  const exportFinished = () => {
    if (batchChoices.length > 1) {
      setExportMenuOpen((open) => !open);
      return;
    }
    startExport(defaultFormatId("batch", platform));
  };

  const savingCounts = saving ? { number: Math.min(saving.done + 1, saving.total), total: saving.total } : null;
  const savingLabel = !saving ? "" : saving.kind === "save"
    ? t("Saving {number} of {total}…", savingCounts)
    : saving.mode === "pack"
      ? (saving.phase === "packing" ? t("Packing…") : t("Preparing {number} of {total}…", savingCounts))
      : t("Exporting {number} of {total}…", savingCounts);
  const note = problem || queue.note;

  return (
    <div className="detail queue-panel" ref={panelRef} aria-label={t("Queue")}>
      <div className="queue-head">
        <div className="queue-title-line">
          <h2 className="queue-title">{t("Queue")}</h2>
          <button
            type="button"
            className="queue-close"
            onClick={() => setQueueOpen(false)}
            aria-label={t("Close queue")}
            title={t("Back to the library. The queue keeps its songs and keeps running.")}
          >
            <I.close />
          </button>
        </div>
        <div className="queue-head-line">
          <div className="queue-count">
            {summary.songs ? (
              <>
                <b>{tn(summary.songs, "{count} song", "{count} songs")}</b>
                {" · "}
                {tn(summary.charts, "{count} chart", "{count} charts")}
                {" · "}
                {t("{count} done", { count: summary.done })}
              </>
            ) : (
              t("No songs yet")
            )}
          </div>
          <div className="queue-percent" role="status" aria-label={t("{percent} percent", { percent: summary.percent })}>{summary.percent}%</div>
        </div>
        <div className="gen-progressbar queue-bar">
          <i style={{ width: `${summary.percent}%` }} />
        </div>
        <div className="queue-run-row">
          {running ? (
            <>
              <button
                type="button"
                className={"q-btn" + (queue.pauseAfterSong ? " on" : "")}
                onClick={togglePauseAfterSong}
                disabled={stopping}
                aria-pressed={queue.pauseAfterSong}
              >
                <I.pause aria-hidden="true" />
                <span>{t("Pause after this song")}</span>
              </button>
              <button type="button" className="q-btn q-stop-btn" onClick={stopQueue} disabled={stopping}>
                <I.stop aria-hidden="true" />
                <span>{stopping ? t("Stopping…") : t("Stop")}</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn-primary q-start-btn"
              onClick={startQueue}
              disabled={!summary.waiting || !anyPartEnabled || modelsLoading}
              title={modelsLoading ? t("Checking models…") : undefined}
            >
              <I.boltFill aria-hidden="true" />
              <span>{t("Start")}</span>
            </button>
          )}
        </div>
      </div>

      <div className="queue-body" onScroll={closePop}>
        <section className="queue-make" aria-label={t("What to make")}>
          <div className="queue-label">{t("What to make")}</div>
          {QUEUE_PARTS.map((part) => (
            <PartRow
              key={part}
              part={part}
              queue={queue}
              settingsOpen={pop?.kind === "part" && pop.id === part}
              onToggleSettings={(anchor) => togglePop("part", part, anchor)}
              modelsLoading={modelsLoading}
            />
          ))}
        </section>

        <div className="queue-toggle" title={t("Saves each song to {library} as soon as it finishes", { library: libraryName })}>
          <span id="queue-save-when-done">{t("Auto-save to {library}", { library: libraryName })}</span>
          <button
            type="button"
            role="switch"
            aria-checked={settings.saveWhenDone}
            aria-labelledby="queue-save-when-done"
            className={"model-switch" + (settings.saveWhenDone ? " on" : "")}
            onClick={(event) => toggleSaveWhenDone(event.currentTarget)}
          >
            <span className="model-switch-knob" aria-hidden="true" />
          </button>
        </div>

        <section className="queue-songs" aria-label={t("Songs")}>
          <div className="queue-label queue-label-row">
            <span>{items.length ? t("Songs · {count}", { count: items.length }) : t("Songs")}</span>
            <span className="queue-label-acts">
              <button
                type="button"
                className="field-link"
                onClick={(event) => saveFinished(event.currentTarget)}
                disabled={!summary.toSave || Boolean(saving)}
                title={t("Save the finished songs to {library}", { library: libraryName })}
              >
                {saving?.kind === "save" ? savingLabel : t("Save finished")}
              </button>
              <button
                type="button"
                ref={exportBtnRef}
                className="field-link queue-export-btn"
                onClick={exportFinished}
                disabled={!exportableCount || Boolean(saving)}
                aria-haspopup={batchChoices.length > 1 ? "menu" : undefined}
                aria-expanded={batchChoices.length > 1 ? exportMenuOpen : undefined}
                title={t("Export all ready songs")}
              >
                {saving?.kind === "export" ? savingLabel : t("Export all")}
                {batchChoices.length > 1 && saving?.kind !== "export" && <span className="queue-export-caret" aria-hidden="true">▾</span>}
              </button>
              {exportMenuOpen && batchChoices.length > 1 && (
                <ExportMenu
                  kind="batch"
                  platform={platform}
                  mode="run"
                  includeVideo={false}
                  anchorRef={exportBtnRef}
                  triggerRef={exportBtnRef}
                  onPick={(formatId) => startExport(formatId)}
                  onClose={() => setExportMenuOpen(false)}
                />
              )}
            </span>
          </div>
          {items.length ? (
            <ul className="queue-list">
              {items.map((item) => (
                <QueueSongRow
                  key={item.songId}
                  item={item}
                  song={songs.get(item.songId)}
                  queue={queue}
                  theme={theme}
                  locked={Boolean(saving)}
                  modelsLoading={modelsLoading}
                  lyricsOpen={pop?.kind === "lyrics" && pop.id === item.songId}
                  onToggleLyrics={(anchor) => togglePop("lyrics", item.songId, anchor)}
                  onOpen={onOpen}
                />
              ))}
            </ul>
          ) : (
            <div className="queue-list queue-empty">
              <div className="queue-empty-title">{t("Click songs to add them")}</div>
              <div className="queue-empty-sub">{t("Shift-click adds a range")}</div>
            </div>
          )}
        </section>
      </div>

      <div className="queue-foot">
        <button type="button" className="act slim purple" onClick={onAddAll} disabled={!canAddAll}>
          <I.plus aria-hidden="true" /> <span>{t("Add all")}</span>
        </button>
        <div className="queue-action-row">
          <button
            type="button"
            className="act slim ghost"
            onClick={clearFinishedQueue}
            disabled={!hasFinished || Boolean(saving)}
          >
            <span>{t("Clear finished")}</span>
          </button>
          <button
            type="button"
            className="act slim ghost"
            onClick={clearQueue}
            disabled={!items.length || stopping || Boolean(saving)}
            title={running ? t("Stops the song being charted and empties the queue") : undefined}
          >
            <span>{t("Clear all")}</span>
          </button>
        </div>
        <div className="queue-note" role="status" title={note}>{note}</div>
      </div>

      {pop?.kind === "part" && (
        <PanelPopover panelRef={panelRef} anchor={pop.anchor} onLost={closePop}>
          <PartSettingsPopover part={pop.id} queue={queue} anchor={pop.anchor} onClose={closePop} />
        </PanelPopover>
      )}
      {lyricsItem && (
        <PanelPopover panelRef={panelRef} anchor={pop.anchor} onLost={closePop}>
          <LyricsPopover key={lyricsItem.songId} item={lyricsItem} anchor={pop.anchor} onClose={closePop} />
        </PanelPopover>
      )}
    </div>
  );
}
