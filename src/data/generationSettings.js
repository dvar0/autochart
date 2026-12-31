// Generation settings for Fretformer.
//
// The transcriber replaces the old three-model V1 stack (V24 placement +
// V51 patterns + V42 motif copy) with a single audio-to-sequence model, so
// the controls collapse to what the model actually exposes: a difficulty
// condition (the DIFF prefix token) and sampling (temperature / top-p / seed).
// No decode-time logit surgery by design — if the distribution is wrong, the
// model is wrong.
//
// Fretformer exposes five optional style controls — speed, chords, technique,
// movement, and repetition — plus guidance for controls set away from auto.
// The six-stem models were trained on a second knob set (speed, chords, HOPOs,
// taps, movement); each generator lists its knobs in capabilities.descriptorKnobs.

import { GENERATOR_LABELS } from "./humanLabels.js";
import { msg, t } from "../i18n/index.js";
import {
  DEFAULT_GUIDANCE_SCALE,
  DEFAULT_TRANSCRIBER_SETTINGS,
  DESCRIPTOR_KNOB_MAX,
  DRUM_FLAG_NAMES,
  MD_TIMING_DETECTOR,
  NPS_MAX,
  NPS_MIN,
  NPS_STEP,
  SOURCE_CHART_TIMING_DETECTOR,
  booleanValue,
  numberValue,
  plainObject,
  resolveDescriptorKnob,
  resolveDrumFlag,
  resolveNps,
} from "../../engine/lib/transcriberSettings.mjs";

export {
  DEFAULT_GUIDANCE_SCALE,
  DESCRIPTOR_KNOB_MAX,
  NPS_MAX,
  NPS_MIN,
  NPS_STEP,
  resolveNps as resolveNpsControl,
};

export const DEFAULT_GENERATOR_ID = "autochart.fretformer.v1-onnx";

// `ends` label the two extremes of the 0..6 bin scale. They describe the bins
// only — "auto" is a separate category (see resolveDescriptorKnobValue) and
// never sits anywhere on this scale.
export const DESCRIPTOR_KNOBS = [
  { id: "speed", key: "knobSpeed", name: msg("Density"), hint: msg("notes per second"), compact: "Dn", ends: [msg("sparse"), msg("dense")] },
  { id: "chords", key: "knobChords", name: msg("Chords"), hint: msg("chord share"), compact: "Ch", ends: [msg("singles"), msg("chords")] },
  { id: "technique", key: "knobTechnique", name: msg("Technique"), short: msg("Tech"), hint: msg("hopos and taps"), compact: "Tq", ends: [msg("plain"), msg("taps")] },
  { id: "movement", key: "knobMovement", name: msg("Movement"), short: msg("Move"), hint: msg("fret travel"), compact: "Mv", ends: [msg("narrow"), msg("wide")] },
  { id: "repetition", key: "knobRepetition", name: msg("Repetition"), short: msg("Repeat"), hint: msg("riff reuse"), compact: "Rp", ends: [msg("varied"), msg("repeats")] },
];

// The drum model's prompt flags, in the order the rail shows them: the
// control's key, its label, and how a take's name says each fixed state.
export const DRUM_FLAG_FIELDS = [
  { name: "dyn", key: "flagDyn", label: msg("Ghost notes & accents"), on: msg("Ghost notes on"), off: msg("No ghost notes"), compact: { on: "Dyn", off: "NoDyn" } },
  { name: "fill", key: "flagFill", label: msg("Fills"), on: msg("Fills on"), off: msg("No fills"), compact: { on: "Fill", off: "NoFill" } },
  { name: "roll", key: "flagRoll", label: msg("Rolls & swells"), on: msg("Rolls on"), off: msg("No rolls"), compact: { on: "Roll", off: "NoRoll" } },
];

// Knobs the six-stem models have: v1's Technique split into HOPOs and taps.
const V2_ONLY_DESCRIPTOR_KNOBS = [
  { id: "hopos", key: "knobHopos", name: msg("HOPOs"), hint: msg("hammer-on share"), compact: "Ho", ends: [msg("strums"), msg("hopos")] },
  { id: "taps", key: "knobTaps", name: msg("Taps"), hint: msg("tap share"), compact: "Ta", ends: [msg("none"), msg("taps")] },
];

// Every knob any generator uses, for labelling saved takes of either model.
export const ALL_DESCRIPTOR_KNOBS = [...DESCRIPTOR_KNOBS, ...V2_ONLY_DESCRIPTOR_KNOBS];

