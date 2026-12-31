import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import useAppTheme from "../../hooks/useAppTheme.js";
import useSpaceToPlay from "../../hooks/useSpaceToPlay.js";
import JoinedHighwayCompare from "../../highway/JoinedHighwayCompare.jsx";
import DensityStrip from "../../highway/DensityStrip.jsx";
import { activeLyricPhrase, resolveLyricPhrases } from "../../highway/noteFlags.js";
import { isSongMedia } from "../../services/mediaMetadata.js";
import { dragHasFiles, readDrop, songFoldersFromFolderPick, songFoldersFromPickedFiles } from "../../services/droppedItems.js";
import { SongArchiveError } from "../../services/songArchives.js";
import { isRbImportError, sniffRbContainer } from "../../services/rbImport.js";
import RbPackSheet from "../../components/RbPackSheet.jsx";
import { I } from "../../icons.jsx";
import { takeCardName, takeTitle } from "./takeNames.js";
import { useRatings } from "../../services/ratings.js";
import { GenerationPreviewStage, LyricsMatchStage } from "./LiveGeneration.jsx";
import { PART_BY_ID } from "../../data/modelFamilies.js";
import { StemSeparationStage } from "./StageAnimations.jsx";
import {
  COMPARE_LANE_COLORS,
  COMPARE_SLOT_LABELS,
  demucsAuditionKey,
  fmtTime,
  generatorStemSetId,
  separationLeadInSeconds,
} from "./useGenerateProject.js";
import { useOwnedFullscreen } from "../../hooks/useOwnedFullscreen.js";
import { t } from "../../i18n/index.js";
import { modelLabel } from "../../data/humanLabels.js";
import { separationLeadInName } from "./separationNames.js";
import StemMelStack from "./StemMelStack.jsx";
import HighwaySettingsMenu, { loadHighwayVolume, saveHighwayVolume, useHighwaySettings } from "../../highway/HighwaySettingsMenu.jsx";
import { StageStemChips, useStageStems } from "./StageStems.jsx";
import { loadStemMelGraphs, loadStemPowers } from "./stemMelGraphs.js";
import StemLivePlayer, { decodeSongPcm } from "./stemLivePlayer.js";
import { createWindowedSong } from "./windowedSong.js";
import { STREAM_RATE } from "./stemStream.js";
import { canDecodeAudioWindows, cancelAudioWindows, decodeAudioWindow } from "../../services/audioWindows.js";
import { GAINS_SUPERSEDED, stemLookGains } from "./stemLook.js";
import { MIX_GRAPH_COLOR } from "../../data/notePalette.js";
import { stemParts, stemRowsFor } from "./stemSets.js";
import { isEditTab } from "./WorkTabs.jsx";
import { versionLeadInMs } from "../../../shared/projectFile.js";

function leadInSilenceSecondsFromVersion(version = null) {
  return versionLeadInMs(version) / 1000;
}

function waveformPeaksFromBuffer(buffer, bucketCount = 260) {
  const channel = buffer?.getChannelData?.(0);
  if (!channel?.length) return [];
  const buckets = Math.max(80, Math.min(bucketCount, Math.floor(channel.length / 600) || bucketCount));
  const peaks = [];
  let max = 0;
  for (let i = 0; i < buckets; i += 1) {
    const start = Math.floor((i * channel.length) / buckets);
    const end = Math.floor(((i + 1) * channel.length) / buckets);
    let peak = 0;
    for (let j = start; j < end; j += 1) {
      const value = Math.abs(channel[j]);
      if (value > peak) peak = value;
    }
    peaks.push(peak);
    if (peak > max) max = peak;
  }
  return max > 0 ? peaks.map((value) => value / max) : peaks;
}

function fallbackWavePeaks(count = 180) {
  return Array.from({ length: count }, (_v, i) => {
    const a = Math.sin(i * 0.23) * 0.28 + Math.sin(i * 0.061) * 0.34;
    return 0.18 + Math.abs(a);
  });
}

function drawWaveform(canvas, peaks, progress = 0, active = false) {
  if (!canvas) return;
  const dark = canvas.closest(".ac-app")?.dataset.theme === "dark";
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(1, Math.floor(rect.width));
  const height = Math.max(1, Math.floor(rect.height));
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.floor(width * dpr);
  canvas.height = Math.floor(height * dpr);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const grad = ctx.createLinearGradient(0, 0, width, height);
  if (dark) {
    grad.addColorStop(0, "rgba(146, 163, 211, 0.22)");
    grad.addColorStop(0.55, "rgba(49, 58, 82, 0.72)");
    grad.addColorStop(1, "rgba(64, 77, 107, 0.34)");
  } else {
    grad.addColorStop(0, "rgba(104, 96, 181, 0.16)");
    grad.addColorStop(1, "rgba(232, 155, 111, 0.08)");
  }
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  const usablePeaks = peaks?.length ? peaks : fallbackWavePeaks();
  const peakCount = usablePeaks.length;
  const mid = height / 2;
  const clampedProgress = Math.max(0, Math.min(1, progress));
  const playedX = width * clampedProgress;
  const playedThrough = clampedProgress * peakCount;

  for (let i = 0; i < peakCount; i += 1) {
    const slotStart = Math.floor((i / peakCount) * width);
    const slotEnd = i === peakCount - 1 ? width : Math.floor(((i + 1) / peakCount) * width);
    const barW = Math.max(1, slotEnd - slotStart - (i < peakCount - 1 ? 1 : 0));
    const isPlayed = active && i < playedThrough;
    const amp = Math.max(0, Math.min(1, usablePeaks[i] || 0));
    if (amp <= 0.002) {
      if (!isPlayed) continue;
      ctx.fillStyle = dark ? "rgba(159, 154, 219, 0.22)" : "rgba(74, 69, 133, 0.22)";
      ctx.fillRect(slotStart, mid - 1, barW, 2);
      continue;
    }
    const barHeight = Math.max(2, amp * (height * 0.74));
    ctx.fillStyle = isPlayed
      ? dark ? "rgba(217, 219, 246, 0.96)" : "rgba(104, 96, 181, 0.95)"
      : dark ? "rgba(159, 154, 219, 0.48)" : "rgba(74, 69, 133, 0.42)";
    ctx.fillRect(slotStart, mid - barHeight / 2, barW, barHeight);
  }

  ctx.fillStyle = active ? (dark ? "#d9dbf6" : "#6860b5") : "rgba(104, 96, 181, 0.55)";
  ctx.fillRect(Math.max(0, Math.round(playedX) - 1), 12, 2, height - 24);
}

// Whole-file decodes cap here: anything bigger (a long song's stem) gets the
// fallback peaks instead of decodeAudioData, which would allocate the whole
// uncompressed PCM at once.
const WAVEFORM_DECODE_MAX_BYTES = 256 * 1024 * 1024;

function decodeWaveformData(data) {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass || !data || (data.byteLength || data.size || 0) > WAVEFORM_DECODE_MAX_BYTES) {
    return Promise.resolve({ peaks: fallbackWavePeaks(), duration: 0 });
  }
  const ctx = new AudioContextClass();
  return ctx.decodeAudioData(data.slice(0))
    .then((buffer) => ({ peaks: waveformPeaksFromBuffer(buffer), duration: buffer.duration || 0 }))
    .catch(() => ({ peaks: fallbackWavePeaks(), duration: 0 }))
    .finally(() => ctx.close?.().catch?.(() => {}));
}

