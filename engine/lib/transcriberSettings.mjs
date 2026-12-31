// Generation settings as the engine runs them: the UI's generation payload
// (presets, controls, resolved values) normalized into transcriber settings,
// and the effective generation recorded with each take. Shared by the desktop
// engine (engine/bin) and the browser engine (engine/web), so a take made in
// either one reproduces the same way.

export const DEFAULT_TRANSCRIBER_SETTINGS = {
  timingDetector: "beat_this_custom_timing",
  detector: "beat_this_custom_timing",
  timingRaw: true,
  difficulty: "expert",
  temperature: 0.95,
  topP: 0.98,
  seed: 20260609,
  smoothing: {
    enabled: true,
    method: "line-fit",
    bpmRound: 0.5,
  },
};
export const SOURCE_CHART_DETECTOR = "source_chart";
export const SOURCE_CHART_TIMING_DETECTOR = "source_chart_sync";
// Masked-diffusion Beat This, where the model folder has it (engine/lib/onnx/mdBeat.mjs).
export const MD_TIMING_DETECTOR = "md_beat_this";
// The beat finder a run uses when it names none: the masked-diffusion one for
// the models made for it (capabilities.mdTiming: their manifests' default beat
// detector is "md", and they download it as a required component), Beat This
// for the older models, which bring their own.
export function defaultTimingDetector(generator = null) {
  return generator?.capabilities?.mdTiming ? MD_TIMING_DETECTOR : DEFAULT_TRANSCRIBER_SETTINGS.timingDetector;
}
// v1's knobs. Generators with another knob set list it in
// capabilities.descriptorKnobs; the model manifest's vocab must agree.
export const DESCRIPTOR_KNOB_NAMES = ["speed", "chords", "technique", "movement", "repetition"];
export const DESCRIPTOR_KNOB_MAX = 6;
export const DEFAULT_GUIDANCE_SCALE = 2;
// Notes-per-second knob (beat-diffusion models whose vocab has NPS_BASE): the
// chart's average NPS, chords as one note, first note to last, the way chart
// sites show it. The model reads it in 0.5 steps from 1 to 12.
export const NPS_MIN = 1;
export const NPS_MAX = 12;
export const NPS_STEP = 0.5;
export const NPS_BIN_COUNT = Math.round((NPS_MAX - NPS_MIN) / NPS_STEP) + 1; // 23; bin 23 is auto

// The drum models' prompt flags (token format v3): whether the part marks
// dynamics (ghost notes and accents), fills, and roll/swell lanes. Each is
// off / on / auto ("auto" lets the model decide from the audio); the UI's
// default is auto for all three. Generators that read them list the names in
// capabilities.drumFlags.
export const DRUM_FLAG_NAMES = ["dyn", "fill", "roll"];
export const DRUM_FLAG_STATES = ["off", "on", "auto"];

export function resolveDrumFlag(value) {
  const text = String(value ?? "").trim().toLowerCase();
  return DRUM_FLAG_STATES.includes(text) ? text : "auto";
}

export function resolveDrumFlags(value) {
  const flags = plainObject(value);
  const out = {};
  for (const name of DRUM_FLAG_NAMES) out[name] = resolveDrumFlag(flags[name]);
  return out;
}

// null/"auto" or a number of notes per second, kept to the model's range.
export function resolveNps(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (text === "" || text === "auto") return null;
  const number = Number(text);
  if (!Number.isFinite(number)) return null;
  return Math.max(NPS_MIN, Math.min(NPS_MAX, number));
}

// The model's bin for an NPS value (nearest 0.5, a tie to the lower one, as
// training's argmin does), or the auto bin.
export function npsBin(nps) {
  if (nps == null) return NPS_BIN_COUNT;
  return Math.max(0, Math.min(NPS_BIN_COUNT - 1, Math.ceil((nps - NPS_MIN) / NPS_STEP - 0.5)));
}

export function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function textValue(value, fallback) {
  const text = String(value ?? "").trim();
  return text || fallback;
}

