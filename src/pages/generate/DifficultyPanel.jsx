import { useEffect, useRef, useState } from "react";
import { DifficultyLine } from "../../components/DifficultyLine.jsx";
import { formatRating, originalTier, skillOf, skillsOf } from "../../data/chartDifficulty.js";
import { I } from "../../icons.jsx";
import { t } from "../../i18n/index.js";
import { takeTitle } from "./takeNames.js";
import { COMPARE_LANE_COLORS, fmtTime } from "./useGenerateProject.js";

const HELP = () => t("Estimated from the notes: how much time your hands or voice need against how much the chart gives them. Most charts land between 2 and 6.");

// A take's difficulty, opened beside its card: where in the song it's hard and
// why. With takes on stage for compare, one line for each of them. An imported
// take is rated like the rest; `tiers` has the number its chart came with.
export default function DifficultyPanel({ take, ratingOf, tiers = null, compared = [], duration: songDuration = 0, highwayRef, showing, onClose }) {
  const [hover, setHover] = useState(null); // seconds
  const playhead = useRef(null);
  const rate = (takes) => takes
    .map((item, index) => ({ take: item, rating: ratingOf(item), color: COMPARE_LANE_COLORS[index % COMPARE_LANE_COLORS.length] }))
    .filter((item) => item.rating);
  const onStage = rate(compared.filter(Boolean));
  const many = onStage.length > 1;
  const rated = many ? onStage : rate([take]);
  const first = rated[0]?.rating || null;
  // Takes of old projects don't say how long their song is.
  const duration = songDuration || Math.max(0, ...rated.map(({ rating }) => rating.line.length * rating.step));
  const original = originalTier(take, first?.part, tiers);

  useEffect(() => {
    if (!showing || !duration) return undefined;
    let frame = 0;
    const tick = () => {
      const at = highwayRef?.current?.getTime?.() || 0;
      if (playhead.current) playhead.current.style.left = `${Math.min(1, Math.max(0, at / duration)) * 100}%`;
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [showing, duration, highwayRef]);

  const seek = (seconds) => highwayRef?.current?.seek?.(Math.max(0, seconds));
  const playHardest = () => {
    seek(first.peakSpan[0] - 2);
    highwayRef?.current?.play?.();
  };
  const pointOf = (rating) => Math.floor(hover / rating.step);
  const here = hover != null && !many ? skillOf(first, first.made[pointOf(first)]) : null;
  // The tallest bar stays clear of the flag above it.
  const top = Math.max(4, ...rated.map(({ rating }) => Math.max(...rating.line) * 1.2));
  const flagLeft = first.peakSpan[1] / duration > 0.75;
  // Takes of different parts have their own skills, so they have no shared bars.
  const sameSkills = rated.every(({ rating }) => skillsOf(rating) === skillsOf(first));
  const skillTop = Math.max(4, ...rated.flatMap(({ rating }) => Object.values(rating.axes)));
  const pointAt = (event) => {
    const box = event.currentTarget.getBoundingClientRect();
    return Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * duration;
  };

  return (
    <div className="diff-panel">
      <div className="diff-head">
        <strong>{t("Difficulty")}</strong>
        {many ? (
          <span className="diff-takes">
            {rated.map((item) => (
              <span key={item.take.id} style={{ "--lane": item.color }} title={takeTitle(item.take)}>
                <i>{item.take.badge}</i>
                <b>{formatRating(item.rating.overall)}</b>
              </span>
            ))}
          </span>
        ) : <span className="diff-why">{t("Mostly {skill}", { skill: t(skillOf(first, first.dominant)?.label || "").toLowerCase() })}</span>}
        {!many && original != null && (
          <span className="diff-why" title={t("The difficulty this chart came with, from 0 to 6")}>{t("The original says {tier}", { tier: original })}</span>
        )}
        <i className="help-dot" title={HELP()} aria-label={HELP()} role="img">?</i>
        {hover != null && (
          <span className="diff-read">
            <em>{fmtTime(hover)}</em>
            {rated.map((item) => <b key={item.take.id} style={many ? { color: item.color } : undefined}>{formatRating(item.rating.line[pointOf(item.rating)] || 0)}</b>)}
            {here && <><i style={{ "--skill": here.color }} aria-hidden="true" />{t(here.label)}</>}
          </span>
        )}
        <button type="button" className="diff-close" onClick={onClose} title={t("Close")} aria-label={t("Close")}><I.close /></button>
      </div>

      <div className="diff-over">
        <div
          className="diff-plot"
          role="img"
          aria-label={t("Difficulty over the song")}
          onPointerMove={(e) => setHover(pointAt(e))}
          onPointerLeave={() => setHover(null)}
          onClick={(e) => seek(pointAt(e))}
        >
          <DifficultyLine items={rated} duration={duration} top={top} compare={many} peak={!many} />
          <span className="diff-playhead" ref={playhead} aria-hidden="true" />
        </div>
        {!many && duration > 0 && (
          <button
            type="button"
            className={"diff-hardest" + (flagLeft ? " is-left" : "")}
            style={flagLeft
              ? { right: `calc(${100 - (first.peakSpan[1] / duration) * 100}% - 3px)` }
              : { left: `calc(${(first.peakSpan[0] / duration) * 100}% - 3px)` }}
            onClick={playHardest}
            title={t("Play the hardest part")}
          >
            <I.play /> {t("Hardest")}
          </button>
        )}
      </div>

      <div className="diff-skills">
        {sameSkills ? skillsOf(first).map((skill) => (
          <div key={skill.id} className="diff-skill" style={{ "--skill": skill.color }}>
            <span>{t(skill.label)}</span>
            <span className="diff-bars">
              {rated.map((item) => (
                <i key={item.take.id} style={many ? { "--skill": item.color } : undefined}>
                  <u style={{ width: `${(item.rating.axes[skill.id] / skillTop) * 100}%` }} />
                </i>
              ))}
            </span>
            <b>{many ? "" : formatRating(first.axes[skill.id])}</b>
          </div>
        )) : <p>{t("These parts use different skills.")}</p>}
      </div>
    </div>
  );
}
