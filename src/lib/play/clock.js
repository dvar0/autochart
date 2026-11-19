/**
 * Play clock: maps the `performance.now()` timestamp of an input (key, gamepad, MIDI) to chart time, and applies
 * the player's input offset. Input devices stamp their events with the time they happened, not the time the
 * frame that notices them runs, so the mapping has to work for any instant, not only "now".
 *
 *   import { createPlayClock } from "./clock.js";
 *   const clock = createPlayClock({ engine: gameEngine });        // the highway's GameEngine
 *
 *   clock.chartTimeAt(perfMs)       chart time (s) of the audio the player was hearing at `perfMs`
 *   clock.inputTimeAt(perfMs)       the same minus the input offset: the time to give session.queueInput
 *   clock.frameTime()               the same for "now": the time to give session.update (every frame)
 *   clock.engineTime(chartTime)     apply the input offset to a chart time you already have
 *   clock.setInputOffsetMs(ms) / clock.inputOffsetMs
 *                                   positive = "I hit late, shift my inputs earlier" (YARG's InputCalibration)
 *   clock.setSource("audio" | "visual") / clock.source
 *   clock.refresh()                 sample the audio clock (done lazily; call once per frame to keep it fresh)
 *   clock.diagnostics()             { source, audioChartTime, visualChartTime, differenceMs, ... } for a
 *                                   calibration screen
 *
 * Why the offset is applied to the frame time too: YARG adds `-InputCalibration` to every input time and to the
 * time it passes to `engine.Update` (BasePlayer.UpdateInputs / OnGameInput). Shifting both by the same amount
 * keeps the order of inputs and frame updates, and is what makes the offset act as "the engine's clock is
 * `offset` behind the song". So the UI must pass `inputTimeAt(...)` to queueInput and `frameTime()` to update;
 * the highway itself is still drawn at the plain `engine.chartTime`.
 *
 * Time base. YARG's note times are tempo-map times (tick -> seconds from the sync track) with no song offset.
 * GameEngine.chartTime is `songTime - chartTimeOffset`, where `songTime` is the heard audio position minus
 * the `.chart` `Offset` (GameEngine.chartOffset), so a note with tempo-map time T is judged at chartTime T when
 * the audio of the chart's own beat grid is heard. In other words YARG note time === GameEngine chartTime, and
 * the `Offset` field is applied only once, on the audio side. (The app's parseChart/tempoMap do the same: they
 * convert ticks to seconds with no offset and keep `song.offset` separate.)
 *
 * The two sources
 *   "audio" (default)  AudioContext.getOutputTimestamp() gives a pair { contextTime, performanceTime }: at that
 *                      performance.now() instant the speakers are emitting that audio context time. That pair
 *                      relates performance.now() to the audio clock with no render-quantum rounding and with
 *                      the output latency already included, so the audio heard at any `perfMs` is
 *                      `contextTime + (perfMs - performanceTime)/1000` (GameEngine.chartTimeAtOutputTime then
 *                      maps it through startCtxTime/playOffset/chartOffset/chartTimeOffset). Each sample is
 *                      smoothed (exponential average, snaps on jumps) because the pair is only as exact as the
 *                      browser's timestamps (a few ms).
 *   "visual"           GameEngine.chartTimeAtPerformanceTime: the same smoothed line the highway is drawn from
 *                      (it includes GameEngine's own latency estimate). Judging on it means "what you see".
 *                      It is also the fallback when getOutputTimestamp is missing or not running yet.
 * The two differ by whatever error the reported output latency has; `diagnostics().differenceMs` shows it.
 *
 * Precision: timestamps are ~5 microsecond (isolated) to 100 microsecond (otherwise) resolution; the audio
 * pair is good to roughly 1-3 ms. The input offset covers the rest (USB/OS input latency). When the engine is
 * not running (paused) the mapping returns the paused chart time.
 */

const SNAP_SECONDS = 0.02; // a jump bigger than this resets the estimate
const SMOOTHING = 0.1; // weight of a new sample

/**
 * @param {object} options
 * @param {object} options.engine   GameEngine (or anything with the members used below)
 * @param {() => number} [options.now]  performance.now() in ms
 * @param {"audio"|"visual"} [options.source]
 * @param {number} [options.maxAgeMs]  how old a getOutputTimestamp sample may be before it is renewed
 */
export function createPlayClock({ engine, now = () => performance.now(), source = "audio", maxAgeMs = 40, inputOffsetMs = 0 } = {}) {
  if (!engine) throw new Error("createPlayClock needs an engine");
  let currentSource = source === "visual" ? "visual" : "audio";
  let offsetMs = Number.isFinite(Number(inputOffsetMs)) ? Number(inputOffsetMs) : 0;
  // contextTime - performanceTime/1000 (seconds): how far the heard audio context time is ahead of performance.now
  let estimate = null;
  let lastSampleAt = -Infinity;
  let lastPerformanceTime = null;

  function sample() {
    const ctx = engine.audioCtx;
    lastSampleAt = now();
    if (!ctx || typeof ctx.getOutputTimestamp !== "function") return;
    let ts;
    try { ts = ctx.getOutputTimestamp(); } catch { return; }
    if (!ts || !(ts.performanceTime > 0) || !(ts.contextTime > 0)) return; // zeros before the first render
    if (ts.performanceTime === lastPerformanceTime) return; // nothing new
    lastPerformanceTime = ts.performanceTime;
    const d = ts.contextTime - ts.performanceTime / 1000;
    if (estimate === null || Math.abs(d - estimate) > SNAP_SECONDS) estimate = d;
    else estimate += (d - estimate) * SMOOTHING;
  }

  function audioChartTimeAt(perfMs) {
    if (!engine.running || !engine.audioCtx) return null;
    if (now() - lastSampleAt > maxAgeMs) sample();
    if (estimate === null) return null;
    return engine.chartTimeAtOutputTime(perfMs / 1000 + estimate);
  }

  function visualChartTimeAt(perfMs) {
    return engine.chartTimeAtPerformanceTime(perfMs);
  }

  const clock = {
    get source() { return currentSource; },
    setSource(next) { currentSource = next === "visual" ? "visual" : "audio"; },
    get inputOffsetMs() { return offsetMs; },
    setInputOffsetMs(ms) {
      const n = Number(ms);
      offsetMs = Number.isFinite(n) ? n : 0;
    },
    refresh() { sample(); },
    chartTimeAt(perfMs) {
      if (!engine.running) return engine.chartTime;
      if (currentSource === "audio") {
        const t = audioChartTimeAt(perfMs);
        if (t !== null && Number.isFinite(t)) return t;
      }
      return visualChartTimeAt(perfMs);
    },
    engineTime(chartTime) { return chartTime - offsetMs / 1000; },
    inputTimeAt(perfMs) { return clock.chartTimeAt(perfMs) - offsetMs / 1000; },
    frameTime() { return clock.chartTimeAt(now()) - offsetMs / 1000; },
    diagnostics() {
      const t = now();
      const audio = audioChartTimeAt(t);
      const visual = visualChartTimeAt(t);
      return {
        source: currentSource,
        running: Boolean(engine.running),
        hasOutputTimestamp: estimate !== null,
        audioChartTime: audio,
        visualChartTime: visual,
        differenceMs: audio === null ? null : (audio - visual) * 1000,
        inputOffsetMs: offsetMs,
      };
    },
  };
  return clock;
}