// The knobs a generator was trained with, in its order. Generators that only
// flag descriptorKnobs: true have v1's set.
// Knobs listed in capabilities.autoKnobs were always auto in training (the
// notes-per-second models read density from their NPS target instead), so
// the console leaves them out.
export function descriptorKnobsForGenerator(generator = null) {
  const ids = generator?.capabilities?.descriptorKnobs;
  if (ids === true) return DESCRIPTOR_KNOBS;
  if (!Array.isArray(ids)) return generator?.capabilities ? [] : DESCRIPTOR_KNOBS;
  const fixedAuto = new Set(generator?.capabilities?.autoKnobs || []);
  return ids
    .filter((id) => !fixedAuto.has(id))
    .map((id) => ALL_DESCRIPTOR_KNOBS.find((knob) => knob.id === id))
    .filter(Boolean);
}

export function generatorHasNps(generator = null, part = "guitar") {
  return part === "guitar" && Boolean(generator?.capabilities?.npsKnob);
}

export function generatorHasSampling(generator = null) {
  return generator?.capabilities?.sampling !== false;
}

// A drum model that reads its prompt flags (capabilities.drumFlags lists
// dyn, fill and roll): the console then shows the three Off/On/Auto settings.
export function generatorHasDrumFlags(generator = null) {
  const flags = generator?.capabilities?.drumFlags;
  return Array.isArray(flags) && DRUM_FLAG_NAMES.every((name) => flags.includes(name));
}

// The drum prompt flags as the controls hold them: one string per flag, each
// off / on / auto.
export function drumFlagControls(controls = {}) {
  const out = {};
  for (const name of DRUM_FLAG_NAMES) out[name] = resolveDrumFlag(controls[`flag${name[0].toUpperCase()}${name.slice(1)}`]);
  return out;
}

// A chart's average NPS as chart sites count it: note groups (a chord is one)
// over first note start to last note start. Parsed tracks already hold one
// note per tick. null when there are fewer than two notes.
export function chartNps(notes = []) {
  if (!Array.isArray(notes) || notes.length < 2) return null;
  let first = Infinity;
  let last = -Infinity;
  for (const note of notes) {
    const time = Number(note?.time);
    if (!Number.isFinite(time)) continue;
    if (time < first) first = time;
    if (time > last) last = time;
  }
  const span = last - first;
  return span > 0 ? notes.length / span : null;
}

export function formatNps(value) {
  return Number.isFinite(value) ? (Math.round(value * 10) / 10).toFixed(1) : "";
}

// Takes record the smoother that built their beat map. Ones without this method came
// from the earlier damped smoother and can't share a final chart with newer takes.
export const TIMING_SMOOTHER_METHOD = DEFAULT_TRANSCRIBER_SETTINGS.smoothing.method;
export const DEFAULT_TIMING_SMOOTHING = DEFAULT_TRANSCRIBER_SETTINGS.smoothing;
export const SOURCE_CHART_TIMING_DETECTOR_ID = SOURCE_CHART_TIMING_DETECTOR;

const RAW_TIMING_SMOOTHING = {
  ...DEFAULT_TIMING_SMOOTHING,
  enabled: false,
};

export const MD_TIMING_DETECTOR_ID = MD_TIMING_DETECTOR;

export const TIMING_DETECTOR_OPTIONS = [
  {
    id: SOURCE_CHART_TIMING_DETECTOR_ID,
    name: msg("Imported chart sync"),
    shortName: msg("Source sync"),
    detector: "source_chart",
    raw: false,
    sourceChart: true,
    smoothing: RAW_TIMING_SMOOTHING,
  },
  {
    id: "beat_this_custom_timing",
    name: msg("Automatic timing"),
    shortName: msg("Automatic"),
    detector: "beat_this_custom_timing",
    raw: true,
    smoothing: DEFAULT_TIMING_SMOOTHING,
  },
  {
    // Automatic timing found by the masked-diffusion beat finder
    // (capabilities.mdTiming). The console sets it through Beat finder.
    id: MD_TIMING_DETECTOR_ID,
    name: msg("Diffusion timing"),
    shortName: msg("Diffusion"),
    detector: MD_TIMING_DETECTOR_ID,
    raw: true,
    beatFinder: "diffusion",
    smoothing: DEFAULT_TIMING_SMOOTHING,
  },
];

// Which model finds the beats when the beat map comes from the audio.
// "auto" is Diffusion whenever it's installed.
export const BEAT_FINDERS = [
  { id: "standard", name: msg("Standard") },
  { id: "diffusion", name: msg("Diffusion") },
];

// The Diffusion beat finder isn't tied to a model: it comes with some models'
// downloads (capabilities.mdTiming), and once one of them is installed every
// model's runs can use it (the engine borrows it). listGenerators notes it.
// The browser calls a model that isn't downloaded yet ready (it downloads on
// first use), so there it counts once it's downloaded.
let diffusionBeatsInstalled = false;
export function noteInstalledGenerators(generators = []) {
  diffusionBeatsInstalled = generators.some((generator) => generator?.capabilities?.mdTiming
    && Boolean(generator.setup?.downloaded ?? generator.setup?.ready));
}

