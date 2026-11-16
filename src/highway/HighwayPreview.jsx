import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { HighwayRenderer } from "./HighwayRenderer.js";
import { t } from "../i18n/index.js";
import { GameEngine } from "./GameEngine.js";
import {
  activeLyricPhrase,
  annotateNotes,
  resolveLyricPhrases,
  resolveStarPhrases,
  markStarNotes,
} from "./noteFlags.js";
import DensityStrip from "./DensityStrip.jsx";
import HighwayBackground from "./HighwayBackground.jsx";
import { I } from "../icons.jsx";
import { useOwnedFullscreen } from "../hooks/useOwnedFullscreen.js";
import { hasElectronLibrary } from "../services/runtimeBridge.js";
import { stemStyleFor, useStemStyles } from "./stemStyle.js";
import HighwaySettingsMenu, { highwayTilt, useHighwaySettings } from "./HighwaySettingsMenu.jsx";

const HIGHWAY_VOLUME_KEY = "highway.volume";

function loadHighwayVolume() {
  try {
    const raw = localStorage.getItem(HIGHWAY_VOLUME_KEY);
    if (raw === null) return 1;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
  } catch {
    return 1;
  }
}
function computeBeats(tempoMap, resolution, endTime) {
  const beats = [];
  if (!tempoMap || !resolution) return beats;
  for (let tick = 0; ; tick += resolution) {
    const seconds = tempoMap.tickToSeconds(tick);
    if (seconds > endTime + 2) break;
    beats.push(seconds);
    if (beats.length > 200000) break;
  }
  return beats;
}
function fmtTime(seconds) {
  let value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) value = 0;
  const minutes = Math.floor(value / 60);
  const secondsPart = Math.floor(value % 60);
  return `${minutes}:${String(secondsPart).padStart(2, "0")}`;
}
function lyricWordParts(phrase) {
  const words = phrase?.words || [];
  return words.map((word, index) => ({
    key: `${word.tick}-${index}-${word.text}`,
    text: word.text,
    sep: index > 0 && !words[index - 1].text.endsWith("-") ? " " : "",
    active: index === phrase.currentWordIndex,
  }));
}

