import { useEffect, useRef } from "react";

// The wheel steps a paused stage through the song: up goes ahead, down back.
// A notch (or a mouse wheel's larger delta) is one step; a touchpad's small
// deltas add up to steps.
const LINE_PX = 33;
const PAGE_PX = 400;
const NOTCH_PX = 50;
const GLIDE_PX = 40;
const DEFAULT_SNAP = "1/4";
const FALLBACK_SNAP = "1/32";

// A grid's step in ticks ("1/16" is a sixteenth note), 0 for none.
export function gridTicks(resolution, snap) {
  const den = Number(String(snap || "").split("/")[1]);
  return den > 0 ? (resolution * 4) / den : 0;
}

export function wheelDeltaPx(event) {
  const mode = event.deltaMode;
  return (Number(event.deltaY) || 0) * (mode === 1 ? LINE_PX : mode === 2 ? PAGE_PX : 1);
}

export function createWheelStepper() {
  let glide = 0;
  return {
    steps(event) {
      const px = wheelDeltaPx(event);
      if (!px) return 0;
      if (Math.abs(px) >= NOTCH_PX) return Math.sign(px);
      glide += px;
      const steps = Math.trunc(glide / GLIDE_PX);
      glide -= steps * GLIDE_PX;
      return steps || 0;
    },
  };
}

// The transport time to seek to for one or more wheel steps, clamped to the
// song. `chartTime` is on the tempo map's own timeline; `chartTimeOffset` puts
// it back on the transport's timeline.
export function wheelSeekTarget({
  tempoMap,
  chartTime,
  chartTimeOffset = 0,
  resolution = 192,
  snap = DEFAULT_SNAP,
  steps,
  duration = 0,
}) {
  const res = resolution || 192;
  const step = gridTicks(res, snap || DEFAULT_SNAP) || gridTicks(res, FALLBACK_SNAP);
  const tick = tempoMap.secondsToTick(chartTime);
  const ahead = -steps;
  // A shifted chart can have negative ticks inside the song's lead-in.
  // Clamp only after converting back to the shared transport timeline.
  const target = ahead > 0
    ? (Math.floor(tick / step + 1e-6) + ahead) * step
    : (Math.ceil(tick / step - 1e-6) + ahead) * step;
  const value = tempoMap.tickToSeconds(target) + (Number(chartTimeOffset) || 0);
  return Math.max(0, Math.min(duration || value, value));
}

// Shared wheel-to-seek binding for a stage. The caller supplies the hit target
// rule and the timeline state; this owns the modifier rules, trackpad
// accumulation, pause-before-seek and clamping.
export function useStageWheelSeek({ stageRef, acceptTarget, getState, pause, seek }) {
  const handlers = useRef(null);
  handlers.current = { acceptTarget, getState, pause, seek };

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;
    const stepper = createWheelStepper();
    const onWheel = (event) => {
      const handler = handlers.current;
      if (!handler?.acceptTarget?.(event.target, stage, event)) return;
      if (event.ctrlKey || event.metaKey) return;
      const state = handler.getState?.(stage, event);
      if (!state?.tempoMap
        || typeof state.tempoMap.secondsToTick !== "function"
        || typeof state.tempoMap.tickToSeconds !== "function") return;
      event.preventDefault();
      const steps = stepper.steps(event);
      if (!steps) return;
      if (state.running) handler.pause?.();
      const chartTime = typeof state.chartTime === "function" ? state.chartTime() : state.chartTime;
      const duration = typeof state.duration === "function" ? state.duration() : state.duration;
      const value = wheelSeekTarget({
        tempoMap: state.tempoMap,
        chartTime,
        chartTimeOffset: state.chartTimeOffset,
        resolution: state.resolution,
        snap: state.snap,
        steps,
        duration,
      });
      handler.seek?.(value);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [stageRef]);
}
