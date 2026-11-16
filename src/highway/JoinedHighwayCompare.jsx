import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { GameEngine } from "./GameEngine.js";
import { HighwayRenderer } from "./HighwayRenderer.js";
import { t } from "../i18n/index.js";
import HighwayBackground from "./HighwayBackground.jsx";
import { annotateNotes, markStarNotes, resolveStarPhrases } from "./noteFlags.js";
import { hasElectronLibrary } from "../services/runtimeBridge.js";
import { stemStyleFor, useStemStyles } from "./stemStyle.js";
import { highwayTilt, useHighwaySettings } from "./HighwaySettingsMenu.jsx";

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

function cloneRenderableNotes(track, starPhrases) {
  const notes = (track?.notes || []).map((note, index) => ({
    ...note,
    index,
    frets: Array.isArray(note.frets) ? [...note.frets] : [],
    judged: false,
    result: null,
    ghosted: false,
    sustainDropped: false,
    sustainDropStartedAt: null,
    sustainHoldGraceUntil: 0,
    visualHeld: false,
  }));
  // HOPOs and taps are guitar's; drums keep their notes as charted.
  if (track?.instrument !== "drums") annotateNotes(notes, track?.song?.resolution || 192);
  markStarNotes(notes, starPhrases || []);
  return notes;
}

function prepareRenderState(chart, canvas, index) {
  if (!chart?.track || !canvas) return null;
  const inElectron = hasElectronLibrary();
  const renderer = new HighwayRenderer(canvas, {
    zMax: highwayTilt(),
    effectProfile: inElectron ? "rich" : "lite",
  });
  renderer.setInstrument(chart.track.instrument === "drums" ? "drums" : "guitar");
  const starPhrases = resolveStarPhrases(chart.track.starPower, chart.track.tempoMap);
  const notes = cloneRenderableNotes(chart.track, starPhrases);
  const lastTime = notes.length ? notes[notes.length - 1].endTime : 0;
  const beatTimes = computeBeats(chart.track.tempoMap, chart.track.song?.resolution || 192, lastTime);
  renderer.setNotes(notes);
  renderer.setBeatTimes(beatTimes);
  renderer.setStarPhrases(starPhrases);
  renderer.setSoloPhrases(chart.track.solos || []);
  renderer.resize();
  return {
    ...chart,
    index,
    track: chart.track,
    compareOffset: Math.max(0, Number(chart.compareOffset) || 0),
    renderer,
    renderNotes: notes,
    beatTimes,
    starPhrases,
    noteCursor: 0,
    lastChartTime: null,
  };
}

function resetRenderNotesForTime(state, chartTime) {
  state.renderer.clearEffects();
  let cursor = 0;
  for (let i = 0; i < state.renderNotes.length; i++) {
    const note = state.renderNotes[i];
    note.judged = false;
    note.result = null;
    note.ghosted = false;
    note.sustainDropped = false;
    note.sustainHoldGraceUntil = 0;
    note.visualHeld = false;
    if (note.time < chartTime) {
      note.judged = true;
      note.result = "perfect";
      note.visualHeld = note.sustain > 0 && note.endTime > chartTime;
      cursor = i + 1;
    }
  }
  state.noteCursor = cursor;
  state.lastChartTime = chartTime;
}

function advanceVisualState(state, chartTime) {
  const jumped =
    state.lastChartTime == null ||
    chartTime < state.lastChartTime - 0.2 ||
    chartTime > state.lastChartTime + 0.75;
  if (jumped) resetRenderNotesForTime(state, chartTime);
  state.lastChartTime = chartTime;
  while (state.noteCursor < state.renderNotes.length) {
    const note = state.renderNotes[state.noteCursor];
    if (note.judged) {
      state.noteCursor += 1;
      continue;
    }
    if (note.time > chartTime) break;
    note.judged = true;
    note.result = "perfect";
    note.visualHeld = note.sustain > 0 && note.endTime > chartTime;
    const lanes = note.open ? [0, 1, 2, 3, 4] : note.frets;
    for (const lane of lanes) state.renderer.flashLane(lane, note.time);
    if (note.kick) state.renderer.flashLane("kick", note.time);
    state.noteCursor += 1;
  }
}

