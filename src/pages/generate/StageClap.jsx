import { I } from "../../icons.jsx";
import { t } from "../../i18n/index.js";

// The clap on every note (see useHitClap), a key in the stage's top right
// corner. It sits at the end of the row, where the speed and the stems
// open away from it, and its volume opens under it, so nothing ever moves.
export default function StageClap({ clap }) {
  return (
    <div className={"stage-clap" + (clap.disabled ? " is-off" : "")}>
      <button
        type="button"
        className={"stage-clap-key" + (clap.on ? " on" : "")}
        onClick={clap.toggle}
        disabled={clap.disabled}
        aria-pressed={clap.on}
        aria-label={t("Clap")}
        title={t("Clap on every note while it plays (M)")}
      >
        <I.clap aria-hidden="true" />
      </button>
      <div className="stage-clap-volume">
        <label className="volume-control" title={t("Clap volume")}>
          <I.volume aria-hidden="true" />
          <input
            className="volume-slider"
            type="range"
            min={0.05}
            max={1}
            step={0.05}
            value={clap.volume}
            onChange={(e) => clap.setVolume(Number(e.target.value))}
            // Let go of the slider, so the editor's keys work again.
            onPointerUp={(e) => e.currentTarget.blur()}
            disabled={clap.disabled}
            aria-label={t("Clap volume")}
          />
        </label>
      </div>
    </div>
  );
}
