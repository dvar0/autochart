import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import HighwayPreview from "../../highway/HighwayPreview.jsx";
import useSpaceToPlay from "../../hooks/useSpaceToPlay.js";
import LiveNoteStrip from "./LiveNoteStrip.jsx";
import LiveScore, { LyricsMatchLayer } from "./LiveScore.jsx";
import { StageSignal } from "./StageAnimations.jsx";
import { scoreStatus } from "./liveDiffusion.js";
import { describeRunStage, downloadHeadline, downloadSizeText, runDownload, runHeadline, runShownPercent, runIsStreaming, runIsSeparating } from "./GenerationProgress.jsx";
import { BETA_MODELS, MODEL_FAMILIES } from "../../data/modelFamilies.js";
import { I } from "../../icons.jsx";
import { StageStemChips, useStageStems } from "./StageStems.jsx";
import StageSpeed, { useStageSpeed } from "./StageSpeed.jsx";
import { t, tn } from "../../i18n/index.js";

// The diffusion board's status line, translated (liveDiffusion.scoreStatus).
function scoreLine(score) {
  const status = scoreStatus(score);
  return status ? t(status[0], status[1]) : "";
}

// The live stage and take-card both share runShownPercent as the single
// canonical percent source: the run's own, or the download's while it waits
// on one. They MUST NOT read the raw live.percent — that number is a 0..100
// fraction of committedBeats which starts near zero when streaming begins
// and would make the bar plummet.
function livePercent(project) {
  return runShownPercent(project.genRun);
}

function beatLabel(live) {
  if (!live?.totalBeats) return "";
  return t("{done} / {total} beats", { done: Math.round(live.committedBeats || 0), total: Math.round(live.totalBeats) });
}

function statusLabel(project) {
  return describeRunStage(project.genRun) || t("Starting engine…");
}

// Until a model stage reports in, the engine is still reading the audio.
function runIsPreparing(run) {
  return !runIsStreaming(run) && !["demucs", "timing", "smoothing", "transcription"].some((id) => run?.stages?.[id]);
}

// What the board should show while a first-time generation runs: reading the
// audio, Demucs separation, then timing and transcription warm-up. As soon as
// transcription streams a partial chart, the live highway takes over. The
// browser version's first run downloads the model on the way.
function liveBoardPhase(project) {
  if (runIsStreaming(project.genRun)) return "notes";
  if (runDownload(project.genRun)) return "downloading";
  if (runIsSeparating(project.genRun)) return "separating";
  if (runIsPreparing(project.genRun)) return "preparing";
  return "warming";
}

const SCORE_FADE_MS = 450;

function signalMode(phase) {
  return phase === "separating" ? "split" : phase === "preparing" ? "prep" : "beat";
}

function liveFollowTime(live) {
  const committed = Number(live?.committedSeconds) || 0;
  return Math.max(0, committed - 1.35);
}

// The in-flight chart is built in the run's PADDED timeline (it starts with the
// lead-in silence, so notes' `time` are padded seconds). Compare mode reuses
// the same offset mechanism (HighwayPreview compareOffset / engine.chartTimeOffset):
// chartDisplayTime = audioTime - compareOffset. When the board plays the run's
// own analysis audio (the normal case — see liveAudioBuffer below) the audio
// lead-in equals the run lead-in and the offset is 0. On the unpadded-source
// fallback the audio lead is 0 and the offset goes negative — the chart renders
// AHEAD of the audio clock by the lead-in (GameEngine accepts negative offsets).
function liveCompareOffset(project, liveAudioLead) {
  const runLeadInSeconds = Number(project.genRun?.leadInSeconds) || 0;
  return liveAudioLead - runLeadInSeconds;
}