// `generator`: a run's model, which may bring the beat finder itself.
export function generatorHasMdTiming(generator = null) {
  return diffusionBeatsInstalled || Boolean(generator?.capabilities?.mdTiming);
}

export function effectiveBeatFinder(controls = {}, generator = null) {
  if (!generatorHasMdTiming(generator)) return "standard";
  return controls.beatFinder === "standard" ? "standard" : "diffusion";
}

export const DEFAULT_TIMING_DETECTOR_ID = DEFAULT_TRANSCRIBER_SETTINGS.timingDetector;

export const TRANSCRIBER_MODEL = {
  label: GENERATOR_LABELS[DEFAULT_GENERATOR_ID],
  shortLabel: GENERATOR_LABELS[DEFAULT_GENERATOR_ID],
  status: "ready",
  description:
    "One model owns timing, placement, fret choice, chords and motif reuse. Conditioned on difficulty.",
};

export const GENERATION_DIFFICULTIES = [
  { id: "easy", name: msg("Easy"), tone: "green" },
  { id: "medium", name: msg("Medium"), tone: "amber" },
  { id: "hard", name: msg("Hard"), tone: "peach" },
  { id: "expert", name: msg("Expert"), tone: "red" },
];

export const GENERATION_PRESETS = [
  {
    id: "tight",
    name: msg("Tight"),
    summary: msg("Plays it safe"),
    temperature: 0.9,
    topP: 0.95,
  },
  {
    id: "standard",
    name: msg("Standard"),
    summary: msg("A bit of variety"),
    temperature: 0.95,
    topP: 0.98,
  },
  {
    id: "wild",
    name: msg("Wild"),
    summary: msg("Riskier, more surprising"),
    temperature: 1,
    topP: 1,
  },
];

// Drums sample tighter: a lower note temperature picks the right pad more
// often. Same preset ids, names and blurbs, lower numbers. The generation
// controls are shared across parts and carry the guitar table's numbers, so
// a drums run resolves its temperature/top-p from this table instead (see
// resolveGenerationSettings).
export const DRUMS_GENERATION_PRESETS = [
  {
    id: "tight",
    name: msg("Tight"),
    summary: msg("Plays it safe"),
    temperature: 0.2,
    topP: 0.98,
  },
  {
    id: "standard",
    name: msg("Standard"),
    summary: msg("A bit of variety"),
    temperature: 0.4,
    topP: 0.98,
  },
  {
    id: "wild",
    name: msg("Wild"),
    summary: msg("Riskier, more surprising"),
    temperature: 0.95,
    topP: 0.98,
  },
];

// The sampling presets a part runs with. Only drums has its own table;
// guitar, bass and vocals use the shared one.
export function generationPresetsFor(part = "guitar") {
  return part === "drums" ? DRUMS_GENERATION_PRESETS : GENERATION_PRESETS;
}

export const DEFAULT_GENERATION_CONTROLS = {
  presetId: "standard",
  difficulty: "expert",
  temperature: "0.95",
  topP: "0.98",
  timingDetector: DEFAULT_TIMING_DETECTOR_ID,
  timingSmoothing: true,
  leadInSilenceSeconds: "0",
  seedMode: "random",
  seed: "",
  knobSpeed: "auto",
  knobChords: "auto",
  knobTechnique: "auto",
  knobMovement: "auto",
  knobRepetition: "auto",
  knobHopos: "auto",
  knobTaps: "auto",
  nps: "auto",
  flagDyn: "auto",
  flagFill: "auto",
  flagRoll: "auto",
  beatFinder: "auto",
  // "auto" picks the guidance from what the run sets (see guidanceScaleValue).
  guidanceScale: "auto",
  solos: true,
  forceSolo: false,
  // Drums: write blue cymbals on green and green ones on blue.
  swapCymbals: false,
};

export function getTimingDetectorOption(optionId = DEFAULT_TIMING_DETECTOR_ID) {
  return (
    TIMING_DETECTOR_OPTIONS.find((option) => option.id === optionId) ||
    TIMING_DETECTOR_OPTIONS.find((option) => option.id === DEFAULT_TIMING_DETECTOR_ID) ||
    TIMING_DETECTOR_OPTIONS[0]
  );
}

export function timingDetectorOptionFromResolved(resolved = {}) {
  const explicit = resolved.timingDetector || resolved.timingDetectorId;
  if (explicit && TIMING_DETECTOR_OPTIONS.some((option) => option.id === explicit)) return explicit;

  const detector = String(resolved.detector || "").trim();
  if (detector === "source_chart") return SOURCE_CHART_TIMING_DETECTOR_ID;
  const raw = Boolean(resolved.timingRaw);
  const matched = TIMING_DETECTOR_OPTIONS.find((option) => option.detector === detector && option.raw === raw);
  return matched?.id || DEFAULT_TIMING_DETECTOR_ID;
}

