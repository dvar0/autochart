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
export const GHOST_ALPHA = 0.62;
// A paste being placed on an editor's roll: fainter than the one-note ghost,
// so the copy reads as not there yet.
export const PASTE_ALPHA = 0.5;

// How a ghost and an accent draw, the same on both renderers and in the Edit
// roll. A ghost is smaller and hushed (no silver, no gloss: a plain dull
// pad); an accent is larger and lit, with a bright chevron on its face, the
// mark a score puts over a stressed note.
export const GHOST_NOTE = Object.freeze({ scale: 0.74, alpha: 0.94 });
export const ACCENT_NOTE = Object.freeze({ scale: 1.12 });

// A drum fill's color, the same as its strip in the Edit tab: a hot pink,
// apart from the pads' colors, star power's white and cyan, the solo violet
// and the lavender ring of a picked hit.
export const FILL_RGB = Object.freeze([1, 0.373, 0.635]);
export const FILL_CSS = (alpha) => `rgba(255, 95, 162, ${alpha})`;

// A pad hit's dynamic, "ghost" or "accent", or null for a normal hit. A
// track's notes keep each lane's in `dynamics` (parseChart); a play session's
// notes keep it on each pad (lib/play/session.js), where a normal hit is
// "neutral".
export function drumDynamic(note, lane) {
  if (note.dynamics) return note.dynamics[lane] ?? null;
  for (const pad of note.pads || []) {
    if (pad.lane === lane) return pad.dynamic === "ghost" || pad.dynamic === "accent" ? pad.dynamic : null;
  }
  return null;
}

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
// Pads win over the bar they sit on. With `barOnly`, { time, tol }, only a
// bar counts: the nearest within `tol` seconds of `time`, wherever x is (the
// empty space beside the board). `accept(time, lane)`, when given, can turn
// a note down (the grid says the pointer is over a different spot).
export function pickDrumGem(renderer, x, y, barOnly = null, accept = null) {
  const p = renderer.proj;
  const notes = renderer._visNotes;
  const depths = renderer._visDepths;
  if (!p || !notes) return null;
  let pad = null;
  let padDist = Infinity;
  let kick = null;
  let kickGap = Infinity;
  for (let i = 0; i < notes.length; i += 1) {
    const note = notes[i];
    const d = depths[i];
    if (!barOnly) for (const lane of note.frets || []) {
      if (accept && !accept(note.time, lane)) continue;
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
    if ((note.kick || note.open) && accept && !accept(note.time, note.kick ? "kick" : "open")) continue;
    if (barOnly) {
      const gap = Math.abs(note.time - barOnly.time);
      if ((note.kick || note.open) && gap <= barOnly.tol && gap < kickGap) {
        kick = { time: note.time, lane: note.kick ? "kick" : "open" };
        kickGap = gap;
      }
    } else if ((note.kick || note.open) && !pad) {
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