// Live and saved charts share one mounted transport, including fullscreen ownership.
// On the Inpaint and Edit tabs it shows the editable draft (`editTrack`)
// with the song map as its transport; the highway itself stays mounted, so
// switching tabs never moves the playhead or stops playback.
// `resume` is where the stage picks up after it was swapped out for a
// compare: { time, playing }.
// partTrack: another part's take (drums, bass), shown on this same highway so
// switching parts swaps the notes without rebuilding the board or decoding
// the song again. It plays over the song itself, with no lead-in.
export function GenerationPreviewStage({ project, highwayRef: sharedHighwayRef, editTrack = null, partTrack = null, editing: editingProp, onEditorPlaying, resume = null, onProgress, stemSlot = null, lyricTrack = null }) {
  const isLive = project.showingLiveStage && !partTrack;
  const live = project.liveGeneration;
  const phase = liveBoardPhase(project);
  const pct = livePercent(project);
  const separating = phase === "separating";
  const download = phase === "downloading" ? runDownload(project.genRun) : null;
  const hasSelectedTrack = Boolean(project.track);
  const setLiveStageFocused = project.setLiveStageFocused;
  const [speed, setSpeed] = useStageSpeed();

  // A beat-diffusion model writes its notes on the board itself
  // (liveDiffusion.js), so the board stays for the whole run.
  const writer = Boolean(project.genRun?.writer);
  const score = isLive && !download ? project.genRun?.score || null : null;
  // The step and how far it is; a download says what it is and how big.
  const stageStep = [
    scoreLine(score) || runHeadline(project.genRun) || t("Starting engine…"),
    download ? downloadSizeText(download) : "",
  ].filter(Boolean).join(" · ");

  // Interactive playback mode: the explicit "Play" click both switches the
  // board out of chase-cam AND starts audio from the top (the click IS the
  // user gesture — the no-autoplay rule is about starting without one). While
  // true the board behaves like the normal single-take preview: transport
  // visible, partial chart updates preserve the playhead. The "Live" button
  // drops back into chase-cam follow mode without forcing a stop on pause.
  const [livePlaying, setLivePlaying] = useState(false);

  // Until notes stream the board shows the song itself, then fades into the
  // highway; a writer's board stays until Play. A first download keeps its
  // own signal.
  const scoreOn = isLive && !download && (writer ? !livePlaying : phase !== "notes");
  // The run's last board state, kept drawing while the board fades out.
  const runScore = project.genRun?.score || null;
  const runPart = project.genRun?.part || "guitar";
  const boardOn = scoreOn;
  const [scoreShown, setScoreShown] = useState(boardOn);
  useEffect(() => {
    if (boardOn) {
      setScoreShown(true);
      return undefined;
    }
    const timer = setTimeout(() => setScoreShown(false), SCORE_FADE_MS);
    return () => clearTimeout(timer);
  }, [boardOn]);
  const ownHighwayRef = useRef(null);
  const highwayRef = sharedHighwayRef || ownHighwayRef;
  const editing = editingProp ?? Boolean(editTrack);

  // The board plays the run's own analysis audio when it's available. For a
  // lead-in run that is the PADDED source, so live playback shares the final
  // take's timeline: 0:00 includes the lead-in silence, and note times match
  // the finished chart's exactly. For a first-time generation (no lead-in, no
  // importedSong yet) it's the unpadded analysis audio — same timeline as the
  // source, just decoded from the run's cache instead of from an in-memory
  // buffer that doesn't exist yet. Before it loads (or if the cache read
  // failed) fall back to whatever the preview is holding — usually the
  // unpadded original — and compensate via a negative compareOffset instead.
  const runAnalysisAudio = project.liveAnalysisAudioBuffer || null;
  const runAnalysisAudioUrl = project.liveAnalysisAudioUrl || null;
  // A streaming padded analysis audio (URL only — the padded file too big to
  // decode whole) still outranks the unpadded buffer: it is the run's timeline.
  const hasRunAnalysisAudio = Boolean(runAnalysisAudio || runAnalysisAudioUrl);
  const liveAudioBuffer = hasRunAnalysisAudio ? runAnalysisAudio : project.audioBuffer;
  const liveAudioUrl = hasRunAnalysisAudio
    ? (runAnalysisAudioUrl ? runAnalysisAudioUrl.url : null)
    : project.audioUrl;

  const liveAudioLead = hasRunAnalysisAudio
    ? Number(project.genRun?.leadInSeconds) || 0
    : Number(project.audioLeadInSeconds) || 0;
  const handlePlayingChange = (playing) => {
    project.reportPreviewPlaying?.(!isLive && playing);
    onEditorPlaying?.(!isLive && playing);
  };

  useEffect(() => {
    project.reportPreviewPlaying?.(!isLive && !project.previewAudioError && Boolean(highwayRef.current?.isPlaying()));
  }, [isLive, project.previewAudioError, project.reportPreviewPlaying]);

  useEffect(() => {
    if (isLive) {
      highwayRef.current?.pause?.();
      setLivePlaying(false);
    } else {
      // Chase-cam watching does not carry its near-the-end position into a take.
      if (!livePlaying && !editing) highwayRef.current?.seek?.(0);
      setLivePlaying(false);
    }
  }, [isLive]);

  const enterInteractive = () => {
    setLivePlaying(true);
  };
  const exitInteractive = () => {
    // Leaving interactive mode = the user stopped listening to the in-flight
    // take; there should be no handoff when the final chart appears.
    highwayRef.current?.pause?.();
    setLivePlaying(false);
  };
  // Space: on the live board it does what its Play button does; otherwise it
  // plays or pauses the highway.
  // The edit tabs bind Space themselves.
  useSpaceToPlay(!editing && !project.previewAudioError && (!isLive || phase === "notes"), () => {
    const h = highwayRef.current;
    if (isLive && !livePlaying) enterInteractive();
    else if (h?.isPlaying?.()) h.pause?.();
    else h?.play?.();
  });

  // Dismissing the live board is a deliberate stop.
  const dismissToChart = () => {
    highwayRef.current?.pause?.();
    setLivePlaying(false);
    setLiveStageFocused?.(false);
  };
  // Entering interactive playback starts the audio from the top immediately.
  // Runs AFTER the re-render so the compareOffset sign flip / track re-apply
  // settle first and the seek isn't undone by the chase-cam follow RAF. If
  // audio is still decoding, playOnReady honors the same explicit Play click.
  useEffect(() => {
    if (!isLive || !livePlaying) return;
    const h = highwayRef.current;
    if (h && !h.isPlaying?.()) {
      h.seek?.(0);
      h.play?.();
    }
  }, [livePlaying, isLive]);

  // The stems on the stage: what's picked plays and is drawn on the board.
  const shownTrack = isLive ? live?.track || null : partTrack || editTrack || project.track;
  const stems = useStageStems(project, {
    takeLead: partTrack ? 0 : Number(project.audioLeadInSeconds) || 0,
    chartOffset: Number(shownTrack?.song?.offset) || 0,
    enabled: !isLive,
  });
  // A writer's board covers the highway for the whole run. The highway stays
  // mounted under it on the audio the new take plays with, so the song is
  // decoded by the time the take arrives and the board fades straight into it.
  const underBoard = isLive && writer && !livePlaying && !download;
  const liveHighway = isLive && !underBoard;
  // A part's take plays over the song itself, with no lead-in.
  const onSong = Boolean(partTrack) || (underBoard && runPart !== "guitar");
  // A streaming song's part take (bytes still null, a source URL instead)
  // must not fall back to the padded guitar buffer — it has its own stream.
  const takeAudio = onSong
    ? (project.songBytes || (project.sourceAudioUrl ? null : project.audioBuffer))
    : project.audioBuffer;
  const takeAudioUrl = onSong ? project.sourceAudioUrl || project.audioUrl : project.audioUrl;
  const takeLead = onSong ? 0 : Number(project.audioLeadInSeconds) || 0;

  // Retain the transport while replacement audio loads, but stop it once the
  // cache read fails: the previous buffer may belong to a different timeline.
  if (!isLive && project.previewAudioError) {
    return (
      <div className="single-chart-shell">
        <div className="preview-audio-error">{project.previewAudioError}</div>
      </div>
    );
  }

  return (
    <div className={isLive ? "live-gen-stage" : "single-chart-shell"}>
      <div className={isLive ? "live-stage-board" : "single-chart-shell"}>
        {!isLive || underBoard || phase === "notes" ? (
          <>
            <HighwayPreview
              ref={highwayRef}
              track={underBoard ? null : shownTrack}
              instrument={underBoard ? runPart : ""}
              audioBuffer={liveHighway ? liveAudioBuffer : takeAudio}
              audioUrl={liveHighway ? liveAudioUrl : takeAudioUrl}
              audioDurationHint={liveHighway && runAnalysisAudioUrl ? runAnalysisAudioUrl.duration || 0 : project.audioDurationHint || 0}
              audioStream={isLive ? null : stems.audioStream}
              audioLeadInSeconds={liveHighway ? liveAudioLead : takeLead}
              videoOffset={liveHighway ? liveAudioLead : onSong ? 0 : project.activeVideoOffset}
              background={project.background}
              className={underBoard ? "live-stage-highway is-under-board" : isLive ? "live-stage-highway" : "single-preview"}
              initialTime={resume?.time || 0}
              playOnReady={(isLive && livePlaying) || Boolean(resume?.playing)}
              followTime={liveHighway && !livePlaying ? liveFollowTime(live) : null}
              // compareOffset only applies once the user enters interactive
              // playback; chase-cam follow stays in the chart's own padded
              // timeline (offset 0) so the streamed notes line up with the
              // committed-seconds chase position exactly as before.
              compareOffset={isLive && livePlaying ? liveCompareOffset(project, liveAudioLead) : 0}
              onPlayingChange={handlePlayingChange}
              onProgress={onProgress}
              hideTransport={editing || (isLive && !livePlaying)}
              hideControls={isLive}
              canPlay={!isLive && !editTrack}
              visualOnly={isLive && !livePlaying}
              stemGraph={isLive ? null : stems.stemGraph}
              lyricTrack={isLive ? null : lyricTrack}
              speed={isLive ? 1 : speed}
              // The speed and the stems sit in the stage's top row; in full
              // screen that row is gone, so they go on the highway itself.
              stageControls={isLive ? null : (fullscreen) => (
                fullscreen
                  ? <div className="stage-top-keys"><StageSpeed speed={speed} onChange={setSpeed} /><StageStemChips inline stems={stems} highwayRef={highwayRef} /></div>
                  : stemSlot ? createPortal(<><StageSpeed speed={speed} onChange={setSpeed} /><StageStemChips inline stems={stems} highwayRef={highwayRef} /></>, stemSlot) : null
              )}
            />
            {isLive && !livePlaying && !writer && (
              <button
                type="button"
                className="live-play-affordance"
                onClick={enterInteractive}
                title={t("Switch the live board to interactive playback")}
              >
                <I.play /> {t("Play")}
              </button>
            )}
          </>
        ) : download ? (
          <StageSignal mode={signalMode(phase)} />
        ) : null}
        {scoreShown && <LiveScore map={project.genRun?.map || null} score={score || (writer ? runScore : null)} writer={writer} part={runPart} leaving={!boardOn} />}
        {isLive && (
          // The step and how far the whole run is, the same words and number
          // as the progress panel. The board lays its rows out below it.
          <div className="live-stage-head">
            {phase === "notes" && hasSelectedTrack && (
              <button
                type="button"
                className="live-play-affordance live-chart-affordance"
                onClick={dismissToChart}
                title={t("Back to the selected chart")}
              >
                <I.close /> {t("Chart")}
              </button>
            )}
            <span className="live-stage-step" aria-hidden="true">{stageStep}</span>
            <span className="live-stage-pct" aria-hidden="true">{Math.round(pct)}%</span>
            {writer && !livePlaying && (
              <button
                type="button"
                className="live-play-affordance live-score-play"
                onClick={enterInteractive}
                disabled={!live?.noteCount}
                title={t("Play the notes written so far on the highway")}
              >
                <I.play /> {t("Play")}
              </button>
            )}
            {phase === "notes" && livePlaying && (
              <button
                type="button"
                className="live-play-affordance live-back-affordance"
                onClick={exitInteractive}
                title={writer ? t("Back to the live board") : t("Back to live follow mode")}
              >
                ● {t("Live")}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function LiveGenerationTakeCard({ project, selected = false, onClick }) {
  const live = project.liveGeneration;
  const pct = livePercent(project);
  const notes = live?.track?.notes || [];
  // Before the model streams notes the transcriber is still splitting stems
  // (e.g. a fresh lead-in forced a re-separation), so show the stem-split strip
  // instead of an empty piano roll.
  const separating = runIsSeparating(project.genRun);
  const download = runDownload(project.genRun);
  const clickable = Boolean(onClick);

  return (
    <div
      className={
        "take-card ghost live-take-card" +
        (selected ? " selected" : "") +
        (separating ? " is-separating" : "") +
        (clickable ? " is-clickable" : "")
      }
      aria-live="polite"
      onClick={onClick}
      onKeyDown={(event) => {
        if (clickable && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onClick();
        }
      }}
      role={clickable ? "button" : undefined}
      aria-pressed={clickable ? selected : undefined}
      tabIndex={clickable ? 0 : undefined}
      title={clickable ? t("Show live generation board") : undefined}
      aria-label={clickable ? t("Show live generation board") : undefined}
    >
      <div className="take-card-top">
        <span className="live-dot" aria-hidden="true"><i /></span>
        <span className="take-name">
          {download
            ? t("{step} · {percent}%", { step: downloadHeadline(project.genRun), percent: Math.round(pct) })
            : separating ? t("Separating stems…") : t("Generating take · {percent}%", { percent: Math.round(pct) })}
        </span>
      </div>
      <div className="live-take-viewport">
        {notes.length > 0 && !separating ? (
          <LiveNoteStrip notes={notes} head={live?.committedSeconds || 0} />
        ) : (
          <StageSignal size="strip" mode={signalMode(liveBoardPhase(project))} />
        )}
      </div>
      <div className="gen-progressbar sm live-take-progress" aria-hidden="true">
        {separating ? <i className="indeterminate" /> : <i style={{ width: `${pct}%` }} />}
      </div>
      <div className="take-meta">
        {separating
          ? t("Vocals, guitar, bass, drums")
          : [beatLabel(live), tn((live?.instrument === "vocals" ? live?.eventCount : live?.noteCount) || 0, "{count} note", "{count} notes")].filter(Boolean).join(" · ")}
      </div>
      {!separating && (
        <div className="take-tags">
          <span className="take-tag mod">{statusLabel(project)}</span>
        </div>
      )}
    </div>
  );
}

// Timing the words of a lyrics take (useGenerateProject startLyricsAlign): the
// same board as a run, the song's stems while the voice is found, then the
// voice and its words (LiveScore.jsx LyricsMatchLayer).
export function LyricsMatchStage({ run }) {
  const total = run?.total || 0;
  const done = run?.done || 0;
  const step = total && done >= total
    ? t("Words timed")
    : total
    ? t("Timing words {done}/{total}", { done: Math.min(done + 1, total), total })
    : run?.separating
      ? t("Finding the voice…")
      : t("Starting engine…");
  return (
    <div className="live-gen-stage">
      <div className="live-stage-board">
        <LiveScore map={run?.map || null} part="vocals" />
        <LyricsMatchLayer map={run?.map || null} lines={run?.lines || []} found={run?.found || []} clips={run?.clips || []} />
        <div className="live-stage-head">
          <span className="live-stage-step" aria-hidden="true">{step}</span>
          <span className="live-stage-pct" aria-hidden="true">{total ? Math.round((done / total) * 100) : 0}%</span>
        </div>
      </div>
    </div>
  );
}