export function timingDetectorLabel(optionId = DEFAULT_TIMING_DETECTOR_ID, { short = false } = {}) {
  const option = getTimingDetectorOption(optionId);
  return t(short ? option.shortName : option.name);
}

export function timingSmoothingEnabledFromGeneration(generation = {}) {
  const controls = generation?.controls || {};
  const resolved = generation?.resolved || {};
  const timingDetector = controls.timingDetector || timingDetectorOptionFromResolved(resolved);
  const timingOption = getTimingDetectorOption(timingDetector);
  if (timingOption.sourceChart) return false;
  return booleanValue(
    resolved.timingSmoothing?.enabled ?? controls.timingSmoothing,
    timingOption.smoothing?.enabled ?? DEFAULT_TIMING_SMOOTHING.enabled
  );
}

export function usesOlderTimingSmoother(generation = {}) {
  return timingSmoothingEnabledFromGeneration(generation) &&
    generation?.resolved?.timingSmoothing?.method !== TIMING_SMOOTHER_METHOD;
}

export function getGenerationPreset(presetId, part = "guitar") {
  const presets = generationPresetsFor(part);
  return (
    presets.find((preset) => preset.id === presetId) ||
    presets.find((preset) => preset.id === "standard") ||
    presets[0]
  );
}

export function getGenerationDifficulty(difficulty) {
  return (
    GENERATION_DIFFICULTIES.find((option) => option.id === difficulty) ||
    GENERATION_DIFFICULTIES[GENERATION_DIFFICULTIES.length - 1]
  );
}

export function controlsForGenerationPreset(presetId, current = DEFAULT_GENERATION_CONTROLS) {
  const preset = getGenerationPreset(presetId);
  return {
    ...current,
    presetId: preset.id,
    temperature: preset.temperature.toFixed(2),
    topP: preset.topP.toFixed(2),
  };
}

export function normalizeGenerationSeed(controls = DEFAULT_GENERATION_CONTROLS) {
  if (controls.seedMode !== "fixed") return null;
  const seed = Number.parseInt(String(controls.seed ?? "").trim(), 10);
  return Number.isFinite(seed) ? seed : null;
}

export function normalizeLeadInSilenceSeconds(value) {
  const seconds = Number.parseFloat(String(value ?? "").trim());
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(30, Math.round(seconds * 1000) / 1000);
}

function resolveDescriptorKnobs(controls = {}, generator = null) {
  const knobs = {};
  for (const knob of descriptorKnobsForGenerator(generator)) {
    knobs[knob.id] = resolveDescriptorKnob(controls[knob.key]);
  }
  return knobs;
}

// Saved generations store the resolved null-or-int shape under
// generation.controls.knobs (a {speed, chords, ...} map) plus a numeric
// guidanceScale. Older projects lack both; fall back to the explicit string
// control keys if present, otherwise the "auto"/default form the UI expects.
function savedKnobControl(resolvedKnob, explicitValue) {
  if (resolvedKnob != null) return String(resolvedKnob);
  if (explicitValue != null && String(explicitValue).trim() !== "") return String(explicitValue);
  return "auto";
}