function trackSync(track, audioCtx) {
  const latency = (Number(audioCtx?.baseLatency) || 0) + (Number(audioCtx?.outputLatency) || 0);
  return -latency - (Number(track?.song?.offset) || 0);
}


function createJoinedRendererAdapter(getStates, getEngine) {
  return {
    setNotes(notes) {
      const base = getStates()[0];
      if (base) {
        base.renderNotes = notes;
        base.noteCursor = 0;
        base.lastChartTime = null;
        base.renderer.setNotes(notes);
      }
    },
    setBeatTimes(times) {
      const base = getStates()[0];
      if (base) base.renderer.setBeatTimes(times);
    },
    setStarPhrases(phrases) {
      const base = getStates()[0];
      if (base) base.renderer.setStarPhrases(phrases);
    },
    setSoloPhrases(phrases) {
      const base = getStates()[0];
      if (base) base.renderer.setSoloPhrases(phrases);
    },
    setReduceMotion(on) {
      for (const state of getStates()) state.renderer.setReduceMotion(on);
    },
    clearEffects() {
      for (const state of getStates()) state.renderer.clearEffects();
    },
    flashLane(lane, songTime) {
      const base = getStates()[0];
      base?.renderer.flashLane?.(lane, songTime);
    },
    resize() {
      for (const state of getStates()) state.renderer.resize();
    },
    draw(baseSongTime = 0) {
      const states = getStates();
      const base = states[0];
      if (!base) return;
      const audioCtx = getEngine()?.audioCtx || null;
      const baseSync = trackSync(base.track, audioCtx);
      const globalTime = baseSongTime + (base.compareOffset || 0);
      const audioPosition = globalTime - baseSync;
      for (const state of states) {
        const chartTime = audioPosition + trackSync(state.track, audioCtx) - (state.compareOffset || 0);
        if (state !== base) advanceVisualState(state, chartTime);
        state.renderer.draw(chartTime);
      }
    },
  };
}

