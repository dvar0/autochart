import { msg, t } from "../i18n/index.js";
import { PART_IDS, PART_INFO } from "../../shared/partTracks.js";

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
// The inpaint model a take falls back to when it has none of its own.
export const DEFAULT_INPAINT_GENERATOR_ID = MODEL_FAMILIES[0].inpaintGeneratorId;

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

// Whether a part has an Inpaint tab: some generator that charts the part
// says it can redo bars (capabilities.inpaint).
export function partCanInpaint(generators = [], part = "guitar") {
  return generators.some((generator) => generator.capabilities?.inpaint && generatorPart(generator) === part);
}

// The models a person can pick for another part ("drums", "bass", "vocals"):
// every one that can run, or the first one when none can, so the part still
// names a model to download.
export function partGeneratorChoices(generators = [], part) {
  const models = generators.filter((generator) => generatorPart(generator) === part);
  const usable = models.filter((generator) => generator.availability !== "installed" || generator.setup?.ready);
  return usable.length ? usable : models.slice(0, 1);
}

// Another part's model: the picked one while it can be chosen, else the first
// one that can run, else the first one.
export function partGeneratorFrom(generators = [], part, pickedId = "") {
  const choices = partGeneratorChoices(generators, part);
  return choices.find((generator) => generator.id === pickedId)
    || choices.find((generator) => generator.setup?.ready)
    || choices[0] || null;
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

// The parts of a song a person can chart. Each part has its own takes and
// its own final slots; the song (audio, stems, beat map, export) is shared.
// What varies by part is in PART_INFO (shared/partTracks.js); this adds the
// wording. Vocals have no Inpaint; their Edit tab is the lyrics editor.
const PART_TEXT = {
  guitar: {
    label: msg("Guitar"),
    generate: msg("Generate chart"),
    emptyStage: msg("Generate a chart to preview it."),
  },
  drums: {
    label: msg("Drums"),
    generate: msg("Generate drums"),
    noModel: msg("No drum model"),
    noModelInstalled: msg("No drum model is installed."),
    noInpaint: msg("Drums can't be inpainted yet"),
    emptyStage: msg("Generate drums to preview them."),
    compareName: msg("Drums · {take}"),
  },
  bass: {
    label: msg("Bass"),
    generate: msg("Generate bass"),
    noModel: msg("No bass model"),
    noModelInstalled: msg("No bass model is installed."),
    noInpaint: msg("Bass can't be inpainted yet"),
    emptyStage: msg("Generate bass to preview it."),
    compareName: msg("Bass · {take}"),
  },
  vocals: {
    label: msg("Vocals"),
    generate: msg("Generate vocals"),
    noModel: msg("No vocals model"),
    noModelInstalled: msg("No vocals model is installed."),
    noInpaint: msg("Vocals can't be inpainted yet"),
    emptyStage: msg("This song has no vocals. Import a song with a notes.mid to see them."),
    compareName: msg("Vocals · {take}"),
  },
};
export const PARTS = PART_IDS.map((id) => ({ id, ...PART_INFO[id], ...PART_TEXT[id] }));
export const PART_BY_ID = Object.fromEntries(PARTS.map((part) => [part.id, part]));