export function controlsFromSavedGeneration(
  generation,
  fallbackDifficulty = "expert",
  { fallbackTimingDetector = DEFAULT_TIMING_DETECTOR_ID, generator = null } = {}
) {
  const controls = generation?.controls || {};
  const resolved = generation?.resolved || {};
  const part = generation?.part || "guitar";
  const allowedKnobs = generator
    ? descriptorKnobsForGenerator(generator)
    : part === "drums" || part === "vocals" ? [] : ALL_DESCRIPTOR_KNOBS;
  const allowedKnobIds = new Set(allowedKnobs.map((knob) => knob.id));
  const allowsNps = generator ? generatorHasNps(generator, part) : part === "guitar";
  const allowsDrumFlags = generator ? generatorHasDrumFlags(generator) : part === "drums";
  const allowsSolos = generator ? generatorMarksSolos(generator) : part !== "drums" && part !== "vocals";
  const allowsSampling = generator ? generatorHasSampling(generator) : part !== "vocals";
  const preset = getGenerationPreset(allowsSampling ? (generation?.presetId || controls.presetId) : "standard", part);
  const seed = controls.seed ?? generation?.seed ?? null;
  const temperature = allowsSampling ? (controls.temperature ?? resolved.temperature) : null;
  const topP = allowsSampling ? (controls.topP ?? resolved.topP) : null;
  // Only a saved run carries a detector choice; without one the project default
  // applies, which is the imported sync track when the project has one.
  const savedTimingDetector = controls.timingDetector
    || (resolved.timingDetector || resolved.timingDetectorId || resolved.detector
      ? timingDetectorOptionFromResolved(resolved)
      : "");
  const savedDetector = savedTimingDetector || fallbackTimingDetector;
  // The Diffusion beat finder is saved as its own detector; the console
  // shows it as automatic timing with Beat finder on Diffusion.
  const timingDetector = savedDetector === MD_TIMING_DETECTOR_ID ? DEFAULT_TIMING_DETECTOR_ID : savedDetector;
  const beatFinder = savedDetector === MD_TIMING_DETECTOR_ID
    ? "diffusion"
    : savedTimingDetector === DEFAULT_TIMING_DETECTOR_ID ? "standard" : "auto";
  const savedNps = allowsNps ? resolveNps(controls.nps ?? resolved.nps) : null;
  const savedKnobs = plainObject(controls.knobs);
  const knobValue = (id, key) => (allowedKnobIds.has(id) ? savedKnobControl(savedKnobs[id], controls[key]) : "auto");
  const allowsStyle = allowedKnobs.length > 0 || allowsNps;
  // A saved run stores the guidance it ran with; when that's the number auto
  // would pick for those knobs and target, it goes back to auto.
  const savedGuidance = allowsStyle ? (controls.guidanceScale ?? resolved.guidanceScale) : null;
  const autoGuidance = guidanceScaleValue({}, {
    knobsActive: allowedKnobs.some(
      (knob) => knobValue(knob.id, knob.key) !== "auto"
    ),
    npsSet: savedNps != null,
  });
  return {
    ...DEFAULT_GENERATION_CONTROLS,
    presetId: preset.id,
    difficulty: getGenerationDifficulty(controls.difficulty || fallbackDifficulty).id,
    temperature: temperature == null ? preset.temperature.toFixed(2) : String(temperature),
    topP: topP == null ? preset.topP.toFixed(2) : String(topP),
    timingDetector,
    beatFinder,
    nps: savedNps == null ? "auto" : String(savedNps),
    timingSmoothing: timingSmoothingEnabledFromGeneration({ controls, resolved }),
    leadInSilenceSeconds: String(
      normalizeLeadInSilenceSeconds(
        controls.leadInSilenceSeconds ?? resolved.leadInSilenceSeconds ?? generation?.sourceTransform?.leadInSilenceSeconds
      )
    ),
    seedMode: controls.seedMode === "fixed" || seed != null ? "fixed" : "random",
    seed: seed == null ? "" : String(seed),
    flagDyn: allowsDrumFlags ? drumFlagControlFromSaved(controls, resolved, "dyn") : "auto",
    flagFill: allowsDrumFlags ? drumFlagControlFromSaved(controls, resolved, "fill") : "auto",
    flagRoll: allowsDrumFlags ? drumFlagControlFromSaved(controls, resolved, "roll") : "auto",
    knobSpeed: knobValue("speed", "knobSpeed"),
    knobChords: knobValue("chords", "knobChords"),
    knobTechnique: knobValue("technique", "knobTechnique"),
    knobMovement: knobValue("movement", "knobMovement"),
    knobRepetition: knobValue("repetition", "knobRepetition"),
    knobHopos: knobValue("hopos", "knobHopos"),
    knobTaps: knobValue("taps", "knobTaps"),
    solos: allowsSolos ? booleanValue(controls.solos ?? resolved.solos, DEFAULT_GENERATION_CONTROLS.solos) : DEFAULT_GENERATION_CONTROLS.solos,
    forceSolo: allowsSolos ? booleanValue(controls.forceSolo ?? resolved.forceSolo, DEFAULT_GENERATION_CONTROLS.forceSolo) : DEFAULT_GENERATION_CONTROLS.forceSolo,
    // Kept with every part's settings, so a guitar run or save doesn't turn
    // the drums' setting off.
    swapCymbals: booleanValue(controls.swapCymbals ?? resolved.swapCymbals, DEFAULT_GENERATION_CONTROLS.swapCymbals),
    guidanceScale:
      savedGuidance != null && Number(savedGuidance) === autoGuidance
        ? "auto"
        : savedGuidance != null
          ? String(savedGuidance)
          : DEFAULT_GENERATION_CONTROLS.guidanceScale,
  };
}

// A typed style strength (the guidanceScale control), clamped, or null on
// "auto"/empty.
export function typedGuidanceScale(controls = {}) {
  return numberValue(controls.guidanceScale, null, { min: 1, max: 8 });
}

// The guidance a run uses: a typed number always wins; auto leans on what
// the run sets — 2 with a style knob, 1.5 with only a notes-per-second
// target, which lands closer to it at 1.5 than at 2.
export function guidanceScaleValue(controls = {}, { knobsActive = false, npsSet = false } = {}) {
  const typed = typedGuidanceScale(controls);
  if (typed != null) return typed;
  if (knobsActive) return DEFAULT_GUIDANCE_SCALE;
  if (npsSet) return 1.5;
  return DEFAULT_GUIDANCE_SCALE;
}