/** Visual chart highway; intentionally has no playable instrument input. */
function HighwayPreview(
  {
    track,
    audioBuffer,
    // A stem heard live in place of audioBuffer, on its timeline (see
    // GameEngine.setStream); null plays audioBuffer itself.
    audioStream = null,
    background,
    muted = false,
    volume: volumeProp,
    hideTransport = false,
    hideControls = false,
    visualOnly = false,
    className = "",
    initialTime = 0,
    followTime = null,
    smoothFollow = true,
    playOnReady = false,
    showLyrics = true,
    compareOffset = 0,
    videoOffset = 0,
    audioLeadInSeconds = 0,
    onProgress,
    onPlayingChange,
    // A stem drawn under the notes: { graph, offset, style } (stemGraph.js).
    stemGraph = null,
    // Controls that sit on the stage itself (and go full screen with it).
    stageControls = null,
  },
  ref
) {
  const canvasRef = useRef(null);
  const rendererRef = useRef(null);
  const engineRef = useRef(null);
  const videoRef = useRef(null);
  const previewRef = useRef(null);
  const initialTimeRef = useRef(initialTime);
  const playOnReadyRef = useRef(playOnReady);
  const onProgressRef = useRef(onProgress);
  const onPlayingChangeRef = useRef(onPlayingChange);
  const latestTrackRef = useRef(track);
  const audioReadyRef = useRef(false);
  const resolvedCompareOffsetRef = useRef(0);
  const followRafRef = useRef(0);
  const loadedAudioLeadRef = useRef(0);
  const videoOffsetRef = useRef(0);
  // Finished decodes per source buffer, so switching back to audio already
  // heard skips a full decode. Entries belong to the engine that decoded them
  // (the engine is recreated on remount and its AudioContext closed).
  const decodedAudioRef = useRef(new WeakMap());

  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState({ time: 0, duration: 0 });
  const [lyricPhrases, setLyricPhrases] = useState([]);
  const [error, setError] = useState(null);
  const { tilt, lyrics: lyricsEnabled } = useHighwaySettings();
  const [volume, setVolume] = useState(() => volumeProp !== undefined ? volumeProp : loadHighwayVolume());
  const [localMuted, setLocalMuted] = useState(false);
  const [highwayPanel, setHighwayPanel] = useState(false);
  const stemStyles = useStemStyles();
  const stemStyle = stemStyleFor(stemStyles, stemGraph?.ids);
  const lastVolumeRef = useRef(volume > 0 ? volume : 1);
  const resolvedCompareOffset = Number.isFinite(Number(compareOffset)) ? Number(compareOffset) : 0;
  const resolvedVideoOffset = Number.isFinite(Number(videoOffset)) ? Math.max(0, Number(videoOffset)) : 0;
  // Saved timing metadata can change without replacing the playback engine.
  videoOffsetRef.current = resolvedVideoOffset;

  useEffect(() => { initialTimeRef.current = initialTime; }, [initialTime]);
  useEffect(() => { playOnReadyRef.current = playOnReady; }, [playOnReady]);
  useEffect(() => { onProgressRef.current = onProgress; }, [onProgress]);
  useEffect(() => { onPlayingChangeRef.current = onPlayingChange; }, [onPlayingChange]);

  const setPlayingState = useCallback((next) => {
    const active = Boolean(next);
    setPlaying(active);
    onPlayingChangeRef.current?.(active);
  }, []);
  const syncVideo = useCallback((time, shouldPlay) => {
    const video = videoRef.current;
    if (!video) return;
    // The song clock is chart time (the chart's Offset taken off the audio's);
    // the video goes with the audio.
    const audioTime = time + (Number(engineRef.current?.chartOffset) || 0);
    const mediaTime = Math.max(0, audioTime - videoOffsetRef.current);
    // Playing, a little drift is fine and seeking would stutter. Paused, the
    // frame should be the one at the playhead.
    if (Math.abs(video.currentTime - mediaTime) > (shouldPlay ? 0.3 : 0.05)) {
      try { video.currentTime = mediaTime; } catch { /* metadata not ready */ }
    }
    if (shouldPlay && audioTime >= videoOffsetRef.current) video.play().catch(() => {});
    else video.pause();
  }, []);
  const resizePreview = useCallback(() => {
    const renderer = rendererRef.current;
    const engine = engineRef.current;
    if (!renderer) return;
    requestAnimationFrame(() => {
      renderer.resize();
      if (!engine?.running) renderer.draw(engine?.chartTime || 0);
    });
  }, []);
  const { fullscreen, toggleFullscreen } = useOwnedFullscreen({ targetRef: previewRef, onResize: resizePreview, label: "highway" });

  useEffect(() => {
    const node = previewRef.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    let rafId = 0;
    const resize = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => { rafId = 0; resizePreview(); });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    window.addEventListener("resize", resize);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer.disconnect();
      window.removeEventListener("resize", resize);
    };
  }, [resizePreview]);

  useEffect(() => {
    if (!canvasRef.current) return undefined;
    const inElectron = hasElectronLibrary();
    const renderer = new HighwayRenderer(canvasRef.current, { zMax: highwayTilt(), effectProfile: inElectron ? "rich" : "lite" });
    const engine = new GameEngine(renderer);
    const motionMq = window.matchMedia("(prefers-reduced-motion: reduce)");
    renderer.setReduceMotion(motionMq.matches);
    const onMotionPref = () => {
      renderer.setReduceMotion(motionMq.matches);
      if (!engine.running) renderer.draw(engine.chartTime || 0);
    };
    motionMq.addEventListener("change", onMotionPref);
    engine.onProgress = (time, duration) => {
      setProgress({ time, duration });
      onProgressRef.current?.(time, duration);
      if (engine.running) syncVideo(time, true);
    };
    engine.onEnded = () => {
      setPlayingState(false);
      syncVideo(engine.songTime, false);
    };
    engine.setVolume(volumeProp !== undefined ? volumeProp : volume);
    engine.setMuted(muted || localMuted);
    engine.setStream(audioStreamRef.current);
    rendererRef.current = renderer;
    engineRef.current = engine;
    if (import.meta.env.DEV) window.__highway = { engine, renderer };
    renderer.draw(0);
    window.addEventListener("resize", resizePreview);
    return () => {
      window.removeEventListener("resize", resizePreview);
      motionMq.removeEventListener("change", onMotionPref);
      engine.dispose();
    };
  }, [resizePreview, setPlayingState, syncVideo]);

  useEffect(() => { engineRef.current?.setMuted(muted || localMuted); }, [localMuted, muted]);
  const audioStreamRef = useRef(audioStream);
  audioStreamRef.current = audioStream;
  useEffect(() => { engineRef.current?.setStream(audioStream); }, [audioStream]);
  useEffect(() => {
    if (volumeProp !== undefined) engineRef.current?.setVolume(volumeProp);
    else engineRef.current?.setVolume(volume);
  }, [volume, volumeProp]);
  useEffect(() => {
    resolvedCompareOffsetRef.current = resolvedCompareOffset;
    engineRef.current?.setChartTimeOffset(resolvedCompareOffset);
  }, [resolvedCompareOffset]);

  const applyTrack = useCallback((nextTrack, { preserveTime = false, time = initialTimeRef.current } = {}) => {
    const engine = engineRef.current;
    const renderer = rendererRef.current;
    if (!engine || !renderer || !nextTrack) return;
    const phrases = resolveStarPhrases(nextTrack.starPower, nextTrack.tempoMap);
    setLyricPhrases(resolveLyricPhrases(nextTrack.events, nextTrack.tempoMap));
    // Drums draw four pads and a kick bar; HOPOs and taps are guitar's.
    const drums = nextTrack.instrument === "drums";
    renderer.setInstrument(drums ? "drums" : "guitar");
    if (!drums) annotateNotes(nextTrack.notes, nextTrack.song.resolution);
    markStarNotes(nextTrack.notes, phrases);
    const wasRunning = engine.running;
    const previousTime = preserveTime ? engine.songTime || engine.pausedSongTime || 0 : 0;
    engine.setTrack(nextTrack);
    engine.setChartTimeOffset(resolvedCompareOffsetRef.current);
    const lastTime = nextTrack.notes.length ? nextTrack.notes[nextTrack.notes.length - 1].endTime : 0;
    renderer.setBeatTimes(computeBeats(nextTrack.tempoMap, nextTrack.song.resolution, lastTime));
    renderer.setStarPhrases(phrases);
    renderer.setSoloPhrases(nextTrack.solos || []);
    renderer.resize();
    const startAt = preserveTime ? Math.max(0, Math.min(previousTime, engine.duration || 0)) : Math.max(0, Math.min(Number(time) || 0, engine.duration || 0));
    if (!preserveTime || startAt !== previousTime) {
      engine.seek(startAt);
      setProgress({ time: startAt, duration: engine.duration });
      onProgressRef.current?.(startAt, engine.duration);
    } else if (!engine.running) renderer.draw(engine.chartTime);
    if (preserveTime && wasRunning && !engine.running) engine.play().then(() => syncVideo(engine.songTime, true)).catch(() => {});
  }, [syncVideo]);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || !audioBuffer) {
      return undefined;
    }
    let cancelled = false;
    if (!audioReadyRef.current) setReady(false);
    setError(null);
    (async () => {
      try {
        // Decode in the background. The current audio keeps playing, and an
        // obsolete decode must never overwrite a newer buffer.
        const cached = decodedAudioRef.current.get(audioBuffer);
        let decoded = cached?.engine === engine ? cached.decoded : null;
        if (!decoded) {
          decoded = await engine.decodeAudio(audioBuffer);
          decodedAudioRef.current.set(audioBuffer, { engine, decoded });
        }
        if (cancelled) return;
        const replacingAudio = audioReadyRef.current;
        // The same take's timeline (a stem picked, or put back): swap it in
        // place, so playback carries on without a gap.
        if (replacingAudio && (Number(audioLeadInSeconds) || 0) === loadedAudioLeadRef.current) {
          engine.swapBuffer(decoded);
          setProgress({ time: engine.songTime, duration: engine.duration });
          return;
        }
        const shouldPlay = replacingAudio ? engine.running : playOnReadyRef.current;
        const time = replacingAudio
          ? engine.songTime - loadedAudioLeadRef.current + (Number(audioLeadInSeconds) || 0)
          : initialTimeRef.current;
        if (engine.running) engine.pause();
        engine.buffer = decoded;
        loadedAudioLeadRef.current = Number(audioLeadInSeconds) || 0;
        audioReadyRef.current = true;
        const nextTrack = latestTrackRef.current;
        if (!nextTrack) return;
        applyTrack(nextTrack, { time });
        setReady(true);
        // Completion during decode stays at EOF; play() would restart it.
        if (shouldPlay && engine.songTime < engine.duration) {
          await engine.play();
          if (cancelled) return;
          setPlayingState(true);
          syncVideo(engine.songTime, true);
        } else setPlayingState(false);
      } catch (err) {
        if (cancelled) return;
        setError(err.message || String(err));
        // A held-back take (see below) still has to show.
        if (latestTrackRef.current) applyTrack(latestTrackRef.current, { preserveTime: true });
      }
    })();
    return () => { cancelled = true; };
  }, [audioBuffer, audioLeadInSeconds, applyTrack, setPlayingState, syncVideo]);

  useEffect(() => {
    latestTrackRef.current = track;
    if (!track) { setLyricPhrases([]); return; }
    if (!engineRef.current || (!audioReadyRef.current && !visualOnly)) return;
    // A take with another lead-in plays against other audio. Drawn against the
    // audio still playing, it would sit off by the lead-in difference until
    // the swap, so the audio effect applies it together with its audio.
    if (audioReadyRef.current && !visualOnly && (Number(audioLeadInSeconds) || 0) !== loadedAudioLeadRef.current) return;
    applyTrack(track, { preserveTime: visualOnly || audioReadyRef.current });
    setReady(true);
  }, [track, applyTrack, visualOnly, audioLeadInSeconds]);

  useEffect(() => {
    if (!visualOnly || followTime == null || !ready) return undefined;
    const engine = engineRef.current;
    if (!engine) return undefined;
    const target = Math.max(0, Number(followTime) || 0);
    const from = Math.max(0, engine.running ? engine.songTime : engine.pausedSongTime || 0);
    const distance = target - from;
    if (followRafRef.current) cancelAnimationFrame(followRafRef.current);
    followRafRef.current = 0;
    if (!smoothFollow || Math.abs(distance) < 0.04) {
      engine.seek(target);
      return undefined;
    }
    const startedAt = performance.now();
    const durationMs = Math.min(1180, Math.max(340, Math.abs(distance) * 155));
    const step = (now) => {
      const amount = Math.min(1, (now - startedAt) / durationMs);
      engine.seek(from + distance * (1 - Math.pow(1 - amount, 3)));
      if (amount < 1) followRafRef.current = requestAnimationFrame(step);
      else followRafRef.current = 0;
    };
    followRafRef.current = requestAnimationFrame(step);
    return () => {
      if (followRafRef.current) cancelAnimationFrame(followRafRef.current);
      followRafRef.current = 0;
    };
  }, [followTime, ready, smoothFollow, visualOnly]);

  const playPreview = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || !ready || engine.running) return;
    await engine.play();
    setPlayingState(true);
    syncVideo(engine.songTime, true);
  }, [ready, setPlayingState, syncVideo]);
  const pausePreview = useCallback(() => {
    const engine = engineRef.current;
    if (!engine || !engine.running) return;
    engine.pause();
    setPlayingState(false);
    videoRef.current?.pause();
  }, [setPlayingState]);
  const restartPreview = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || !ready) return;
    const wasRunning = engine.running;
    engine.stop();
    engine.reset();
    setProgress({ time: 0, duration: engine.duration });
    onProgressRef.current?.(0, engine.duration);
    if (videoRef.current) videoRef.current.currentTime = 0;
    if (wasRunning) {
      await engine.play();
      setPlayingState(true);
      syncVideo(0, true);
    } else setPlayingState(false);
  }, [ready, setPlayingState, syncVideo]);
  const seekPreview = useCallback((value) => {
    const engine = engineRef.current;
    if (!engine || !ready) return;
    engine.seek(value);
    setProgress({ time: value, duration: engine.duration });
    onProgressRef.current?.(value, engine.duration);
    syncVideo(value, engine.running);
  }, [ready, syncVideo]);

  const handleVolumeChange = useCallback((event) => {
    if (volumeProp !== undefined) return;
    const next = Math.max(0, Math.min(1, Number(event.target.value)));
    setVolume(next);
    if (next > 0) { lastVolumeRef.current = next; setLocalMuted(false); }
    try { localStorage.setItem(HIGHWAY_VOLUME_KEY, String(next)); } catch { /* browser storage unavailable */ }
    engineRef.current?.setVolume(next);
  }, [volumeProp]);
  const handleMuteToggle = useCallback(() => {
    if (volumeProp !== undefined) return;
    const nextVolume = localMuted || volume <= 0 ? lastVolumeRef.current || 1 : 0;
    if (volume > 0) lastVolumeRef.current = volume;
    setLocalMuted(nextVolume <= 0);
    setVolume(nextVolume);
    try { localStorage.setItem(HIGHWAY_VOLUME_KEY, String(nextVolume)); } catch { /* browser storage unavailable */ }
    engineRef.current?.setVolume(nextVolume);
  }, [localMuted, volume, volumeProp]);
  // Tilt is shared by every highway on screen (HighwaySettingsMenu).
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    renderer.setPerspective(tilt);
    const engine = engineRef.current;
    if (!engine?.running) renderer.draw(engine?.chartTime || 0);
  }, [tilt]);
  const handleFullscreenToggle = useCallback(() => {
    setHighwayPanel(false);
    toggleFullscreen();
  }, [toggleFullscreen]);

  useImperativeHandle(ref, () => ({
    play: playPreview,
    pause: pausePreview,
    restart: restartPreview,
    seek: seekPreview,
    resize: resizePreview,
    isReady: () => ready,
    isPlaying: () => Boolean(engineRef.current?.running),
    getProgress: () => progress,
    getTime: () => engineRef.current?.chartTime || 0,
  }), [pausePreview, playPreview, progress, ready, restartPreview, seekPreview, resizePreview]);

  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    renderer.setStemGraph(stemGraph?.graph || null, stemGraph?.offset || 0, stemStyle, stemGraph?.wave || null);
    // Paused, the board redraws until the stems' crossfade is done.
    let raf = 0;
    const step = () => {
      const engine = engineRef.current;
      if (engine?.running) return;
      renderer.draw(engine?.chartTime || 0);
      if (renderer.stemFading()) raf = requestAnimationFrame(step);
    };
    step();
    return () => cancelAnimationFrame(raf);
  }, [stemGraph?.graph, stemGraph?.offset, stemGraph?.wave, stemStyle]);

  useEffect(() => { if (background?.type === "video") syncVideo(progress.time, playing); }, [background, playing, progress.time, resolvedVideoOffset, syncVideo]);
  useEffect(() => () => { if (followRafRef.current) cancelAnimationFrame(followRafRef.current); }, []);

  const activeLyric = showLyrics && lyricsEnabled ? activeLyricPhrase(lyricPhrases, progress.time) : null;
  const activeLyricWords = lyricWordParts(activeLyric);
  const mutedState = localMuted || volume <= 0;

  return (
    <div className={"preview" + (fullscreen ? " is-fullscreen" : "") + (className ? ` ${className}` : "")} ref={previewRef}>
      <div className="highway-wrap preview-stage">
        <HighwayBackground background={background} videoRef={videoRef} onVideoReady={() => syncVideo(engineRef.current?.songTime || 0, Boolean(engineRef.current?.running))} />
        <canvas ref={canvasRef} className="highway-canvas" />
        {activeLyric && activeLyricWords.length > 0 && <div className="highway-lyrics" aria-live="polite">{activeLyricWords.map((word) => <span key={word.key} className={word.active ? "highway-lyric-word active" : "highway-lyric-word"}>{word.sep}{word.text}</span>)}</div>}
        {!track && <div className="highway-empty">{t("Import a song to preview the chart.")}</div>}
        {track && !ready && !error && !visualOnly && <div className="highway-empty highway-loading">{t("Loading chart…")}</div>}
        {error && <div className="highway-empty play-error" role="alert">{error}</div>}
        {typeof stageControls === "function" ? stageControls(fullscreen) : stageControls}
      </div>
      {!hideTransport && <div className="transport">
        <button className="transport-btn" onClick={playing ? pausePreview : playPreview} disabled={!ready}>{playing ? <><I.pause aria-hidden="true" /> {t("Pause")}</> : <><I.play aria-hidden="true" /> {t("Play")}</>}</button>
        <button className="transport-btn ghost icon-only" onClick={restartPreview} disabled={!ready} title={t("Restart from the beginning")} aria-label={t("Restart from the beginning")}><I.restart aria-hidden="true" /></button>
        <span className="transport-time">{fmtTime(progress.time)}</span>
        <div className="timeline"><DensityStrip lanes={track ? [{ notes: track.notes, solos: track.solos }] : []} duration={progress.duration || 0} /><input className="seekbar" type="range" min={0} max={progress.duration || 0} step={0.05} value={Math.min(progress.time, progress.duration || 0)} onChange={(event) => seekPreview(Number(event.target.value))} disabled={!ready} aria-label={t("Preview position")} /></div>
        <span className="transport-time">{fmtTime(progress.duration)}</span>
        {volumeProp === undefined && <div className={"volume-control" + (mutedState ? " is-muted" : "")}><button className="volume-mute-btn" type="button" onClick={handleMuteToggle} title={mutedState ? t("Unmute chart audio") : t("Mute chart audio")} aria-label={mutedState ? t("Unmute chart audio") : t("Mute chart audio")} aria-pressed={mutedState}>{mutedState ? <I.volumeMute aria-hidden="true" /> : <I.volume aria-hidden="true" />}</button><input className="volume-slider" type="range" min={0} max={1} step={0.01} value={volume} onChange={handleVolumeChange} aria-label={t("Volume")} /></div>}
        {!hideControls && <HighwaySettingsMenu open={highwayPanel} onOpenChange={setHighwayPanel} activeStem={stemGraph?.ids?.[0]} />}
        <button className="transport-btn ghost icon-only" onClick={handleFullscreenToggle} title={fullscreen ? t("Exit full screen") : t("Full screen")} aria-label={fullscreen ? t("Exit full screen") : t("Full screen")}>{fullscreen ? <I.fullscreenExit aria-hidden="true" /> : <I.fullscreen aria-hidden="true" />}</button>
      </div>}
    </div>
  );
}

export default forwardRef(HighwayPreview);
