// Picking notes on the stage (the Edit tabs): which gem, kick bar or open
// note sits under a point, and the set of notes to ring. Both highway renderers
// share it; they keep the notes they drew last frame and a projection.

// The lavender the vocals stage rings its picked note with.
const MARK_RGB = [180, 190, 254];
export const DRUM_MARK_CSS = (alpha) => `rgba(${MARK_RGB[0]}, ${MARK_RGB[1]}, ${MARK_RGB[2]}, ${alpha})`;
export const DRUM_MARK_RGBA = (alpha) => [MARK_RGB[0] / 255, MARK_RGB[1] / 255, MARK_RGB[2] / 255, alpha];

// A note this little behind the strike line still shows: a paused stage
// stepped onto a note's time keeps the note in view.
export const ON_LINE = 0.0005;

// How strongly a note to be added (the pointer's preview) shows.
export const GHOST_ALPHA = 0.38;

const keyOf = (time, lane) => `${Math.round(time * 1000)}:${lane}`;

// [{ time, lane }] (a lane number, "kick" or "open") into a lookup, or null for none.
export function drumMarks(list) {
  if (!list || !list.length) return null;
  const marks = new Set();
  for (const item of list) marks.add(keyOf(item.time, item.lane));
  return marks;
}

export const isDrumMarked = (marks, note, lane) => Boolean(marks && marks.has(keyOf(note.time, lane)));

const settleAt = (d) => {
  const t = Math.min(1, Math.max(0, d / 0.15));
  return 1 - t * t * (3 - 2 * t);
};

// The nearest gem (or kick bar, or open note) under (x, y), as { time, lane }.
// Pads win over the bar they sit on.
export function pickDrumGem(renderer, x, y) {
  const p = renderer.proj;
  const notes = renderer._visNotes;
  const depths = renderer._visDepths;
  if (!p || !notes) return null;
  let pad = null;
  let padDist = Infinity;
  let kick = null;
  for (let i = 0; i < notes.length; i += 1) {
    const note = notes[i];
    const d = depths[i];
    for (const lane of note.frets || []) {
      const { x: gx, y: gy0, scale } = p.place(lane, d);
      if (!(scale > 0)) continue;
      const gy = gy0 + (renderer._archAt ? renderer._archAt(gx) * settleAt(d) : 0);
      const r = p.gemRadiusNear * scale;
      const dist = Math.hypot(x - gx, (y - gy) * 1.25);
      if (dist <= r * 1.2 && dist < padDist) {
        pad = { time: note.time, lane };
        padDist = dist;
      }
    }
    if ((note.kick || note.open) && !pad) {
      const { scale, y: ky } = p.project(d);
      if (!(scale > 0)) continue;
      const r = p.gemRadiusNear * scale;
      const half = p.halfWidthNear * scale * 0.97;
      const h = Math.max(4, r * 0.66);
      if (Math.abs(x - p.centerX) <= half && Math.abs(y - ky) <= Math.max(h * 0.7, 4) && !kick) kick = { time: note.time, lane: note.kick ? "kick" : "open" };
    }
  }
  return pad || kick;
}