export function resolveGenerationSettings(controls = DEFAULT_GENERATION_CONTROLS, generator = null, part = "guitar") {
  const hasSampling = generatorHasSampling(generator);
  const preset = hasSampling ? getGenerationPreset(controls.presetId, part) : getGenerationPreset("standard", part);
  // Automatic timing runs the Diffusion beat finder when it's installed
  // (unless Beat finder is on Standard).
  const requestedOption = getTimingDetectorOption(controls.timingDetector);
  const timingOption = requestedOption.sourceChart
    ? requestedOption
    : getTimingDetectorOption(
      effectiveBeatFinder(controls, generator) === "diffusion" ? MD_TIMING_DETECTOR_ID : DEFAULT_TIMING_DETECTOR_ID
    );
  const temperature = Number.parseFloat(String(controls.temperature ?? "").trim());
  const topP = Number.parseFloat(String(controls.topP ?? "").trim());
  // Drums sample tighter: the shared controls carry the guitar preset's
  // numbers until the user types their own, so on drums those inherited
  // numbers give way to the drums table's (a value off the guitar preset's
  // is one the user typed, and it stands).
  const guitarPreset = getGenerationPreset(controls.presetId);
  const sampledTemperature = !hasSampling
    ? preset.temperature
    : part === "drums" && !changedFromPreset(controls.temperature, guitarPreset.temperature)
      ? preset.temperature
      : Number.isFinite(temperature) ? temperature : preset.temperature;
  const sampledTopP = !hasSampling
    ? preset.topP
    : part === "drums" && !changedFromPreset(controls.topP, guitarPreset.topP)
      ? preset.topP
      : Number.isFinite(topP) ? topP : preset.topP;
  const sourceChartTiming = Boolean(timingOption.sourceChart);
  const leadInSilenceSeconds = sourceChartTiming ? 0 : normalizeLeadInSilenceSeconds(controls.leadInSilenceSeconds);
  const timingSmoothingDefaults = {
    ...DEFAULT_TIMING_SMOOTHING,
    ...(timingOption.smoothing || {}),
    ...(generator?.timing?.smoothing || {}),
  };
  const timingSmoothing = sourceChartTiming
    ? RAW_TIMING_SMOOTHING
    : {
        ...timingSmoothingDefaults,
        method: TIMING_SMOOTHER_METHOD,
        enabled: booleanValue(controls.timingSmoothing, timingSmoothingDefaults.enabled),
      };
  const knobs = resolveDescriptorKnobs(controls, generator);
  const hasKnobs = Object.keys(knobs).length > 0;
  const knobsActive = Object.values(knobs).some((value) => value != null);
  const hasNps = generatorHasNps(generator, part);
  const nps = hasNps ? resolveNps(controls.nps) : null;
  const hasStyle = hasKnobs || hasNps;
  const guidanceScale = hasStyle ? guidanceScaleValue(controls, { knobsActive, npsSet: nps != null }) : null;
  return {
    difficulty: getGenerationDifficulty(controls.difficulty).id,
    temperature: sampledTemperature,
    topP: sampledTopP,
    timingDetector: timingOption.id,
    detector: timingOption.detector,
    timingRaw: timingOption.raw,
    timingSmoothing,
    leadInSilenceSeconds,
    leadInSilenceMs: Math.round(leadInSilenceSeconds * 1000),
    seed: normalizeGenerationSeed(controls),
    ...(hasKnobs ? { knobs } : {}),
    knobsActive,
    ...(hasNps ? { nps } : {}),
    ...(hasStyle ? { guidanceScale } : {}),
    // Only drum models that read prompt flags (capabilities.drumFlags) get these.
    ...(generatorHasDrumFlags(generator) ? { drumFlags: drumFlagControls(controls) } : {}),
    // Only models that mark solos (capabilities.structureMarkers) get these.
    ...resolveSoloSettings(controls, generator),
    ...(part === "drums" && controls.swapCymbals === true ? { swapCymbals: true } : {}),
  };
}

// Whether a drum take's chart was written with its blue and green cymbals
// swapped. Edited copies keep their source's settings, so they answer the same.
export function takeSwapsCymbals(take) {
  return take?.source === "generated" && take?.settings?.generation?.resolved?.swapCymbals === true;
}

// A saved run's drum flag control ("auto" unless it stored one), from its
// resolved drumFlags map or the flat control keys.
function drumFlagControlFromSaved(controls, resolved, name) {
  const key = `flag${name[0].toUpperCase()}${name.slice(1)}`;
  const fromMap = plainObject(resolved.drumFlags)[name] ?? plainObject(controls.drumFlags)[name];
  return resolveDrumFlag(fromMap ?? controls[key]);
}

