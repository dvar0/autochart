// How a picked stem shows on the highway and the piano roll (see
// HighwayRenderer setStemGraph): a style per stem, each suiting how that stem
// moves. One set of choices for both views, kept in this browser.
import { useEffect, useState } from "react";
import { msg } from "../i18n/index.js";
import { readStored, writeStored } from "../services/appSettings.js";
import { MIX_GRAPH_COLOR, STEM_COLORS } from "../data/notePalette.js";

export const STEM_STYLES = [
  { id: "wave", label: msg("Wave") },
  { id: "ribbon", label: msg("Ribbon") },
  { id: "bars", label: msg("Bars") },
  { id: "finebars", label: msg("Fine bars") },
  { id: "pulses", label: msg("Hits") },
];

// Styles drawn from the stem's waveform; the others need only its graph.
export const WAVE_STYLES = new Set(["wave", "bars", "finebars"]);

// Every stem any separation makes, in the stage's order.
export const STYLED_STEMS = [
  { id: "mix", label: msg("Mix"), color: MIX_GRAPH_COLOR },
  { id: "guitar", label: msg("Guitar"), color: STEM_COLORS.guitar },
  { id: "other", label: msg("Other"), color: STEM_COLORS.other },
  { id: "piano", label: msg("Piano"), color: STEM_COLORS.piano },
  { id: "drums", label: msg("Drums"), color: STEM_COLORS.drums },
  { id: "bass", label: msg("Bass"), color: STEM_COLORS.bass },
  { id: "vocals", label: msg("Vocals"), color: STEM_COLORS.vocals },
];

// Drums are hits; a voice is a phrase, so a smooth swell; the rest show the
// audio as it is.
const DEFAULTS = { drums: "pulses", vocals: "ribbon" };
const FALLBACK = "wave";
const KEY = "highway.stemStyles";
const listeners = new Set();

function read() {
  let saved = {};
  try {
    saved = JSON.parse(readStored(KEY) || "{}") || {};
  } catch { /* stored value is not JSON */ }
  const styles = {};
  for (const stem of STYLED_STEMS) {
    const value = saved[stem.id];
    styles[stem.id] = STEM_STYLES.some((style) => style.id === value) ? value : DEFAULTS[stem.id] || FALLBACK;
  }
  return styles;
}

let current = read();

export function setStemStyle(stemId, style) {
  current = { ...current, [stemId]: style };
  writeStored(KEY, JSON.stringify(current));
  listeners.forEach((listener) => listener(current));
}

export function useStemStyles() {
  const [styles, setStyles] = useState(current);
  useEffect(() => {
    listeners.add(setStyles);
    setStyles(current);
    return () => listeners.delete(setStyles);
  }, []);
  return styles;
}

// The style for a pick: several stems heard together take the first one's.
export function stemStyleFor(styles, ids) {
  return styles[ids?.[0]] || DEFAULTS[ids?.[0]] || FALLBACK;
}