export function numberValue(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  if (value == null || String(value).trim() === "") return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

export function integerValue(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  if (value == null || String(value).trim() === "") return fallback;
  const number = Number.parseInt(String(value).trim(), 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

export function booleanValue(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(text)) return true;
  if (["0", "false", "no", "off"].includes(text)) return false;
  return fallback;
}

// A random seed in the decoder's range (1..2^31-2).
function randomSeedValue() {
  const [value] = globalThis.crypto.getRandomValues(new Uint32Array(1));
  return 1 + (value % (2 ** 31 - 2));
}

export function normalizeDifficulty(value, fallback = DEFAULT_TRANSCRIBER_SETTINGS.difficulty) {
  const text = String(value ?? "").trim().toLowerCase();
  return ["easy", "medium", "hard", "expert"].includes(text) ? text : fallback;
}

// Descriptor knobs: null/"auto" or integer bin 0..6 in resolved.knobs or controls.knobs.
export function resolveDescriptorKnob(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (text === "" || text === "auto") return null;
  const num = Number.parseInt(text, 10);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(DESCRIPTOR_KNOB_MAX, Math.trunc(num)));
}

export function descriptorKnobNames(generator) {
  const knobs = generator?.capabilities?.descriptorKnobs;
  if (Array.isArray(knobs)) return knobs.map(String);
  if (knobs === true) return DESCRIPTOR_KNOB_NAMES;
  return generator?.capabilities ? [] : DESCRIPTOR_KNOB_NAMES;
}

function generatorHasNpsKnob(generator) {
  return Boolean(generator?.capabilities?.npsKnob);
}

function generatorHasDrumFlags(generator) {
  const flags = generator?.capabilities?.drumFlags;
  return Array.isArray(flags) && DRUM_FLAG_NAMES.every((name) => flags.includes(name));
}

function resolveDescriptorKnobsFrom(generation, knobNames = DESCRIPTOR_KNOB_NAMES) {
  const resolved = plainObject(generation.resolved);
  const controls = plainObject(generation.controls);
  const resolvedKnobs = plainObject(resolved.knobs);
  const controlKnobs = plainObject(controls.knobs);
  const knobs = {};
  for (const name of knobNames) {
    knobs[name] = resolveDescriptorKnob(resolvedKnobs[name] ?? controlKnobs[name]);
  }
  return knobs;
}

function resolveCoreTranscriberSettings({ controls, resolved, timing, job = {}, generator = null }) {
  const smoothingDefaults = {
    ...DEFAULT_TRANSCRIBER_SETTINGS.smoothing,
    ...plainObject(timing.smoothing),
  };
  const smoothingIn = plainObject(resolved.timingSmoothing ?? job.timingSmoothing);
  const smoothingEnabled = smoothingIn.enabled ?? controls.timingSmoothing ?? job.timingSmoothingEnabled;
  const requestedTimingDetector = textValue(
    resolved.timingDetector ?? controls.timingDetector ?? job.timingDetector,
    defaultTimingDetector(generator)
  );
  const detectorIn = textValue(
    resolved.detector ?? timing.detector ?? job.detector,
    requestedTimingDetector === MD_TIMING_DETECTOR ? MD_TIMING_DETECTOR : DEFAULT_TRANSCRIBER_SETTINGS.detector
  );
  const usesSourceChartTiming =
    requestedTimingDetector === SOURCE_CHART_TIMING_DETECTOR || detectorIn === SOURCE_CHART_DETECTOR;
  const detector = usesSourceChartTiming ? SOURCE_CHART_DETECTOR : detectorIn;
  const timingRaw = booleanValue(
    usesSourceChartTiming ? false : resolved.timingRaw ?? job.timingRaw ?? timing.raw,
    DEFAULT_TRANSCRIBER_SETTINGS.timingRaw
  );
  return {
    timingDetector: usesSourceChartTiming ? SOURCE_CHART_TIMING_DETECTOR : requestedTimingDetector,
    detector,
    timingRaw,
    difficulty: normalizeDifficulty(resolved.difficulty ?? controls.difficulty ?? job.difficulty),
    temperature: numberValue(
      resolved.temperature ?? controls.temperature ?? job.temperature,
      DEFAULT_TRANSCRIBER_SETTINGS.temperature,
      { min: 0.05, max: 2 }
    ),
    topP: numberValue(resolved.topP ?? controls.topP ?? job.topP, DEFAULT_TRANSCRIBER_SETTINGS.topP, {
      min: 0.01,
      max: 1,
    }),
    smoothing: {
      enabled: usesSourceChartTiming ? false : booleanValue(smoothingEnabled, smoothingDefaults.enabled),
      method: DEFAULT_TRANSCRIBER_SETTINGS.smoothing.method,
      bpmRound: numberValue(smoothingIn.bpmRound, smoothingDefaults.bpmRound, { min: 0.001 }),
    },
  };
}

export function normalizeGenerationPayload(payload, generatorId, generator = null) {
  const generation = plainObject(payload);
  const controlsIn = plainObject(generation.controls);
  const resolvedIn = plainObject(generation.resolved);
  const core = resolveCoreTranscriberSettings({
    controls: controlsIn,
    resolved: resolvedIn,
    timing: plainObject(generator?.timing),
    generator,
  });
  const fixedSeed = ("seedMode" in controlsIn ? controlsIn.seedMode : "random") !== "random";
  const requestedSeed = fixedSeed ? controlsIn.seed ?? resolvedIn.seed : resolvedIn.seed;
  const seed = integerValue(requestedSeed, randomSeedValue(), { min: 0, max: 2 ** 31 - 2 });

  return {
    generatorId,
    presetId: textValue(generation.presetId || controlsIn.presetId, "standard"),
    presetName: textValue(generation.presetName, "Standard"),
    // A part run's presets are its part's (drums sample tighter).
    ...(textValue(generation.part, "") ? { part: textValue(generation.part, "") } : {}),
    modified: Boolean(generation.modified),
    controls: {
      ...controlsIn,
      difficulty: core.difficulty,
      temperature: core.temperature,
      topP: core.topP,
      timingDetector: core.timingDetector,
      timingSmoothing: core.smoothing.enabled,
      seedMode: fixedSeed ? "fixed" : "random",
      seed: fixedSeed ? seed : null,
    },
    resolved: {
      ...resolvedIn,
      difficulty: core.difficulty,
      temperature: core.temperature,
      topP: core.topP,
      timingDetector: core.timingDetector,
      detector: core.detector,
      timingRaw: core.timingRaw,
      seed,
      timingSmoothing: core.smoothing,
    },
  };
}

export function normalizeTranscriberSettings(job, generator) {
  const generation = plainObject(job.generation);
  const controls = plainObject(generation.controls);
  const resolved = plainObject(generation.resolved);
  const core = resolveCoreTranscriberSettings({
    controls,
    resolved,
    timing: plainObject(generator?.timing),
    job,
    generator,
  });
  const randomSeed = controls.seedMode === "random";
  const seed = integerValue(
    resolved.seed ?? controls.seed ?? job.seed,
    randomSeed ? randomSeedValue() : DEFAULT_TRANSCRIBER_SETTINGS.seed,
    { min: 0, max: 2 ** 31 - 2 }
  );

  const knobNames = descriptorKnobNames(generator);
  const knobs = resolveDescriptorKnobsFrom(generation, knobNames);
  const hasNps = generatorHasNpsKnob(generator);
  const nps = hasNps ? resolveNps(resolved.nps ?? controls.nps ?? job.nps) : null;
  const knobsActive = knobNames.some((name) => knobs[name] != null);
  const hasStyle = knobNames.length > 0 || hasNps;
  const guidanceScale = hasStyle
    ? numberValue(
      resolved.guidanceScale ?? controls.guidanceScale ?? job.guidanceScale,
      DEFAULT_GUIDANCE_SCALE,
      { min: 1, max: 8 }
    )
    : 1;
  const drumFlags = generatorHasDrumFlags(generator)
    ? resolveDrumFlags(resolved.drumFlags ?? controls.drumFlags ?? job.drumFlags)
    : null;

  return {
    ...core,
    seed,
    knobs,
    knobsActive,
    nps,
    guidanceScale,
    // Structure-marker models only: false asks for no solo markers; forceSolo
    // re-charts from the likeliest solo start when none was sampled.
    solos: booleanValue(resolved.solos ?? controls.solos ?? job.solos, true),
    forceSolo: booleanValue(resolved.forceSolo ?? controls.forceSolo ?? job.forceSolo, false),
    // Drums: blue and green cymbals trade places in the written chart. The
    // model's own output doesn't change. Read from the resolved settings only:
    // the controls keep the drums' choice in every part's run.
    swapCymbals: booleanValue(resolved.swapCymbals ?? job.swapCymbals, false),
    // Vocals models that read lyrics: the pasted text (none: they're written
    // from the singing) and its language ("" lets the model guess).
    lyrics: lyricsText(resolved.lyrics ?? controls.lyrics ?? job.lyrics),
    lyricsLanguage: lyricsLanguage(resolved.lyricsLanguage ?? controls.lyricsLanguage ?? job.lyricsLanguage),
    // Drum models that read prompt flags (capabilities.drumFlags): the three
    // flags as the FLAG prefix tokens, each off / on / auto.
    ...(drumFlags ? { drumFlags } : {}),
  };
}

// "ja" is kept: the vocal model maps it to the Spanish prompt (vocalLm.mjs).
const LYRICS_LANGUAGES = ["en", "es", "pt", "ja"];
const MAX_LYRICS_CHARS = 20000;
function lyricsText(value) {
  return typeof value === "string" ? value.slice(0, MAX_LYRICS_CHARS) : "";
}
function lyricsLanguage(value) {
  return LYRICS_LANGUAGES.includes(value) ? value : "";
}

export function effectiveTranscriberGeneration(job, settings) {
  const generation = plainObject(job.generation);
  const controls = plainObject(generation.controls);
  const fixedSeed = controls.seedMode !== "random";
  const hasKnobs = Object.keys(plainObject(settings.knobs)).length > 0;
  const hasNps = settings.nps != null;
  const hasStyle = hasKnobs || hasNps;
  const {
    knobs: _knobs,
    nps: _nps,
    guidanceScale: _guidanceScale,
    drumFlags: _drumFlags,
    ...restResolved
  } = plainObject(generation.resolved);
  return {
    generatorId: job.generatorId,
    presetId: textValue(generation.presetId, "standard"),
    presetName: textValue(generation.presetName, "Standard"),
    // A part run's presets are its part's (drums sample tighter).
    ...(textValue(generation.part, "") ? { part: textValue(generation.part, "") } : {}),
    modified: Boolean(generation.modified),
    controls: {
      difficulty: settings.difficulty,
      temperature: settings.temperature,
      topP: settings.topP,
      timingDetector: settings.timingDetector,
      timingSmoothing: settings.smoothing.enabled,
      seedMode: fixedSeed ? "fixed" : "random",
      seed: fixedSeed ? settings.seed : null,
      ...(hasKnobs ? { knobs: settings.knobs } : {}),
      ...(hasNps ? { nps: settings.nps } : {}),
      ...(hasStyle ? { guidanceScale: settings.guidanceScale } : {}),
      ...(settings.drumFlags ? { drumFlags: settings.drumFlags } : {}),
      ...(settings.swapCymbals ? { swapCymbals: true } : {}),
    },
    resolved: {
      ...restResolved,
      difficulty: settings.difficulty,
      temperature: settings.temperature,
      topP: settings.topP,
      detector: settings.detector,
      timingDetector: settings.timingDetector,
      timingRaw: settings.timingRaw,
      seed: settings.seed,
      timingSmoothing: settings.smoothing,
      ...(hasKnobs ? { knobs: settings.knobs } : {}),
      ...(hasNps ? { nps: settings.nps } : {}),
      ...(hasStyle ? { guidanceScale: settings.guidanceScale } : {}),
      ...(settings.drumFlags ? { drumFlags: settings.drumFlags } : {}),
      ...(settings.swapCymbals ? { swapCymbals: true } : {}),
    },
  };
}