function resolveSoloSettings(controls, generator) {
  if (!generatorMarksSolos(generator)) return {};
  const solos = booleanValue(controls.solos, DEFAULT_GENERATION_CONTROLS.solos);
  // "Force a solo" only applies while Solos is on.
  const forceSolo = solos && booleanValue(controls.forceSolo, DEFAULT_GENERATION_CONTROLS.forceSolo);
  return { solos, forceSolo };
}

export function generatorMarksSolos(generator = null) {
  const markers = generator?.capabilities?.structureMarkers;
  return Array.isArray(markers) && markers.includes("solos");
}

export function isGenerationModified(
  controls = DEFAULT_GENERATION_CONTROLS,
  generator = null,
  { defaultTimingDetector: projectDefault = DEFAULT_TIMING_DETECTOR_ID, part = "guitar" } = {}
) {
  const defaultTimingDetector = projectDefault === DEFAULT_TIMING_DETECTOR_ID && generatorHasMdTiming(generator)
    ? MD_TIMING_DETECTOR_ID
    : projectDefault;
  const preset = getGenerationPreset(controls.presetId, part);
  const resolved = resolveGenerationSettings(controls, generator, part);
  const seed = normalizeGenerationSeed(controls);
  const defaultSeed = normalizeGenerationSeed(DEFAULT_GENERATION_CONTROLS);
  // Imported chart sync fixes smoothing off, so it is not a user change there.
  const smoothingDefault = resolved.timingDetector === SOURCE_CHART_TIMING_DETECTOR_ID
    ? false
    : DEFAULT_GENERATION_CONTROLS.timingSmoothing;
  return (
    Math.abs(resolved.temperature - preset.temperature) > 0.000001 ||
    Math.abs(resolved.topP - preset.topP) > 0.000001 ||
    resolved.timingDetector !== defaultTimingDetector ||
    resolved.timingSmoothing.enabled !== smoothingDefault ||
    resolved.leadInSilenceMs !== 0 ||
    controls.seedMode !== DEFAULT_GENERATION_CONTROLS.seedMode ||
    seed !== defaultSeed ||
    resolved.knobsActive ||
    resolved.nps != null ||
    resolved.drumFlags && DRUM_FLAG_NAMES.some((name) => resolved.drumFlags[name] !== "auto") ||
    resolved.solos === false ||
    resolved.forceSolo === true ||
    resolved.swapCymbals === true
  );
}

export function buildGenerationSettings({
  generatorId = DEFAULT_GENERATOR_ID,
  controls = DEFAULT_GENERATION_CONTROLS,
  generator = null,
  defaultTimingDetector = DEFAULT_TIMING_DETECTOR_ID,
  part = "guitar",
} = {}) {
  const preset = generatorHasSampling(generator)
    ? getGenerationPreset(controls.presetId, part)
    : getGenerationPreset("standard", part);
  const resolved = resolveGenerationSettings(controls, generator, part);
  return {
    difficulty: resolved.difficulty,
    generation: {
      generatorId,
      presetId: preset.id,
      presetName: preset.name,
      // A part run stamps its part, so take names and recipes read the
      // sampling table that part ran with.
      ...(part !== "guitar" ? { part } : {}),
      modified: isGenerationModified(controls, generator, { defaultTimingDetector, part }),
      controls: {
        difficulty: resolved.difficulty,
        temperature: resolved.temperature,
        topP: resolved.topP,
        timingDetector: resolved.timingDetector,
        timingSmoothing: resolved.timingSmoothing.enabled,
        leadInSilenceSeconds: resolved.leadInSilenceSeconds,
        seedMode: resolved.seed == null ? "random" : "fixed",
        seed: resolved.seed,
        ...(resolved.knobs ? { knobs: resolved.knobs } : {}),
        ...(generatorHasNps(generator, part) ? { nps: resolved.nps } : {}),
        ...(resolved.drumFlags ? { drumFlags: resolved.drumFlags } : {}),
        ...(resolved.guidanceScale != null ? { guidanceScale: resolved.guidanceScale } : {}),
        ...(resolved.solos != null ? { solos: resolved.solos, forceSolo: resolved.forceSolo } : {}),
        ...(controls.swapCymbals === true ? { swapCymbals: true } : {}),
      },
      resolved,
    },
  };
}

function formatSettingNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "";
  return number.toFixed(2).replace(/0+$/g, "").replace(/\.$/, "");
}

function settingNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function changedFromPreset(value, presetValue) {
  const number = settingNumber(value);
  const presetNumber = settingNumber(presetValue);
  if (number == null || presetNumber == null) return false;
  return Math.abs(number - presetNumber) > 0.000001;
}

