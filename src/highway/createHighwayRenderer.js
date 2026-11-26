// Picks the highway renderer: the WebGL one, or the canvas one when the
// classic look is on or WebGL can't run here.
import { HighwayRenderer } from "./HighwayRenderer.js";
import { HighwayRendererGL } from "./HighwayRendererGL.js";
import { highwayClassic } from "./HighwaySettingsMenu.jsx";
import { VocalsRenderer } from "./VocalsRenderer.js";

// options.kind "vocals" gets the vocals stage instead of a fret board.
export function createHighwayRenderer(canvas, options) {
  if (options?.kind === "vocals") return new VocalsRenderer(canvas, options);
  if (options?.surface) return new HighwayRendererGL(null, options);
  if (!highwayClassic()) {
    try {
      return new HighwayRendererGL(canvas, options);
    } catch (err) {
      console.warn("WebGL highway unavailable, using the canvas one:", err);
    }
  }
  return new HighwayRenderer(canvas, options);
}

// The renderer for a fresh canvas after the look changed, carrying over the
// chart, phrases, stem and view of the old one.
// Between the vocals stage and a fret board nothing carries over: the track
// that comes with the switch sets the new one up.
export function replaceHighwayRenderer(old, canvas, options) {
  const next = createHighwayRenderer(canvas, { ...options, zMax: old.zMax });
  next.setReduceMotion(old.reduceMotion);
  if ((old.kind === "vocals") !== (next.kind === "vocals")) {
    next.resize();
    old.dispose?.();
    return next;
  }
  next.setInstrument(old.instrument);
  if (next.setKickDip) next.setKickDip(old._kickDip);
  if (old.playMode) next.setPlayMode(true, old._playHeld);
  next.setNotes(old.notes || []);
  next._drumMarks = old._drumMarks;
  next.setBeatTimes(old._beatTimes || [], old._beatStrength || null);
  next.setStarPhrases(old._starPhrases);
  next.setSoloPhrases(old._soloPhrases);
  next.setDrumRolls(old._drumRolls);
  next.setDrumFills(old._drumFills);
  const stem = old._stemLook;
  if (stem) next.setStemGraph(stem.graph, stem.offset, stem.style, stem.wave);
  next.resize();
  old.dispose?.();
  return next;
}
