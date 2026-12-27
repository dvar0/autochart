import DifficultyRing, { ratingTitle } from "../components/DifficultyRing.jsx";
import { DIFF } from "../data/difficultyMetadata.js";
import { PARTS } from "../data/modelFamilies.js";
import { t, tn } from "../i18n/index.js";
import { useSavedRatings } from "../services/ratings.js";
import { PartIcon } from "./generate/parts.jsx";
import { takeTitle } from "./generate/takeNames.js";

const ORDER = ["easy", "medium", "hard", "expert"];
const LETTERS = { easy: "E", medium: "M", hard: "H", expert: "X" };

function takeSummary(take) {
  const count = Math.round(Number(take.meta?.noteCount ?? take.noteCount) || 0);
  return [takeTitle(take), count ? tn(count, "{count} note", "{count} notes") : ""].filter(Boolean).join(" · ");
}

/**
 * The Library panel's final chart: a row for each instrument, a column for each
 * difficulty, and how hard the take in each is. Vocals are one chart, so they
 * have one ring.
 *
 * @param {object} props
 * @param {object} props.record the song, as the Library lists it
 * @param {Record<string, Record<string, object>>} props.slots part -> difficulty -> its take
 */
export default function FinalChart({ record, slots }) {
  const ratingOf = useSavedRatings(record, [...new Set(PARTS.flatMap(({ id }) => Object.values(slots[id]).filter(Boolean).map((take) => take.id)))]);
  return (
    <section className="final-grid">
      <div className="final-grid-head">
        <span className="rail-label">{t("Final chart")}</span>
        {ORDER.map((id) => {
          const used = PARTS.some((part) => part.id !== "vocals" && slots[part.id][id]);
          return <span key={id} className={`final-key tone-${DIFF[id].color}` + (used ? " on" : "")} title={DIFF[id].name}>{LETTERS[id]}</span>;
        })}
      </div>
      {PARTS.map((part) => {
        const own = slots[part.id];
        const single = part.id === "vocals";
        const top = [...ORDER].reverse().map((id) => own[id]).find(Boolean);
        return (
          <div key={part.id} className={"final-row" + (top ? " filled" : "")}>
            <PartIcon part={part.id} />
            <span className="final-name">{t(part.label)}</span>
            {ORDER.map((id) => {
              const take = single ? id === "expert" && top : own[id];
              return (
                <span key={id} className="final-cell" title={take ? `${takeSummary(take)}\n${ratingTitle(ratingOf(take))}` : undefined}>
                  {take ? <DifficultyRing rating={ratingOf(take)} /> : (!single || id === "expert") && <i />}
                </span>
              );
            })}
          </div>
        );
      })}
    </section>
  );
}
