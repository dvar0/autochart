import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { createHighwayRenderer, replaceHighwayRenderer } from "./createHighwayRenderer.js";
import { computeBeatGrid } from "./beatGrid.js";
import { t } from "../i18n/index.js";
import { GameEngine } from "./GameEngine.js";
import {
  activeLyricPhrase,
  annotateNotes,
  markFillNotes,
  resolveLyricPhrases,
  resolveStarPhrases,
  markStarNotes,
  vocalLyricPhrases,
} from "./noteFlags.js";
import DensityStrip from "./DensityStrip.jsx";
import HighwayBackground from "./HighwayBackground.jsx";
import { I } from "../icons.jsx";
import { useOwnedFullscreen } from "../hooks/useOwnedFullscreen.js";
import { hasElectronLibrary } from "../services/runtimeBridge.js";
import { stemStyleFor, useStemStyles } from "./stemStyle.js";
import HighwaySettingsMenu, { highwayClassic, highwayKickDip, highwayTilt, loadHighwayVolume, saveHighwayVolume, useHighwaySettings } from "./HighwaySettingsMenu.jsx";
import { createPlaySession, DRUM_PULSE_SECONDS } from "../lib/play/session.js";
import { createPlayClock } from "../lib/play/clock.js";
import { createInputHub } from "../lib/play/input/inputHub.js";
import { playBindings } from "./playBindings.js";
import PlayHud from "./PlayHud.jsx";
import PlayControlsSheet from "./PlayControlsSheet.jsx";

// Play mode starts the song this far before the playhead, so the notes have time to arrive.
const PLAY_LEAD_IN_SECONDS = 1.5;
// A run's first note comes at least this long after Play, even if that means silence before the song starts.
const FIRST_NOTE_LEAD_SECONDS = 2.5;

// Chart time of the first note a run still has to judge (notes are time sorted), or null.
function firstPendingTime(notes) {
  for (const note of notes || []) if (note.play?.state === "pending") return note.time;
  return null;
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
    sep: index > 0 && !(words[index - 1].joinNext ?? words[index - 1].text.endsWith("-")) ? " " : "",
    active: index === phrase.currentWordIndex,
  }));
}

/** Visual chart highway. Play mode (the gamepad button on the stage) judges the shown chart against keyboard,
 * controller or MIDI drum input; outside it the highway is only a preview. */
