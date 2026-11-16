import { useEffect, useRef } from "react";
import useAppTheme from "../hooks/useAppTheme.js";

// Note-activity histogram drawn behind a seekbar. Each lane is a chart
// version: bars show notes-per-bin over the song so dense passages read at a
// glance, mirroring what the highway shows up close. Charted solo sections
// (lane.solos, seconds) draw their bars violet, matching the highway's solo runway.
//
// Bins follow the rendered width (one bar per ~4px) instead of a fixed
// musical unit, so the strip stays readable at any timeline size.

function laneBins(notes, duration, binCount, offset = 0) {
  const bins = new Float32Array(binCount);
  if (!notes?.length || !duration) return bins;
  const scale = binCount / duration;
  const laneOffset = Math.max(0, Number(offset) || 0);
  for (const note of notes) {
    const time = note.time + laneOffset;
    if (!Number.isFinite(time) || time < 0) continue;
    const index = Math.min(binCount - 1, Math.floor(time * scale));
    bins[index] += note.frets?.length || 1;
  }
  return bins;
}

// Solo ranges ([{ start, end }] seconds) -> per-bin flags.
function soloBins(solos, duration, binCount, offset = 0) {
  const flags = new Uint8Array(binCount);
  if (!solos?.length || !duration) return flags;
  const scale = binCount / duration;
  const laneOffset = Math.max(0, Number(offset) || 0);
  for (const solo of solos) {
    const from = Math.max(0, Math.floor((solo.start + laneOffset) * scale));
    const to = Math.min(binCount - 1, Math.ceil((solo.end + laneOffset) * scale) - 1);
    for (let i = from; i <= to; i++) flags[i] = 1;
  }
  return flags;
}

function drawLaneBars(ctx, bins, binCount, barWidth, y0, bandHeight, max, color, alpha, solo, soloColor) {
  ctx.globalAlpha = alpha;
  const drawableHeight = Math.max(1, bandHeight - 1);
  for (let i = 0; i < binCount; i++) {
    if (!bins[i]) continue;
    ctx.fillStyle = solo[i] ? soloColor : color;
    const h = Math.max(1, (bins[i] / max) * drawableHeight);
    ctx.fillRect(i * barWidth + 0.5, y0 + bandHeight - h, Math.max(1, barWidth - 1), h);
  }
}

// Callers build `lanes` inline; the same notes again aren't a redraw (the
// board's transport re-renders many times a second while playing).
function sameLanes(a, b) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((lane, i) => {
    const other = b[i];
    return lane?.notes === other?.notes && lane?.solos === other?.solos && lane?.offset === other?.offset && lane?.color === other?.color;
  });
}

export default function DensityStrip({ lanes: lanesProp = [], duration = 0, layout = "auto", className = "" }) {
  const canvasRef = useRef(null);
  const theme = useAppTheme();
  const lanesRef = useRef(lanesProp);
  if (!sameLanes(lanesRef.current, lanesProp)) lanesRef.current = lanesProp;
  const lanes = lanesRef.current;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const draw = () => {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
      const ctx = canvas.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, rect.width, rect.height);

      const drawable = lanes.filter((lane) => lane?.notes?.length);
      if (!drawable.length || !duration) return;

      const binCount = Math.max(24, Math.floor(rect.width / 4));
      const laneData = drawable.map((lane) => laneBins(lane.notes, duration, binCount, lane.offset));
      let max = 0;
      for (const bins of laneData) {
        for (let i = 0; i < bins.length; i++) if (bins[i] > max) max = bins[i];
      }
      if (!max) return;

      const barWidth = rect.width / binCount;
      const styles = getComputedStyle(canvas);
      const themePurple = styles.getPropertyValue("--purple").trim() || "#4a4585";
      const soloColor = styles.getPropertyValue("--solo").trim() || "#9a6bff";
      const stacked =
        layout === "stacked" || (layout === "auto" && drawable.length > 1);
      const laneGap = stacked ? 1 : 0;
      const laneCount = stacked ? drawable.length : 1;
      const bandHeight = (rect.height - laneGap * (laneCount - 1)) / laneCount;

      laneData.forEach((bins, laneIndex) => {
        const lane = drawable[laneIndex];
        const color = lane.color || themePurple;
        const y0 = stacked ? laneIndex * (bandHeight + laneGap) : 0;
        const alpha = stacked ? 0.82 : 0.7;
        const solo = soloBins(lane.solos, duration, binCount, lane.offset);
        drawLaneBars(ctx, bins, binCount, barWidth, y0, bandHeight, max, color, alpha, solo, soloColor);
      });
      ctx.globalAlpha = 1;
    };

    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [lanes, duration, layout, theme]);

  return (
    <canvas
      ref={canvasRef}
      className={"density-strip" + (className ? ` ${className}` : "")}
      aria-hidden="true"
    />
  );
}
