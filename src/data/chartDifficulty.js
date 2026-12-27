import { msg } from "../i18n/index.js";

// How hard a take is to play. A rating is
//   { overall, peak, peakSpan: [from, to], dominant, axes: { skill: score }, step, line: [score], made: [skill] }
// `line` has a score for every `step` seconds of the chart, `made` the skill behind each.
// src/services/ratings.js works them out.

const G = "var(--fret-g)";
const R = "var(--fret-r)";
const Y = "var(--fret-y)";
const B = "var(--fret-b)";

const FRETS = [
  { id: "speed", label: msg("Speed"), color: B },
  { id: "chords", label: msg("Chords"), color: G },
  { id: "strum", label: msg("Strumming"), color: R },
  { id: "tech", label: msg("Technique"), color: Y },
];

export const SKILLS = {
  guitar: FRETS,
  bass: FRETS,
  drums: [
    { id: "hands", label: msg("Hands"), color: B },
    { id: "kick", label: msg("Kick"), color: R },
    { id: "coord", label: msg("Coordination"), color: G },
    { id: "tech", label: msg("Technique"), color: Y },
  ],
  vocals: [
    { id: "pitch", label: msg("Pitch"), color: B },
    { id: "agility", label: msg("Agility"), color: G },
    { id: "pace", label: msg("Pace"), color: R },
    { id: "breath", label: msg("Breath"), color: Y },
  ],
};

export function skillsOf(rating) {
  return SKILLS[rating?.part] || FRETS;
}
export function skillOf(rating, id) {
  return skillsOf(rating).find((skill) => skill.id === id) || null;
}

// Points in a full difficulty ring. Most charts land between 2 and 6.
export const METER_STEPS = 6;

export function formatRating(value) {
  return Number.isFinite(value) ? value.toFixed(1) : "–";
}

// The games' whole number for a rating (song.ini `diff_*`, 0 to 6).
const TIER_FROM = [1.6, 2.2, 2.8, 3.4, 4.1, 4.8];
export function gameTier({ overall }) {
  return TIER_FROM.filter((from) => overall >= from).length;
}

// What the game the chart came from says about a part (song.ini `diff_*`, 0 to
// 6): one number for all its difficulties.
const TIERS = {
  guitar: ["diff_guitar"], bass: ["diff_bass"], vocals: ["diff_vocals"],
  drums: ["diff_drums", "diff_drums_real"],
};
export function originalTier(take, part, tiers) {
  if (take?.source !== "imported-chart") return null;
  return TIERS[part]?.map((key) => tiers?.[key]).find(Number.isInteger) ?? null;
}
