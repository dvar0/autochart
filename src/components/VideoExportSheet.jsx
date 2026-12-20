import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { I } from "../icons.jsx";
import { t, useLanguage } from "../i18n/index.js";
import { DIFF } from "../data/difficultyMetadata.js";
import { PART_BY_ID } from "../data/modelFamilies.js";
import { PartIcon } from "../pages/generate/parts.jsx";
import EditOverview from "../pages/generate/edit/EditOverview.jsx";
import { HelpButton } from "../pages/generate/edit/editFrame.jsx";
import { formatSize } from "../data/generationCatalog.js";
import useCoverArt from "../hooks/useCoverArt.js";
import { coverArtSeed } from "../lib/coverArt/render.js";
import { resolveVideoBackground } from "../services/videoPreview.js";
import { hasNativeVideoExport, chooseVideoSavePath, showVideoInFolder } from "../services/videoExport.js";
import { routeFolderAccessError } from "../services/folderAccessHelp.js";
import { VideoCompositor } from "../video/compositor.js";
import { serializeScene } from "../video/serialization.js";
import {
  VIDEO_DIFFICULTIES,
  buildBarTimes,
  buildBeatTimes,
  buildVideoSongParts,
  defaultVideoPartChoices,
  loadVideoSheetSettings,
  primaryChartOffset,
  saveVideoSheetSettings,
} from "../video/videoParts.js";
import { planReadoutLabel, qualityPlan, maxSizeText } from "../video/budget.js";
import { probeVideoEncoderSupport } from "../video/encoder.js";
import {
  chooseTimeTicks,
  computeWaveformPeaks,
  defaultExportFileName,
  formatClipLength,
  formatPreciseTime,
  formatTickLabel,
  parseTimeInput,
  snapToNearest,
} from "../video/timeline.js";
import {
  createPlaybackContext,
  decodeProjectAudio,
  fetchAssetBytes,
  fetchImageBytes,
} from "../video/audioExport.js";
import { loadMainThreadFonts, loadVideoFontBuffers } from "../video/fontBuffers.js";
import { runExportAttempt } from "../video/exportClient.js";
import { runWithBudgetRedo } from "../video/exportRedo.js";

const PREVIEW_WIDTH = 1152;
const PREVIEW_HEIGHT = 648;
const COLUMN_LETTERS = { easy: "E", medium: "M", hard: "H", expert: "X" };
const TYPING_INPUTS = /^(?:INPUT|TEXTAREA|SELECT)$/;

function clamp(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

function mapSectionsFor(parts, duration, chartOffset, leadIn) {
  const raw = (parts?.songSections?.list || [])
    .map((section) => ({
      name: String(section.name || "").trim(),
      // Section times are source-audio times; chart time is source - offset + leadIn.
      time: Math.max(0, Math.min(duration, Number(section.timeSec) - chartOffset + leadIn)),
    }))
    .filter((section) => section.name && Number.isFinite(section.time))
    .sort((a, b) => a.time - b.time);
  if (!raw.length) {
    return [{ id: "all", name: t("Whole song"), startTick: 0, endTick: duration }];
  }
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const start = i === 0 ? 0 : raw[i].time;
    const end = i + 1 < raw.length ? raw[i + 1].time : duration;
    if (end - start < 0.02) continue;
    out.push({ id: `section_${i}`, name: raw[i].name, startTick: start, endTick: end });
  }
  return out.length ? out : [{ id: "all", name: t("Whole song"), startTick: 0, endTick: duration }];
}

