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
    about: msg("Writes charts note by note."),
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
    about: msg("Original chart model."),
    shortLabel: "Fretformer 1",
    generatorId: "autochart.fretformer.v1-onnx",
    packId: "standard-onnx",
    // Not in the browser version.
    desktopOnly: true,
  }),
  Object.freeze({
    id: "fretformer-2-lite",
    label: "Fretformer 2 Lite",
    badge: "2L",
    experimental: true,
    about: msg("Faster, less accurate."),
    shortLabel: "Fretformer 2 Lite",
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
    label: "Fretformer 2 Inpaint",
    badge: "2I",
    familyId: "fretformer-2",
    shortLabel: "Fretformer 2 Inpaint",
    generatorId: "autochart.fretformer.v2-inpaint-onnx",
  }),
]);

// Settings groups models by instrument; a folded box shows its lines only on
// request. A box holds the model lines that sit together (Fretformer 3's bass
// and drums side by side). Each line names its download pack (packId); the
// browser version downloads each line on its own, downloadMb being what it
// downloads. A line marked desktopOnly (Vocals Large) is too big for browser
// memory, so the web app never offers it.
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
    id: "guitar",
    label: msg("Guitar"),
    boxes: Object.freeze([
      Object.freeze({
        id: "fretformer-3",
        lines: Object.freeze([
          line("fretformer-3-guitar", msg("Fretformer 3"), "3", "autochart.fretformer.v3-guitar-onnx", {
            label: "Fretformer 3 Guitar",
            about: msg("Drafts the whole song at once"),
            recommended: true,
            packId: "fretformer-3-guitar",
            downloadMb: 800,
          }),
        ]),
      }),
      Object.freeze({
        id: "older-guitar",
        label: msg("Older guitar models"),
        folded: true,
        lines: Object.freeze([family("fretformer-2"), BETA_MODELS[0], family("fretformer-2-lite"), family("fretformer-1")]),
      }),
    ]),
  }),
  // The only bass and drums models: nothing to pick.
  Object.freeze({
    id: "bass-drums",
    label: msg("Bass & Drums"),
    boxes: Object.freeze([Object.freeze({
      id: "fretformer-3-parts",
      // Its parts sit side by side.
      across: true,
      lines: Object.freeze([
        f3("fretformer-3-bass", msg("Bass"), "B", "autochart.fretformer.v3-bass-onnx", { fixed: true, about: msg("Fretformer 3"), packId: "fretformer-3-bass", downloadMb: 680 }),
        f3("fretformer-3-drums", msg("Drums"), "D", "autochart.fretformer.v3-drums-onnx", { fixed: true, about: msg("Fretformer 3 · Pro Drums"), packId: "fretformer-3-drums", downloadMb: 760 }),
      ]),
    })]),
  }),
  // Its own pick, apart from the chart models.
  Object.freeze({
    id: "vocals",
    label: msg("Vocals"),
    beta: true,
    info: msg("Hears the singer and writes notes with words. Reads lyrics you paste."),
    part: "vocals",
    boxes: Object.freeze([Object.freeze({
      id: "vocals",
      across: true,
      lines: Object.freeze([
        line("vocals-small", msg("Small"), "S", "autochart.fretformer.v3-vocals-small-onnx", { label: "Vocals Small", about: msg("Faster, smaller"), packId: "vocals-small", downloadMb: 1950 }),
        line("vocals-large", msg("Large"), "L", "autochart.fretformer.v3-vocals-large-onnx", { label: "Vocals Large", about: msg("More accurate"), packId: "vocals-large", downloadMb: 2930, desktopOnly: true }),
      ]),
    })]),
  }),
]);

export const CATALOG_DEFAULT_GENERATOR_ID = "autochart.fretformer.v3-guitar-onnx";
// The inpaint model a take falls back to when it has none of its own.
export const DEFAULT_INPAINT_GENERATOR_ID = MODEL_FAMILIES[0].inpaintGeneratorId;

