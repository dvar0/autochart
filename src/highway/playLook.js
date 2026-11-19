// How the highway draws a note in play mode, from the note's live `play` state (see lib/play/session.js).
// Both renderers share this, so a hit, a miss and a held sustain look the same on either. Nothing here
// allocates: it runs for every visible note on every frame.

export const MISS_COLOR = "#8a91a8";
// A missed gem keeps scrolling at this opacity, then fades out below the strike line.
export const MISS_ALPHA = 0.55;

export const GEM_HIDDEN = 0;
export const GEM_NORMAL = 1;
export const GEM_MISSED = 2;

export const TAIL_NONE = 0;
export const TAIL_PENDING = 1; // not hit yet: the plain tail
export const TAIL_BURN = 2; // hit and held: burns from the strike line
export const TAIL_DIM = 3; // dropped or missed: dimmed, no fire

function stateLook(state) {
  if (state === "hit" || state === "skipped") return GEM_HIDDEN;
  return state === "missed" ? GEM_MISSED : GEM_NORMAL;
}

/** A guitar chord's head. */
export function chordLook(note) {
  const play = note.play;
  return play ? stateLook(play.state) : GEM_NORMAL;
}

/** One pad of a drum chord (`lane` 0..3, or "kick"): each pad is judged on its own. */
export function padLook(note, lane) {
  const play = note.play;
  if (!play) return GEM_NORMAL;
  if (play.state === "skipped") return GEM_HIDDEN;
  const meta = note.pads;
  const pads = play.pads;
  if (meta && pads) {
    for (let i = 0; i < meta.length; i++) {
      const pad = meta[i];
      if (lane === "kick" ? pad.kick : pad.lane === lane) return stateLook(pads[i]?.state);
    }
  }
  return stateLook(play.state);
}

/** The live state behind one drum pad (`lane` 0..3, or "kick"), or the note's own when it has no pads. */
export function padState(note, lane) {
  const meta = note.pads;
  const pads = note.play.pads;
  if (meta && pads) {
    for (let i = 0; i < meta.length; i++) {
      const pad = meta[i];
      if ((lane === "kick" ? pad.kick : pad.lane === lane) && pads[i]) return pads[i];
    }
  }
  return note.play;
}

// How far past the strike line (in depth) play mode still collects notes: a missed gem drops from the line
// later than its own time, so it needs more room than the 0.15 the plain highway keeps.
export const PLAY_PAST_LINE = 0.4;

// When each missed gem's miss was first drawn (keyed by its play or pad state), so it can drop from there.
const missedSince = new WeakMap();

/**
 * The depth to draw a judged gem at, from its real depth `d`. A gem still waiting to be judged stops on the
 * strike line instead of sliding past it: while it is there it can still be hit, and a late hit then looks
 * caught rather than gone by (the hit window runs a few dozen ms past the note, and the screen shows each
 * press a frame or two late). Once missed it falls away from the line, from the moment the miss showed.
 * `state` is `note.play` or one drum pad's state (padState); `proj` has depthForTime(time, songTime).
 */
export function judgedDepth(state, d, songTime, proj) {
  const s = state.state;
  if (s === "pending") {
    if (missedSince.has(state)) missedSince.delete(state); // judged again from scratch (a new run)
    return d < 0 ? 0 : d;
  }
  if (s !== "missed" || d >= 0) return d;
  let since = missedSince.get(state);
  if (since === undefined || since > songTime) {
    since = songTime;
    missedSince.set(state, since);
  }
  return Math.max(d, proj.depthForTime(since, songTime));
}

/** What to draw of a note's sustain tail. */
export function tailLook(note) {
  const play = note.play;
  if (!play || !(note.sustain > 0)) return TAIL_NONE;
  const state = play.state;
  if (state === "skipped") return TAIL_NONE;
  if (state === "pending") return TAIL_PENDING;
  if (state === "missed") return TAIL_DIM;
  // hit
  if (play.sustain === "held") return TAIL_BURN;
  if (play.sustain === "dropped") return TAIL_DIM;
  return TAIL_NONE;
}

/**
 * Whether a note with live state is worth drawing this frame. A hit adds the frets of a note whose sustain
 * is burning to `burning` (the frets that stay lit).
 */
export function playVisible(note, songTime, burning) {
  const play = note.play;
  const state = play.state;
  if (state === "skipped") return false;
  if (state === "pending" || state === "missed") return true;
  // hit: the head is gone; only a tail still going stays
  const tail = tailLook(note);
  if (tail === TAIL_NONE || !(note.endTime > songTime)) return false;
  if (tail === TAIL_BURN && !note.open) {
    const frets = note.frets;
    for (let i = 0; i < frets.length; i++) burning.add(frets[i]);
  }
  return true;
}

/** Opacity of a missed gem: it fades out as it falls below the strike line (`d` is the depth, 0 at the line). */
export function missFade(d) {
  if (d >= -0.03) return 1;
  if (d <= -0.15) return 0;
  const k = (d + 0.15) / 0.12;
  return k * k * (3 - 2 * k);
}
