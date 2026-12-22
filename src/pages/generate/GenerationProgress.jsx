import { useEffect, useRef, useState } from "react";
import { I } from "../../icons.jsx";
import ProgressRing from "../../components/ProgressRing.jsx";
import { LITE_FAMILY, minutesText, separationSecondsLeft } from "./liteOffer.js";
import { modelLabel } from "../../data/humanLabels.js";
import { msg, rich, t } from "../../i18n/index.js";

// Mirrors the ONNX event sequence: queued → audio → demucs → timing →
// smoothing → transcription → chart-writing finalization → done → saved.
// Transcription and chart-writing are deliberately separate stages and ranges.
export const GENERATION_STAGES = [
  { id: "queued", label: msg("Queue job") },
  { id: "audio", label: msg("Read audio") },
  { id: "demucs", label: msg("Separate stems") },
  { id: "timing", label: msg("Detect timing") },
  { id: "smoothing", label: msg("Smooth tempo") },
  { id: "transcription", label: msg("Transcribe notes") },
  { id: "chart", label: msg("Write chart") },
  { id: "done", label: msg("Finalize chart") },
  { id: "saved", label: msg("Load result") },
];

const PROGRESS_ORDER = GENERATION_STAGES.map((stage) => stage.id);
const STAGE_RANGES = {
  queued: [0, 2],
  audio: [2, 5],
  demucs: [5, 30],
  timing: [30, 42],
  smoothing: [42, 48],
  transcription: [48, 86],
  chart: [86, 95],
  done: [95, 98],
  saved: [98, 100],
};

// The panel's steps: the stages someone watching would tell apart. Each one's
// share of the track is its share of the run percent.
const GENERATION_STEPS = [
  { id: "read", label: msg("Read audio"), stages: ["queued", "audio"] },
  { id: "stems", label: msg("Separate stems"), stages: ["demucs"] },
  { id: "beats", label: msg("Detect timing"), stages: ["timing", "smoothing"] },
  { id: "notes", label: msg("Transcribe notes"), stages: ["transcription"] },
  { id: "chart", label: msg("Write chart"), stages: ["chart", "done", "saved"] },
].map((step) => ({
  ...step,
  start: STAGE_RANGES[step.stages[0]][0],
  end: STAGE_RANGES[step.stages[step.stages.length - 1]][1],
}));

function stageInfoFor(run, id) {
  return run?.stages?.[id];
}

function stageInnerFraction(run, id) {
  const scraped = run?.stageProgress?.[id];
  let inner = Number.isFinite(scraped) ? Math.max(0, Math.min(100, scraped)) / 100 : 0;
  if (id === "transcription") {
    const live = run?.live;
    const committedBeats = Number(live?.committedBeats) || 0;
    const totalBeats = Number(live?.totalBeats) || 0;
    if (totalBeats > 0) inner = Math.max(inner, Math.min(1, committedBeats / totalBeats));
  }
  return inner;
}

// The single canonical run percent. It is the ONLY function any component should
// call to derive a number for the progress bar — no component-local percent
// math. It composes all sources (stage status, per-stage scraped progress, the
// streamed committedBeats fraction) into the weighted stage model and clamps to
// the running maximum so the bar within one run never moves backwards.
const PROGRESS_MAX_BY_RUN = new Map();

export function runProgressPercent(run) {
  if (!run) return 0;
  if (run.finishedAt && run.ok && !run.error && !run.canceled) {
    PROGRESS_MAX_BY_RUN.delete(run.startedAt);
    return 100;
  }
  let pct = 0;
  let reached = false;
  for (const id of PROGRESS_ORDER) {
    const info = stageInfoFor(run, id);
    if (!info) continue;
    const [start, end] = STAGE_RANGES[id] || [0, 0];
    const status = info.status;
    if (status === "completed") {
      pct = Math.max(pct, end);
      reached = true;
    } else if (status === "running" && info.downloading && !info.beforeDownload) {
      // A download shown on a step that hasn't started isn't the step's
      // progress (it can run alongside separation).
      continue;
    } else if (status === "running") {
      const inner = stageInnerFraction(run, id);
      pct = Math.max(pct, start + (end - start) * inner);
      reached = true;
    } else if (status === "skipped") {
      pct = Math.max(pct, end);
    } else if (status === "failed") {
      pct = Math.max(pct, start);
      reached = true;
    }
  }
  if (!reached && run.startedAt) pct = Math.max(pct, 1);

  // Monotonic guard per run: never let the displayed percent drop within the
  // same run (keyed by startedAt, which is unique per run). A new run gets a
  // fresh ceiling.
  const key = run.startedAt || 0;
  let max = PROGRESS_MAX_BY_RUN.get(key);
  if (max == null) {
    if (PROGRESS_MAX_BY_RUN.size > 16) PROGRESS_MAX_BY_RUN.clear();
    max = 0;
  }
  if (pct > max) {
    PROGRESS_MAX_BY_RUN.set(key, pct);
    max = pct;
  }
  if (run.finishedAt && run.canceled) {
    PROGRESS_MAX_BY_RUN.delete(run.startedAt);
  }
  return Math.min(99, Math.round(Math.max(max, pct)));
}

