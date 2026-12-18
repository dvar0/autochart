// Projection geometry for the five-lane note highway.
import { FRET_COLORS } from "../data/notePalette.js";

export const LANE_COUNT = FRET_COLORS.length;
export const LANE_COLORS = FRET_COLORS;
// Builds a projector for a given canvas size. Returns geometry helpers in CSS
// pixels. `lookAhead` is how many seconds of chart are visible from the strike
// line to the horizon — effectively the scroll speed.
// `laneCount` is 5 for guitar and 4 for drums; the board keeps its width and
// the lanes share it.
export function createProjection(width, height, lookAhead = 1.4, zMax = 1.75, laneCount = LANE_COUNT, caps = {}) {
  // Cap the board's *design* size. On a large/fullscreen canvas the raw
  // dimensions would make the board both oversized and steeply raked (it would
  // span 20%→90% of a 1080p+ height). Clamping to a comfortable design area and
  // centering it keeps the highway a sane size and angle on big screens, while
  // smaller embedded canvases (below the caps) are left exactly as before.
  const maxDesignHeight = Number(caps.maxDesignHeight) > 0 ? Number(caps.maxDesignHeight) : 720;
  const designH = Math.min(height, maxDesignHeight);
  // Keep the board from stretching too wide on landscape canvases. A wide board
  // fans the outer lanes far from the vanishing point, so notes sweep diagonally
  // (down *and* outward) and read as faster — even though the actual timing is
  // fixed by lookAhead and never changes with resolution. Capping the width to
  // a modest multiple of the runway height holds the steeper, calmer proportion at
  // any size, the same look you get by hand when narrowing the window. The board
  // stays centered automatically since it's built around centerX = width / 2.
  const maxAspect = Number(caps.maxAspect) > 0 ? Number(caps.maxAspect) : 1.25;
  const maxDesignWidth = Number(caps.maxDesignWidth) > 0 ? Number(caps.maxDesignWidth) : 1000;
  const designW = Math.min(width, maxDesignWidth, designH * maxAspect);
  const offsetY = (height - designH) / 2;

  const centerX = width / 2;
  const horizonY = offsetY + designH * 0.2;

  // Half-width of the playable board at the strike line.
  const halfWidthNear = designW * 0.35;
  const laneSpacingNear = (halfWidthNear * 2) / laneCount;
  // Gems keep the guitar size on four lanes too, so drums don't balloon.
  const gemRadiusNear = ((halfWidthNear * 2) / LANE_COUNT) * 0.4;

  const baseStrikeY = offsetY + designH * 0.8;
  const maxStrikeY = height - gemRadiusNear * 0.75;
  const strikeY =
    maxStrikeY > baseStrikeY ? baseStrikeY + (maxStrikeY - baseStrikeY) * 0.6 : baseStrikeY;

  // Distance into the scene at the horizon (passed in). Larger = more dramatic
  // perspective: notes accelerate harder as they near the strike line. The speed
  // ratio between the strike line and the horizon is (1 + zMax)^2 — at the old
  // 4.5 a note whipped through the hit zone ~30x faster than it crawled at the
  // horizon, which read as too fast. The default 1.75 flattens the rake to a
  // ~7.6x ratio so notes approach at a much more even pace. Lower it further to
  // flatten more; raise it for a steeper, more dramatic (faster-feeling) board.
  const focal = 1;
  const scaleFar = focal / (focal + zMax);

  // Lane center x at the near (strike) plane, before perspective scaling.
  function laneCenterNear(lane) {
    return centerX + (lane + 0.5 - laneCount / 2) * laneSpacingNear;
  }

  // depth (seconds ahead of playhead, normalized by lookAhead) -> screen scale + y.
  function project(d) {
    const z = d * zMax;
    const scale = focal / (focal + z);
    const y = horizonY + ((strikeY - horizonY) * (scale - scaleFar)) / (1 - scaleFar);
    return { scale, y };
  }

  // Inverse of project()'s y mapping (y is linear in scale). Used to extend the
  // board/lanes below the strike line to the bottom edge of the canvas so the
  // highway runs off-screen instead of ending in a visible horizontal cut.
  function scaleForY(y) {
    return scaleFar + ((y - horizonY) * (1 - scaleFar)) / (strikeY - horizonY);
  }

  // A screen point back to the board: its depth and its lane position (lane
  // n's center is n + 0.5). Null above the horizon.
  function unproject(x, y) {
    const scale = scaleForY(y);
    if (!(scale > scaleFar)) return null;
    const d = (focal / scale - focal) / zMax;
    const near = centerX + (x - centerX) / scale;
    return { d, lane: (near - centerX) / laneSpacingNear + laneCount / 2, scale };
  }

  // Convenience: seconds-ahead-of-now -> depth fraction.
  function depthForTime(noteTime, songTime) {
    return (noteTime - songTime) / lookAhead;
  }

  // Screen position + size for a note at the given lane and depth.
  function place(lane, d) {
    const { scale, y } = project(d);
    const x = centerX + (laneCenterNear(lane) - centerX) * scale;
    return { x, y, scale };
  }

  return {
    width,
    height,
    centerX,
    horizonY,
    strikeY,
    lookAhead,
    laneCount,
    laneSpacingNear,
    halfWidthNear,
    scaleFar,
    laneCenterNear,
    project,
    scaleForY,
    unproject,
    depthForTime,
    place,
    // Note gem radius at the near plane (scaled by perspective at draw time).
    gemRadiusNear,
  };
}
