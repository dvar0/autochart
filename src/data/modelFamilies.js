import { t } from "../i18n/index.js";

// How Settings and the model picker present the engine's generators. A family
// is one download (its catalog pack): its generator drafts charts (Generate),
// and its inpaint generator, when it has one, rewrites picked bars (Inpaint).
export const MODEL_FAMILIES = Object.freeze([
  Object.freeze({
    id: "fretformer-2",
    label: "Fretformer 2",
    badge: "2",
    recommended: true,
    get about() { return t("Writes charts. Comes with Inpaint."); },
    shortLabel: "Fretformer 2",
    generatorId: "autochart.fretformer.v2-onnx",
    inpaintGeneratorId: "autochart.fretformer.v2-inpaint-onnx",
    packId: "fretformer-2",
    // What the browser version downloads for Generate (the Inpaint model is extra).
    downloadMb: 500,
  }),
  Object.freeze({
    id: "fretformer-1",
    label: "Fretformer 1",
    badge: "1",
    get about() { return t("The first model. Writes charts."); },
    shortLabel: "Fretformer 1",
    generatorId: "autochart.fretformer.v1-onnx",
    packId: "standard-onnx",
    // Not in the browser version.
    desktopOnly: true,
  }),
  Object.freeze({
    id: "fretformer-2-lite",
    label: "Fretformer 2 Lite",
    badge: "L",
    experimental: true,
    get about() { return t("Skips stem separation, so it's faster but less accurate."); },
    shortLabel: "Lite",
    generatorId: "autochart.fretformer.v2-lite-onnx",
    inpaintGeneratorId: "autochart.fretformer.v2-lite-onnx",
    packId: "fretformer-2-lite",
    downloadMb: 555,
  }),
]);

// Models that come with a family's download and normally only redo picked
// bars. With the "fillInDrafts" setting on they can also write whole charts,
// offered as Beta.
export const BETA_MODELS = Object.freeze([
  Object.freeze({
    id: "fretformer-2-fill-in",
    label: "Inpaint",
    badge: "I",
    familyId: "fretformer-2",
    get about() { return t("Redoes the parts you pick."); },
    shortLabel: "Inpaint",
    generatorId: "autochart.fretformer.v2-inpaint-onnx",
  }),
]);

export const CATALOG_DEFAULT_GENERATOR_ID = "autochart.fretformer.v2-onnx";

// Fretformer 1 was the only model before 0.2.0, so a project having it saved
// wasn't a choice: those projects follow the default unless it was picked.
export function savedGeneratorChoice(generation) {
  const id = generation?.generatorId || "";
  return id === "autochart.fretformer.v1-onnx" && !generation.modelPicked ? "" : id;
}

const BETA_GENERATOR_IDS = new Set(BETA_MODELS.map((model) => model.generatorId));

export function isBetaGenerator(generatorId) {
  return BETA_GENERATOR_IDS.has(generatorId);
}

// Generators marked availability "installed" (Lite, Fretformer v1) are offered
// only once their model folder is present; every other generator is always listed.
// Beta drafting models are offered only while the "fillInDrafts" setting is on.
// Drum and bass models chart another part: the guitar picker leaves them out.
export function generatorPart(generator) {
  return generator?.capabilities?.instrument || "guitar";
}

export function selectableGeneratorsFrom(generators = [], preferences = {}) {
  return generators.filter((generator) =>
    generatorPart(generator) === "guitar"
    && (generator.availability !== "installed" || generator.setup?.ready)
    && (preferences.fillInDrafts || !isBetaGenerator(generator.id)));
}

// Another part's model ("drums", "bass"): the first one that can run, else the first one.
export function partGeneratorFrom(generators = [], part) {
  const models = generators.filter((generator) => generatorPart(generator) === part);
  return models.find((generator) => generator.setup?.ready) || models[0] || null;
}

// The generator new projects start on: the user's pick while it is usable, then
// the catalog default even before it's downloaded (Generate offers the download),
// then any downloaded generator.
export function defaultGeneratorIdFrom(generators = [], preferences = {}) {
  const usable = selectableGeneratorsFrom(generators, preferences);
  const ready = usable.filter((generator) => generator.setup?.ready);
  const preferred = preferences.defaultGeneratorId;
  if (preferred && usable.some((generator) => generator.id === preferred)) return preferred;
  const catalogDefault = usable.find((generator) => generator.id === CATALOG_DEFAULT_GENERATOR_ID);
  if (catalogDefault && catalogDefault.setup?.status !== "unsupported") return CATALOG_DEFAULT_GENERATOR_ID;
  if (ready.length) return ready[0].id;
  return usable[0]?.id || CATALOG_DEFAULT_GENERATOR_ID;
}
