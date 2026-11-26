import { msg } from "../i18n/index.js";
import { PART_IDS, PART_INFO } from "../../shared/partTracks.js";

// How Settings and the model picker present the engine's generators. A family
// is one download (its catalog pack): its generator drafts charts (Generate),
// and its inpaint generator, when it has one, rewrites picked bars (Inpaint).
export const MODEL_FAMILIES = Object.freeze([
  Object.freeze({
    id: "fretformer-2",
    label: "Fretformer 2",
    badge: "2",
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
    about: msg("Faster, less accurate."),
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
    shortLabel: "Inpaint",
    generatorId: "autochart.fretformer.v2-inpaint-onnx",
  }),
]);

// Settings groups models by generation; a folded group shows its boxes only
// on request. A box holds the model lines that go together: Fretformer 3 starts
// guitar, bass and drums. Fretformer 3 and the vocals models have no download
// pack, so they show only the status of the files already on the computer.
const family = (id) => MODEL_FAMILIES.find((item) => item.id === id);
// `name` is the text shown (translated where it's drawn); `label` the model's
// full name for titles.
const line = (id, name, badge, generatorId, extra = {}) => Object.freeze({
  id, name, label: name, badge, generatorId, ...extra,
});
const f3 = (id, name, badge, generatorId, extra) =>
  line(id, name, badge, generatorId, { label: `Fretformer 3 ${name}`, ...extra });

export const MODEL_GENERATIONS = Object.freeze([
  Object.freeze({
    id: "fretformer-3",
    label: "Fretformer 3",
    info: msg("Drafts the whole song at once, then redraws the bars it's least sure of."),
    recommended: true,
    boxes: Object.freeze([Object.freeze({
      id: "fretformer-3",
      label: "Fretformer 3",
      // Its parts sit side by side.
      across: true,
      lines: Object.freeze([
        f3("fretformer-3-guitar", "Guitar", "G", "autochart.fretformer.v3-draft-onnx"),
        // The only bass and drums models: nothing to pick.
        f3("fretformer-3-bass", "Bass", "B", "autochart.fretformer.v3-bass-onnx", { fixed: true }),
        f3("fretformer-3-drums", "Drums", "D", "autochart.fretformer.v3-drums-onnx", { fixed: true }),
      ]),
    })]),
  }),
  Object.freeze({
    id: "fretformer-2",
    label: "Fretformer 2",
    info: msg("Writes charts note by note. Guitar only."),
    folded: true,
    boxes: Object.freeze([
      Object.freeze({ id: "fretformer-2", lines: Object.freeze([family("fretformer-2")]) }),
      Object.freeze({ id: "fretformer-2-fill-in", lines: Object.freeze([BETA_MODELS[0]]) }),
      Object.freeze({ id: "fretformer-2-lite", lines: Object.freeze([family("fretformer-2-lite")]) }),
    ]),
  }),
  Object.freeze({
    id: "fretformer-1",
    label: "Fretformer 1",
    folded: true,
    boxes: Object.freeze([Object.freeze({ id: "fretformer-1", lines: Object.freeze([family("fretformer-1")]) })]),
  }),
  // Its own pick, apart from the chart models.
  Object.freeze({
    id: "vocals",
    label: "Vocals",
    info: msg("Hears the singer and writes notes with words. Reads lyrics you paste."),
    part: "vocals",
    boxes: Object.freeze([Object.freeze({
      id: "vocals",
      across: true,
      lines: Object.freeze([
        line("vocals-large", msg("Large"), "L", "autochart.fretformer.v3-vocals-large-onnx", { label: "Vocals Large" }),
        line("vocals-small", msg("Small"), "S", "autochart.fretformer.v3-vocals-small-onnx", { label: "Vocals Small" }),
      ]),
    })]),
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

// Where a part's model pick is remembered in this browser. Picking a vocals
// model in Settings clears it, so the new default applies.
export const partPickKey = (part) => `autochart.partModel.${part}`;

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
// wording. Vocals have no Inpaint: their middle tab is Lyrics (a take from
// timed lyrics), their Edit tab the lyrics editor.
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
    emptyStage: msg("This song has no vocals. Import a song with a notes.mid to see them."),
    compareName: msg("Vocals · {take}"),
  },
};
export const PARTS = PART_IDS.map((id) => ({ id, ...PART_INFO[id], ...PART_TEXT[id] }));
export const PART_BY_ID = Object.fromEntries(PARTS.map((part) => [part.id, part]));