// Fretformer 1 (before 0.2.0) and Fretformer 2 were the defaults before
// Fretformer 3, so a project having either saved wasn't necessarily a choice:
// those projects follow the new default unless the model was picked.
export function savedGeneratorChoice(generation) {
  const id = generation?.generatorId || "";
  return (id === "autochart.fretformer.v1-onnx" || id === "autochart.fretformer.v2-onnx") && !generation.modelPicked ? "" : id;
}

// The picks a removal has to move: one that named the model that left goes to
// another model of the same group that can run now, newest first. With none
// ready the pick stays as it is (Generate offers its download in place).
// `picks` is what Settings shows as picked before the removal (an empty saved
// pick still names a model); `removed` is the family or generation line that
// was taken away. The result is the settings to change ({} when nothing has to
// move).
export function pickAfterRemoval(removed, settings = {}, generators = [], picks = {}) {
  const removedIds = new Set([removed?.generatorId, removed?.inpaintGeneratorId].filter(Boolean));
  const ready = (generatorId) => Boolean(generators.find((generator) => generator.id === generatorId)?.setup?.ready);
  const patch = {};
  for (const group of MODEL_GENERATIONS) {
    const pickKey = group.part ? "defaultVocalsGeneratorId" : "defaultGeneratorId";
    if (!removedIds.has(picks[pickKey] || settings[pickKey])) continue;
    const next = group.boxes
      .flatMap((box) => box.lines)
      .find((line) => !line.fixed
        && line.packId !== removed?.packId
        && !removedIds.has(line.generatorId)
        && ready(line.generatorId)
        && (!isBetaGenerator(line.generatorId) || settings.fillInDrafts));
    if (next) patch[pickKey] = next.generatorId;
  }
  return patch;
}

// The downloadable model (its catalog pack) behind a generator: a family's
// draft or inpaint generator, or one of the generation lines that carries a
// packId (Fretformer 3's parts, the vocals models). Generate offers this
// download when the generator's model isn't on this computer yet.
export function downloadableModelForGenerator(generatorId) {
  if (!generatorId) return null;
  const family = MODEL_FAMILIES.find((item) => item.generatorId === generatorId || item.inpaintGeneratorId === generatorId);
  if (family) return family;
  for (const group of MODEL_GENERATIONS) {
    for (const box of group.boxes) {
      for (const line of box.lines) {
        if (line.packId && (line.generatorId === generatorId || line.inpaintGeneratorId === generatorId)) return line;
      }
    }
  }
  return null;
}

// Lookup by family id, generation line id, or pack id (used by What's new).
export function downloadableModelById(id) {
  if (!id) return null;
  const family = MODEL_FAMILIES.find((item) => item.id === id || item.packId === id);
  if (family) return family;
  for (const group of MODEL_GENERATIONS) {
    for (const box of group.boxes) {
      for (const item of box.lines) {
        if (item.packId && (item.id === id || item.packId === id)) return item;
      }
    }
  }
  return null;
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
// then any downloaded generator. An engine can name its own catalog default
// (preferences.catalogDefaultGeneratorId: the browser version's is Fretformer 3).
export function defaultGeneratorIdFrom(generators = [], preferences = {}) {
  const usable = selectableGeneratorsFrom(generators, preferences);
  const ready = usable.filter((generator) => generator.setup?.ready);
  const preferred = preferences.defaultGeneratorId;
  if (preferred && usable.some((generator) => generator.id === preferred)) return preferred;
  const catalogId = preferences.catalogDefaultGeneratorId || CATALOG_DEFAULT_GENERATOR_ID;
  const catalogDefault = usable.find((generator) => generator.id === catalogId);
  if (catalogDefault && catalogDefault.setup?.status !== "unsupported") return catalogId;
  if (ready.length) return ready[0].id;
  return usable[0]?.id || catalogId;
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
    emptyStage: msg("Generate vocals to preview them."),
    compareName: msg("Vocals · {take}"),
  },
};
export const PARTS = PART_IDS.map((id) => ({ id, ...PART_INFO[id], ...PART_TEXT[id] }));
export const PART_BY_ID = Object.fromEntries(PARTS.map((part) => [part.id, part]));
