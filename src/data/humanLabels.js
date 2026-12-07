import labels from "../../config/human-labels.json" with { type: "json" };
import { t } from "../i18n/index.js";

export const COMPONENT_LABELS = Object.freeze({ ...(labels.components || {}) });
export const GENERATOR_LABELS = Object.freeze({ ...(labels.generators || {}) });
export const STATUS_LABELS = Object.freeze({ ...(labels.statuses || {}) });

// A model's name as it's shown. Names are stored in English (the engine's
// manifest, saved takes); the part words in them are translated here. Older
// takes stored the first model as plain "Fretformer".
const MODEL_NAMES = {
  Fretformer: () => "Fretformer 1",
  "Fretformer 3 Guitar": () => t("Fretformer 3 Guitar"),
  "Fretformer 3 Bass": () => t("Fretformer 3 Bass"),
  "Fretformer 3 Drums": () => t("Fretformer 3 Drums"),
  "Vocals Small": () => t("Vocals Small"),
  "Vocals Large": () => t("Vocals Large"),
};

export function modelLabel(label) {
  const name = String(label || "");
  return MODEL_NAMES[name]?.() || name;
}
