import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { GameEngine, advanceVisualNotes, rearmVisualNotes } from "./GameEngine.js";
import { createHighwayRenderer, replaceHighwayRenderer } from "./createHighwayRenderer.js";
import { SharedGLSurface } from "./sharedGLSurface.js";
import { computeBeatGrid } from "./beatGrid.js";
import { useStageWheelSeek } from "./stageWheel.js";
import { t } from "../i18n/index.js";
import HighwayBackground from "./HighwayBackground.jsx";
import { annotateNotes, markFillNotes, markStarNotes, resolveStarPhrases } from "./noteFlags.js";
import { hasElectronLibrary } from "../services/runtimeBridge.js";
import { stemStyleFor, useStemStyles } from "./stemStyle.js";
import { highwayClassic, highwayKickDip, highwayTilt, useHighwaySettings } from "./HighwaySettingsMenu.jsx";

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
  else markFillNotes(notes, track?.fills || []);
  markStarNotes(notes, starPhrases || []);
  return notes;
}

// A track's phrases in short: a take's star power, solos or fills can change
// while its notes don't (a part's final chart lends it the Expert slot's).
function phrasesKey(list) {
  if (!list?.length) return 0;
  let sum = 0;
  for (const phrase of list) sum += Number(phrase.start ?? phrase.tick) || 0;
  return `${list.length}~${Math.round(sum * 1000)}`;
}

const isVocalChart = (chart) => chart?.track?.instrument === "vocals";

// The wheel only seeks over a compared lane's own surface (the shared WebGL
// slots' divs, the classic canvases and the vocal canvases), never over the
// stage's controls or other overlays.
function isCompareLaneTarget(target, stage) {
  const classes = target?.classList;
  return Boolean(
    stage
      && target
      && stage.contains(target)
      && (classes?.contains("joined-highway-canvas") || classes?.contains("joined-highway-shared-canvas"))
  );
}

// The state the engine's clock and notes come from: the first fret-board
// chart, since vocals have no notes to judge.
function baseState(states) {
  return states.find((state) => !state.vocal) || states[0];
}

function prepareVocalState(chart, canvas, index) {
  const { track } = chart;
  const renderer = createHighwayRenderer(canvas, { kind: "vocals", band: true });
  renderer.setInstrument("vocals");
  renderer.setVocals(track.vocals);
  renderer.setNotes([]);
  renderer.setBeatTimes(track.vocals?.beats?.times || [], track.vocals?.beats?.strengths || null);
  renderer.resize();
  return {
    ...chart,
    index,
    track,
    vocal: true,
    compareOffset: Math.max(0, Number(chart.compareOffset) || 0),
    renderer,
    renderNotes: [],
    noteCursor: 0,
    lastChartTime: null,
  };
}