export function describeRunStage(run) {
  if (!run) return "";
  if (run.canceled) return t("Stopped");
  if (run.error) return t("Generation failed");
  if (run.finishedAt) return t("Chart ready");
  for (let i = GENERATION_STAGES.length - 1; i >= 0; i -= 1) {
    const stage = GENERATION_STAGES[i];
    const info = stageInfoFor(run, stage.id);
    if (!info) continue;
    // The board shows how much; this stays one line.
    if (info.status === "running" && info.downloading) return downloadHeadline(run);
    if (info.status === "running") return t("{step}…", { step: t(stage.label) });
    const next = GENERATION_STAGES[i + 1];
    return t("{step}…", { step: t((next || stage).label) });
  }
  return run.waitingForQueue ? t("Waiting for the queue…") : t("Starting engine…");
}

// The step a run is on, in a few words: the progress panel's title and the
// live board's top bar.
export function runHeadline(run) {
  if (!run) return "";
  if (run.canceled) return t("Stopped");
  if (run.error) return t("Generation failed");
  if (run.finishedAt) return t("Chart ready");
  // A run waiting on a download is not separating whatever the step under it
  // is: the download is what's happening.
  if (runDownload(run)) return downloadHeadline(run);
  if (runIsSeparating(run)) return t("Separating stems");
  return describeRunStage(run) || t("Starting engine…");
}

// A run is "streaming" once the model has emitted any partial chart. Demucs
// has completed by then; the partial sequence belongs to transcription and the
// subsequent chart stage writes the final notes.chart package.
export function runIsStreaming(run) {
  return Boolean(run?.live);
}

// { loaded, total, label } in bytes while the run is downloading the model,
// else null.
export function runDownload(run) {
  if (!run || run.finishedAt || !run.download) return null;
  const downloading = Object.values(run.stages || {}).some((info) => info?.status === "running" && info.downloading);
  return downloading ? run.download : null;
}

// A download's own percent (0..100), or null while its size isn't known.
export function downloadPercent(download) {
  const total = Number(download?.total) || 0;
  if (!total) return null;
  return Math.max(0, Math.min(100, Math.round(((Number(download.loaded) || 0) / total) * 100)));
}

// The number every surface shows for a run: the download's own percent while
// it waits on one, else the run's. The run percent is never moved by a
// download (its steps haven't started), so it can't be shown as the number.
export function runShownPercent(run) {
  const percent = downloadPercent(runDownload(run));
  return percent == null ? runProgressPercent(run) : percent;
}

// What a run waiting on a download is downloading: the run's model (the
// sizes are the whole download, which can span the pieces it shares with
// other models), else the piece's own name, else the plain word.
export function downloadHeadline(run) {
  const label = String(run?.modelLabel || runDownload(run)?.label || "");
  return label ? t("Downloading {model}", { model: modelLabel(label) }) : t("Downloading the model…");
}

// "120 of 330 MB" for a download, or "" while its size isn't known.
export function downloadSizeText(download) {
  const total = megabytesOf(download?.total);
  return total ? t("{done} of {total} MB", { done: megabytesOf(download.loaded), total }) : "";
}

export function megabytesOf(bytes) {
  return Math.round((Number(bytes) || 0) / 1e6);
}

export function runIsSeparating(run) {
  if (!run || run.finishedAt || runIsStreaming(run)) return false;
  // Cached stems leave Demucs completed; transcription warm-up is not stem separation.
  if (run.willSeparate === false) return false;
  return run.stages?.demucs?.status === "running";
}
function stageDisplayInfo(run, index) {
  const reported = stageInfoFor(run, GENERATION_STAGES[index].id);
  if (reported) return reported;
  if (run.finishedAt && run.ok && !run.error && !run.canceled) return { status: "completed" };
  const laterStarted = GENERATION_STAGES.slice(index + 1).some((stage) => stageInfoFor(run, stage.id));
  if (laterStarted) return { status: "skipped" };
  return { status: "pending" };
}