function HighwayPreview(
  {
    track,
    audioBuffer,
    // A streamable URL for the audio (autochart-media:// in Electron, blob: in
    // the browser). Used directly for long songs (which stream instead of
    // being decoded whole) and as the fallback when a whole-file decode fails.
    audioUrl = null,
    audioDurationHint = 0,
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
    // The song's vocals (a vocals track, see buildVocalTrack): their words
    // go over the highway in place of the chart's own lyric events.
    lyricTrack = null,
    compareOffset = 0,
    videoOffset = 0,
    audioLeadInSeconds = 0,
    onProgress,
    onPlayingChange,
    // A stem drawn under the notes: { graph, offset, style } (stemGraph.js).
    stemGraph = null,
    // Controls that sit on the stage itself (and go full screen with it).
    stageControls = null,
    // False while the chart on show can't be played (a chart still being generated).
    canPlay = true,
    // Song seconds per real second: below 1 plays slower, at the same pitch.
    speed = 1,
    // The part to draw before a track arrives (a stage kept ready for a
    // take still being made), so its first take doesn't swap the canvas.
    instrument = "",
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
  const audioUrlRef = useRef(audioUrl);
  audioUrlRef.current = audioUrl;
  const audioDurationHintRef = useRef(audioDurationHint);
  audioDurationHintRef.current = audioDurationHint;
  const resolvedCompareOffsetRef = useRef(0);
  const followRafRef = useRef(0);
  const loadedAudioLeadRef = useRef(0);
  // The audio currently mounted on the engine ({ kind, value, leadIn }), so a
  // re-render that selects the same source skips re-mounting it.
  const loadedAudioRef = useRef(null);
  const videoOffsetRef = useRef(0);
  // Finished decodes per source buffer, so switching back to audio already
  // heard skips a full decode. Entries belong to the engine that decoded them
  // (the engine is recreated on remount and its AudioContext closed).
  const decodedAudioRef = useRef(new WeakMap());

  const [ready, setReady] = useState(false);
  const readyRef = useRef(false);
  readyRef.current = ready;
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState({ time: 0, duration: 0 });
  const [lyricPhrases, setLyricPhrases] = useState([]);
  const [error, setError] = useState(null);
  const { tilt, lyrics: lyricsEnabled, kickDip } = useHighwaySettings();
  // A canvas keeps the kind of drawing it started with, so a look change
  // gets a fresh one (keyed below) and the renderer moves onto it.
  // Vocals get their own stage in place of the fret board.
  const look = (track?.instrument || instrument) === "vocals" ? "vocals" : highwayClassic() ? "classic" : "webgl";
  const lookRef = useRef(look);
  lookRef.current = look;
  const [volume, setVolume] = useState(() => volumeProp !== undefined ? volumeProp : loadHighwayVolume());
  const [localMuted, setLocalMuted] = useState(false);
  const [highwayPanel, setHighwayPanel] = useState(false);
  // Play mode: the session judges `track` (its chartText, part and difficulty) and the hub feeds it input.
  const [playMode, setPlayMode] = useState(false);
  const [playPhase, setPlayPhase] = useState("idle"); // idle | playing | paused | done
  const [playError, setPlayError] = useState(null);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [midiState, setMidiState] = useState(null);
  const playModeRef = useRef(false);
  const sessionRef = useRef(null);
  const sessionKeyRef = useRef(null);
  const sessionOffRef = useRef([]);
  const hubRef = useRef(null);
  const clockRef = useRef(null);
  const hudRef = useRef(null);
  const needsStartRef = useRef(true);
  const startTimeRef = useRef(0);
  const lastUpdateRef = useRef(0);
  const leadInRef = useRef(false);
  const controlsOpenRef = useRef(false);
  const controlsHubRef = useRef(false);
  const rearmTimerRef = useRef(0);
  const armedTimerRef = useRef(0);
  const frameRef = useRef(null);
  const menuRef = useRef(null); // the Start/pause and Restart bindings
  const armedRef = useRef(null); // the strike line before Play
  const finishRunRef = useRef(null);
  controlsOpenRef.current = controlsOpen;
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
    const rate = engineRef.current?.speed || 1;
    if (video.playbackRate !== rate) video.playbackRate = rate;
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
    const renderer = createHighwayRenderer(canvasRef.current, { zMax: highwayTilt(), effectProfile: inElectron ? "rich" : "lite", kind: lookRef.current });
    renderer.setKickDip?.(highwayKickDip());
    const engine = new GameEngine(renderer);
    loadedAudioRef.current = null;
    const motionMq = window.matchMedia("(prefers-reduced-motion: reduce)");
    renderer.setReduceMotion(motionMq.matches);
    const onMotionPref = () => {
      renderer.setReduceMotion(motionMq.matches);
      if (!engine.running) renderer.draw(engine.chartTime || 0);
    };
    motionMq.addEventListener("change", onMotionPref);
    engine.onProgress = (time, duration) => {
      // A play-mode lead-in runs the clock below zero; the timeline just waits at the start.
      const shown = Math.max(0, time);
      setProgress({ time: shown, duration });
      onProgressRef.current?.(shown, duration);
      if (engine.running) syncVideo(time, true);
    };
    engine.onEnded = () => {
      setPlayingState(false);
      syncVideo(engine.songTime, false);
      if (playModeRef.current) finishRunRef.current?.("done");
    };
    engine.setVolume(volumeProp !== undefined ? volumeProp : volume);
    engine.setMuted(muted || localMuted);
    engine.setStream(audioStreamRef.current);
    engine.setSpeed(speedRef.current);
    rendererRef.current = renderer;
    engineRef.current = engine;
    if (import.meta.env.DEV) window.__highway = { engine, renderer };
    renderer.draw(0);
    window.addEventListener("resize", resizePreview);
    return () => {
      window.removeEventListener("resize", resizePreview);
      motionMq.removeEventListener("change", onMotionPref);
      engine.dispose();
      rendererRef.current?.dispose?.();
    };
  }, [resizePreview, setPlayingState, syncVideo]);
  useEffect(() => {
    const old = rendererRef.current;
    const engine = engineRef.current;
    if (!old || !engine || !canvasRef.current || old.canvas === canvasRef.current) return;
    const renderer = replaceHighwayRenderer(old, canvasRef.current, { effectProfile: hasElectronLibrary() ? "rich" : "lite", kind: look });
    engine.renderer = renderer;
    rendererRef.current = renderer;
    if (import.meta.env.DEV) window.__highway = { engine, renderer };
    resizePreview();
    if (!engine.running) renderer.draw(engine.chartTime || 0);
  }, [look, resizePreview]);

  useEffect(() => { engineRef.current?.setMuted(muted || localMuted); }, [localMuted, muted]);
  const audioStreamRef = useRef(audioStream);
  audioStreamRef.current = audioStream;
  useEffect(() => { engineRef.current?.setStream(audioStream); }, [audioStream]);
  const speedRef = useRef(speed);
  speedRef.current = speed;
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.setSpeed(speed);
    syncVideo(engine.songTime, engine.running);
  }, [speed, syncVideo]);
  useEffect(() => {
    if (volumeProp !== undefined) engineRef.current?.setVolume(volumeProp);
    else engineRef.current?.setVolume(volume);
  }, [volume, volumeProp]);
  useEffect(() => {
    resolvedCompareOffsetRef.current = resolvedCompareOffset;
    engineRef.current?.setChartTimeOffset(resolvedCompareOffset);
  }, [resolvedCompareOffset]);

  const disposeSession = useCallback(() => {
    for (const off of sessionOffRef.current) off();
    sessionOffRef.current = [];
    sessionRef.current?.dispose();
    sessionRef.current = null;
    sessionKeyRef.current = null;
  }, []);
  // The judged run of `nextTrack`: made once per chart, part and difficulty, with its events wired to the
  // highway's hit effects.
  const ensureSession = useCallback((nextTrack) => {
    const text = nextTrack?.chartText;
    const part = nextTrack?.part;
    const difficulty = nextTrack?.difficulty;
    if (!text || !part || !difficulty) return null;
    const key = sessionKeyRef.current;
    if (sessionRef.current && key && key.text === text && key.part === part && key.difficulty === difficulty) return sessionRef.current;
    disposeSession();
    let session;
    try {
      session = createPlaySession({ chartText: text, part, difficulty });
    } catch (err) {
      setPlayError(err?.code || "chart-load-failed");
      return null;
    }
    setPlayError(null);
    sessionRef.current = session;
    sessionKeyRef.current = { text, part, difficulty };
    const at = () => engineRef.current?.chartTime || 0;
    sessionOffRef.current = [
      session.on("hit", (ev) => {
        const renderer = rendererRef.current;
        if (!renderer) return;
        const time = at();
        if (session.part === "drums") renderer.flashLane(ev.lane, time, ev.pad ? !!ev.pad.cymbal : undefined);
        else for (const lane of ev.note.open ? [0, 1, 2, 3, 4] : ev.note.frets) renderer.flashLane(lane, time);
      }),
      session.on("overstrum", () => rendererRef.current?.flashOverstrum(at())),
      session.on("overhit", () => rendererRef.current?.flashOverstrum(at())),
      session.on("starPower", (ev) => rendererRef.current?.setPlayStar(ev.active, at())),
      // A missed note: the strike line flashes red, as for a wrong strum, and the readout's ring shakes.
      session.on("miss", () => { rendererRef.current?.flashOverstrum(at()); hudRef.current?.missed(); }),
      session.on("comboReset", () => hudRef.current?.broke()),
      session.on("finished", () => finishRunRef.current?.("done")),
    ];
    return session;
  }, [disposeSession]);
  // A fresh, paused session at the playhead: notes before it are skipped, so only what is ahead is drawn.
  const rearmSession = useCallback(() => {
    const session = sessionRef.current;
    const engine = engineRef.current;
    if (!session || !engine || engine.running) return;
    session.start(Math.max(0, engine.chartTime));
    session.pause();
    needsStartRef.current = true;
    hudRef.current?.reset();
    hudRef.current?.update(session.stats);
    rendererRef.current?.setPlayStar(false, engine.chartTime);
    if (!engine.running) rendererRef.current?.draw(engine.chartTime);
  }, []);

  const applyTrack = useCallback((trackIn, { preserveTime = false, time = initialTimeRef.current } = {}) => {
    const engine = engineRef.current;
    const renderer = rendererRef.current;
    if (!engine || !renderer || !trackIn) return;
    // In play mode the highway shows the notes the session judges (HOPOs, taps and 2x kicks as the game sees
    // them), not the app's own parse of the chart.
    const session = playModeRef.current ? ensureSession(trackIn) : null;
    const nextTrack = session ? { ...trackIn, notes: session.notes, playNotes: true } : trackIn;
    if (session) renderer.setPlayMode(true, session.heldLanes);
    else if (renderer.playMode) renderer.setPlayMode(false);
    // Vocals draw their own lyrics and have no frets to strike.
    const vocals = nextTrack.instrument === "vocals";
    const phrases = vocals ? [] : resolveStarPhrases(nextTrack.starPower, nextTrack.tempoMap);
    setLyricPhrases(vocals ? [] : resolveLyricPhrases(nextTrack.events, nextTrack.tempoMap));
    // Drums draw four pads and a kick bar; HOPOs and taps are guitar's.
    const drums = nextTrack.instrument === "drums";
    renderer.setInstrument(drums ? "drums" : vocals ? "vocals" : "guitar");
    renderer.setVocals?.(vocals ? nextTrack.vocals : null);
    if (!drums && !vocals && !nextTrack.playNotes) annotateNotes(nextTrack.notes, nextTrack.song.resolution);
    if (!vocals && !nextTrack.playNotes) markStarNotes(nextTrack.notes, phrases);
    if (drums) markFillNotes(nextTrack.notes, nextTrack.fills || []);
    const wasRunning = engine.running;
    const previousTime = preserveTime ? engine.songTime || engine.pausedSongTime || 0 : 0;
    engine.setTrack(vocals ? { ...nextTrack, notes: [] } : nextTrack);
    engine.setChartTimeOffset(resolvedCompareOffsetRef.current);
    const lastTime = nextTrack.notes.length ? nextTrack.notes[nextTrack.notes.length - 1].endTime : 0;
    const grid = computeBeatGrid(nextTrack.tempoMap, nextTrack.song.resolution, lastTime);
    renderer.setBeatTimes(grid.times, grid.strengths);
    renderer.setStarPhrases(phrases);
    renderer.setSoloPhrases(nextTrack.solos || []);
    renderer.setDrumRolls(drums ? nextTrack.rolls : null);
    renderer.setDrumFills(drums ? nextTrack.fills : null);
    renderer.resize();
    const startAt = preserveTime ? Math.max(0, Math.min(previousTime, engine.duration || 0)) : Math.max(0, Math.min(Number(time) || 0, engine.duration || 0));
    if (!preserveTime || startAt !== previousTime) engine.seek(startAt);
    else if (!engine.running) renderer.draw(engine.chartTime);
    // Even without a seek: audio that loaded before the first take (a take
    // still being made) left the timeline without the song's length.
    setProgress({ time: startAt, duration: engine.duration });
    onProgressRef.current?.(startAt, engine.duration);
    if (preserveTime && wasRunning && !engine.running) engine.play().then(() => syncVideo(engine.songTime, true)).catch(() => {});
    if (session) rearmSession();
  }, [syncVideo, ensureSession, rearmSession]);

  useEffect(() => {
    const engine = engineRef.current;
    // The audio comes either as raw bytes (decoded whole, the normal path for
    // short songs) or as a streamable URL (long songs stream; ready as soon as
    // the element's metadata loads, without decoding the whole file).
    const source = audioBuffer
      ? { kind: "buffer", value: audioBuffer }
      : audioUrl
        ? { kind: "url", value: audioUrl }
        : null;
    if (!engine || !source) {
      return undefined;
    }
    // The same audio (and lead-in) is already mounted on the engine — e.g. the
    // URL refreshed while the buffer is unchanged: nothing to re-mount.
    const alreadyLoaded = loadedAudioRef.current;
    if (alreadyLoaded
      && alreadyLoaded.kind === source.kind
      && alreadyLoaded.value === source.value
      && alreadyLoaded.leadIn === (Number(audioLeadInSeconds) || 0)) {
      return undefined;
    }
    let cancelled = false;
    // Re-mounting: the record is stale until the new audio actually lands.
    loadedAudioRef.current = null;
    if (!audioReadyRef.current) setReady(false);
    setError(null);
    (async () => {
      // Mount the new audio on the engine: decoded buffer, or a streaming
      // element fed by the URL (loaded exactly once, where it's applied).
      const mount = async () => {
        if (source.kind === "buffer") {
          // Decode in the background (deduplicating in-flight decodes so a
          // re-render during a long audio decode never starts a second copy).
          const cached = decodedAudioRef.current.get(source.value);
          let decodePromise = cached?.engine === engine ? cached.promise : null;
          if (!decodePromise) {
            const started = engine.decodeAudio(source.value).catch((err) => {
              if (decodedAudioRef.current.get(source.value)?.promise === started) {
                decodedAudioRef.current.delete(source.value);
              }
              throw err;
            });
            decodedAudioRef.current.set(source.value, { engine, promise: started });
            decodePromise = started;
          }
          return { kind: "buffer", decoded: await decodePromise };
        }
        return { kind: "url", value: source.value };
      };
      try {
        const replacingAudio = audioReadyRef.current
          && (Number(audioLeadInSeconds) || 0) === loadedAudioLeadRef.current;
        const shouldPlay = replacingAudio ? engine.running : playOnReadyRef.current;
        const time = replacingAudio
          ? engine.songTime - loadedAudioLeadRef.current + (Number(audioLeadInSeconds) || 0)
          : initialTimeRef.current;
        const loaded = await mount();
        if (cancelled) return;
        const leadIn = Number(audioLeadInSeconds) || 0;
        // The same take's timeline (a stem picked, or put back): swap it in
        // place, so playback carries on without a gap.
        if (replacingAudio) {
          if (loaded.kind === "buffer") engine.swapBuffer(loaded.decoded);
          else {
            await engine.swapStream(source.value, { durationHint: audioDurationHintRef.current });
            if (cancelled) return;
          }
          loadedAudioRef.current = { kind: source.kind, value: source.value, leadIn };
          if (!readyRef.current && latestTrackRef.current) {
            applyTrack(latestTrackRef.current, { time: initialTimeRef.current });
            setReady(true);
          } else {
            setProgress({ time: engine.songTime, duration: engine.duration });
          }
          return;
        }
        if (engine.running) engine.pause();
        if (loaded.kind === "buffer") engine.swapBuffer(loaded.decoded);
        else {
          await engine.loadAudioUrl(source.value, { durationHint: audioDurationHintRef.current });
          if (cancelled) return;
        }
        loadedAudioRef.current = { kind: source.kind, value: source.value, leadIn };
        loadedAudioLeadRef.current = leadIn;
        audioReadyRef.current = true;
        const nextTrack = latestTrackRef.current;
        if (!nextTrack) return;
        applyTrack(nextTrack, { time });
        setReady(true);
        // Completion during load stays at EOF; play() would restart it.
        if (shouldPlay && engine.songTime < engine.duration) {
          await engine.play();
          if (cancelled) return;
          setPlayingState(true);
          syncVideo(engine.songTime, true);
        } else setPlayingState(false);
      } catch (err) {
        if (cancelled) return;
        // A whole-file decode that failed (e.g. the file is too large to
        // decode at once) falls back to streaming from the URL.
        if (source.kind === "buffer" && audioUrlRef.current) {
          try {
            if (engine.running) engine.pause();
            await engine.loadAudioUrl(audioUrlRef.current, { durationHint: audioDurationHintRef.current });
            if (cancelled) return;
            const leadIn = Number(audioLeadInSeconds) || 0;
            loadedAudioRef.current = { kind: "url", value: audioUrlRef.current, leadIn };
            loadedAudioLeadRef.current = leadIn;
            audioReadyRef.current = true;
            if (latestTrackRef.current) applyTrack(latestTrackRef.current, { time: initialTimeRef.current });
            setReady(true);
            if (playOnReadyRef.current && engine.songTime < engine.duration) {
              await engine.play();
              if (cancelled) return;
              setPlayingState(true);
              syncVideo(engine.songTime, true);
            } else setPlayingState(false);
            return;
          } catch (streamErr) {
            if (cancelled) return;
            setError(streamErr.message || String(streamErr));
            if (latestTrackRef.current) applyTrack(latestTrackRef.current, { preserveTime: true });
            return;
          }
        }
        setError(err.message || String(err));
        // A held-back take (see below) still has to show.
        if (latestTrackRef.current) applyTrack(latestTrackRef.current, { preserveTime: true });
      }
    })();
    return () => { cancelled = true; };
  }, [audioBuffer, audioUrl, audioLeadInSeconds, applyTrack, setPlayingState, syncVideo]);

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

  // Play mode: the run ended (every note judged, or the song). The HUD turns into the result.
  const finishRun = useCallback((phase) => {
    if (hubRef.current) hubRef.current.capture = false;
    needsStartRef.current = true;
    setPlayPhase(phase);
    const session = sessionRef.current;
    if (session) hudRef.current?.update(session.stats);
    // The last note is judged: stop the song under the result, so Play starts a fresh run.
    const engine = engineRef.current;
    if (phase === "done" && engine?.running) {
      engine.pause();
      setPlayingState(false);
      videoRef.current?.pause();
    }
  }, [setPlayingState]);
  finishRunRef.current = finishRun;
  // Play mode: start judging at the playhead, with the song starting a little before it; or carry on after a pause.
  const startRun = useCallback(async (session) => {
    const engine = engineRef.current;
    const hub = hubRef.current;
    const clock = clockRef.current;
    if (!engine || !hub || !clock) return;
    hub.drain();
    if (needsStartRef.current || session.state === "idle") {
      if (engine.pausedSongTime >= engine.duration || session.stats.finished) engine.seek(0);
      const head = Math.max(0, engine.chartTime);
      session.start(head);
      startTimeRef.current = head;
      lastUpdateRef.current = head;
      leadInRef.current = true;
      // Frets already held when Play is pressed light up through the lead-in too.
      for (const action of ["green", "red", "yellow", "blue", "orange"]) if (hub.isDown(action)) session.previewInput(action, 1, head);
      needsStartRef.current = false;
      hudRef.current?.reset();
      hudRef.current?.update(session.stats);
      rendererRef.current?.setPlayStar(false, head);
      // Start a little before the playhead (never before the song), and early enough that the first note
      // scrolls in rather than arriving with the Play press: when the chart starts right away, that means a
      // moment of silence before the song (the clock runs from below zero).
      const lead = Math.min(PLAY_LEAD_IN_SECONDS, Math.max(0, engine.songTime));
      let from = engine.songTime - lead;
      const first = firstPendingTime(session.notes);
      if (first !== null) from = Math.min(from, first + engine.chartTimeOffset - FIRST_NOTE_LEAD_SECONDS);
      if (engine.songTime - from > 0.01) engine.seekLeadIn(Math.max(from, -FIRST_NOTE_LEAD_SECONDS));
    } else {
      session.resume(clock.engineTime(engine.chartTime));
      lastUpdateRef.current = clock.engineTime(engine.chartTime);
      startTimeRef.current = -Infinity;
    }
    await engine.play();
    hub.capture = true;
    setPlayPhase("playing");
    setPlayingState(true);
    syncVideo(engine.songTime, true);
  }, [setPlayingState, syncVideo]);
  const playPreview = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || !ready || engine.running) return;
    // The faint note to add belongs to a paused stage.
    rendererRef.current?.setGhost?.(null);
    if (playModeRef.current) {
      if (sessionRef.current) await startRun(sessionRef.current);
      return;
    }
    await engine.play();
    setPlayingState(true);
    syncVideo(engine.songTime, true);
  }, [ready, setPlayingState, syncVideo, startRun]);
  const pausePreview = useCallback(() => {
    const engine = engineRef.current;
    if (!engine || !engine.running) return;
    engine.pause();
    setPlayingState(false);
    videoRef.current?.pause();
    if (playModeRef.current) {
      const session = sessionRef.current;
      if (session?.state === "playing") session.pause();
      if (hubRef.current) hubRef.current.capture = false;
      setPlayPhase((phase) => (phase === "done" ? phase : "paused"));
      if (session) hudRef.current?.update(session.stats);
    }
  }, [setPlayingState]);
  const restartPreview = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || !ready) return;
    const wasRunning = engine.running;
    if (playModeRef.current) {
      // Back to the top, ready to play again; nothing starts until Play.
      if (hubRef.current) hubRef.current.capture = false;
      engine.stop();
      engine.reset();
      setProgress({ time: 0, duration: engine.duration });
      onProgressRef.current?.(0, engine.duration);
      if (videoRef.current) videoRef.current.currentTime = 0;
      setPlayingState(false);
      setPlayPhase("idle");
      rearmSession();
      return;
    }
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
  }, [ready, setPlayingState, syncVideo, rearmSession]);
  const seekPreview = useCallback((value) => {
    const engine = engineRef.current;
    if (!engine || !ready) return;
    // Play mode: a seek ends the run; the next Play starts judging from the new playhead.
    if (playModeRef.current && engine.running) pausePreview();
    engine.seek(value);
    setProgress({ time: value, duration: engine.duration });
    onProgressRef.current?.(value, engine.duration);
    syncVideo(value, engine.running);
    if (playModeRef.current) {
      needsStartRef.current = true;
      setPlayPhase("idle");
      clearTimeout(rearmTimerRef.current);
      rearmTimerRef.current = setTimeout(rearmSession, 90);
    }
  }, [ready, syncVideo, pausePreview, rearmSession]);

  // The wheel steps the paused stage through the song: up goes ahead, down
  // back, a grid step a notch (the Edit tabs' grid there, a beat elsewhere).
  // A touchpad's glide adds up to steps.
  const stageRef = useRef(null);
  const wheelSnapRef = useRef(null);
  const visualOnlyRef = useRef(visualOnly);
  visualOnlyRef.current = visualOnly;
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;
    let glide = 0;
    const onWheel = (e) => {
      if (e.target !== canvasRef.current || e.ctrlKey || e.metaKey) return;
      const engine = engineRef.current;
      const grid = latestTrackRef.current;
      if (!engine || !grid?.tempoMap || playModeRef.current || visualOnlyRef.current) return;
      e.preventDefault();
      const px = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
      if (!px) return;
      let steps;
      if (Math.abs(px) >= 50) steps = Math.sign(px);
      else {
        glide += px;
        steps = Math.trunc(glide / 40);
        glide -= steps * 40;
      }
      if (!steps) return;
      if (engine.running) pausePreview();
      const resolution = grid.song?.resolution || 192;
      const step = gridTicks(resolution, wheelSnapRef.current || "1/4") || gridTicks(resolution, "1/32");
      const tick = grid.tempoMap.secondsToTick(engine.chartTime);
      const ahead = -steps;
      const target = ahead > 0
        ? (Math.floor(tick / step + 1e-6) + ahead) * step
        : Math.max(0, (Math.ceil(tick / step - 1e-6) + ahead) * step);
      const value = grid.tempoMap.tickToSeconds(target) + engine.chartTimeOffset;
      seekPreview(Math.max(0, Math.min(engine.duration || value, value)));
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [pausePreview, seekPreview]);

  // Every animation frame of a judged run (called by the engine just before it draws): the input that arrived
  // goes into the session, then the session moves to this frame's time.
  frameRef.current = () => {
    const session = sessionRef.current;
    const hub = hubRef.current;
    const clock = clockRef.current;
    if (!session || !hub || !clock || session.state !== "playing") return;
    const now = clock.frameTime();
    // The song's lead-in, before the playhead the run starts at: nothing to judge yet, but the strike line answers.
    if (now < startTimeRef.current) {
      for (const ev of hub.drain()) session.previewInput(ev.action, ev.value, now);
      session.previewFrame(now);
      leadInRef.current = true;
      return;
    }
    // Frets held through the lead-in count from the start.
    if (leadInRef.current) {
      leadInRef.current = false;
      session.holdFrets((a) => hub.isDown(a), Math.max(startTimeRef.current, lastUpdateRef.current));
    }
    hub.pump(session, clock);
    const time = Math.max(now, lastUpdateRef.current);
    lastUpdateRef.current = time;
    session.update(time);
    hudRef.current?.update(session.stats);
  };

  // Play mode before Play (or paused): nothing is judged, but the strike line answers the frets and pads.
  armedRef.current = (ev) => {
    const engine = engineRef.current;
    const session = sessionRef.current;
    const renderer = rendererRef.current;
    if (!engine || !session || !renderer || engine.running || session.state !== "paused" || controlsOpenRef.current || playBindings.learning) return;
    const time = engine.chartTime;
    session.previewInput(ev.action, ev.value, time);
    session.previewFrame(time);
    renderer.draw(time);
    // A pad hit is a flash: it goes out on its own.
    if (session.part === "drums" && ev.value > 0) {
      clearTimeout(armedTimerRef.current);
      armedTimerRef.current = setTimeout(() => {
        if (engineRef.current?.running || sessionRef.current !== session || session.state !== "paused") return;
        session.previewFrame(time + 1);
        rendererRef.current?.draw(engineRef.current.chartTime);
      }, DRUM_PULSE_SECONDS * 1000);
    }
  };

  // The Start/pause and Restart bindings, from any device. Restart goes back to the top and plays straight away,
  // so a run can be retried without leaving the controller.
  menuRef.current = (ev) => {
    if (!(ev.value > 0) || !playModeRef.current || controlsOpenRef.current || playBindings.learning) return;
    if (ev.action === "pause") {
      if (engineRef.current?.running) pausePreview();
      else playPreview();
    } else if (ev.action === "restart") {
      restartPreview().then(() => playPreview());
    }
  };

  const playBlock = !canPlay
    ? t("Not while generating or editing")
    : !track ? t("Import a song to preview the chart.")
    : track.instrument === "vocals" ? t("Vocals can't be played yet")
    : !track.chartText || !track.part ? t("Save this chart to play it")
    : !ready ? t("Loading chart…")
    : playError === "difficulty-missing" ? t("No notes at this difficulty")
    : playError ? t("This chart can't be played")
    : null;
  // A different chart starts over with no earlier error.
  useEffect(() => { setPlayError(null); }, [track]);

  const startHub = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return null;
    const hub = hubRef.current || (hubRef.current = createInputHub({ bindings: playBindings }));
    // Judged on the clock the highway is drawn from, like YARG (one song clock for notes and inputs): what is
    // on screen is what counts, even while the audio device settles (its reported latency can be off for a few
    // seconds after silence, e.g. a lead-in, and the highway eases toward it).
    if (!clockRef.current) clockRef.current = createPlayClock({ engine, source: "visual" });
    clockRef.current.setInputOffsetMs(playBindings.inputOffsetMs);
    hub.capture = false; // only a judged run takes the keys; until then the app's shortcuts (Space) work
    if (!hub.running) hub.start({ part: latestTrackRef.current?.part || "guitar" }).then((r) => setMidiState(r.midi || null)).catch(() => {});
    return hub;
  }, []);
  useEffect(() => playBindings.onChange(() => clockRef.current?.setInputOffsetMs(playBindings.inputOffsetMs)), []);

  // Entering and leaving play mode.
  useEffect(() => {
    if (!playMode) return undefined;
    const engine = engineRef.current;
    if (!engine) return undefined;
    playModeRef.current = true;
    needsStartRef.current = true;
    if (engine.running) { engine.pause(); setPlayingState(false); videoRef.current?.pause(); }
    engine.playMode = true;
    engine.onFrame = (time) => frameRef.current?.(time);
    const hub = startHub();
    const offMenu = hub?.subscribe((ev) => menuRef.current?.(ev));
    const offArmed = hub?.subscribe((ev) => armedRef.current?.(ev));
    applyTrack(latestTrackRef.current, { preserveTime: true });
    if (!sessionRef.current) setPlayMode(false); // the chart can't be judged (the error says why)
    // Escape pauses; with nothing running it leaves play mode. A learning row or the Controls sheet take it first.
    const onKey = (event) => {
      if (event.key !== "Escape" || event.repeat || controlsOpenRef.current || playBindings.learning) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (engine.running) pausePreview();
      else setPlayMode(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      offMenu?.();
      offArmed?.();
      clearTimeout(rearmTimerRef.current);
      clearTimeout(armedTimerRef.current);
      playModeRef.current = false;
      engine.playMode = false;
      engine.onFrame = null;
      if (!controlsHubRef.current) hubRef.current?.stop();
      else if (hubRef.current) hubRef.current.capture = false;
      disposeSession();
      setPlayPhase("idle");
      try {
        rendererRef.current?.setPlayMode(false);
        if (latestTrackRef.current) applyTrack(latestTrackRef.current, { preserveTime: true });
      } catch { /* the stage is going away */ }
    };
  }, [playMode, applyTrack, startHub, pausePreview, disposeSession, setPlayingState]);
  // The live board hides the toggle, so a run starting ends play mode.
  useEffect(() => {
    if (hideControls) setPlayMode(false);
  }, [hideControls]);
  // The hub follows the part on show.
  useEffect(() => {
    if (track?.part && hubRef.current?.running) hubRef.current.setPart(track.part).then((r) => { if (r?.midi) setMidiState(r.midi); }).catch(() => {});
  }, [track?.part]);
  useEffect(() => () => {
    clearTimeout(rearmTimerRef.current);
    hubRef.current?.stop();
    disposeSession();
  }, [disposeSession]);

  const togglePlayMode = useCallback(() => setPlayMode((on) => !on), []);
  const openControls = useCallback(() => {
    if (!hubRef.current?.running) { startHub(); controlsHubRef.current = true; }
    setHighwayPanel(false);
    setControlsOpen(true);
  }, [startHub]);
  const closeControls = useCallback(() => {
    setControlsOpen(false);
    if (controlsHubRef.current) {
      controlsHubRef.current = false;
      if (!playModeRef.current) hubRef.current?.stop();
    }
  }, []);

  const handleVolumeChange = useCallback((event) => {
    if (volumeProp !== undefined) return;
    const next = Math.max(0, Math.min(1, Number(event.target.value)));
    setVolume(next);
    if (next > 0) { lastVolumeRef.current = next; setLocalMuted(false); }
    saveHighwayVolume(next);
    engineRef.current?.setVolume(next);
  }, [volumeProp]);
  const handleMuteToggle = useCallback(() => {
    if (volumeProp !== undefined) return;
    const nextVolume = localMuted || volume <= 0 ? lastVolumeRef.current || 1 : 0;
    if (volume > 0) lastVolumeRef.current = volume;
    setLocalMuted(nextVolume <= 0);
    setVolume(nextVolume);
    saveHighwayVolume(nextVolume);
    engineRef.current?.setVolume(nextVolume);
  }, [localMuted, volume, volumeProp]);
  // Tilt and kick dip are shared by every highway on screen (HighwaySettingsMenu).
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    renderer.setPerspective(tilt);
    const engine = engineRef.current;
    if (!engine?.running) renderer.draw(engine?.chartTime || 0);
  }, [tilt]);
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer?.setKickDip) return;
    renderer.setKickDip(kickDip);
    const engine = engineRef.current;
    if (!engine?.running) renderer.draw(engine?.chartTime || 0);
  }, [kickDip]);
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
    // Vocals: the note (its start time) under a point, and the note to ring.
    vocalNoteAt: (clientX, clientY) => {
      const canvas = canvasRef.current;
      const renderer = rendererRef.current;
      if (!canvas || !renderer?.hitTest) return null;
      const box = canvas.getBoundingClientRect();
      return renderer.hitTest(clientX - box.left, clientY - box.top, engineRef.current?.chartTime || 0);
    },
    markVocalNote: (time) => {
      const renderer = rendererRef.current;
      if (!renderer?.setMarkedNote) return;
      renderer.setMarkedNote(time);
      if (!engineRef.current?.running) renderer.draw(engineRef.current?.chartTime || 0);
    },
    // Edit tabs: the note (its time and lane) under a point, and the notes
    // to ring.
    // `barOnly` { time, tol }: only a kick or open bar within `tol` seconds
    // of `time`, wherever the point is across. `accept(time, lane)` can turn
    // a note down.
    noteAt: (clientX, clientY, barOnly = null, accept = null) => {
      const canvas = canvasRef.current;
      const renderer = rendererRef.current;
      if (!canvas || !renderer?.hitTestNotes) return null;
      const box = canvas.getBoundingClientRect();
      return renderer.hitTestNotes(clientX - box.left, clientY - box.top, barOnly, accept);
    },
    markNotes: (list) => {
      const renderer = rendererRef.current;
      if (!renderer?.setMarkedNotes) return;
      renderer.setMarkedNotes(list);
      if (!engineRef.current?.running) renderer.draw(engineRef.current?.chartTime || 0);
    },
    // A point on the board: its chart time, depth and lane position (lane n's
    // center is n + 0.5), or null off the board.
    pointAt: (clientX, clientY) => {
      const canvas = canvasRef.current;
      const p = rendererRef.current?.proj;
      const engine = engineRef.current;
      if (!canvas || !p?.unproject || !engine) return null;
      const box = canvas.getBoundingClientRect();
      const at = p.unproject(clientX - box.left, clientY - box.top);
      if (!at) return null;
      return { time: engine.chartTime + at.d * p.lookAhead, d: at.d, lane: at.lane };
    },
    // The note a click would add, drawn faint (null for none).
    setGhost: (note) => {
      const renderer = rendererRef.current;
      if (!renderer?.setGhost) return;
      renderer.setGhost(note);
      if (!engineRef.current?.running) renderer.draw(engineRef.current?.chartTime || 0);
    },
    // The grid the wheel steps by ("1/16"...), or null for a beat.
    setWheelSnap: (snap) => {
      wheelSnapRef.current = snap || null;
    },
    getCanvas: () => canvasRef.current,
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

  // The vocals sit on the song's own timeline: this chart's time, back
  // through its offset and lead-in, then into the vocals' offset.
  const vocalPhrases = useMemo(() => vocalLyricPhrases(lyricTrack), [lyricTrack]);
  const vocalTime = progress.time
    + (Number(track?.song?.offset) || 0)
    - (Number(audioLeadInSeconds) || 0)
    - (Number(lyricTrack?.song?.offset) || 0);
  const lyricsShown = showLyrics && lyricsEnabled && track?.instrument !== "vocals";
  const activeLyric = !lyricsShown
    ? null
    : vocalPhrases.length
      ? activeLyricPhrase(vocalPhrases, vocalTime)
      : activeLyricPhrase(lyricPhrases, progress.time);
  const activeLyricWords = lyricWordParts(activeLyric);
  const mutedState = localMuted || volume <= 0;

  return (
    <div className={"preview" + (fullscreen ? " is-fullscreen" : "") + (className ? ` ${className}` : "")} ref={previewRef}>
      <div className="highway-wrap preview-stage" ref={stageRef}>
        <HighwayBackground background={background} videoRef={videoRef} onVideoReady={() => syncVideo(engineRef.current?.songTime || 0, Boolean(engineRef.current?.running))} />
        <canvas key={look} ref={canvasRef} className="highway-canvas" />
        {activeLyric && activeLyricWords.length > 0 && <div className="highway-lyrics" aria-live="polite">{activeLyricWords.map((word) => <span key={word.key} className={word.active ? "highway-lyric-word active" : "highway-lyric-word"}>{word.sep}{word.text}</span>)}</div>}
        {!track && <div className="highway-empty">{t("Import a song to preview the chart.")}</div>}
        {track && !ready && !error && !visualOnly && <div className="highway-empty highway-loading">{t("Loading chart…")}</div>}
        {error && <div className="highway-empty play-error" role="alert">{error}</div>}
        {typeof stageControls === "function" ? stageControls(fullscreen) : stageControls}
        {/* The live board has its own Play button in this corner. */}
        {!hideControls && <span className="stage-play-wrap" title={playBlock && !playMode ? playBlock : playMode ? t("Leave play mode (Esc)") : t("Play this chart")}>
          <button
            type="button"
            className={"stage-play-toggle" + (playMode ? " on" : "")}
            onClick={togglePlayMode}
            disabled={Boolean(playBlock) && !playMode}
            aria-pressed={playMode}
            aria-label={playMode ? t("Leave play mode (Esc)") : t("Play this chart")}
          >
            <I.gamepad aria-hidden="true" />
          </button>
        </span>}
        {playMode && <PlayHud ref={hudRef} phase={playPhase} part={track?.part || "guitar"} />}
      </div>
      {!hideTransport && <div className="transport">
        <button className="transport-btn" onClick={playing ? pausePreview : playPreview} disabled={!ready}>{playing ? <><I.pause aria-hidden="true" /> {t("Pause")}</> : <><I.play aria-hidden="true" /> {t("Play")}</>}</button>
        <button className="transport-btn ghost icon-only" onClick={restartPreview} disabled={!ready} title={t("Restart from the beginning")} aria-label={t("Restart from the beginning")}><I.restart aria-hidden="true" /></button>
        <span className="transport-time">{fmtTime(progress.time)}</span>
        <div className="timeline"><DensityStrip lanes={track ? [{ notes: track.notes, solos: track.solos }] : []} duration={progress.duration || 0} /><input className="seekbar" type="range" min={0} max={progress.duration || 0} step={0.05} value={Math.min(progress.time, progress.duration || 0)} onChange={(event) => seekPreview(Number(event.target.value))} disabled={!ready} aria-label={t("Preview position")} /></div>
        <span className="transport-time">{fmtTime(progress.duration)}</span>
        {volumeProp === undefined && <div className={"volume-control" + (mutedState ? " is-muted" : "")}><button className="volume-mute-btn" type="button" onClick={handleMuteToggle} title={mutedState ? t("Unmute chart audio") : t("Mute chart audio")} aria-label={mutedState ? t("Unmute chart audio") : t("Mute chart audio")} aria-pressed={mutedState}>{mutedState ? <I.volumeMute aria-hidden="true" /> : <I.volume aria-hidden="true" />}</button><input className="volume-slider" type="range" min={0} max={1} step={0.01} value={volume} onChange={handleVolumeChange} aria-label={t("Volume")} /></div>}
        {!hideControls && <HighwaySettingsMenu open={highwayPanel} onOpenChange={setHighwayPanel} activeStem={stemGraph?.ids?.[0]} onControls={track?.part ? openControls : null} />}
        <button className="transport-btn ghost icon-only" onClick={handleFullscreenToggle} title={fullscreen ? t("Exit full screen") : t("Full screen")} aria-label={fullscreen ? t("Exit full screen") : t("Full screen")}>{fullscreen ? <I.fullscreenExit aria-hidden="true" /> : <I.fullscreen aria-hidden="true" />}</button>
      </div>}
      {controlsOpen && <PlayControlsSheet hub={hubRef.current} part={track?.part || "guitar"} midi={midiState} onClose={closeControls} />}
    </div>
  );
}

// A grid's step in ticks ("1/16" is a sixteenth note), 0 for none.
function gridTicks(resolution, snap) {
  const den = Number(String(snap || "").split("/")[1]);
  return den > 0 ? (resolution * 4) / den : 0;
}

export default forwardRef(HighwayPreview);