function prepareRenderState(chart, node, index, surface = null) {
  if (!chart?.track || !node) return null;
  if (isVocalChart(chart)) return prepareVocalState(chart, node, index);
  const inElectron = hasElectronLibrary();
  const options = {
    zMax: highwayTilt(),
    effectProfile: inElectron ? "rich" : "lite",
  };
  const renderer = surface
    ? createHighwayRenderer(null, { ...options, surface, element: node })
    : createHighwayRenderer(node, options);
  renderer.setInstrument(chart.track.instrument === "drums" ? "drums" : "guitar");
  renderer.setKickDip(highwayKickDip());
  const starPhrases = resolveStarPhrases(chart.track.starPower, chart.track.tempoMap);
  const notes = cloneRenderableNotes(chart.track, starPhrases);
  const lastTime = notes.length ? notes[notes.length - 1].endTime : 0;
  const grid = computeBeatGrid(chart.track.tempoMap, chart.track.song?.resolution || 192, lastTime);
  const beatTimes = grid.times;
  renderer.setNotes(notes);
  renderer.setBeatTimes(beatTimes, grid.strengths);
  renderer.setStarPhrases(starPhrases);
  renderer.setSoloPhrases(chart.track.solos || []);
  renderer.setDrumRolls(chart.track.instrument === "drums" ? chart.track.rolls : null);
  renderer.setDrumFills(chart.track.instrument === "drums" ? chart.track.fills : null);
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

// The base highway is rearmed by the engine's seek; the others notice a seek
// here. Going back is measured against the last note already struck, not the
// last frame, so a slow drag back (small steps) still rearms.
function advanceVisualState(state, chartTime) {
  const lastStruck = state.noteCursor > 0 ? state.renderNotes[state.noteCursor - 1]?.time : null;
  const jumped =
    state.lastChartTime == null ||
    (lastStruck != null && lastStruck > chartTime + 0.05) ||
    chartTime > state.lastChartTime + 0.75;
  if (jumped) state.noteCursor = rearmVisualNotes(state.renderNotes, chartTime, state.renderer);
  state.lastChartTime = chartTime;
  state.noteCursor = advanceVisualNotes(state.renderNotes, state.noteCursor, chartTime, state.renderer);
}

function trackSync(track, audioCtx) {
  const latency = (Number(audioCtx?.baseLatency) || 0) + (Number(audioCtx?.outputLatency) || 0);
  return -latency - (Number(track?.song?.offset) || 0);
}


function createJoinedRendererAdapter(getStates, getEngine, getSurface) {
  return {
    setNotes(notes) {
      const base = baseState(getStates());
      if (base) {
        base.renderNotes = notes;
        base.noteCursor = 0;
        base.lastChartTime = null;
        base.renderer.setNotes(notes);
      }
    },
    setBeatTimes(times, strengths = null) {
      const base = baseState(getStates());
      if (base) base.renderer.setBeatTimes(times, strengths);
    },
    setStarPhrases(phrases) {
      const base = baseState(getStates());
      if (base) base.renderer.setStarPhrases(phrases);
    },
    setSoloPhrases(phrases) {
      const base = baseState(getStates());
      if (base) base.renderer.setSoloPhrases(phrases);
    },
    setReduceMotion(on) {
      for (const state of getStates()) state.renderer.setReduceMotion(on);
    },
    clearEffects() {
      for (const state of getStates()) state.renderer.clearEffects();
    },
    flashLane(lane, songTime) {
      const base = baseState(getStates());
      base?.renderer.flashLane?.(lane, songTime);
    },
    resize() {
      getSurface()?.resize();
      for (const state of getStates()) state.renderer.resize();
    },
    draw(baseSongTime = 0) {
      const states = getStates();
      const base = baseState(states);
      if (!base) return;
      const surface = getSurface();
      if (surface) surface.beginFrame();
      const audioCtx = getEngine()?.audioCtx || null;
      const baseSync = trackSync(base.track, audioCtx);
      const globalTime = baseSongTime + (base.compareOffset || 0);
      const audioPosition = globalTime - baseSync;
      for (const state of states) {
        const chartTime = audioPosition + trackSync(state.track, audioCtx) - (state.compareOffset || 0);
        if (state !== base && !state.vocal) advanceVisualState(state, chartTime);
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
    // Streamable URL for the audio (long songs stream instead of being
    // decoded whole); used directly when there is no buffer, and as the
    // fallback if a whole-file decode fails.
    audioUrl = null,
    audioDurationHint = 0,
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
  const sharedCanvasRef = useRef(null);
  const surfaceRef = useRef(null);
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
  const { tilt, kickDip } = useHighwaySettings();
  const look = highwayClassic() ? "classic" : "webgl";
  const [sharedFailed, setSharedFailed] = useState(false);
  const audioBufferRef = useRef(audioBuffer);
  audioBufferRef.current = audioBuffer;
  const audioUrlRef = useRef(audioUrl);
  audioUrlRef.current = audioUrl;
  const audioDurationHintRef = useRef(audioDurationHint);
  audioDurationHintRef.current = audioDurationHint;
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

  const hasAudio = Boolean(audioBuffer || audioUrl);
  const visibleCharts = charts.slice(0, 4).filter((chart) => chart?.track);
  // Vocals are bands across the top; the fret boards keep the chosen layout
  // below them. Each keeps its place in the pick order for its badge.
  const bandSlots = [];
  const highwaySlots = [];
  visibleCharts.forEach((chart, index) => (isVocalChart(chart) ? bandSlots : highwaySlots).push({ chart, index }));
  const useShared = look === "webgl" && !sharedFailed && highwaySlots.length > 0;
  const useSharedRef = useRef(useShared);
  useSharedRef.current = useShared;

  const ensureSurface = useCallback(() => {
    const canvas = sharedCanvasRef.current;
    if (!canvas) return null;
    if (surfaceRef.current && surfaceRef.current.canvas === canvas) return surfaceRef.current;
    if (surfaceRef.current) {
      surfaceRef.current.dispose(true);
      surfaceRef.current = null;
    }
    try {
      const surface = new SharedGLSurface(canvas);
      surface.onRestored = () => {
        if (!engineRef.current?.running) adapterRef.current?.draw(engineRef.current?.chartTime || 0);
      };
      surfaceRef.current = surface;
      return surface;
    } catch (err) {
      console.warn("Shared WebGL highway unavailable, using per-lane canvases:", err);
      setSharedFailed(true);
      return null;
    }
  }, []);
  const chartsKey = useMemo(
    () =>
      visibleCharts
        .map((chart, index) => {
          const track = chart.track;
          return [
            chart.id || index,
            chart.updatedAt || "",
            track?.notes?.length || 0,
            phrasesKey(track?.starPower),
            phrasesKey(track?.solos),
            phrasesKey(track?.fills),
            phrasesKey(track?.rolls),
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
    if (!engine || !engine.hasAudio || engine.running) return;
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
    if (!engine || !engine.hasAudio) return;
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
      if (!engine || !engine.hasAudio) return;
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

    // Raw bytes for a normal (short) song, a streamable URL for a long one.
    const startAudio = audioBufferRef.current;
    const startUrl = !startAudio ? audioUrlRef.current : null;
    if (!startAudio && !startUrl) {
      setError(t("Audio is not loaded for this project."));
      return () => {
        cancelled = true;
      };
    }

    const adapter = createJoinedRendererAdapter(
      () => statesRef.current,
      () => engineRef.current,
      () => surfaceRef.current
    );
    const engine = new GameEngine(adapter);
    adapterRef.current = adapter;
    engineRef.current = engine;
    if (import.meta.env.DEV) window.__highway = { engine, renderer: adapter };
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
        if (startAudio) {
          try {
            await engine.loadAudio(startAudio);
            loadedAudioRef.current = { kind: "buffer", value: startAudio };
            decodedAudioRef.current.set(startAudio, { engine, decoded: engine.buffer });
          } catch (err) {
            // A whole-file decode that failed (e.g. the file is too large to
            // decode at once) streams from the URL instead.
            if (!audioUrlRef.current) throw err;
            await engine.loadAudioUrl(audioUrlRef.current, { durationHint: audioDurationHintRef.current });
            loadedAudioRef.current = { kind: "url", value: audioUrlRef.current };
          }
          if (cancelled) return;
        } else {
          // Streaming: ready as soon as the element's metadata loads.
          await engine.loadAudioUrl(startUrl, { durationHint: audioDurationHintRef.current });
          if (cancelled) return;
          loadedAudioRef.current = { kind: "url", value: startUrl };
        }

        let surface = null;
        if (useSharedRef.current) {
          surface = ensureSurface();
          if (!surface) return;
          surface.resize();
        }
        let states;
        try {
          states = visibleCharts
            .map((chart, index) => prepareRenderState(chart, canvasRefs.current[index], index, isVocalChart(chart) ? null : surface))
            .filter(Boolean);
        } catch (err) {
          if (surface) {
            console.warn("Shared WebGL highway failed, using per-lane canvases:", err);
            surface.dispose(true);
            if (surfaceRef.current === surface) surfaceRef.current = null;
            setSharedFailed(true);
            return;
          }
          throw err;
        }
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
        // A vocals base has no notes for the engine to judge.
        const base = baseState(states);
        const baseTrack = base.vocal ? { ...base.track, notes: [] } : { ...base.track, notes: base.renderNotes };
        engine.setTrack(baseTrack);
        engine.setChartTimeOffset(base.compareOffset || 0);
        engine.seek(Math.max(0, Math.min(Number(initialTimeRef.current) || 0, engine.duration || 0)));
        setReady(true);
        if (playOnReadyRef.current) await playPreview();
      } catch (err) {
        if (!cancelled) setError(err.message || String(err));
      }
    })();

    return () => {
      cancelled = true;
      // Dispose (not just stop): releases the <audio> element and closes the
      // AudioContext, so unmounting or changing chartsKey leaks neither.
      engine.dispose();
      if (motionMq && onMotionPref) motionMq.removeEventListener("change", onMotionPref);
      if (engineRef.current === engine) engineRef.current = null;
      if (adapterRef.current === adapter) adapterRef.current = null;
      for (const state of statesRef.current) state.renderer.dispose?.();
      statesRef.current = [];
    };
  }, [hasAudio, chartsKey, sharedFailed, ensureSurface, playPreview, setPlayingState, stopEngine, syncVideo]);

  useEffect(() => () => {
    surfaceRef.current?.dispose(true);
    surfaceRef.current = null;
  }, []);

  // A stem picked (or put back) swaps the audio in place: same time, still
  // playing if it was. Its timing matches the song's, so nothing moves. A
  // buffer that fails to decode falls back to its streaming URL, if any.
  useEffect(() => {
    const engine = engineRef.current;
    const loaded = loadedAudioRef.current;
    const nextBuffer = audioBuffer || null;
    const nextUrl = nextBuffer ? null : audioUrl || null;
    const changed = nextBuffer
      ? loaded?.kind !== "buffer" || loaded.value !== nextBuffer
      : nextUrl && (loaded?.kind !== "url" || loaded.value !== nextUrl);
    if (!ready || !engine || !changed) return undefined;
    let cancelled = false;
    (async () => {
      try {
        if (nextBuffer) {
          const cached = decodedAudioRef.current.get(nextBuffer);
          let decoded = cached?.engine === engine ? cached.decoded : null;
          if (!decoded) {
            decoded = await engine.decodeAudio(nextBuffer);
            decodedAudioRef.current.set(nextBuffer, { engine, decoded });
          }
          if (cancelled) return;
          engine.swapBuffer(decoded);
          loadedAudioRef.current = { kind: "buffer", value: nextBuffer };
          return;
        }
        await engine.swapStream(nextUrl, { durationHint: audioDurationHintRef.current });
        if (cancelled) return;
        loadedAudioRef.current = { kind: "url", value: nextUrl };
      } catch (err) {
        if (cancelled) return;
        if (nextBuffer && audioUrlRef.current) {
          try {
            await engine.swapStream(audioUrlRef.current, { durationHint: audioDurationHintRef.current });
            if (cancelled) return;
            loadedAudioRef.current = { kind: "url", value: audioUrlRef.current };
            return;
          } catch { /* reported below */ }
        }
        setError(err.message || String(err));
      }
    })();
    return () => { cancelled = true; };
  }, [audioBuffer, audioUrl, ready]);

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

  // A canvas keeps the kind of drawing it started with, so a look change
  // moves each fret-board lane between the shared WebGL surface and its own
  // 2D canvas.
  useEffect(() => {
    if (!ready) {
      if (!useShared && surfaceRef.current) {
        surfaceRef.current.dispose(true);
        surfaceRef.current = null;
      }
      return;
    }
    let surface = null;
    if (useShared) {
      surface = ensureSurface();
      if (!surface) return;
      surface.resize();
    }
    let moved = false;
    const effectProfile = hasElectronLibrary() ? "rich" : "lite";
    try {
      for (const state of statesRef.current) {
        // The vocals stage has one look and keeps its canvas.
        if (state.vocal) continue;
        const node = canvasRefs.current[state.index];
        if (!node) continue;
        if (surface) {
          if (state.renderer._surface === surface && state.renderer._element === node) continue;
          state.renderer = replaceHighwayRenderer(state.renderer, null, { surface, element: node, effectProfile });
          moved = true;
        } else {
          if (state.renderer.canvas === node) continue;
          state.renderer = replaceHighwayRenderer(state.renderer, node, { effectProfile });
          moved = true;
        }
      }
    } catch (err) {
      if (surface) {
        console.warn("Shared WebGL highway failed, using per-lane canvases:", err);
        surface.dispose(true);
        if (surfaceRef.current === surface) surfaceRef.current = null;
        setSharedFailed(true);
        return;
      }
      throw err;
    }
    if (!useShared && surfaceRef.current) {
      surfaceRef.current.dispose(true);
      surfaceRef.current = null;
    }
    if (moved && !engineRef.current?.running) adapterRef.current?.draw(engineRef.current?.chartTime || 0);
  }, [useShared, look, ready, ensureSurface]);
  useEffect(() => {
    for (const state of statesRef.current) if (!state.vocal) state.renderer.setPerspective(tilt);
    if (!engineRef.current?.running) adapterRef.current?.draw(engineRef.current?.chartTime || 0);
  }, [tilt, ready]);
  useEffect(() => {
    for (const state of statesRef.current) if (!state.vocal) state.renderer.setKickDip(kickDip);
    if (!engineRef.current?.running) adapterRef.current?.draw(engineRef.current?.chartTime || 0);
  }, [kickDip, ready]);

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

  // The wheel steps every lane together on the base chart's timeline: up goes
  // ahead, down back, a beat a notch. A touchpad's glide adds up to steps.
  useStageWheelSeek({
    stageRef,
    acceptTarget: isCompareLaneTarget,
    getState: () => {
      const engine = engineRef.current;
      const base = baseState(statesRef.current);
      const tempoMap = base?.track?.tempoMap;
      if (!engine || !tempoMap) return null;
      return {
        tempoMap,
        resolution: base.track.song?.resolution || 192,
        snap: "1/4",
        chartTimeOffset: engine.chartTimeOffset,
        running: engine.running,
        chartTime: () => engine.chartTime,
        duration: () => engine.duration,
      };
    },
    pause: pausePreview,
    seek: seekPreview,
  });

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

  const renderSlot = (chart, index, slotClass, keyedByLook) => (
    <div className={slotClass} key={`${chart.id || index}-${index}`}>
      {keyedByLook && useShared ? (
        <div
          key="shared"
          ref={(node) => {
            canvasRefs.current[index] = node;
          }}
          className="joined-highway-canvas"
        />
      ) : (
        <canvas
          // A fret board's canvas is new when the look changes; the vocals
          // stage draws the same either way.
          key={keyedByLook ? look : "vocals"}
          ref={(node) => {
            canvasRefs.current[index] = node;
          }}
          className="joined-highway-canvas"
        />
      )}
      <div className="joined-highway-label">
        <span className="compare-badge">{chart.badge || index + 1}</span>
        <span className="joined-highway-name" title={chart.name || t("Chart")}>
          {chart.name || t("Chart")}
        </span>
      </div>
    </div>
  );

  return (
    <div className={`preview joined-compare-preview${className ? ` ${className}` : ""}`}>
      <div className="highway-wrap preview-stage joined-compare-stage" ref={stageRef}>
        <HighwayBackground background={background} videoRef={videoRef} onVideoReady={() => syncVideo(engineRef.current?.songTime || 0, Boolean(engineRef.current?.running))} />
        <div
          className={`joined-compare-body${bandSlots.length ? " has-bands" : ""}${bandSlots.length && !highwaySlots.length ? " is-bands-only" : ""}`}
        >
          {bandSlots.length > 0 && (
            // Vocals run across the top: one band over highways takes about a
            // third of the stage, several share about half, and with no
            // highways they stack over the whole stage.
            <div
              className={`joined-vocal-bands${bandSlots.length > 1 ? " is-multi" : ""}`}
              style={{ "--band-count": bandSlots.length }}
            >
              {bandSlots.map(({ chart, index }) => renderSlot(chart, index, "joined-vocal-band", false))}
            </div>
          )}
          {highwaySlots.length > 0 && (
            <div
              className={`joined-highway-grid joined-highway-grid-${highwaySlots.length} is-${layout === "grid" ? "grid" : "side"}`}
              style={{ "--joined-count": highwaySlots.length }}
            >
              {highwaySlots.map(({ chart, index }) => renderSlot(chart, index, "joined-highway-slot", true))}
              {useShared && (
                <canvas
                  ref={sharedCanvasRef}
                  className="joined-highway-shared-canvas"
                />
              )}
            </div>
          )}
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