function stepStatus(run, statuses) {
  let status = "running";
  if (statuses.includes("failed")) status = "failed";
  else if (statuses.every((s) => s === "pending")) status = "pending";
  else if (statuses.every((s) => s === "skipped")) status = "skipped";
  else if (statuses.every((s) => s === "completed" || s === "skipped")) status = "completed";
  // A run that ended early leaves its step "running"; that step is where it ended.
  if (run.finishedAt && (status === "running" || status === "failed")) {
    if (run.canceled) return "stopped";
    if (run.error) return "failed";
  }
  return status;
}

function stepView(run, step, percent, now) {
  const infos = step.stages.map((id) => stageDisplayInfo(run, PROGRESS_ORDER.indexOf(id)));
  const status = stepStatus(run, infos.map((info) => info.status));
  const timed = infos.filter((info) => info.since);
  let seconds = 0;
  if (timed.length && (status === "completed" || status === "running")) {
    const since = Math.min(...timed.map((info) => info.since));
    const until = status === "running" ? now : Math.max(...timed.map((info) => info.until || info.since));
    seconds = Math.max(0, (until - since) / 1000);
  }
  const reused = status === "completed" && timed.length > 0 && timed.every((info) => info.cache);
  let note = seconds >= 1 ? fmtElapsed(seconds) : "";
  if (reused) note = t("reused");
  else if (status === "failed") note = t("failed");
  else if (status === "stopped") note = t("stopped");
  else if (status === "skipped") note = t("skipped");
  const downloading = status === "running" && infos.some((info) => info.downloading);
  // Waiting on a download, the step says how much of it came down.
  if (downloading) note = downloadSizeText(runDownload(run)) || note;
  return {
    ...step,
    status,
    note,
    label: downloading ? t("Download model") : t(step.label),
    // A download's ring is the download's own.
    fill: downloading
      ? (downloadPercent(runDownload(run)) ?? 0) / 100
      : Math.max(0, Math.min(1, (percent - step.start) / (step.end - step.start))),
  };
}

