import { formatRating, METER_STEPS, skillOf } from "../data/chartDifficulty.js";
import { t } from "../i18n/index.js";

export function ratingTitle(rating) {
  if (!rating) return t("Difficulty: not rated");
  return t("Difficulty {score}, mostly {skill}", {
    score: formatRating(rating.overall),
    skill: t(skillOf(rating, rating.dominant)?.label || "").toLowerCase(),
  });
}

// The ring's arcs, from its top, going clockwise.
const RADIUS = 16.5;
const ARC = 360 / METER_STEPS;
const GAP = 25; // degrees, round caps included
const ARCS = Array.from({ length: METER_STEPS }, (_, index) => {
  const point = (degrees) => {
    const at = ((degrees - 90) * Math.PI) / 180;
    return `${(20 + RADIUS * Math.cos(at)).toFixed(2)} ${(20 + RADIUS * Math.sin(at)).toFixed(2)}`;
  };
  return `M${point(index * ARC + GAP / 2)}A${RADIUS} ${RADIUS} 0 0 1 ${point((index + 1) * ARC - GAP / 2)}`;
});

function Lap({ score, className }) {
  return ARCS.map((d, index) => {
    const part = Math.min(1, score - index);
    if (part < 0.08) return null;
    return <path key={index} d={d} className={className} pathLength="1" strokeDasharray={part < 1 ? `${part} 2` : undefined} />;
  });
}

/**
 * A ring that fills with a chart's difficulty, an arc for each point, with the
 * score inside. Past a full ring a second lap goes over it in red.
 */
export default function DifficultyRing({ rating }) {
  const score = rating?.overall || 0;
  return (
    <span className={"diff-ring" + (rating ? "" : " is-empty")} aria-hidden="true">
      <svg viewBox="0 0 40 40">
        {ARCS.map((d, index) => <path key={index} d={d} />)}
        <Lap score={score} className="on" />
        {score > METER_STEPS && <Lap score={score - METER_STEPS} className="over" />}
      </svg>
      <b>{formatRating(rating?.overall)}</b>
    </span>
  );
}