function generationDisplayParts(generation, { compact = false, generator = null } = {}) {
  if (!generation) return [];
  const controls = generation.controls || {};
  const resolved = generation.resolved || {};
  const part = generation.part || "guitar";
  // A part run stamps its part; older takes have none and read the shared table.
  const preset = getGenerationPreset(generation.presetId || controls.presetId, part);
  const difficulty = controls.difficulty || resolved.difficulty;
  const timingDetector = controls.timingDetector || timingDetectorOptionFromResolved(resolved);
  const allowedKnobs = generator
    ? descriptorKnobsForGenerator(generator)
    : part === "drums" || part === "vocals" ? [] : ALL_DESCRIPTOR_KNOBS;
  const allowsNps = generator ? generatorHasNps(generator, part) : part === "guitar";
  const allowsDrumFlags = generator ? generatorHasDrumFlags(generator) : part === "drums";
  const allowsSampling = generator ? generatorHasSampling(generator) : part !== "vocals";
  const parts = [];
  if (difficulty) parts.push(t(getGenerationDifficulty(difficulty).name));
  if (allowsSampling && (generation.presetName !== "Standard" || preset.id !== "standard")) {
    parts.push(t(generation.presetName || preset.name));
  }
  // Either beat finder is automatic timing; the take's recipe says which.
  if (timingDetector !== DEFAULT_TIMING_DETECTOR_ID && timingDetector !== MD_TIMING_DETECTOR_ID) {
    parts.push(timingDetectorLabel(timingDetector, { short: compact }));
  }
  if (timingDetector !== SOURCE_CHART_TIMING_DETECTOR_ID && !timingSmoothingEnabledFromGeneration(generation)) {
    parts.push(compact ? "RawGrid" : t("Raw timing"));
  }
  const temperature = resolved.temperature ?? controls.temperature;
  const topP = resolved.topP ?? controls.topP;
  const fixedSeed = controls.seedMode === "fixed" && controls.seed != null ? controls.seed : null;
  if (allowsSampling && changedFromPreset(temperature, preset.temperature)) {
    parts.push(compact ? `T${formatSettingNumber(temperature)}` : t("Temp {value}", { value: formatSettingNumber(temperature) }));
  }
  if (allowsSampling && changedFromPreset(topP, preset.topP)) {
    parts.push(compact ? `P${formatSettingNumber(topP)}` : t("Top-p {value}", { value: formatSettingNumber(topP) }));
  }
  const knobValues = controls.knobs ?? resolved.knobs ?? {};
  for (const knob of allowedKnobs) {
    const value = knobValues[knob.id];
    if (value == null) continue;
    parts.push(compact ? `${knob.compact}${value}` : `${t(knob.name)} ${value}`);
  }
  const npsTarget = allowsNps ? resolveNps(controls.nps ?? resolved.nps) : null;
  if (npsTarget != null) {
    parts.push(compact ? `NPS${formatNps(npsTarget)}` : t("{value} notes per second", { value: formatNps(npsTarget) }));
  }
  if (allowsDrumFlags) {
    const drumFlags = plainObject(resolved.drumFlags ?? controls.drumFlags);
    for (const field of DRUM_FLAG_FIELDS) {
      const state = drumFlags[field.name];
      if (state === "on" || state === "off") parts.push(compact ? field.compact[state] : t(field[state]));
    }
  }
  if (part === "drums" && resolved.swapCymbals === true) parts.push(compact ? "SwapCym" : t("Cymbals swapped"));
  const knobsActiveHere = allowedKnobs.some((knob) => knobValues[knob.id] != null) || npsTarget != null;
  const knobGuidance =
    resolved.guidanceScale != null ? Number(resolved.guidanceScale) : Number(controls.guidanceScale);
  if (knobsActiveHere && Number.isFinite(knobGuidance) && knobGuidance > 1) {
    parts.push(compact ? `CFG${formatSettingNumber(knobGuidance)}` : t("Guidance {value}", { value: formatSettingNumber(knobGuidance) }));
  }
  if (fixedSeed != null) {
    parts.push(compact ? `S${fixedSeed}` : t("Seed {seed}", { seed: fixedSeed }));
  }
  return parts.filter(Boolean);
}

// The number a new generated take gets: one past the highest a take's name
// holds, so an edit ("... #2 Edit 1") or a removed take doesn't skip or repeat
// one. Takes from before names carried a number count by their place.
export function nextTakeNumber(versions = []) {
  let highest = 0;
  for (const version of versions) {
    const match = String(version?.name || "").match(/#(\d+)/);
    if (match) highest = Math.max(highest, Number(match[1]));
    else if (version?.source === "generated") highest += 1;
  }
  return highest + 1;
}

export function generationVersionName(generatorLabel = TRANSCRIBER_MODEL.shortLabel, generation, index = 1, generator = null) {
  const parts = generationDisplayParts(generation, { compact: true, generator });
  return [generatorLabel, ...parts, `#${index}`].filter(Boolean).join(" ");
}