// Engine libraries color their output; healthy runs write warnings to stderr
// too, so the log stays one color and failures speak through the error box.
const ANSI_COLOR = /\u001b\[[0-9;]*m/g;
const plainLogLine = (message) => String(message || "").replace(ANSI_COLOR, "");

export function runSteps(run, percent = runProgressPercent(run), now = Date.now()) {
  return GENERATION_STEPS.map((step) => stepView(run, step, percent, now));
}

function StepMark({ step }) {
  if (step.status === "running") return <ProgressRing value={step.fill * 100} />;
  if (step.status === "completed") return <I.check />;
  if (step.status === "failed") return <I.close />;
  return <i />;
}

// Offers Fretformer 2 Lite while a slow separation runs, then follows the
// switch (stop, download, rerun).
function LiteOffer({ run, now, offer, liteSwitch, onSwitch, onKeepGoing }) {
  if (liteSwitch) {
    const text = liteSwitch.phase === "downloading"
      ? t("Downloading {model}… {percent}%", { model: LITE_FAMILY.label, percent: Math.round(liteSwitch.percent || 0) })
      : liteSwitch.phase === "failed"
        ? liteSwitch.error
        : liteSwitch.phase === "starting"
          ? t("Starting with {model}…", { model: LITE_FAMILY.label })
          : t("Stopping…");
    return (
      <div className={"gen-lite-offer" + (liteSwitch.phase === "failed" ? " is-failed" : "")} role="status" aria-live="polite">
        <p>{text}</p>
        {liteSwitch.phase === "failed" && (
          <div className="gen-lite-actions">
            <button type="button" className="settings-secondary" onClick={onSwitch}>{t("Try again")}</button>
          </div>
        )}
      </div>
    );
  }
  if (!offer) return null;
  const left = separationSecondsLeft(run.separationClock, now);
  return (
    <div className="gen-lite-offer" role="status" aria-live="polite">
      <p>
        {rich(
          "Separating stems needs {time} more on this device. <b>{model}</b> skips this step and finishes much sooner, but follows the melody less closely.",
          { b: (text) => <b>{text}</b> },
          { time: left == null ? t("a long time") : minutesText(left), model: LITE_FAMILY.label },
        )}
        {offer.needsDownload && LITE_FAMILY.downloadMb ? " " + t("Switching downloads it first ({size} MB).", { size: LITE_FAMILY.downloadMb }) : ""}
      </p>
      <div className="gen-lite-actions">
        <button type="button" className="settings-secondary" onClick={onSwitch}>{t("Switch to Lite")}</button>
        <button type="button" className="settings-secondary" onClick={onKeepGoing}>{t("Keep going")}</button>
      </div>
    </div>
  );
}

function fmtElapsed(seconds) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default function GenerationProgress({ run, liteOffer = null, liteSwitch = null, onSwitchToLite, onKeepSeparating }) {
  const [now, setNow] = useState(() => Date.now());
  const [expanded, setExpanded] = useState(false);
  const detailsRef = useRef(null);
  const logRef = useRef(null);
  const running = !run.finishedAt;
  const canceled = Boolean(run.canceled);
  const failed = Boolean(run.error) && !canceled;

  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [running]);

  // Something went wrong: that's what the details are for.
  useEffect(() => setExpanded(failed), [failed]);

  // The panel sits at the foot of the rail; opening it shouldn't land off-screen.
  useEffect(() => {
    if (expanded) detailsRef.current?.scrollIntoView({ block: "nearest" });
  }, [expanded]);

  // Keep the log pinned to the latest line — including right after it opens.
  useEffect(() => {
    if (!expanded) return;
    const node = logRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [run.logs.length, expanded]);

  const elapsed = Math.max(0, ((run.finishedAt || now) - run.startedAt) / 1000);
  const headline = runHeadline(run);
  const progressPct = runProgressPercent(run);
  const download = runDownload(run);
  // While a download runs, the number and the bar are that download: the
  // run's steps haven't moved, so the run percent would read as stalled at
  // the start of the step the download fell on.
  const downloadPct = downloadPercent(download);
  const shownPct = downloadPct == null ? progressPct : downloadPct;
  const barPct = !running && !failed && !canceled ? 100 : shownPct;
  const stateClass = failed ? " is-failed" : canceled ? " is-stopped" : running ? " is-running" : " is-done";
  const steps = runSteps(run, progressPct, now);
  const track = download
    ? [{ id: "download", status: "running", fill: shownPct / 100, start: 0, end: 100 }]
    : steps;
  // The clock is the run's own: the rail is too narrow for the size as well,
  // and the board has it on its step line.
  const clock = `${running && !failed ? `${shownPct}% · ` : ""}${fmtElapsed(elapsed)}`;

  return (
    <div className={"gen-progress" + stateClass} role="region" aria-label={t("Chart generation progress")}>
      <button
        type="button"
        className={"gen-progress-head" + (expanded ? " open" : "")}
        onClick={() => setExpanded((open) => !open)}
        aria-expanded={expanded}
        aria-controls="generation-pipeline-details"
      >
        <span className="gen-progress-mark" aria-hidden="true">
          {running ? <ProgressRing value={shownPct} /> : failed ? <I.close /> : canceled ? <i /> : <I.check />}
        </span>
        <span className="gen-progress-title" aria-live="polite">{headline}</span>
        <span className="gen-progress-clock">{clock}</span>
        <I.chev />
      </button>
      <div
        className="gen-track"
        role="progressbar"
        aria-label={t("Chart generation completion")}
        aria-valuenow={barPct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={t("{percent}% complete — {step}", { percent: barPct, step: headline })}
        aria-busy={running}
      >
        {track.map((step) => (
          <span key={step.id} className={"st-" + step.status} style={{ flexGrow: step.end - step.start }}>
            <i style={{ width: `${step.fill * 100}%` }} />
          </span>
        ))}
      </div>

      {failed && <div className="gen-progress-error">{run.error}</div>}

      <LiteOffer
        run={run}
        now={now}
        offer={liteOffer}
        liteSwitch={liteSwitch}
        onSwitch={onSwitchToLite}
        onKeepGoing={onKeepSeparating}
      />

      {run.runtimeFallback && (
        <div className="gen-progress-notice" role="status" aria-live="polite">
          {run.runtimeFallback.outOfMemory
            ? t("Ran on CPU, the GPU ran out of memory.")
            : run.runtimeFallback.restarted
              ? t("The GPU stopped working, so this run started over on the CPU. It takes longer.")
              : run.runtimeFallback.reason
                ? `${t("Ran on CPU, the GPU wasn't available.")} ${run.runtimeFallback.reason}`
                : t("Ran on CPU, the GPU wasn't available.")}
        </div>
      )}

      {expanded && (
        <div className="gen-details" id="generation-pipeline-details" ref={detailsRef}>
          <ol className="gen-steps">
            {steps.map((step) => (
              <li key={step.id} className={"gen-step st-" + step.status}>
                <span className="gen-step-mark" aria-hidden="true"><StepMark step={step} /></span>
                <span>{step.label}</span>
                <small>{step.note}</small>
              </li>
            ))}
          </ol>

          {run.summary && <p className="gen-run-summary">{run.summary}</p>}

          {run.logs.length > 0 && (
            <div className="gen-log-body" ref={logRef} tabIndex={0} aria-label={t("Engine log")}>
              {run.logs.map((line, i) => (
                <div key={i} className="gen-log-line">{plainLogLine(line.message)}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