export default function VideoExportSheet({ project, parts, onClose }) {
  const language = useLanguage();
  const songId = project.songId || "";
  const rawTitle = String(project.details?.title || "").trim();
  const rawArtist = String(project.details?.artist || "").trim();
  // Names saved as "Artist // Title" split into the credit's title and
  // artist; the project's own artist field wins when it has one.
  const titleParts = rawTitle.split("//").map((part) => part.trim()).filter(Boolean);
  const title = titleParts.length > 1 ? titleParts[titleParts.length - 1] : rawTitle;
  const artist = rawArtist || (titleParts.length > 1 ? titleParts[0] : "");
  const headerSong = rawTitle || [artist, title].filter(Boolean).join(" // ");
  const hasBackgroundVideo = project.background?.type === "video";
  const finalTimingIssue = project.finalTimingIssue || "";

  const songParts = buildVideoSongParts(project, parts);
  const partsSignature = songParts
    .map((part) => `${part.id}:${VIDEO_DIFFICULTIES.filter((d) => part.tracks[d]).join(",")}`)
    .join("|");
  const chartOffset = primaryChartOffset(songParts);

  const stored = useMemo(() => loadVideoSheetSettings(songId) || {}, [songId]);

  const artSeed = !project.albumUrl && (title || artist) ? coverArtSeed(title, artist) : null;
  const generatedCover = useCoverArt(project.albumUrl ? null : artSeed);
  const coverUrl = project.albumUrl || generatedCover?.url || null;

  const [selections, setSelections] = useState(() => {
    const defaults = defaultVideoPartChoices(songParts);
    const out = {};
    for (const part of songParts) {
      const saved = stored.parts?.[part.id];
      out[part.id] = {
        show: typeof saved?.show === "boolean" ? saved.show : true,
        difficulty: saved?.difficulty && part.tracks[saved.difficulty]
          ? saved.difficulty
          : defaults[part.id].difficulty,
      };
    }
    return out;
  });
  const [quality, setQuality] = useState(stored.quality || "balanced");
  const [format, setFormat] = useState(stored.format === "h264" ? "h264" : "av1");
  const [backgroundVideoOn, setBackgroundVideoOn] = useState(() => {
    if (!hasBackgroundVideo) return false;
    return typeof stored.backgroundVideo === "boolean" ? stored.backgroundVideo : true;
  });
  const [songInfoOn, setSongInfoOn] = useState(stored.songInfo !== false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [formatHelpOpen, setFormatHelpOpen] = useState(false);
  const [webSupport, setWebSupport] = useState(null);

  const [audioBuffer, setAudioBuffer] = useState(null);
  const [audioError, setAudioError] = useState("");
  const [duration, setDuration] = useState(0);
  const [range, setRange] = useState({ start: 0, end: 0 });
  const [playhead, setPlayhead] = useState(0);
  const [rangeInitialized, setRangeInitialized] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [startDraft, setStartDraft] = useState("");
  const [endDraft, setEndDraft] = useState("");
  const [coverBytes, setCoverBytes] = useState(null);
  const [bgBytes, setBgBytes] = useState(null);
  const [bgUrl, setBgUrl] = useState(null);
  const [exportState, setExportState] = useState({ status: "idle", progress: 0, message: "", result: null });

  const projectRef = useRef(project);
  projectRef.current = project;
  const audioBufferRef = useRef(null);
  audioBufferRef.current = audioBuffer;
  const coverBytesRef = useRef(null);
  coverBytesRef.current = coverBytes;
  const bgBytesRef = useRef(null);
  bgBytesRef.current = bgBytes;
  const rangeRef = useRef(range);
  rangeRef.current = range;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const playheadRef = useRef(0);
  playheadRef.current = playhead;
  const selectionsRef = useRef(selections);
  selectionsRef.current = selections;
  const songInfoRef = useRef({ show: songInfoOn, title, artist });
  songInfoRef.current = { show: songInfoOn, title, artist };
  const leadInRef = useRef(0);
  const chartOffsetRef = useRef(0);
  const lockRef = useRef(false);
  const rangeDragRef = useRef(null);
  const sectionAnchorRef = useRef(null);
  const activeTaskRef = useRef(null);
  const cancelRequestedRef = useRef(false);
  const fontsPromiseRef = useRef(null);
  if (!fontsPromiseRef.current) {
    fontsPromiseRef.current = loadVideoFontBuffers().catch(() => []);
  }
  const bgPromiseRef = useRef(null);
  const waveformRef = useRef(null);

  const previewCanvasRef = useRef(null);
  const compositorRef = useRef(null);
  const previewRef = useRef({ pending: null, busy: false });
  const playbackCtxRef = useRef(null);
  const playbackRef = useRef({ source: null, playing: false, raf: 0, startedAt: 0, baseTime: 0, rangeEnd: 0 });

  const locked = exportState.status === "encoding" || exportState.status === "saving";
  lockRef.current = locked;

  // ---- selected lanes and the timeline's lead-in ----
  const selectedLanes = [];
  for (const part of songParts) {
    const choice = selections[part.id];
    if (!choice?.show) continue;
    const track = part.tracks[choice.difficulty];
    if (!track) continue;
    selectedLanes.push({
      key: `${part.id}:${choice.difficulty}:${part.takeIds?.[choice.difficulty] || ""}`,
      id: part.id,
      kind: part.id === "vocals" ? "vocals" : "highway",
      difficulty: choice.difficulty,
      leadIn: Math.max(0, Number(part.leadIns?.[choice.difficulty]) || 0),
      track,
    });
  }
  const laneKey = selectedLanes.map((lane) => lane.key).join("|");
  const fallbackLeadIn = Math.max(0, ...songParts.flatMap((part) => Object.values(part.leadIns || {}).map((value) => Number(value) || 0)));
  const leadIn = selectedLanes.length
    ? Math.max(...selectedLanes.map((lane) => lane.leadIn || 0))
    : fallbackLeadIn;
  leadInRef.current = leadIn;
  chartOffsetRef.current = chartOffset;
  // Chart time t is source audio time t + chartOffset - leadIn (see
  // clipAudioWindow in timeline.js — the export uses the same mapping).
  const audioShift = chartOffset - leadIn;

  // ---- audio: decode the project's own source audio once ----
  // (The preview plays it, the waveform reads it, and the browser export trims
  // it; the desktop export lets the main process read the project's audio file,
  // so no audio bytes cross IPC.)
  const sourceAudio = project.importedSong
    ? { audioBuffer: project.importedSong.audioBuffer || null, audioUrl: project.importedSong.audioUrl || null }
    : { audioBuffer: project.audioBuffer || null, audioUrl: project.audioUrl || null };
  useEffect(() => {
    let alive = true;
    setAudioError("");
    decodeProjectAudio(sourceAudio)
      .then((buffer) => {
        if (alive) setAudioBuffer(buffer);
      })
      .catch((error) => {
        if (alive) setAudioError(error?.message || t("The song audio couldn't be decoded."));
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.songId, sourceAudio.audioBuffer, sourceAudio.audioUrl, songId]);

  // Song length in chart time: the source audio plus its lead-in, minus the
  // chart offset. Initializes the range once, then clamps it if the timeline
  // changes (a different take's lead-in).
  useEffect(() => {
    if (!audioBuffer) return;
    const songLength = Math.max(0.5, audioBuffer.duration + leadIn - chartOffset);
    setDuration(songLength);
    if (!rangeInitialized) {
      const saved = loadVideoSheetSettings(songId);
      let initial = { start: 0, end: songLength };
      if (saved?.range && Number.isFinite(saved.range.start) && Number.isFinite(saved.range.end)) {
        const start = clamp(saved.range.start, 0, songLength);
        const end = clamp(saved.range.end, 0, songLength);
        if (end - start >= 0.2) initial = { start, end };
      }
      setRange(initial);
      setPlayhead(initial.start);
      playheadRef.current = initial.start;
      setRangeInitialized(true);
    } else {
      setRange((current) => {
        const start = clamp(current.start, 0, songLength);
        const end = clamp(current.end, 0, songLength);
        if (end - start >= 0.1) return (start === current.start && end === current.end) ? current : { start, end };
        return { start: 0, end: songLength };
      });
      setPlayhead((current) => {
        const next = clamp(current, 0, songLength);
        playheadRef.current = next;
        return next;
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioBuffer, leadIn, chartOffset, songId, rangeInitialized]);

  useEffect(() => {
    loadMainThreadFonts().catch(() => {});
    playbackCtxRef.current = createPlaybackContext();
    return () => {
      const ctx = playbackCtxRef.current;
      playbackCtxRef.current = null;
      try {
        ctx?.close?.();
      } catch {
        // already closed
      }
    };
  }, []);

  // Keep selections in step if the final chart's parts/difficulties change.
  useEffect(() => {
    setSelections((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const part of songParts) {
        const current = prev[part.id];
        if (!current) {
          next[part.id] = { show: true, difficulty: defaultVideoPartChoices([part])[part.id].difficulty };
          changed = true;
        } else if (!part.tracks[current.difficulty]) {
          next[part.id] = { ...current, difficulty: defaultVideoPartChoices([part])[part.id].difficulty };
          changed = true;
        }
      }
      for (const id of Object.keys(next)) {
        if (!songParts.some((part) => part.id === id)) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partsSignature]);

  // ---- cover and background video bytes (shared by preview and export) ----
  useEffect(() => {
    let alive = true;
    if (!coverUrl) {
      setCoverBytes(null);
      return () => { alive = false; };
    }
    fetchImageBytes(coverUrl).then((bytes) => {
      if (alive) setCoverBytes(bytes || null);
    });
    return () => { alive = false; };
  }, [coverUrl]);

  useEffect(() => {
    if (!hasBackgroundVideo) {
      setBgUrl(null);
      return undefined;
    }
    let alive = true;
    resolveVideoBackground(projectRef.current.background)
      .then((url) => { if (alive) setBgUrl(url || null); })
      .catch(() => { if (alive) setBgUrl(null); });
    return () => { alive = false; };
  }, [hasBackgroundVideo]);

  useEffect(() => {
    if (!hasBackgroundVideo || !backgroundVideoOn || bgBytesRef.current) return undefined;
    let alive = true;
    const promise = resolveVideoBackground(projectRef.current.background)
      .then((url) => fetchAssetBytes(url))
      .then((bytes) => {
        if (alive && bytes) setBgBytes(bytes);
        return bytes;
      })
      .catch(() => null);
    bgPromiseRef.current = promise;
    return () => { alive = false; };
  }, [hasBackgroundVideo, backgroundVideoOn]);

  // ---- scene pieces ----
  const mapTrack = selectedLanes.find((lane) => lane.kind === "highway")?.track
    || selectedLanes[0]?.track
    || songParts[0]?.tracks[songParts[0].takeIds ? Object.keys(songParts[0].tracks)[0] : ""]
    || null;

  const beats = useMemo(
    () => (duration ? buildBeatTimes(mapTrack, duration) : [0]),
    [mapTrack, duration]
  );

  const mapData = useMemo(() => {
    if (!duration) return null;
    const bars = mapTrack ? buildBarTimes(mapTrack, duration) : [0, duration];
    const notes = [];
    if (mapTrack) {
      if (mapTrack.instrument === "vocals") {
        for (const note of mapTrack.vocals?.lead?.notes || []) {
          notes.push({ tick: note.time, lanes: [0], open: false });
        }
      } else {
        for (const note of mapTrack.notes || []) {
          notes.push({
            tick: note.time,
            lanes: Array.isArray(note.frets) ? note.frets : [],
            open: Boolean(note.open),
          });
        }
      }
    }
    const identity = { tickToSeconds: (value) => value, secondsToTick: (value) => value };
    const doc = { notes, tempoMap: identity, resolution: 192 };
    const sections = mapSectionsFor(parts, duration, chartOffset, leadIn);
    return { doc, bars, sections };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapTrack, duration, chartOffset, leadIn, parts?.songSections, language]);

  const waveform = useMemo(
    () => (audioBuffer
      ? computeWaveformPeaks(audioBuffer, range.start + audioShift, range.end + audioShift, 40)
      : []),
    [audioBuffer, range.start, range.end, audioShift]
  );
  waveformRef.current = waveform;

  const rangeDuration = Math.max(0, range.end - range.start);
  const plan = useMemo(() => qualityPlan(quality, rangeDuration, { format }), [quality, rangeDuration, format]);
  const ticks = useMemo(() => chooseTimeTicks(duration, 8), [duration]);
  const nativeVideoExport = hasNativeVideoExport();

  // The browser version disables (not hides) options its WebCodecs can't do.
  useEffect(() => {
    if (nativeVideoExport) {
      setWebSupport(null);
      return undefined;
    }
    let alive = true;
    const plans = ["discord", "balanced", "high"].map((q) => qualityPlan(q, 175, { format: "av1" }));
    probeVideoEncoderSupport(plans)
      .then((support) => { if (alive) setWebSupport(support); })
      .catch(() => { if (alive) setWebSupport(new Set()); });
    return () => { alive = false; };
  }, [nativeVideoExport]);

  useEffect(() => {
    if (!webSupport || !webSupport.size) return;
    if (webSupport.has(`${quality}:${format}`)) return;
    const sameQuality = format === "av1" ? "h264" : "av1";
    if (webSupport.has(`${quality}:${sameQuality}`)) {
      setFormat(sameQuality);
      return;
    }
    for (const q of ["balanced", "discord", "high"]) {
      for (const f of ["av1", "h264"]) {
        if (webSupport.has(`${q}:${f}`)) {
          if (q !== quality) setQuality(q);
          if (f !== format) setFormat(f);
          return;
        }
      }
    }
  }, [webSupport, quality, format]);

  const formatSupported = (value) => !webSupport || webSupport.has(`${quality}:${value}`);
  const qualitySupported = (value) => !webSupport || webSupport.has(`${value}:${format}`);

  // ---- live preview compositor ----
  const pumpPreview = useCallback(async () => {
    const p = previewRef.current;
    if (p.busy) return;
    p.busy = true;
    try {
      while (p.pending) {
        const next = p.pending;
        p.pending = null;
        const compositor = compositorRef.current;
        if (!compositor) break;
        await compositor.draw(next.time, { reset: next.reset });
      }
    } catch (error) {
      console.warn("[video] preview frame failed:", error);
    } finally {
      p.busy = false;
    }
  }, []);

  const requestPreview = useCallback((time, reset = false) => {
    const p = previewRef.current;
    const nextReset = reset || (p.pending ? p.pending.reset : false);
    p.pending = { time, reset: nextReset };
    void pumpPreview();
  }, [pumpPreview]);

  useEffect(() => {
    if (!audioBuffer || !mapData) return undefined;
    const canvas = previewCanvasRef.current;
    if (!canvas) return undefined;
    let active = true;
    const { show, title: infoTitle, artist: infoArtist } = songInfoRef.current;
    const scene = serializeScene({
      chartOffset,
      videoOffset: leadIn,
      range: rangeRef.current,
      songInfo: { show, title: infoTitle, artist: infoArtist, waveform: waveformRef.current },
      bgVideoOn: hasBackgroundVideo && backgroundVideoOn,
      lanes: selectedLanes.map((lane) => ({ key: lane.key, id: lane.id, kind: lane.kind, track: lane.track })),
    });
    const compositor = new VideoCompositor({
      width: PREVIEW_WIDTH,
      height: PREVIEW_HEIGHT,
      canvas,
      scene,
      assets: {
        cover: coverBytes || null,
        backgroundVideo: hasBackgroundVideo && backgroundVideoOn ? (bgBytes || null) : null,
        backgroundUrl: hasBackgroundVideo && backgroundVideoOn ? bgUrl : null,
      },
    });
    compositorRef.current = compositor;
    compositor.prepare().then(() => {
      if (!active) return;
      requestPreview(playheadRef.current, true);
    }).catch((error) => {
      console.warn("[video] preview setup failed:", error);
    });
    return () => {
      active = false;
      if (compositorRef.current === compositor) compositorRef.current = null;
      compositor.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioBuffer, mapData, laneKey, hasBackgroundVideo, backgroundVideoOn, bgBytes, bgUrl, coverBytes, chartOffset, leadIn, previewCanvasRef, requestPreview]);

  // Overlay-only changes (range, waveform, song info) update the running
  // compositor without rebuilding the part renderers; song info also moves the
  // highways (grow into the freed band when off), which recomposes the lanes.
  useEffect(() => {
    const compositor = compositorRef.current;
    if (!compositor) return;
    compositor.setOverlay({
      range: { start: range.start, end: range.end },
      songInfo: { show: songInfoOn, title, artist, waveform },
    });
    requestPreview(playheadRef.current, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range.start, range.end, songInfoOn, title, artist, waveform]);

  // Draw only when the playhead moves (scrub or playback); paused and idle the
  // preview does no work at all.
  useEffect(() => {
    if (audioBuffer) requestPreview(playhead, false);
  }, [playhead, audioBuffer, requestPreview]);

  // ---- playback of the selected range with sound ----
  const stopSource = useCallback(() => {
    const state = playbackRef.current;
    if (state.raf) cancelAnimationFrame(state.raf);
    state.raf = 0;
    const source = state.source;
    state.source = null;
    if (source) {
      try {
        source.onended = null;
        source.stop();
      } catch {
        // already stopped
      }
    }
    state.playing = false;
  }, []);

  const stopPlayback = useCallback((movePlayhead = null) => {
    stopSource();
    setPlaying(false);
    compositorRef.current?.setBackgroundPlaying(false);
    if (movePlayhead != null) {
      playheadRef.current = movePlayhead;
      setPlayhead(movePlayhead);
    }
    requestPreview(playheadRef.current, false);
  }, [stopSource, requestPreview]);

  const startPlayback = useCallback(async () => {
    const buffer = audioBufferRef.current;
    const ctx = playbackCtxRef.current;
    if (!buffer || !ctx) return;
    const r = rangeRef.current;
    let from = playheadRef.current;
    if (from < r.start || from >= r.end - 0.03) from = r.start;
    try {
      await ctx.resume();
    } catch {
      // Autoplay policy may keep it suspended; the clock still runs.
    }
    stopSource();
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    const shift = chartOffsetRef.current - leadInRef.current;
    const when = ctx.currentTime + 0.04;
    // Chart time t is source audio time t + shift. A range that starts before
    // the source (lead-in silence) starts silent and brings the audio in at
    // source time 0.
    const playEnd = Math.min(r.end, Math.max(from, buffer.duration - shift));
    const sourceFrom = from + shift;
    if (sourceFrom >= 0) {
      const offset = Math.min(sourceFrom, Math.max(0, buffer.duration - 0.01));
      const left = Math.min(playEnd - from, Math.max(0, buffer.duration - offset));
      if (left > 0.02) source.start(when, offset, left);
    } else {
      const sourceStartTime = -shift;
      const startAt = Math.max(from, sourceStartTime);
      const left = Math.min(playEnd - startAt, buffer.duration);
      if (left > 0.02) source.start(when + (startAt - from), 0, left);
    }
    const state = playbackRef.current;
    state.source = source;
    state.playing = true;
    state.startedAt = when;
    state.baseTime = from;
    state.rangeEnd = r.end;
    setPlaying(true);
    const compositor = compositorRef.current;
    compositor?.syncBackground(from);
    compositor?.setBackgroundPlaying(true);
    const tick = () => {
      if (!state.playing || playbackRef.current !== state) return;
      const latency = Number(ctx.outputLatency) || Number(ctx.baseLatency) || 0;
      const elapsed = Math.max(0, ctx.currentTime - state.startedAt - latency);
      const time = Math.min(state.rangeEnd, state.baseTime + elapsed);
      playheadRef.current = time;
      setPlayhead(time);
      if (time >= state.rangeEnd - 0.002) {
        stopSource();
        setPlaying(false);
        compositorRef.current?.setBackgroundPlaying(false);
        const startAt = rangeRef.current.start;
        playheadRef.current = startAt;
        setPlayhead(startAt);
        return;
      }
      state.raf = requestAnimationFrame(tick);
    };
    state.raf = requestAnimationFrame(tick);
  }, [stopSource]);

  const togglePlay = useCallback(() => {
    if (playbackRef.current.playing) stopPlayback();
    else void startPlayback();
  }, [startPlayback, stopPlayback]);

  // ---- range and playhead changes ----
  const applyRangeExact = useCallback((next, { keepAnchor = false } = {}) => {
    const songLength = durationRef.current;
    const start = clamp(Math.min(next.start, next.end), 0, songLength);
    let end = clamp(Math.max(next.start, next.end), 0, songLength);
    if (end - start < 0.1) end = Math.min(songLength, start + 0.1);
    if (playbackRef.current.playing) stopPlayback();
    setRange({ start, end });
    setPlayhead((current) => {
      const nextHead = clamp(current, start, end);
      playheadRef.current = nextHead;
      return nextHead;
    });
    if (!keepAnchor) sectionAnchorRef.current = null;
  }, [stopPlayback]);

  const snapRangeChange = useCallback((next, meta = {}) => {
    if (lockRef.current) return;
    if (playbackRef.current.playing) stopPlayback();
    const songLength = durationRef.current;
    let start = clamp(Math.min(next.startTick, next.endTick), 0, songLength);
    let end = clamp(Math.max(next.startTick, next.endTick), 0, songLength);
    const kind = meta.kind || "draw";
    if (!meta.altKey) {
      if (kind === "move") {
        const span = end - start;
        let snappedStart = snapToNearest(beats, start);
        snappedStart = clamp(snappedStart, 0, Math.max(0, songLength - span));
        start = snappedStart;
        end = Math.min(songLength, snappedStart + span);
      } else if (kind === "resize-start") {
        start = snapToNearest(beats, start);
      } else if (kind === "resize-end") {
        end = snapToNearest(beats, end);
      } else {
        start = snapToNearest(beats, start);
        end = snapToNearest(beats, end);
        if (end <= start) end = Math.min(songLength, start + 0.1);
      }
    }
    start = clamp(start, 0, songLength);
    end = clamp(end, 0, songLength);
    if (kind === "resize-start" && start > end - 0.1) start = Math.max(0, end - 0.1);
    if (kind !== "resize-start" && end < start + 0.1) end = Math.min(songLength, start + 0.1);
    sectionAnchorRef.current = null;
    const phase = meta.phase || "move";
    let nextHead = playheadRef.current;
    if (kind === "resize-start") {
      nextHead = start;
    } else if (kind === "resize-end") {
      nextHead = end;
    } else if (kind === "move") {
      let drag = rangeDragRef.current;
      if (!drag || drag.kind !== "move") {
        const previous = rangeRef.current;
        const head = playheadRef.current;
        const inside = head >= previous.start - 1e-4 && head <= previous.end + 1e-4;
        drag = { kind: "move", offset: inside ? head - previous.start : 0 };
        rangeDragRef.current = drag;
      }
      nextHead = clamp(start + drag.offset, start, end);
    } else if (kind === "draw") {
      if (phase === "end") nextHead = start;
      else if (meta.edge === "start") nextHead = start;
      else if (meta.edge === "end") nextHead = end;
      else nextHead = clamp(playheadRef.current, start, end);
    } else {
      nextHead = clamp(playheadRef.current, start, end);
    }
    if (phase === "end") rangeDragRef.current = null;
    rangeRef.current = { start, end };
    setRange({ start, end });
    const head = clamp(nextHead, 0, songLength);
    playheadRef.current = head;
    setPlayhead(head);
  }, [beats, stopPlayback]);

  const pickSection = useCallback((section, event) => {
    if (lockRef.current) return;
    if (playbackRef.current.playing) stopPlayback();
    const anchor = sectionAnchorRef.current;
    if (event?.shiftKey && anchor) {
      const start = Math.min(anchor.startTick, section.startTick);
      const end = Math.max(anchor.endTick, section.endTick);
      applyRangeExact({ start, end }, { keepAnchor: true });
    } else {
      sectionAnchorRef.current = section;
      applyRangeExact({ start: section.startTick, end: section.endTick }, { keepAnchor: true });
    }
  }, [applyRangeExact, stopPlayback]);

  const handleScrub = useCallback((tick) => {
    if (playbackRef.current.playing) stopPlayback();
    const songLength = durationRef.current;
    const next = clamp(tick, 0, songLength);
    playheadRef.current = next;
    setPlayhead(next);
  }, [stopPlayback]);

  useEffect(() => {
    setStartDraft(formatPreciseTime(range.start));
    setEndDraft(formatPreciseTime(range.end));
  }, [range.start, range.end]);

  const commitTimeBox = (which) => {
    if (lockRef.current || !duration) return;
    const raw = which === "start" ? startDraft : endDraft;
    const parsed = parseTimeInput(raw, duration);
    if (parsed == null) {
      setStartDraft(formatPreciseTime(range.start));
      setEndDraft(formatPreciseTime(range.end));
      return;
    }
    const next = { ...range, [which]: parsed };
    if (next.end - next.start < 0.1) {
      setStartDraft(formatPreciseTime(range.start));
      setEndDraft(formatPreciseTime(range.end));
      return;
    }
    applyRangeExact(next);
  };

  const wholeSong = () => {
    if (!duration || lockRef.current) return;
    applyRangeExact({ start: 0, end: duration });
  };

  // ---- key handling: Space plays the range, Esc closes the sheet ----
  useEffect(() => {
    const onKey = (event) => {
      const target = event.target;
      const typing = target instanceof HTMLElement
        && (target.isContentEditable || TYPING_INPUTS.test(target.tagName));
      if (event.key === " " && !typing && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) togglePlay();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (helpOpen) {
          setHelpOpen(false);
          return;
        }
        if (formatHelpOpen) {
          setFormatHelpOpen(false);
          return;
        }
        onClose?.();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [helpOpen, formatHelpOpen, onClose, togglePlay]);

  // ---- settings persistence and cleanup ----
  useEffect(() => {
    if (!songId || !duration) return undefined;
    const payload = {
      quality,
      format,
      backgroundVideo: backgroundVideoOn,
      songInfo: songInfoOn,
      parts: selections,
      range: { start: range.start, end: range.end },
    };
    const timer = setTimeout(() => saveVideoSheetSettings(songId, payload), 250);
    return () => clearTimeout(timer);
  }, [songId, duration, quality, format, backgroundVideoOn, songInfoOn, selections, range]);

  const settingsSnapshotRef = useRef(null);
  settingsSnapshotRef.current = {
    quality,
    format,
    backgroundVideo: backgroundVideoOn,
    songInfo: songInfoOn,
    parts: selections,
    range,
  };

  useEffect(() => () => {
    if (songId && durationRef.current && settingsSnapshotRef.current) {
      saveVideoSheetSettings(songId, settingsSnapshotRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [songId]);

  useEffect(() => () => {
    activeTaskRef.current?.cancel();
    activeTaskRef.current = null;
    stopSource();
  }, [stopSource]);

  // ---- parts grid gestures ----
  const updateSelection = (id, patch) => {
    if (lockRef.current) return;
    setSelections((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  };
  const togglePart = (id) => {
    const current = selections[id];
    if (!current) return;
    updateSelection(id, { show: !current.show });
  };
  const soloPart = (id) => {
    if (lockRef.current) return;
    setSelections((prev) => {
      const next = {};
      for (const part of songParts) {
        const choice = prev[part.id];
        next[part.id] = { ...choice, show: part.id === id };
      }
      return next;
    });
  };
  const pickCell = (id, difficulty) => {
    const part = songParts.find((item) => item.id === id);
    if (!part?.tracks[difficulty]) return;
    const current = selections[id];
    if (current.show && current.difficulty === difficulty) updateSelection(id, { show: false });
    else updateSelection(id, { show: true, difficulty });
  };
  const pickColumn = (difficulty) => {
    if (lockRef.current) return;
    setSelections((prev) => {
      const next = {};
      for (const part of songParts) {
        const choice = prev[part.id];
        next[part.id] = part.tracks[difficulty]
          ? { ...choice, difficulty }
          : { ...choice };
      }
      return next;
    });
  };

  // ---- export ----
  const selectedPartCount = selectedLanes.length;
  let disabledReason = "";
  if (finalTimingIssue) disabledReason = finalTimingIssue;
  else if (audioError) disabledReason = audioError;
  else if (!audioBuffer || !duration) disabledReason = t("Loading song audio…");
  else if (!nativeVideoExport && webSupport && !webSupport.has(`${quality}:${format}`)) disabledReason = t("Video encoding isn't available on this device.");
  else if (!songParts.length) disabledReason = t("Assign at least one difficulty");
  else if (!selectedPartCount) disabledReason = t("Choose at least one part");

  const handleExport = async () => {
    if (disabledReason || lockRef.current || !audioBuffer) return;
    const mode = nativeVideoExport ? "desktop" : "web";
    const exportPlan = qualityPlan(quality, rangeDuration, { format });
    const outputDefaultName = defaultExportFileName({
      artist,
      title,
      start: range.start,
      end: range.end,
      preset: quality,
      format,
    });
    let outputPath = "";
    let outputName = outputDefaultName;
    let fileHandle = null;
    setExportState({ status: mode === "desktop" ? "saving" : "encoding", progress: 0, message: "", result: null });
    try {
      if (mode === "desktop") {
        const chosen = await chooseVideoSavePath(outputDefaultName);
        if (chosen?.canceled || !chosen?.path) {
          setExportState({ status: "idle", progress: 0, message: "", result: null });
          return;
        }
        outputPath = chosen.path;
        outputName = chosen.name || outputPath.split(/[\\/]/).pop() || outputDefaultName;
      } else if (typeof window !== "undefined" && typeof window.showSaveFilePicker === "function") {
        // Where the browser can pick a file, stream the MP4 straight into it
        // instead of holding the whole clip in memory. A cancel here falls
        // back to the normal download.
        try {
          fileHandle = await window.showSaveFilePicker({
            suggestedName: outputDefaultName,
            types: [{ description: t("MP4 video"), accept: { "video/mp4": [".mp4"] } }],
          });
        } catch (error) {
          if (error?.name === "AbortError") {
            setExportState({ status: "idle", progress: 0, message: "", result: null });
            return;
          }
          fileHandle = null;
        }
      }
      if (hasBackgroundVideo && backgroundVideoOn && !bgBytesRef.current && bgPromiseRef.current) {
        await bgPromiseRef.current.catch(() => null);
      }
      const fonts = await fontsPromiseRef.current;
      const lanes = selectedLanes.map((lane) => ({ key: lane.key, id: lane.id, kind: lane.kind, track: lane.track }));
      const scene = serializeScene({
        chartOffset,
        videoOffset: leadIn,
        range: { start: range.start, end: range.end },
        songInfo: { show: songInfoOn, title, artist, waveform: waveformRef.current },
        bgVideoOn: hasBackgroundVideo && backgroundVideoOn,
        lanes,
      });
      const assets = {
        cover: coverBytesRef.current || null,
        backgroundVideo: hasBackgroundVideo && backgroundVideoOn ? (bgBytesRef.current || null) : null,
      };
      cancelRequestedRef.current = false;
      setExportState({ status: "encoding", progress: 0, message: "", result: null });
      const runAttempt = (attemptPlan, { onProgress, maxBytes } = {}) => {
        if (cancelRequestedRef.current) {
          const canceled = new Error("Video export canceled.");
          canceled.code = "canceled";
          return Promise.reject(canceled);
        }
        const task = runExportAttempt({
          mode,
          plan: attemptPlan,
          scene,
          assets,
          fonts,
          decodedAudio: mode === "web" ? audioBuffer : null,
          chartOffset,
          leadIn,
          outputPath: mode === "desktop" ? outputPath : "",
          outputName,
          songId,
          fileHandle: mode === "web" ? fileHandle : null,
          metadata: { title, artist },
          maxBytes: maxBytes ?? exportPlan.maxBytes,
          onProgress,
        });
        activeTaskRef.current = task;
        return task.promise.finally(() => {
          if (activeTaskRef.current === task) activeTaskRef.current = null;
        });
      };
      const { result } = await runWithBudgetRedo({
        runAttempt,
        plan: exportPlan,
        maxBytes: exportPlan.maxBytes,
        onProgress: ({ fraction, reset }) => {
          const next = clamp(fraction || 0, 0, 0.98);
          setExportState((prev) => (
            prev.status === "encoding"
              ? { ...prev, progress: reset ? next : Math.max(prev.progress || 0, next) }
              : prev
          ));
        },
        onAttempt: (attempt) => {
          if (attempt > 0) setExportState({ status: "encoding", progress: 0, message: "", result: null });
        },
      });
      console.info(`[video export] ${format} ${quality} audio: ${result.audioCodec || (mode === "desktop" ? "aac" : "unknown")}`);
      if (mode === "web") {
        if (!result.streamed) {
          const blob = new Blob([result.data], { type: "video/mp4" });
          const url = URL.createObjectURL(blob);
          const link = document.createElement("a");
          link.href = url;
          link.download = outputName;
          document.body.appendChild(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60_000);
        }
        setExportState({
          status: "done",
          progress: 1,
          message: "",
          result: { name: outputName, sizeBytes: result.sizeBytes, path: "", elapsedMs: result.elapsedMs, streamed: Boolean(result.streamed), audioCodec: result.audioCodec || "" },
        });
      } else {
        setExportState({
          status: "done",
          progress: 1,
          message: "",
          result: { name: result.name || outputName, sizeBytes: result.sizeBytes, path: result.path, elapsedMs: result.elapsedMs, audioCodec: result.audioCodec || "aac" },
        });
      }
    } catch (error) {
      if (error?.code === "canceled" || error?.message === "Video export canceled.") {
        setExportState({ status: "idle", progress: 0, message: t("Export canceled."), result: null });
      } else if (error?.code === "videoTooLarge") {
        if (mode === "web" && fileHandle && typeof fileHandle.remove === "function") {
          await fileHandle.remove().catch(() => {});
        }
        const size = maxSizeText(error.maxBytes ?? exportPlan.maxBytes);
        setExportState({
          status: "error",
          progress: 0,
          message: mode === "web"
            ? t("This clip is too long to fit in {size} in the browser. Try a shorter range.", { size })
            : t("This clip is too long to fit in {size}. Try a shorter range.", { size }),
          result: null,
        });
      } else if (error?.code === "insufficientSpace") {
        setExportState({
          status: "error",
          progress: 0,
          message: t("Not enough free disk space to export this video ({needed} MB needed, {free} MB free).", {
            needed: Math.max(1, Math.ceil((Number(error.neededBytes) || 0) / 1_000_000)),
            free: Math.max(0, Math.floor((Number(error.freeBytes) || 0) / 1_000_000)),
          }),
          result: null,
        });
      } else {
        const routed = routeFolderAccessError(error);
        setExportState({ status: "error", progress: 0, message: routed?.message || t("Video export failed."), result: null });
      }
    }
  };

  const cancelExport = () => {
    cancelRequestedRef.current = true;
    activeTaskRef.current?.cancel();
  };

  const isEncoding = exportState.status === "encoding";
  const progressPercent = Math.round(clamp(exportState.progress || 0, 0, 1) * 100);
  const readoutLabel = planReadoutLabel(plan);
  const readoutMax = maxSizeText(plan.maxBytes);
  const rangeIsWhole = duration > 0 && Math.abs(range.start) < 0.05 && Math.abs(range.end - duration) < 0.05;
  const sectionList = mapData?.sections || [];

  return (
    <>
      <div className="video-sheet-scrim" onClick={onClose} aria-hidden="true" />
      <section
        className="video-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="video-sheet-title"
        data-keeps-sheets
      >
        <header className="video-sheet-head">
          <h1 id="video-sheet-title">{t("Export video")}</h1>
          <span className="video-sheet-song">{headerSong}</span>
          <button
            type="button"
            className="ms-close video-sheet-close"
            onClick={onClose}
            aria-label={t("Close")}
            title={t("Close (Esc)")}
          >
            <I.close aria-hidden="true" />
          </button>
        </header>
        <div className="video-sheet-body">
          <div className="video-sheet-main">
            <div className="video-preview-frame">
              <canvas
                ref={previewCanvasRef}
                className="video-preview-canvas"
                width={PREVIEW_WIDTH}
                height={PREVIEW_HEIGHT}
                aria-label={t("Video preview")}
              />
            </div>

            <div className="video-transport">
              <button
                type="button"
                className="video-play-btn"
                onClick={togglePlay}
                disabled={!audioBuffer}
                title={t("Play / pause (Space)")}
              >
                {playing ? <I.pause aria-hidden="true" /> : <I.play aria-hidden="true" />}
                <span>{playing ? t("Pause") : t("Play")}</span>
              </button>
              <div className="video-time-range">
                <input
                  className="video-time-box"
                  type="text"
                  inputMode="decimal"
                  value={startDraft}
                  disabled={locked || !audioBuffer}
                  aria-label={t("Start time")}
                  onChange={(event) => setStartDraft(event.target.value)}
                  onBlur={() => commitTimeBox("start")}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                />
                <span className="video-time-dash" aria-hidden="true">–</span>
                <input
                  className="video-time-box"
                  type="text"
                  inputMode="decimal"
                  value={endDraft}
                  disabled={locked || !audioBuffer}
                  aria-label={t("End time")}
                  onChange={(event) => setEndDraft(event.target.value)}
                  onBlur={() => commitTimeBox("end")}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                />
              </div>
              <span className="video-range-length">{formatClipLength(rangeDuration)}</span>
              <button
                type="button"
                className="video-whole-song"
                onClick={wholeSong}
                disabled={!audioBuffer || locked || rangeIsWhole}
              >
                {t("Whole song")}
              </button>
            </div>

            <div className="video-map-wrap">
              {mapData ? (
                <EditOverview
                  doc={mapData.doc}
                  bars={mapData.bars}
                  sections={sectionList}
                  regions={[]}
                  loops={[]}
                  activeLoop={-1}
                  playheadTick={playhead}
                  endTick={duration}
                  onScrub={handleScrub}
                  onSection={pickSection}
                  variant="range"
                  quietSections
                  range={{ startTick: range.start, endTick: range.end }}
                  onRangeChange={locked ? null : snapRangeChange}
                  timeTicks={ticks}
                  formatTick={formatTickLabel}
                  beatTicks={beats}
                  scrubLabel={t("Playhead")}
                  formatScrubValue={formatPreciseTime}
                />
              ) : (
                <div className="video-map-placeholder" aria-hidden="true" />
              )}
            </div>
          </div>

          <aside className="video-rail">
            <div className="video-rail-block">
              <div className="video-eyebrow">
                <span>{t("Parts")}</span>
                <HelpButton
                  open={helpOpen}
                  onToggle={() => {
                    setHelpOpen((open) => !open);
                    setFormatHelpOpen(false);
                  }}
                  label={t("Part controls")}
                >
                  <div className="edit-menu edit-help video-help">
                    <dl className="insp-keys">
                      <dt>{t("Click a cell")}</dt>
                      <dd>{t("Switch that part to its difficulty.")}</dd>
                      <dt>{t("Click the lit cell")}</dt>
                      <dd>{t("Hide the part.")}</dd>
                      <dt>{t("Click a part name")}</dt>
                      <dd>{t("Show or hide the part.")}</dd>
                      <dt>{t("Double-click a part name")}</dt>
                      <dd>{t("Show only that part.")}</dd>
                      <dt>{t("Click a letter")}</dt>
                      <dd>{t("Put every part on that difficulty.")}</dd>
                    </dl>
                  </div>
                </HelpButton>
              </div>
              <div className="video-parts-grid">
                <span aria-hidden="true" />
                {VIDEO_DIFFICULTIES.map((difficulty) => {
                  const letter = COLUMN_LETTERS[difficulty];
                  return (
                    <button
                      key={difficulty}
                      type="button"
                      className="video-colhead"
                      disabled={locked || !songParts.some((part) => part.tracks[difficulty])}
                      onClick={() => pickColumn(difficulty)}
                      title={t("Use {difficulty} for every part", { difficulty: DIFF[difficulty].name })}
                      aria-label={t("Use {difficulty} for every part", { difficulty: DIFF[difficulty].name })}
                    >
                      {letter}
                    </button>
                  );
                })}
                {songParts.map((part) => {
                  const choice = selections[part.id] || { show: true, difficulty: "expert" };
                  const partName = t(PART_BY_ID[part.id]?.label || part.id);
                  return (
                    <div className="video-part-row" key={part.id} role="presentation">
                      <button
                        type="button"
                        className={"video-part-pill" + (choice.show ? "" : " is-off")}
                        disabled={locked}
                        onClick={() => togglePart(part.id)}
                        onDoubleClick={() => soloPart(part.id)}
                        title={t("Show or hide {part}", { part: partName })}
                      >
                        <PartIcon part={part.id} />
                        <span>{partName}</span>
                      </button>
                      {VIDEO_DIFFICULTIES.map((difficulty) => {
                        const exists = Boolean(part.tracks[difficulty]);
                        const lit = choice.show && choice.difficulty === difficulty;
                        const letter = COLUMN_LETTERS[difficulty];
                        return (
                          <button
                            key={difficulty}
                            type="button"
                            className={`video-cell is-${difficulty}${lit ? " is-on" : ""}${exists ? "" : " is-empty"}`}
                            disabled={!exists || locked}
                            aria-pressed={exists ? lit : undefined}
                            aria-label={t("{part} · {difficulty}", { part: partName, difficulty: DIFF[difficulty].name })}
                            onClick={() => pickCell(part.id, difficulty)}
                          >
                            {letter}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="video-rail-block">
              <div className="video-eyebrow"><span>{t("Show")}</span></div>
              <div className={"video-option" + (hasBackgroundVideo ? "" : " is-off")}>
                <span className="video-option-label">
                  {t("Background video")}
                  {!hasBackgroundVideo && <em>{t("none in this song")}</em>}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={hasBackgroundVideo && backgroundVideoOn}
                  aria-label={t("Background video")}
                  className={"model-switch video-switch" + (hasBackgroundVideo && backgroundVideoOn ? " on" : "")}
                  disabled={!hasBackgroundVideo || locked}
                  onClick={() => setBackgroundVideoOn((on) => !on)}
                >
                  <span className="model-switch-knob" aria-hidden="true" />
                </button>
              </div>
              <div className="video-option">
                <span className="video-option-label">{t("Song info")}</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={songInfoOn}
                  aria-label={t("Song info")}
                  className={"model-switch video-switch" + (songInfoOn ? " on" : "")}
                  disabled={locked}
                  onClick={() => setSongInfoOn((on) => !on)}
                >
                  <span className="model-switch-knob" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="video-rail-block">
              <div className="video-eyebrow"><span>{t("Quality")}</span></div>
              <div className="video-quality-seg" role="radiogroup" aria-label={t("Quality")}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={quality === "discord"}
                  className={quality === "discord" ? "active" : ""}
                  disabled={locked || !qualitySupported("discord")}
                  onClick={() => setQuality("discord")}
                >
                  {t("Discord")}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={quality === "balanced"}
                  className={quality === "balanced" ? "active" : ""}
                  disabled={locked || !qualitySupported("balanced")}
                  onClick={() => setQuality("balanced")}
                >
                  {t("Balanced")}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={quality === "high"}
                  className={quality === "high" ? "active" : ""}
                  disabled={locked || !qualitySupported("high")}
                  onClick={() => setQuality("high")}
                >
                  {t("High quality")}
                </button>
              </div>
              <div className="video-format-row">
                <span className="video-format-label">
                  <span>{t("Format")}</span>
                  <HelpButton
                    open={formatHelpOpen}
                    onToggle={() => {
                      setFormatHelpOpen((open) => !open);
                      setHelpOpen(false);
                    }}
                    label={t("Format")}
                  >
                    <div className="edit-menu edit-help video-help">
                      <p className="video-help-text">
                        {t("AV1 looks better at the same size. If a video won't play or open somewhere, switch to H.264.")}
                      </p>
                    </div>
                  </HelpButton>
                </span>
                <div className="video-quality-seg video-format-seg" role="radiogroup" aria-label={t("Format")}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={format === "av1"}
                    className={format === "av1" ? "active" : ""}
                    disabled={locked || !formatSupported("av1")}
                    onClick={() => setFormat("av1")}
                  >
                    AV1
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={format === "h264"}
                    className={format === "h264" ? "active" : ""}
                    disabled={locked || !formatSupported("h264")}
                    onClick={() => setFormat("h264")}
                  >
                    H.264
                  </button>
                </div>
              </div>
              <div className="video-quality-readout">
                <span>{readoutLabel}</span>
                <span className="video-readout-size">{t("up to {size}", { size: readoutMax })}</span>
              </div>
              <div className={"video-quality-warn" + (plan.soft ? "" : " is-empty")} role={plan.soft ? "status" : undefined}>
                {plan.soft ? t("Long clip: will look soft.") : ""}
              </div>
            </div>

            <div className="video-rail-foot">
              {exportState.status === "done" && exportState.result && (
                <div className="video-export-status is-done" title={exportState.result.path || undefined}>
                  <span className="video-export-status-mark" aria-hidden="true"><I.check /></span>
                  <span className="video-export-status-text">
                    {t("Exported {name} · {size}", {
                      name: exportState.result.name,
                      size: formatSize(exportState.result.sizeBytes),
                    })}
                  </span>
                  {exportState.result.path && (
                    <button
                      type="button"
                      className="video-export-folder"
                      onClick={() => { void showVideoInFolder(exportState.result.path); }}
                    >
                      {t("Show in folder")}
                    </button>
                  )}
                </div>
              )}
              {audioError && exportState.status !== "encoding" && exportState.status !== "error" && (
                <div className="video-export-status is-error" role="alert">{audioError}</div>
              )}
              {exportState.status === "error" && exportState.message && (
                <div className="video-export-status is-error" role="alert">{exportState.message}</div>
              )}
              {exportState.status === "idle" && exportState.message && !audioError && (
                <div className="video-export-status" role="status">{exportState.message}</div>
              )}
              {isEncoding ? (
                <div
                  className="video-export-progress"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progressPercent}
                  aria-label={t("Video export progress")}
                >
                  <span className="video-export-progress-fill" style={{ width: `${progressPercent}%` }} aria-hidden="true" />
                  <span className="video-export-progress-label">{t("Exporting {percent}%", { percent: progressPercent })}</span>
                  <button type="button" className="video-export-cancel" onClick={cancelExport}>
                    {t("Cancel")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="video-export-btn"
                  onClick={() => void handleExport()}
                  disabled={Boolean(disabledReason) || locked}
                  title={disabledReason || t("Export video")}
                >
                  <I.film aria-hidden="true" />
                  <span>{t("Export video")}</span>
                </button>
              )}
            </div>
          </aside>
        </div>
      </section>
    </>
  );
}
