import { useEffect, useRef } from "react";
import { generationPresetsFor } from "../../data/generationSettings.js";
import { PART_BY_ID } from "../../data/modelFamilies.js";
import { I } from "../../icons.jsx";
import { t } from "../../i18n/index.js";
import {
  queuePartGenerator,
  queuePartStyle,
  setQueuePartSettings,
  setQueuePartStyle,
} from "../../services/generationQueue.js";
import StyleFader, { KNOB_COLORS } from "../generate/StyleFader.jsx";

export default function PartSettingsPopover({ part, queue, anchor = null, onClose }) {
  const ref = useRef(null);
  const cfg = queue.settings.parts[part];
  const generator = queuePartGenerator(part, queue);
  const running = queue.running;
  const hasSampling = generator?.capabilities?.sampling !== false;
  const hasKnobs = Boolean(generator?.capabilities?.descriptorKnobs);
  const style = queuePartStyle(part, queue);
  const allAuto = style.every(({ value }) => value === "auto");

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    // The control that opened it toggles it itself.
    const onPointer = (event) => {
      if (ref.current?.contains(event.target) || anchor?.contains(event.target)) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [anchor, onClose]);

  return (
    <div
      className="q-pop q-part-pop"
      ref={ref}
      role="dialog"
      aria-label={t("{part} settings", { part: t(PART_BY_ID[part].label) })}
    >
      <div className="q-pop-head">
        <h4>{t("{part} settings", { part: t(PART_BY_ID[part].label) })}</h4>
        <button type="button" className="q-pop-close" onClick={onClose} aria-label={t("Close")}>
          <I.close />
        </button>
      </div>

      <div className="q-part-pop-body">
        {hasSampling && (
          <div className="preset-grid" role="group" aria-label={t("Sampling")}>
            {generationPresetsFor(part).map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={cfg.presetId === preset.id ? "active" : ""}
                onClick={() => setQueuePartSettings(part, { presetId: preset.id })}
                disabled={running}
                aria-pressed={cfg.presetId === preset.id}
                title={t(preset.summary)}
              >
                <b>{t(preset.name)}</b>
              </button>
            ))}
          </div>
        )}

        {hasKnobs && style.length > 0 && (
          <div className="queue-style style-field">
            <div className="field-line">
              <span className="queue-style-label">{t("Style")}</span>
              <button
                type="button"
                className="field-link"
                onClick={() => setQueuePartStyle(part, null)}
                disabled={running || allAuto}
              >
                {t("All auto")}
              </button>
            </div>
            <div className="style-faders" style={{ "--knob-count": style.length }}>
              {style.map(({ knob, value }, index) => (
                <StyleFader
                  key={knob.id}
                  knob={knob}
                  color={KNOB_COLORS[index % KNOB_COLORS.length]}
                  raw={value}
                  disabled={running}
                  onChange={(next) => setQueuePartStyle(part, knob.key, next)}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