function DemucsCompareLane({
  slot,
  lane,
  stems = stemRowsFor("htdemucs"),
  stemSetId = "htdemucs",
  artifacts,
  loadingKey,
  audioRef: setAudioRef,
  volume,
  globalMuted,
  anySolo,
  progress,
  onUpdate,
  onSelect,
  onSeek,
  onToggleMute,
  onToggleSolo,
  onTimeUpdate,
  onEnded,
}) {
  const canvasRef = useRef(null);
  const laneAudioRef = useRef(null);
  const artifact = artifacts.find((item) => item.id === lane.artifactId) || artifacts[0];
  const loaded = lane.audition;
  const loading = Boolean(lane.stem && loadingKey === demucsAuditionKey(artifact?.id, stemSetId, lane.stem));
  const effectivelyMuted = globalMuted || lane.muted || (anySolo && !lane.solo) || volume <= 0;
  const selectedStem = stems.find((stem) => stem.id === lane.stem);
  const theme = useAppTheme();

  useEffect(() => {
    drawWaveform(canvasRef.current, lane.peaks, progress, Boolean(loaded));
  }, [lane.peaks, progress, loaded, theme]);

  useEffect(() => {
    if (laneAudioRef.current) laneAudioRef.current.volume = volume;
  }, [volume, loaded?.url]);

  useEffect(() => {
    setAudioRef?.(laneAudioRef.current);
    return () => setAudioRef?.(null);
  }, [setAudioRef, loaded]);

  useEffect(() => {
    const onResize = () => drawWaveform(canvasRef.current, lane.peaks, progress, Boolean(loaded));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [lane.peaks, progress, loaded]);

  return (
    <div className={"demucs-compare-lane" + (loaded ? " loaded" : "") + (effectivelyMuted ? " is-muted" : "") + (lane.solo ? " is-solo" : "")}>
      <div className="demucs-compare-lane-head">
        <span className="compare-badge">{slot}</span>
        <label>
          <span>{t("Separation")}</span>
          <select
            value={artifact?.id || ""}
            onChange={(e) => {
              const nextArtifact = artifacts.find((item) => item.id === e.target.value) || null;
              onSelect(nextArtifact, lane.stem).catch(() => {});
            }}
            disabled={loading}
          >
            {artifacts.map((item) => (
              <option key={item.id} value={item.id}>{separationLeadInName(item)}</option>
            ))}
          </select>
        </label>
        <label>
          <span>{t("Stem")}</span>
          <select
            value={lane.stem}
            onChange={(e) => onSelect(artifact, e.target.value).catch(() => {})}
            disabled={!artifact || loading}
          >
            <option value="">{t("Choose stem…")}</option>
            {stems.map((stem) => (
              <option key={stem.id} value={stem.id}>{t(stem.label)}</option>
            ))}
          </select>
        </label>
        <button className={"demucs-mix-btn" + (lane.muted ? " active" : "")} onClick={onToggleMute} disabled={!loaded}>
          {t("Mute")}
        </button>
        <button className={"demucs-mix-btn" + (lane.solo ? " active" : "")} onClick={onToggleSolo} disabled={!loaded}>
          {t("Solo")}
        </button>
      </div>
      <button className="demucs-compare-wave" onClick={onSeek} disabled={!loaded}>
        <canvas ref={canvasRef} aria-hidden="true" />
        {!loaded && <span>{loading ? (selectedStem ? t("Loading {stem}…", { stem: t(selectedStem.label) }) : t("Loading stem…")) : t("Choose a stem to load this lane")}</span>}
      </button>
      {loaded && (
        <audio
          ref={laneAudioRef}
          src={loaded.url}
          muted={effectivelyMuted}
          onLoadedMetadata={(e) => {
            const audioDuration = e.currentTarget.duration || 0;
            onUpdate({ duration: lane.duration || audioDuration });
          }}
          onTimeUpdate={onTimeUpdate}
          onEnded={onEnded}
        />
      )}
    </div>
  );
}

function DemucsAuditionStage({ project }) {
  const {
    demucsAudition,
    demucsAuditionLoadingKey,
    separationLeadIns,
    activeDemucsArtifact,
    auditionDemucsStem,
    loadDemucsStem,
    demucsAuditionMode,
    partGenerator,
    listenLive,
    noteTablesGone,
    stopDemucsAudition,
    songBytes,
    demucsViewId,
  } = project;
  const stemSetId = generatorStemSetId(partGenerator);
  const stemChoices = stemRowsFor(stemSetId);
  const audioRef = useRef(null);
  const compareAudioRefs = useRef({});
  const compareLanesRef = useRef([]);
  const compareLoadRequestRef = useRef({});
  const canvasRef = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(loadHighwayVolume);
  const [muted, setMuted] = useState(false);
  const [peaks, setPeaks] = useState([]);
  const theme = useAppTheme();
  const [waveStatus, setWaveStatus] = useState("");
  const [compareLanes, setCompareLanes] = useState(() => [
    { id: "A", artifactId: "", stem: "", audition: null, peaks: [], duration: 0, muted: false, solo: false },
    { id: "B", artifactId: "", stem: "", audition: null, peaks: [], duration: 0, muted: false, solo: false },
  ]);
  const auditionMode = demucsAuditionMode || "single";
  // Where a stem switch picks up: the moment the last stem was at.
  const resumeAtRef = useRef(0);
  const [graphs, setGraphs] = useState(null);

  // The shown part's model's separations, one per lead-in; the one picked in the
  // deck, else the one being heard, else the one new charts use.
  const usableArtifacts = separationLeadIns.filter((row) => row.separated).map((row) => row.artifact);
  const activeArtifact =
    usableArtifacts.find((artifact) => artifact.id === demucsViewId) ||
    usableArtifacts.find((artifact) => artifact.id === demucsAudition?.id) ||
    usableArtifacts.find((artifact) => artifact.id === activeDemucsArtifact?.id) ||
    usableArtifacts[0] ||
    null;
  const melTablesPath = activeArtifact?.stemSets?.[stemSetId]?.melTables?.path || "";
  const stackGraphs = graphs?.path === melTablesPath ? graphs : null;
  const showStack = auditionMode === "single" && Boolean(melTablesPath);
  const auditionBelongs = Boolean(demucsAudition) && demucsAudition.id === activeArtifact?.id &&
    (demucsAudition.stem === "mix" || (demucsAudition.stemSet || "htdemucs") === stemSetId);
  const heardStem = auditionBelongs ? demucsAudition.stem : null;
  const timeRef = useRef(0);
  timeRef.current = time;

  // The stack plays live: StemLivePlayer runs the song through the heard
  // stem's mask as it plays, so a pick, a switch or a seek starts at once.
  // Only the song's first decode and the tables wait.
  const [player] = useState(() => new StemLivePlayer());
  const [songPcm, setSongPcm] = useState(null);
  const live = showStack && auditionMode === "single";
  const liveAudition = Boolean(demucsAudition?.live);
  // The powers for hearing a stem live, on this thread; a streaming song has
  // no decoded song bytes to play through, so they are never needed then.
  const [powers, setPowers] = useState(null);
  useEffect(() => {
    setPowers(null);
    if (!melTablesPath || !songBytes || !showStack) return undefined;
    let cancelled = false;
    loadStemPowers(melTablesPath, stemChoices.map((row) => row.id))
      .then((next) => { if (!cancelled) setPowers({ path: melTablesPath, powers: next }); })
      .catch((err) => console.warn("[separation] Stem powers unavailable:", err));
    return () => { cancelled = true; };
  }, [melTablesPath, stemSetId, songBytes, showStack]);
  const stackPowers = powers?.path === melTablesPath ? powers.powers : null;
  // A streaming (long) song has no decoded bytes: its windows come from the
  // main process on demand and its mask is precomputed in the worker.
  const audioSource = project.audioSource?.kind === "project-asset" ? project.audioSource : null;
  const windowKey = audioSource && !songBytes && canDecodeAudioWindows()
    ? `${audioSource.projectId}|${audioSource.fileName}|${Math.round((project.audioDurationSeconds || 0) * STREAM_RATE)}`
    : "";
  const windowedSong = useMemo(() => {
    if (!windowKey) return null;
    const durationSamples = Math.round((project.audioDurationSeconds || 0) * STREAM_RATE);
    if (!durationSamples) return null;
    const source = audioSource;
    return createWindowedSong({
      rate: STREAM_RATE,
      durationSamples: durationSamples + STREAM_RATE,
      chunkSeconds: 12,
      keepChunks: 6,
      decodeWindow: (start, count) => decodeAudioWindow(source, start / STREAM_RATE, count / STREAM_RATE)
        .then((buffer) => new Float32Array(buffer)),
      cancelWindows: (ranges) => cancelAudioWindows(source, ranges),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [windowKey]);
  const heardIds = heardStem && heardStem !== "mix" ? stemParts(heardStem) : null;
  const gainKey = heardIds ? `${melTablesPath}|${heardIds.join("+")}` : "";
  const [gainSet, setGainSet] = useState({ key: "", gains: null, failed: false });
  useEffect(() => {
    if (!melTablesPath || !windowedSong || !showStack || !heardIds) return undefined;
    let cancelled = false;
    const ask = (retried) => stemLookGains(melTablesPath, stemChoices.map((row) => row.id), heardIds, "separation")
      .then((next) => { if (!cancelled) setGainSet({ key: gainKey, gains: next, failed: false }); })
      .catch((err) => {
        if (cancelled) return;
        if (!retried && err?.message === GAINS_SUPERSEDED) { ask(true); return; }
        console.warn("[separation] No stem gains:", err);
        setGainSet({ key: gainKey, gains: null, failed: true });
      });
    ask(false);
    return () => { cancelled = true; };
  }, [gainKey, stemSetId, Boolean(windowedSong), showStack]);
  const liveGains = windowedSong && heardIds && gainSet.key === gainKey ? gainSet.gains : null;
  const gainsFailed = Boolean(windowedSong && heardIds && gainSet.key === gainKey && gainSet.failed);
  const liveReady = Boolean((songPcm && stackPowers) || (windowedSong && (!heardIds || liveGains)));
  // Stems are heard through the song's samples: decoded whole, or in windows
  // (desktop). Without either (a long song in the browser) only the graphs show.
  const canHear = Boolean(songBytes || windowedSong);
  const playWhenReadyRef = useRef(false);

  useEffect(() => () => player.dispose(), [player]);

  useEffect(() => {
    const sync = () => {
      setTime(player.currentTime);
      setPlaying(!player.paused);
    };
    const events = ["play", "pause", "ended", "timeupdate"];
    events.forEach((type) => player.addEventListener(type, sync));
    return () => events.forEach((type) => player.removeEventListener(type, sync));
  }, [player]);

  useEffect(() => {
    setSongPcm(null);
    if (!songBytes || !showStack) return undefined;
    let cancelled = false;
    decodeSongPcm(songBytes)
      .then((pcm) => {
        if (!cancelled) setSongPcm(pcm);
      })
      .catch((err) => console.warn("[separation] Couldn't decode the song:", err));
    return () => {
      cancelled = true;
    };
  }, [songBytes, showStack]);

  const leadInSeconds = separationLeadInSeconds(activeArtifact);
  useEffect(() => {
    if (!live || !liveReady) return;
    if (windowedSong) {
      player.setSource({
        source: windowedSong,
        durationSamples: Math.round((project.audioDurationSeconds || 0) * STREAM_RATE) + STREAM_RATE,
        leadIn: leadInSeconds,
        gains: liveGains,
      });
    } else {
      player.setSource({ song: songPcm, leadIn: leadInSeconds, powers: stackPowers });
    }
    setDuration(player.duration);
    if (playWhenReadyRef.current && liveAudition) {
      playWhenReadyRef.current = false;
      player.setHeard(heardStem);
      player.play().catch((err) => console.warn("[separation] Couldn't play:", err));
    }
  }, [live, liveReady, songPcm, stackPowers, windowedSong, liveGains, leadInSeconds]);

  useEffect(() => {
    // A windowed song waits for the picked stems' gains before switching, so
    // the old mask is never heard under the new pick.
    if (liveAudition && heardStem && (!windowedSong || heardStem === "mix" || liveGains)) player.setHeard(heardStem);
  }, [liveAudition, heardStem, liveGains, Boolean(windowedSong)]);

  // Leaving the stack, or the audition ending, stops the live stream.
  useEffect(() => {
    if (!live || !liveAudition) {
      playWhenReadyRef.current = false;
      player.pause();
    }
  }, [live, liveAudition]);

  const listenTo = (stem) => {
    listenLive(activeArtifact, stem);
    // A windowed song switches once the new pick's mask is in (the effect
    // above plays it then), never over the last pick's mask.
    const maskPending = windowedSong && stem && stem !== "mix" && gainSet.key !== `${melTablesPath}|${stemParts(stem).join("+")}`;
    if (!player.ready || !liveReady || maskPending) {
      playWhenReadyRef.current = true;
      return;
    }
    player.setHeard(stem);
    if (player.paused) player.play().catch((err) => console.warn("[separation] Couldn't play:", err));
  };

  // The stack's graph images, drawn in the stem look worker so a long song's
  // tables never block this thread.
  useEffect(() => {
    if (!melTablesPath) return undefined;
    let cancelled = false;
    loadStemMelGraphs(melTablesPath, stemRowsFor(stemSetId), MIX_GRAPH_COLOR)
      .then((next) => {
        if (!cancelled) setGraphs({ ...next, path: melTablesPath });
      })
      .catch((err) => {
        console.warn("[separation] Stem graphs unavailable:", err);
        if (!cancelled) noteTablesGone?.(activeArtifact, stemSetId);
      });
    return () => {
      cancelled = true;
    };
  }, [melTablesPath, stemSetId]);

  // Picking another separation (or model) keeps the stem being heard, from
  // the same moment; a stem the new one doesn't have stops.
  const viewKey = `${activeArtifact?.id || ""}|${stemSetId}`;
  const viewKeyRef = useRef(viewKey);
  useEffect(() => {
    if (viewKeyRef.current === viewKey) return;
    viewKeyRef.current = viewKey;
    if (!demucsAudition || auditionBelongs || auditionMode !== "single") return;
    const stem = demucsAudition.stem;
    const hasStem = stem === "mix" || stemParts(stem).every((id) => stemChoices.some((row) => row.id === id));
    // The stack carries on live from the same moment once the new tables are in.
    if (activeArtifact && hasStem && showStack) {
      audioRef.current?.pause?.();
      if (!liveAudition) {
        player.currentTime = timeRef.current;
        playWhenReadyRef.current = playing;
      }
      listenLive(activeArtifact, stem);
      return;
    }
    audioRef.current?.pause?.();
    player.pause();
    if (!activeArtifact || !hasStem || stem === "mix") {
      resumeAtRef.current = 0;
      stopDemucsAudition();
      return;
    }
    resumeAtRef.current = timeRef.current;
    auditionDemucsStem(activeArtifact, stem).catch((err) => console.warn("[separation] Couldn't switch stems:", err));
  }, [viewKey]);
  const fallbackCompareArtifactId = activeArtifact?.id || "";
  const anySolo = compareLanes.some((lane) => lane.audition && lane.solo);
  const compareDuration = Math.max(...compareLanes.map((lane) => lane.duration || 0), 0);
  const activeDuration = auditionMode === "compare" ? compareDuration : duration;
  const progress = duration ? time / duration : 0;
  const compareProgress = compareDuration ? time / compareDuration : 0;

  useEffect(() => {
    compareLanesRef.current = compareLanes;
  }, [compareLanes]);

  useEffect(() => {
    setCompareLanes((current) => current.map((lane) => ({
      ...lane,
      artifactId: lane.artifactId || fallbackCompareArtifactId,
    })));
  }, [fallbackCompareArtifactId]);

  useEffect(() => {
    if (demucsAudition?.live) return undefined;
    setPlaying(false);
    setTime(resumeAtRef.current);
    setDuration(0);
    setPeaks([]);
    if (!demucsAudition?.data) {
      setWaveStatus("");
      return undefined;
    }
    let cancelled = false;
    setWaveStatus(t("Building waveform…"));
    decodeWaveformData(demucsAudition.data)
      .then(({ peaks: nextPeaks, duration: nextDuration }) => {
        if (cancelled) return;
        setPeaks(nextPeaks);
        setDuration(nextDuration);
        setWaveStatus("");
      });
    return () => {
      cancelled = true;
    };
  }, [demucsAudition?.data]);

  useEffect(() => {
    const node = audioRef.current;
    if (!node) return;
    node.volume = volume;
    node.muted = muted || volume <= 0;
  }, [volume, muted, demucsAudition?.url]);

  useEffect(() => {
    player.volume = volume;
    player.muted = muted || volume <= 0;
  }, [player, volume, muted]);

  useEffect(() => {
    if (!demucsAudition?.url) return undefined;
    const timer = setTimeout(() => {
      audioRef.current?.play?.()
        .then(() => setPlaying(true))
        .catch(() => setPlaying(false));
    }, 80);
    return () => clearTimeout(timer);
  }, [demucsAudition?.url]);

  useEffect(() => {
    drawWaveform(canvasRef.current, peaks, progress, Boolean(demucsAudition?.url));
  }, [peaks, progress, demucsAudition?.url, theme]);

  useEffect(() => {
    const onResize = () => drawWaveform(canvasRef.current, peaks, progress, Boolean(demucsAudition?.url));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [peaks, progress, demucsAudition?.url]);

  const seekTo = (nextTime) => {
    const maxDuration = activeDuration || 0;
    const safe = Math.max(0, Math.min(maxDuration, nextTime));
    if (auditionMode === "compare") {
      Object.values(compareAudioRefs.current).forEach((node) => {
        if (node) node.currentTime = Math.min(safe, node.duration || safe);
      });
    } else if (live) {
      player.currentTime = safe;
    } else if (audioRef.current) {
      audioRef.current.currentTime = safe;
    }
    setTime(safe);
  };

  const handleWaveSeek = (e) => {
    if (!duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekTo(duration * pct);
  };

  const togglePlay = async () => {
    if (auditionMode === "compare") {
      const nodes = Object.values(compareAudioRefs.current).filter(Boolean);
      if (!nodes.length) return;
      if (playing) {
        nodes.forEach((node) => node.pause());
        setPlaying(false);
        return;
      }
      try {
        await Promise.all(nodes.map((node) => {
          node.currentTime = Math.min(time, node.duration || time);
          return node.play();
        }));
        setPlaying(true);
      } catch {
        nodes.forEach((node) => node.pause());
        setPlaying(false);
      }
      return;
    }
    if (live) {
      if (!player.paused) player.pause();
      else if (liveReady) listenTo(heardStem || "mix");
      return;
    }
    const node = audioRef.current;
    if (!node || !demucsAudition?.url) return;
    if (playing) {
      node.pause();
      setPlaying(false);
      return;
    }
    try {
      await node.play();
      setPlaying(true);
    } catch {
      setPlaying(false);
    }
  };

  const handleVolume = (e) => {
    const next = Math.max(0, Math.min(1, Number(e.target.value)));
    setVolume(next);
    setMuted(next <= 0);
    saveHighwayVolume(next);
  };

  const handleMute = () => {
    setMuted((current) => !current);
  };

  const updateCompareLane = (laneId, patch) => {
    setCompareLanes((current) => current.map((lane) => {
      if (lane.id !== laneId) return lane;
      const hasArtifactPatch = Object.prototype.hasOwnProperty.call(patch, "artifactId");
      const hasStemPatch = Object.prototype.hasOwnProperty.call(patch, "stem");
      const sourceChanged =
        (hasArtifactPatch && patch.artifactId !== lane.artifactId) ||
        (hasStemPatch && patch.stem !== lane.stem);
      if (sourceChanged && lane.audition?.url) URL.revokeObjectURL(lane.audition.url);
      return {
        ...lane,
        ...patch,
        ...(sourceChanged ? { audition: null, peaks: [], duration: 0 } : {}),
      };
    }));
  };

  const selectCompareLane = async (laneId, artifact, stem) => {
    const nextStem = stem || "";
    const requestId = `${Date.now()}:${Math.random()}`;
    compareLoadRequestRef.current[laneId] = requestId;
    updateCompareLane(laneId, { artifactId: artifact?.id || "", stem: nextStem });
    if (!artifact || !nextStem) return null;
    const currentLane = compareLanesRef.current.find((lane) => lane.id === laneId);
    if (currentLane?.artifactId === artifact.id && currentLane?.stem === nextStem && currentLane?.audition) {
      return currentLane.audition;
    }
    const audition = await loadDemucsStem(artifact, nextStem, { activate: false });
    const { peaks: lanePeaks, duration: laneDuration } = await decodeWaveformData(audition.data);
    if (compareLoadRequestRef.current[laneId] !== requestId) {
      if (audition?.url) URL.revokeObjectURL(audition.url);
      return null;
    }
    setCompareLanes((current) => current.map((lane) => {
      if (lane.id !== laneId) return lane;
      if (lane.audition?.url) URL.revokeObjectURL(lane.audition.url);
      return {
        ...lane,
        artifactId: audition.id,
        stem: nextStem,
        audition,
        peaks: lanePeaks,
        duration: laneDuration,
      };
    }));
    return audition;
  };

  useEffect(() => {
    if (auditionMode === "compare") {
      audioRef.current?.pause?.();
      player.pause();
    } else {
      Object.values(compareAudioRefs.current).forEach((node) => node?.pause?.());
    }
    setPlaying(false);
  }, [auditionMode]);

  useEffect(() => () => {
    compareLoadRequestRef.current = {};
    compareLanesRef.current.forEach((lane) => {
      if (lane.audition?.url) URL.revokeObjectURL(lane.audition.url);
    });
  }, []);

  return (
    <div className="demucs-audition-stage">
      {auditionMode === "compare" ? (
        <div className="demucs-compare-stack">
          {compareLanes.map((lane) => {
            const artifact = usableArtifacts.find((item) => item.id === lane.artifactId) || activeArtifact;
            return (
              <DemucsCompareLane
                key={lane.id}
                slot={lane.id}
                lane={{ ...lane, artifactId: artifact?.id || lane.artifactId }}
                stems={stemChoices}
                stemSetId={stemSetId}
                artifacts={usableArtifacts}
                loadingKey={demucsAuditionLoadingKey}
                audioRef={(node) => {
                  compareAudioRefs.current[lane.id] = node;
                }}
                volume={volume}
                globalMuted={muted}
                anySolo={anySolo}
                progress={compareProgress}
                onUpdate={(patch) => updateCompareLane(lane.id, patch)}
                onSelect={(selectedArtifact, stem) => selectCompareLane(lane.id, selectedArtifact, stem)}
                onSeek={(e) => {
                  if (!compareDuration) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                  seekTo(compareDuration * pct);
                }}
                onToggleMute={() => updateCompareLane(lane.id, { muted: !lane.muted })}
                onToggleSolo={() => updateCompareLane(lane.id, { solo: !lane.solo })}
                onTimeUpdate={(e) => setTime(e.currentTarget.currentTime || 0)}
                onEnded={() => setPlaying(false)}
              />
            );
          })}
        </div>
      ) : !activeArtifact ? (
        <div className="stem-stack-panel stem-stack-empty">
          <b>{t("No {model} separation yet", { model: modelLabel(partGenerator?.label) || t("this model") })}</b>
          <span>{t("Its first chart separates the song, or separate it below.")}</span>
        </div>
      ) : showStack ? (
        <StemMelStack
          graphs={stackGraphs}
          rows={[
            {
              id: "mix",
              label: t("Mix"),
              color: MIX_GRAPH_COLOR,
              disabled: !songBytes && !windowedSong,
              title: t("The song isn't loaded yet"),
            },
            ...stemChoices.map((stem) => ({
              id: stem.id,
              label: t(stem.label),
              color: stem.color,
              disabled: !canHear || !stackGraphs || !stackGraphs.images[stem.id],
              title: !canHear ? t("The song isn't loaded yet") : stackGraphs ? t("This separation was made before {stem} had its own stem. Separate again to hear it.", { stem: t(stem.label).toLowerCase() }) : "",
            })),
          ]}
          heard={heardStem}
          loading={canHear && liveAudition && heardStem && !liveReady && !gainsFailed ? heardStem : ""}
          progress={stackGraphs?.seconds ? time / stackGraphs.seconds : 0}
          onPick={listenTo}
          onSeek={(fraction) => seekTo(fraction * (stackGraphs?.seconds || duration))}
        />
      ) : (
        <div
          className="demucs-wave-panel"
          onPointerDown={handleWaveSeek}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              void togglePlay();
            }
          }}
          role="button"
          tabIndex={0}
        >
          <canvas ref={canvasRef} className="demucs-wave-canvas" aria-hidden="true" />
          {!demucsAudition?.url && (
            <div className="demucs-wave-empty">
              <I.volume />
              <b>{t("Nothing playing")}</b>
              <span>{t("Pick a stem below to listen.")}</span>
            </div>
          )}
          {waveStatus && <div className="demucs-wave-status">{waveStatus}</div>}
        </div>
      )}

      <div className="demucs-stage-transport">
        <button className="transport-btn" onClick={togglePlay} disabled={auditionMode === "compare" ? !compareLanes.some((lane) => lane.audition) : live ? !liveReady : !demucsAudition?.url}>
          {playing ? <><I.pause /> {t("Pause")}</> : <><I.play /> {t("Play")}</>}
        </button>
        <button className="transport-btn ghost" onClick={() => seekTo(Math.max(0, time - 10))} disabled={!activeDuration}>-10s</button>
        <span className="transport-time">{fmtTime(time)}</span>
        <input
          className="demucs-stage-seek"
          type="range"
          min={0}
          max={activeDuration || 0}
          step={0.05}
          value={Math.min(time, activeDuration || 0)}
          onChange={(e) => seekTo(Number(e.target.value))}
          disabled={!activeDuration}
          aria-label={t("Stem position")}
        />
        <span className="transport-time">{fmtTime(activeDuration)}</span>
        <button className="transport-btn ghost" onClick={() => seekTo(Math.min(activeDuration || 0, time + 10))} disabled={!activeDuration}>+10s</button>
        <div className={"volume-control" + (muted || volume <= 0 ? " is-muted" : "")}>
          <button
            className="volume-mute-btn"
            type="button"
            onClick={handleMute}
            title={muted || volume <= 0 ? t("Unmute stem") : t("Mute stem")}
            aria-label={muted || volume <= 0 ? t("Unmute stem") : t("Mute stem")}
            aria-pressed={muted || volume <= 0}
          >
            {muted || volume <= 0 ? <I.volumeMute /> : <I.volume />}
          </button>
          <input
            className="volume-slider"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={volume}
            onChange={handleVolume}
            aria-label={t("Stem volume")}
          />
        </div>
      </div>

      {auditionMode === "single" && activeArtifact && !showStack && <div className="demucs-stage-stems" aria-label={t("Stems from the selected separation")}>
        {stemChoices.map((stem) => {
          const loading = demucsAuditionLoadingKey === demucsAuditionKey(activeArtifact?.id, stemSetId, stem.id);
          const active = demucsAudition?.id === activeArtifact?.id && demucsAudition?.stem === stem.id &&
            (demucsAudition?.stemSet || "htdemucs") === stemSetId;
          return (
            <button
              key={stem.id}
              className={active ? "active" : ""}
              onClick={() => activeArtifact && auditionDemucsStem(activeArtifact, stem.id).catch(() => {})}
              disabled={!activeArtifact || loading}
            >
              {loading ? <span className="cta-spinner" aria-hidden="true" /> : <I.play />}
              {t(stem.label)}
            </button>
          );
        })}
      </div>}

      {auditionMode === "single" && demucsAudition?.url && (
        <audio
          ref={audioRef}
          src={demucsAudition.url}
          onLoadedMetadata={(e) => {
            const audioDuration = e.currentTarget.duration || 0;
            setDuration((prev) => prev || audioDuration);
            if (resumeAtRef.current > 0) {
              e.currentTarget.currentTime = Math.min(resumeAtRef.current, audioDuration || resumeAtRef.current);
              resumeAtRef.current = 0;
            }
          }}
          onTimeUpdate={(e) => setTime(e.currentTarget.currentTime || 0)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
        />
      )}
    </div>
  );
}

export default function PreviewStage({ project, parts = null, ws, highwayRef, onOpenSongFolders }) {
  const {
    importedSong,
    background,
    baseTrack,
    audioBuffer,
    audioUrl,
    audioDurationHint,
    previewAudioError,
    activeVideoOffset,
    track,
    sourceAudioFile,
    handleMediaFile,
    busy,
    busyAction,
    reportPreviewPlaying,
    showingLiveStage,
    selectedSingleVersion,
    selectedCompareVersions,
    previewMode,
    exitCompare,
    deckTab,
    demucsAudition,
    workTab,
  } = project;
  // Inpaint and Edit keep this stage, and its highway, mounted: the take
  // swaps for its editable draft in place, so the playhead never moves.
  const editing = isEditTab(workTab);
  // Inpaint's compare uses this same compare stage, with the checked
  // versions of regenerated areas in the slots and the song map as transport.
  const regenCompare = editing && Boolean(ws?.comparing);
  const inCompare = regenCompare || previewMode === "compare";

  const [dropHot, setDropHot] = useState(false);
  const [rbPacks, setRbPacks] = useState(null);
  // An empty project also opens Clone Hero song folders, in its own place.
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState("");
  const folderInputRef = useRef(null);
  const canOpenFolders = Boolean(onOpenSongFolders) && !sourceAudioFile && !busy;
  const [compareLayout, setCompareLayout] = useState("side");
  const [comparePlaying, setComparePlaying] = useState(false);
  const [compareProgress, setCompareProgress] = useState({ time: 0, duration: 0 });
  const compareDuration = compareProgress.duration;
  const [compareVolume, setCompareVolume] = useState(loadHighwayVolume);
  const [compareMuted, setCompareMuted] = useState(false);
  const lastCompareVolumeRef = useRef(compareVolume > 0 ? compareVolume : 1);
  // The single stage keeps its own volume (saved as it changes), so a
  // compare picks up the saved one each time it opens, not the one from when
  // this page did.
  const [compareOpen, setCompareOpen] = useState(inCompare);
  if (compareOpen !== inCompare) {
    setCompareOpen(inCompare);
    if (inCompare) {
      const saved = loadHighwayVolume();
      setCompareVolume(saved);
      setCompareMuted(saved <= 0);
    }
  }
  useEffect(() => {
    if (compareVolume > 0) lastCompareVolumeRef.current = compareVolume;
  }, [compareVolume]);
  const compareShellRef = useRef(null);
  const joinedCompareRef = useRef(null);

  // Where the single stage picks up after a compare closes.
  const [handoff, setHandoff] = useState({ time: 0, playing: false });

  useEffect(() => {
    setCompareLayout("side");
    setComparePlaying(false);
    setCompareProgress({ time: 0, duration: 0 });
    setHandoff({ time: 0, playing: false });
  }, [importedSong]);

  const redrawJoinedCompare = useCallback(() => {
    requestAnimationFrame(() => joinedCompareRef.current?.resize?.());
  }, []);
  const {
    fullscreen: compareFullscreen,
    toggleFullscreen: handleCompareFullscreen,
  } = useOwnedFullscreen({
    targetRef: compareShellRef,
    onResize: redrawJoinedCompare,
    label: "compare",
  });

  const pauseCompare = () => {
    joinedCompareRef.current?.pause?.();
    setComparePlaying(false);
  };

  const handleComparePlay = async () => {
    if (comparePlaying) {
      pauseCompare();
      return;
    }
    await joinedCompareRef.current?.play?.();
    setComparePlaying(true);
  };

  const handleCompareRestart = async () => {
    await joinedCompareRef.current?.restart?.();
    setCompareProgress((p) => ({ ...p, time: 0 }));
  };

  const handleCompareSeek = (value) => {
    joinedCompareRef.current?.seek?.(value);
    setCompareProgress((p) => ({ ...p, time: value }));
  };

  const handleCompareVolumeChange = (e) => {
    const next = Math.max(0, Math.min(1, Number(e.target.value)));
    setCompareVolume(next);
    if (next > 0) {
      lastCompareVolumeRef.current = next;
      setCompareMuted(false);
    }
    saveHighwayVolume(next);
  };

  const handleCompareMute = () => {
    const nextVolume = compareMuted || compareVolume <= 0 ? lastCompareVolumeRef.current || 1 : 0;
    if (compareVolume > 0) lastCompareVolumeRef.current = compareVolume;
    setCompareMuted(nextVolume <= 0);
    setCompareVolume(nextVolume);
    saveHighwayVolume(nextVolume);
  };

  useEffect(() => {
    if (!inCompare) {
      pauseCompare();
      if (compareFullscreen) void handleCompareFullscreen();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inCompare, baseTrack]);

  const handleMediaDragOver = (e) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!dropHot) setDropHot(true);
  };

  const handleMediaDragLeave = (e) => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    setDropHot(false);
  };

  const openSongFolders = async (folders) => {
    setFolderError("");
    setFolderBusy(true);
    try {
      await onOpenSongFolders(folders);
    } catch (error) {
      setFolderError(error?.message || t("That folder couldn't be opened."));
    } finally {
      setFolderBusy(false);
    }
  };

  const handleMediaDrop = (e) => {
    e.preventDefault();
    setDropHot(false);
    if (!canOpenFolders) {
      const f = e.dataTransfer?.files?.[0];
      if (f) {
        if (isSongMedia(f)) handleMediaFile(f);
        else setFolderError(t("{name} isn't a song or media file that can be opened.", { name: f.name || "?" }));
      }
      return;
    }
    if (folderBusy) return;
    readDrop(e.dataTransfer).then(({ folders, songs, directories, archives, file, packs = [] }) => {
      if (packs.length) setRbPacks(packs);
      else if (folders.length || songs.length > 1) openSongFolders(songs);
      else if (directories || archives) setFolderError(t("No Clone Hero song in there. It needs a notes.chart or notes.mid and the song's audio."));
      else if (file) {
        if (isSongMedia(file)) {
          setFolderError("");
          handleMediaFile(file);
        } else {
          setFolderError(t("{name} isn't a song or media file that can be opened.", { name: file.name || "?" }));
        }
      }
    }).catch((err) => setFolderError(err instanceof SongArchiveError || isRbImportError(err) ? err.message : t("That drop couldn't be read.")));
  };

  // Both layouts are the same highways on one engine, so switching keeps
  // playing and stays in full screen.
  const handleCompareLayout = (layout) => setCompareLayout(layout);

  // Compare renders every selected take; the deck checkboxes cap at 4.
  // Inpaint's versions all share the draft's timing, so no offsets.
  const compareVersions = regenCompare ? ws.compareCharts : selectedCompareVersions;
  // Compare has charts of its own: a song with drum takes only has no guitar
  // track, and still compares.
  const compareHasCharts = inCompare && compareVersions.some((version) => version?.track || baseTrack);
  const compareLeadInSeconds = regenCompare
    ? 0
    : selectedCompareVersions.reduce((max, version) => Math.max(max, leadInSilenceSecondsFromVersion(version)), 0);
  const compareOffsetForVersion = (version) =>
    regenCompare ? 0 : Math.max(0, compareLeadInSeconds - leadInSilenceSecondsFromVersion(version));

  // The stems' pill on the compare stage too, in the same spot. The pick is
  // the project's, so it carries between single and compare. The stem plays
  // on the song's own timing; each lane moves its drawing onto its take's.
  const [stemSlot, setStemSlot] = useState(null);
  const songLead = Number(project.audioLeadInSeconds) || 0;
  const compareStems = useStageStems(project, { takeLead: songLead, chartOffset: 0, enabled: inCompare });
  const stemShiftForVersion = (version) =>
    (Number((version.track || baseTrack)?.song?.offset) || 0) -
    (regenCompare ? songLead : leadInSilenceSecondsFromVersion(version)) +
    songLead;

  // On Inpaint the song map, the roll and the loops drive the stage
  // through highwayRef; while comparing, that is every compared highway.
  useEffect(() => {
    if (!inCompare) return undefined;
    const facade = {
      play: () => Promise.resolve(joinedCompareRef.current?.play?.()),
      pause: () => joinedCompareRef.current?.pause?.(),
      seek: (time) => joinedCompareRef.current?.seek?.(time),
      isPlaying: () => Boolean(joinedCompareRef.current?.isPlaying?.()),
      getProgress: () => joinedCompareRef.current?.getProgress?.(),
      getTime: () => joinedCompareRef.current?.getProgress?.()?.time ?? 0,
    };
    highwayRef.current = facade;
    return () => {
      if (highwayRef.current === facade) highwayRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inCompare]);
  const regenProgress = (time, duration) => {
    setCompareProgress({ time, duration });
    ws.onProgress(time, duration);
  };
  // Vocals compare as bands with their own karaoke; the chip below is for
  // the lyric events of a guitar chart.
  const isVocalVersion = (version) => version?.part === "vocals" || version?.track?.instrument === "vocals";
  // A vocals take that can't be drawn never borrows the guitar's track.
  const compareTrackOf = (version) => (isVocalVersion(version) ? version.track : version.track || baseTrack);
  const compareVocalBand = compareVersions.some(isVocalVersion);
  const compareOnlyVocals = compareVersions.length > 0 && compareVersions.every(isVocalVersion);
  const compareLyricVersion = selectedCompareVersions.find((version) => !isVocalVersion(version));
  const compareLyricTrack = compareLyricVersion ? compareLyricVersion.track || baseTrack : null;
  const compareLyricPhrases = useMemo(
    () => (previewMode === "compare" && compareLyricTrack
      ? resolveLyricPhrases(compareLyricTrack.events, compareLyricTrack.tempoMap)
      : []),
    [previewMode, compareLyricTrack],
  );
  const compareLyricTime = compareProgress.time - (compareLyricVersion ? compareOffsetForVersion(compareLyricVersion) : 0);
  const { lyrics: lyricsOn } = useHighwaySettings();
  const compareLyric = lyricsOn ? activeLyricPhrase(compareLyricPhrases, compareLyricTime) : null;
  const showingDemucsStage = deckTab === "demucs";
  const other = parts && !parts.isGuitar ? parts.other : null;
  const onPart = Boolean(other);
  // Timing a lyrics take's words: the vocals stage shows its board, but
  // only while the run is this project's own song's.
  const aligningLyrics = other?.id === "vocals" && Boolean(project.lyricsAlignRun) && project.lyricsAlignRun.songId === project.songId && !showingLiveStage;
  // A part the guitar editor edits (bass) plays its edit session's track.
  const rollEdit = onPart && editing && PART_BY_ID[other.id].editor === "roll" && ws?.previewTrack;
  const partTake = onPart ? other.takes.find((take) => take.id === other.selectedId) || null : null;
  const stageTake = onPart ? partTake : selectedSingleVersion;
  const ratingOf = useRatings([stageTake], project.songId);
  // Drums or bass with no take yet show a message in place of the highway.
  const showingSinglePreview =
    busyAction !== "separating" &&
    !showingDemucsStage &&
    !showingLiveStage &&
    Boolean(track) &&
    previewMode === "single" &&
    !(onPart && !partTake?.track);

  // Single and compare are different highways. On a swap, read the one going
  // off stage while it is still mounted, so the one coming on starts at the
  // same time, playing or not. Any other stage change starts fresh.
  const stageShown = inCompare ? "compare" : showingSinglePreview ? "single" : "other";
  const [lastStageShown, setLastStageShown] = useState(stageShown);
  if (lastStageShown !== stageShown) {
    setLastStageShown(stageShown);
    const leaving = lastStageShown === "compare"
      ? joinedCompareRef.current
      : lastStageShown === "single" ? highwayRef.current : null;
    const next = leaving && stageShown !== "other"
      ? { time: leaving.getProgress?.()?.time || 0, playing: Boolean(leaving.isPlaying?.()) }
      : { time: 0, playing: false };
    if (stageShown === "compare") {
      setCompareProgress((p) => ({ ...p, time: next.time }));
      setComparePlaying(next.playing);
    } else {
      setHandoff(next);
    }
  }

  // Space plays or pauses the compared charts together, as the Play button
  // does. (The single preview handles Space itself.)
  const showingCompare =
    busyAction !== "separating" &&
    !showingDemucsStage &&
    !showingLiveStage &&
    compareHasCharts &&
    previewMode === "compare" &&
    !previewAudioError;
  useSpaceToPlay(showingCompare, handleComparePlay);

  // The generate flow reads this to avoid yanking the stage away from an
  // active listen. Whenever the single preview isn't on stage its engine is
  // gone (or it never mounted), so nothing is audibly playing from it — clear
  // the flag here because an unmount never fires onPlayingChange.
  useEffect(() => {
    if (!showingSinglePreview) reportPreviewPlaying?.(false);
    return () => reportPreviewPlaying?.(false);
  }, [showingSinglePreview, reportPreviewPlaying]);

  // The layout switch and Close compare. In full screen they move inside the
  // full-screen element, in the same corner, so the layout can still change.
  const compareActions = (
    <div className="stage-overlay-actions">
      {/* Vocals only: they stack, so the highway layouts have nothing to do. */}
      <div
        className={"segmented compare-layout-tabs" + (compareOnlyVocals ? " is-disabled" : "")}
        aria-label={t("Compare layout")}
        title={compareOnlyVocals ? t("Vocals stack") : undefined}
      >
        <button
          className={compareLayout === "side" ? "active" : ""}
          aria-pressed={compareLayout === "side"}
          disabled={compareOnlyVocals}
          onClick={() => handleCompareLayout("side")}
        >
          {t("Side by side")}
        </button>
        <button
          className={compareLayout === "grid" ? "active" : ""}
          aria-pressed={compareLayout === "grid"}
          disabled={compareOnlyVocals}
          onClick={() => handleCompareLayout("grid")}
        >
          {t("Grid")}
        </button>
      </div>
      <button className="compare-pill" onClick={regenCompare ? ws.toggleCompare : exitCompare}>
        <I.close /> {t("Close compare")}
      </button>
    </div>
  );

  // The empty stage: drop or pick a song; with the media loaded it's only a
  // nudge to generate. Drums or bass with no take yet show the same.
  const renderEmptyStage = (forPart) => {
    const body = (
      <>
        <div className="dz-illu">
          <svg viewBox="0 0 132 110" fill="none">
            <path
              d="M14 96V44c0-5 4-9 9-9h30l8 9h48c5 0 9 4 9 9v43c0 5-4 9-9 9H23c-5 0-9-4-9-9z"
              fill="var(--purple-bg)"
              stroke="var(--purple)"
              strokeWidth="2.5"
            />
            <rect x="50" y="14" width="40" height="48" rx="6" fill="var(--surface)" stroke="var(--purple)" strokeWidth="2.5" />
            <g
              transform="translate(55 22) scale(1.3)"
              fill="none"
              stroke="var(--purple)"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M9 18V5l11-2v13" />
              <circle cx="6" cy="18" r="3" fill="var(--purple)" stroke="none" />
              <circle cx="17" cy="16" r="3" fill="var(--purple)" stroke="none" />
            </g>
          </svg>
        </div>
        <div className="dz-title">
          {dropHot ? t("Drop to import") : sourceAudioFile ? t("Media is ready") : t("No chart yet")}
        </div>
        <div className={"dz-sub" + (folderError ? " is-error" : "")} role={folderError ? "alert" : undefined}>
          {folderError || (sourceAudioFile
            ? t(PART_BY_ID[forPart || "guitar"].emptyStage)
            : canOpenFolders
              ? t("Drop a song, music video or Clone Hero song folder here, or click to browse.")
              : t("Drop a song or music video here, or click to browse."))}
        </div>
        {!sourceAudioFile && (
          <span className="dz-browse">
            <I.upload /> {t("Choose a media file")}
          </span>
        )}
        {canOpenFolders && (
          <button
            type="button"
            className="dz-folder"
            disabled={folderBusy}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              folderInputRef.current?.click();
            }}
          >
            <I.folder /> {folderBusy ? t("Opening…") : t("Open a Clone Hero song folder")}
          </button>
        )}
      </>
    );
    // Media loaded: a plain message. Neither a click nor a drop here may
    // import another song.
    return sourceAudioFile ? (
      <div className="dropzone is-ready">{body}</div>
    ) : (
      <>
        <input
          ref={folderInputRef}
          type="file"
          webkitdirectory=""
          directory=""
          multiple
          hidden
          onChange={(e) => {
            const picked = e.target.files;
            e.target.value = "";
            songFoldersFromFolderPick(picked)
              .then((folders) => {
                if (folders.packs?.length) setRbPacks(folders.packs);
                else if (folders.length) openSongFolders(folders);
              })
              .catch((err) => setFolderError(err instanceof SongArchiveError || isRbImportError(err) ? err.message : t("Those files couldn't be read.")));
          }}
        />
        <label
          className={"dropzone is-empty" + (dropHot ? " hot" : "")}
          onDragOver={handleMediaDragOver}
          onDragLeave={handleMediaDragLeave}
          onDrop={handleMediaDrop}
        >
          <input
            type="file"
            multiple={canOpenFolders}
            onChange={async (e) => {
              const picked = Array.from(e.target.files || []);
              e.target.value = "";
              try {
                if (picked.length === 1) {
                  const file = picked[0];
                  const kind = await sniffRbContainer(file).catch(() => null);
                  if (kind) {
                    const folders = await songFoldersFromPickedFiles(picked);
                    if (folders.packs?.length) setRbPacks(folders.packs);
                    else if (folders.length) openSongFolders(folders);
                    return;
                  }
                  if (isSongMedia(file)) {
                    setFolderError("");
                    handleMediaFile(file);
                  } else {
                    setFolderError(t("{name} isn't a song or media file that can be opened.", { name: file.name || "?" }));
                  }
                  return;
                }
                if (picked.length > 1) {
                  const folders = await songFoldersFromFolderPick(picked);
                  if (folders.packs?.length) setRbPacks(folders.packs);
                  else if (folders.length) openSongFolders(folders);
                }
              } catch (err) {
                setFolderError(err instanceof SongArchiveError || isRbImportError(err) ? err.message : t("Those files couldn't be read."));
              }
            }}
            hidden
          />
          {body}
        </label>
      </>
    );
  };

  return (
    <section className="gen-preview-card" data-keeps-sheets>
      {/* What's on stage sits on the highway; the stage itself gets the room. */}
      <div className="stage-overlay">
        {showingDemucsStage ? (
          <div className="stage-label" title={demucsAudition?.label || t("Audio separation")}>
            <span className="stage-label-name">{demucsAudition?.label || t("Audio separation")}</span>
          </div>
        ) : aligningLyrics ? (
          // The board's own head says what it's doing.
          <span />
        ) : onPart && !inCompare && !showingLiveStage ? (
          partTake ? (
            <div className="stage-label" title={partTake.name}>
              <span className="compare-badge">{partTake.badge}</span>
              <span className="stage-label-name">{takeTitle(partTake, project.generators || [])}</span>
              {rollEdit && <EditStageActions editor={ws.editor} />}
            </div>
          ) : <span />
        ) : track && !inCompare && !showingLiveStage && selectedSingleVersion ? (
          <div className="stage-label" title={selectedSingleVersion.name}>
            <span className="compare-badge">{selectedSingleVersion.badge}</span>
            <span className="stage-label-name">{takeTitle(selectedSingleVersion, project.generators || [])}</span>
            {editing && <EditStageActions editor={project.editor} />}
          </div>
        ) : <span />}
        <div className="stage-overlay-actions">
          {/* The stems' pill: the single highway puts it here too (a portal),
              so it is in the same spot on every stage. */}
          <div className="stage-stem-slot" ref={setStemSlot}>
            {!showingDemucsStage && !aligningLyrics && compareHasCharts && !compareFullscreen && <StageStemChips inline stems={compareStems} highwayRef={joinedCompareRef} />}
          </div>
          {!showingDemucsStage && !aligningLyrics && compareHasCharts && !compareFullscreen && compareActions}
        </div>
      </div>
      {!showingDemucsStage && !aligningLyrics && previewMode === "compare" && compareLyric && !compareVocalBand && (
        <div className="compare-head-lyrics" title={compareLyric.text}>
          {compareLyric.text}
        </div>
      )}

      {busyAction === "separating" ? (
        <StemSeparationStage />
      ) : showingDemucsStage ? (
        <DemucsAuditionStage project={project} />
      ) : aligningLyrics ? (
        <LyricsMatchStage run={project.lyricsAlignRun} />
      ) : onPart && !inCompare && !showingLiveStage && !partTake?.track ? (
        renderEmptyStage(other.id)
      ) : showingLiveStage || (onPart && !inCompare) || (track && !inCompare) ? (
        // Every part shares this one highway: switching parts only swaps its
        // notes (bass on the guitar frets, drums on four lanes).
        <GenerationPreviewStage
          project={project}
          highwayRef={highwayRef}
          editTrack={editing && !onPart ? ws.previewTrack : null}
          onEditorPlaying={ws?.setPlaying}
          // A run in flight takes the stage on any part.
          partTrack={onPart && !showingLiveStage ? (rollEdit || partTake.track) : null}
          editing={onPart ? editing : undefined}
          resume={handoff}
          onProgress={editing && (!onPart || rollEdit) ? ws.onProgress : undefined}
          stemSlot={stemSlot}
          hardest={editing ? null : ratingOf(stageTake)?.peakSpan}
          lyricTrack={parts?.lyricTrack || null}
          editClap={editing && other?.id !== "vocals" ? ws?.clap : null}
        />
      ) : !track && !compareHasCharts ? (
        renderEmptyStage(false)
      ) : (
        <div
          className={`compare-shell${compareFullscreen ? " is-fullscreen" : ""}`}
          ref={compareShellRef}
        >
          {compareFullscreen && (
            <div className="stage-overlay compare-fullscreen-overlay">
              <span />
              <div className="stage-overlay-actions">
                <StageStemChips inline stems={compareStems} highwayRef={joinedCompareRef} />
                {compareActions}
              </div>
            </div>
          )}
          {previewAudioError ? (
            <div className="preview-audio-error">{previewAudioError}</div>
          ) : (
            <JoinedHighwayCompare
              ref={joinedCompareRef}
              layout={compareLayout}
              charts={compareVersions.map((version, index) => ({
                id: version.id,
                updatedAt: version.updatedAt,
                // A drum or bass take says so, since every part can be on stage.
                name: PART_BY_ID[version.part]?.compareName
                  ? t(PART_BY_ID[version.part].compareName, { take: takeCardName(version, project.generators || []) })
                  : takeCardName(version, project.generators || []),
                badge: version.badge || COMPARE_SLOT_LABELS[index] || String(index + 1),
                track: compareTrackOf(version),
                compareOffset: compareOffsetForVersion(version),
                stemShift: stemShiftForVersion(version),
              }))}
              audioBuffer={audioBuffer}
              audioUrl={audioUrl}
              audioDurationHint={audioDurationHint}
              audioStream={compareStems.audioStream}
              stemGraph={compareStems.stemGraph}
              videoOffset={activeVideoOffset}
              background={background}
              muted={compareMuted}
              volume={compareVolume}
              initialTime={compareProgress.time}
              playOnReady={comparePlaying}
              className="joined-compare-shell"
              onProgress={regenCompare ? regenProgress : (time, duration) => setCompareProgress({ time, duration })}
              onPlayingChange={regenCompare ? ws.setPlaying : setComparePlaying}
            />
          )}

          {!regenCompare && <div className="compare-transport">
            <button className="transport-btn" onClick={handleComparePlay}>
              {comparePlaying ? <><I.pause /> {t("Pause")}</> : <><I.play /> {t("Play")}</>}
            </button>
            <button className="transport-btn ghost icon-only" onClick={handleCompareRestart} title={t("Restart all charts")} aria-label={t("Restart all charts")}>
              <I.restart aria-hidden="true" />
            </button>
            <span className="transport-time">{fmtTime(compareProgress.time)}</span>
            <div
              className="compare-timeline"
            >
              <DensityStrip
                lanes={compareVersions.map(
                  (version, index) => ({
                    notes: compareTrackOf(version)?.notes || [],
                    solos: compareTrackOf(version)?.solos,
                    offset: compareOffsetForVersion(version),
                    color: COMPARE_LANE_COLORS[index % COMPARE_LANE_COLORS.length],
                  })
                )}
                duration={compareDuration}
              />
              <input
                className="seekbar"
                type="range"
                min={0}
                max={compareDuration || 0}
                step={0.05}
                value={Math.min(compareProgress.time, compareDuration || 0)}
                onChange={(e) => handleCompareSeek(Number(e.target.value))}
              />
            </div>
            <span className="transport-time">{fmtTime(compareDuration)}</span>
            <div className={"volume-control" + (compareMuted || compareVolume <= 0 ? " is-muted" : "")}>
              <button
                className="volume-mute-btn"
                type="button"
                onClick={handleCompareMute}
                title={compareMuted || compareVolume <= 0 ? t("Unmute chart audio") : t("Mute chart audio")}
                aria-label={compareMuted || compareVolume <= 0 ? t("Unmute chart audio") : t("Mute chart audio")}
                aria-pressed={compareMuted || compareVolume <= 0}
              >
                {compareMuted || compareVolume <= 0 ? <I.volumeMute /> : <I.volume />}
              </button>
              <input
                className="volume-slider"
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={compareVolume}
                onChange={handleCompareVolumeChange}
                aria-label={t("Volume")}
              />
            </div>
            <HighwaySettingsMenu activeStem={compareStems.stemGraph?.ids?.[0]} />
            <button
              className="transport-btn ghost icon-only"
              onClick={handleCompareFullscreen}
              title={compareFullscreen ? t("Exit full screen") : t("Full screen")}
              aria-label={compareFullscreen ? t("Exit full screen") : t("Full screen")}
            >
              {compareFullscreen ? <I.fullscreenExit aria-hidden="true" /> : <I.fullscreen aria-hidden="true" />}
            </button>
        </div>}
        </div>
      )}
      {rbPacks && (
        <RbPackSheet
          packs={rbPacks}
          singleSelect
          onClose={() => setRbPacks(null)}
          onImport={(sources) => {
            setRbPacks(null);
            const source = sources[0];
            if (source) void openSongFolders([{ name: source.title || "", rbSource: source }]);
          }}
        />
      )}
    </section>
  );
}

function EditStageActions({ editor }) {
  const saveLabel = editor.dirty ? t("Saving…") : editor.savedAt ? t("Saved") : "";
  if (!saveLabel) return null;
  return <span className={"stage-edit-meta" + (editor.dirty ? " busy" : "")}>{saveLabel}</span>;
}