function JoinedHighwayCompare(
  {
    charts = [],
    // "side": all highways in one row. "grid": two per row, tiled.
    layout = "side",
    audioBuffer,
    audioStream = null,
    background,
    muted = false,
    volume = 1,
    className = "",
    initialTime = 0,
    playOnReady = false,
    videoOffset = 0,
    onProgress,
    onPlayingChange,
    // A stem drawn under every lane's notes ({ graph, ids, offset, wave },
    // as HighwayPreview takes it); each chart's stemShift moves it onto that
    // take's own timing. stageControls: the stems' pill.
    stemGraph = null,
    stageControls = null,
  },
  ref
) {
  const stageRef = useRef(null);
  const canvasRefs = useRef([]);
  const statesRef = useRef([]);
  const engineRef = useRef(null);
  const adapterRef = useRef(null);
  const videoRef = useRef(null);
  const initialTimeRef = useRef(initialTime);
  const playOnReadyRef = useRef(playOnReady);
  const onProgressRef = useRef(onProgress);
  const onPlayingChangeRef = useRef(onPlayingChange);

  const stemStyles = useStemStyles();
  const stemStyle = stemStyleFor(stemStyles, stemGraph?.ids);
  const audioBufferRef = useRef(audioBuffer);
  audioBufferRef.current = audioBuffer;
  const audioStreamRef = useRef(audioStream);
  audioStreamRef.current = audioStream;
  const loadedAudioRef = useRef(null);
  // Decoded audio by its bytes, so going back to a stem heard before is instant.
  const decodedAudioRef = useRef(new WeakMap());
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState({ time: initialTime, duration: 0 });
  const [error, setError] = useState(null);
  const resolvedVideoOffset = Number.isFinite(Number(videoOffset))
    ? Math.max(0, Number(videoOffset))
    : 0;

  const hasAudio = Boolean(audioBuffer);
  const visibleCharts = charts.slice(0, 4).filter((chart) => chart?.track);
  const chartsKey = useMemo(
    () =>
      visibleCharts
        .map((chart, index) => {
          const track = chart.track;
          return [
            chart.id || index,
            chart.updatedAt || "",
            track?.notes?.length || 0,
            track?.starPower?.length || 0,
            track?.song?.offset || 0,
            track?.song?.resolution || 0,
            chart.compareOffset || 0,
          ].join(":");
        })
        .join("|"),
    [visibleCharts]
  );

  useEffect(() => {
    initialTimeRef.current = initialTime;
  }, [initialTime]);

  useEffect(() => {
    playOnReadyRef.current = playOnReady;
  }, [playOnReady]);


  useEffect(() => {
    engineRef.current?.setVolume(volume);
  }, [volume]);

  useEffect(() => {
    engineRef.current?.setMuted(muted);
  }, [muted]);

  useEffect(() => {
    onProgressRef.current = onProgress;
  }, [onProgress]);

  useEffect(() => {
    onPlayingChangeRef.current = onPlayingChange;
  }, [onPlayingChange]);

  const setPlayingState = useCallback((next) => {
    const active = Boolean(next);
    setPlaying(active);
    onPlayingChangeRef.current?.(active);
  }, []);

  const syncVideo = useCallback((time, play) => {
    const video = videoRef.current;
    if (!video) return;
    // The song clock is chart time (the chart's Offset taken off the audio's);
    // the video goes with the audio.
    const audioTime = time + (Number(engineRef.current?.chartOffset) || 0);
    const mediaTime = Math.max(0, audioTime - resolvedVideoOffset);
    // Playing, a little drift is fine and seeking would stutter. Paused, the
    // frame should be the one at the playhead.
    if (Math.abs(video.currentTime - mediaTime) > (play ? 0.3 : 0.05)) {
      try {
        video.currentTime = mediaTime;
      } catch {
        // Metadata may not be ready yet.
      }
    }
    if (play && audioTime >= resolvedVideoOffset) video.play().catch(() => {});
    else video.pause();
  }, [resolvedVideoOffset]);

  const stopEngine = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.stop();
    videoRef.current?.pause();
    setPlayingState(false);
  }, [setPlayingState]);

  const redrawCurrent = useCallback(() => {
    adapterRef.current?.resize();
    if (!engineRef.current?.running) adapterRef.current?.draw(engineRef.current?.chartTime || 0);
  }, []);


  const playPreview = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || !engine.buffer || engine.running) return;
    await engine.play();
    setPlayingState(true);
    syncVideo(engine.songTime, true);
  }, [setPlayingState, syncVideo]);

  const pausePreview = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    if (engine.running) engine.pause();
    setPlayingState(false);
    syncVideo(engine.songTime, false);
  }, [setPlayingState, syncVideo]);

  const restartPreview = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || !engine.buffer) return;
    const wasRunning = engine.running;
    engine.stop();
    engine.reset();
    adapterRef.current?.draw(engine.chartTime || 0);
    syncVideo(0, false);
    if (wasRunning) {
      await engine.play();
      setPlayingState(true);
      syncVideo(0, true);
    } else {
      setPlayingState(false);
    }
  }, [setPlayingState, syncVideo]);

  const seekPreview = useCallback(
    (value) => {
      const engine = engineRef.current;
      if (!engine || !engine.buffer) return;
      engine.seek(value);
      syncVideo(engine.songTime, engine.running);
    },
    [syncVideo]
  );

  useImperativeHandle(
    ref,
    () => ({
      play: playPreview,
      pause: pausePreview,
      restart: restartPreview,
      seek: seekPreview,
      resize: redrawCurrent,
      isReady: () => ready,
      isPlaying: () => Boolean(engineRef.current?.running),
      getProgress: () => progress,
      getTime: () => engineRef.current?.chartTime || 0,
    }),
    [pausePreview, playPreview, progress, ready, redrawCurrent, restartPreview, seekPreview]
  );

  useEffect(() => {
    let cancelled = false;
    let motionMq = null;
    let onMotionPref = null;
    stopEngine();
    setReady(false);
    setError(null);
    statesRef.current = [];

    if (!visibleCharts.length) return () => {
      cancelled = true;
    };

    const startAudio = audioBufferRef.current;
    if (!startAudio) {
      setError(t("Audio is not loaded for this project."));
      return () => {
        cancelled = true;
      };
    }

    const adapter = createJoinedRendererAdapter(
      () => statesRef.current,
      () => engineRef.current
    );
    const engine = new GameEngine(adapter);
    adapterRef.current = adapter;
    engineRef.current = engine;
    engine.setMuted(muted);
    engine.setVolume(volume);
    engine.setStream(audioStreamRef.current);
    engine.onProgress = (time, duration) => {
      const next = { time, duration };
      setProgress(next);
      onProgressRef.current?.(time, duration);
      if (engine.running) syncVideo(time, true);
    };
    engine.onEnded = () => {
      setPlayingState(false);
      syncVideo(engine.songTime, false);
    };

    (async () => {
      try {
        await engine.loadAudio(startAudio);
        if (cancelled) return;
        loadedAudioRef.current = startAudio;
        decodedAudioRef.current.set(startAudio, { engine, decoded: engine.buffer });

        const states = visibleCharts
          .map((chart, index) => prepareRenderState(chart, canvasRefs.current[index], index))
          .filter(Boolean);
        statesRef.current = states;
        if (!states.length) throw new Error(t("No chart lanes are available for joined compare."));

        motionMq = window.matchMedia("(prefers-reduced-motion: reduce)");
        adapter.setReduceMotion(motionMq.matches);
        onMotionPref = () => {
          adapter.setReduceMotion(motionMq.matches);
          if (!engine.running) adapter.draw(engine.chartTime || 0);
        };
        motionMq.addEventListener("change", onMotionPref);

        // The engine hands its notes back to the first lane, so give it the lane's flagged notes
        // (HOPO/tap kind, star marks), not the raw track's.
        const baseTrack = { ...states[0].track, notes: states[0].renderNotes };
        engine.setTrack(baseTrack);
        engine.setChartTimeOffset(states[0].compareOffset || 0);
        engine.seek(Math.max(0, Math.min(Number(initialTimeRef.current) || 0, engine.duration || 0)));
        setReady(true);
        if (playOnReadyRef.current) await playPreview();
      } catch (err) {
        if (!cancelled) setError(err.message || String(err));
      }
    })();

    return () => {
      cancelled = true;
      engine.stop();
      if (motionMq && onMotionPref) motionMq.removeEventListener("change", onMotionPref);
      if (engineRef.current === engine) engineRef.current = null;
      if (adapterRef.current === adapter) adapterRef.current = null;
      statesRef.current = [];
    };
  }, [hasAudio, chartsKey, playPreview, setPlayingState, stopEngine, syncVideo]);

  // A stem picked (or put back) swaps the audio in place: same time, still
  // playing if it was. Its timing matches the song's, so nothing moves.
  useEffect(() => {
    const engine = engineRef.current;
    if (!ready || !engine || !audioBuffer || loadedAudioRef.current === audioBuffer) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const cached = decodedAudioRef.current.get(audioBuffer);
        let decoded = cached?.engine === engine ? cached.decoded : null;
        if (!decoded) {
          decoded = await engine.decodeAudio(audioBuffer);
          decodedAudioRef.current.set(audioBuffer, { engine, decoded });
        }
        if (cancelled) return;
        engine.swapBuffer(decoded);
        loadedAudioRef.current = audioBuffer;
      } catch (err) {
        if (!cancelled) setError(err.message || String(err));
      }
    })();
    return () => { cancelled = true; };
  }, [audioBuffer, ready]);

  useEffect(() => { engineRef.current?.setStream(audioStream); }, [audioStream, ready]);

  useEffect(() => {
    for (const state of statesRef.current) {
      const shift = Number(state.stemShift) || 0;
      const wave = stemGraph?.wave ? { ...stemGraph.wave, offset: stemGraph.wave.offset + shift } : null;
      state.renderer.setStemGraph(stemGraph?.graph || null, (stemGraph?.offset || 0) + shift, stemStyle, wave);
    }
    // Paused, the boards redraw until the stems' crossfade is done.
    let raf = 0;
    const step = () => {
      const engine = engineRef.current;
      if (engine?.running) return;
      adapterRef.current?.draw(engine?.chartTime || 0);
      if (statesRef.current.some((state) => state.renderer.stemFading())) raf = requestAnimationFrame(step);
    };
    step();
    return () => cancelAnimationFrame(raf);
  }, [stemGraph, stemStyle, ready]);

  // Tilt is shared with the single preview's Highway settings.
  const { tilt } = useHighwaySettings();
  useEffect(() => {
    for (const state of statesRef.current) state.renderer.setPerspective(tilt);
    if (!engineRef.current?.running) adapterRef.current?.draw(engineRef.current?.chartTime || 0);
  }, [tilt, ready]);

  useEffect(() => {
    const node = stageRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    let rafId = 0;
    const resize = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        redrawCurrent();
      });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    window.addEventListener("resize", resize);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer.disconnect();
      window.removeEventListener("resize", resize);
    };
  }, [redrawCurrent]);

  // Switching layout keeps the engine and playback; only the canvases change
  // size, which the stage's ResizeObserver doesn't see.
  useEffect(() => {
    const rafId = requestAnimationFrame(redrawCurrent);
    return () => cancelAnimationFrame(rafId);
  }, [layout, redrawCurrent]);

  useEffect(() => {
    const engine = engineRef.current;
    if (background?.type === "video" && engine) syncVideo(engine.songTime, playing);
  }, [background, playing, syncVideo]);

  useEffect(() => stopEngine, [stopEngine]);

  return (
    <div className={`preview joined-compare-preview${className ? ` ${className}` : ""}`}>
      <div className="highway-wrap preview-stage joined-compare-stage" ref={stageRef}>
        <HighwayBackground background={background} videoRef={videoRef} onVideoReady={() => syncVideo(engineRef.current?.songTime || 0, Boolean(engineRef.current?.running))} />
        <div
          className={`joined-highway-grid joined-highway-grid-${visibleCharts.length || 1} is-${layout === "grid" ? "grid" : "side"}`}
          style={{ "--joined-count": visibleCharts.length || 1 }}
        >
          {visibleCharts.map((chart, index) => (
            <div className="joined-highway-slot" key={`${chart.id || index}-${index}`}>
              <canvas
                ref={(node) => {
                  canvasRefs.current[index] = node;
                }}
                className="joined-highway-canvas"
              />
              <div className="joined-highway-label">
                <span className="compare-badge">{chart.badge || index + 1}</span>
                <span className="joined-highway-name" title={chart.name || t("Chart")}>
                  {chart.name || t("Chart")}
                </span>
              </div>
            </div>
          ))}
        </div>
        {!visibleCharts.length && <div className="highway-empty">{t("Choose two chart versions to compare.")}</div>}
        {visibleCharts.length > 0 && !ready && !error && (
          <div className="highway-empty highway-loading">{t("Loading compare…")}</div>
        )}
        {error && <div className="highway-empty play-error">{error}</div>}
        {stageControls}
      </div>
    </div>
  );
}

export default forwardRef(JoinedHighwayCompare);
