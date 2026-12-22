// Rock Band 3 VENUE track director. Generates deterministic, music-driven
// camera cuts, directed cuts, lighting presets, keyframes, post-processing,
// bonus effects, stage fog, spotlights, and singalong markers from compiled
// chart data. Pure JavaScript, no Node APIs and no dependencies.

export const VENUE_COOP_SHOTS = [
  // Band / stage wide & front shots (always valid regardless of parts)
  { name: "coop_all_far", subject: "all_front", requires: [], weight: 1.5 },
  { name: "coop_all_near", subject: "all_front", requires: [], weight: 1.0 },
  { name: "coop_all_behind", subject: "all_front", requires: [], weight: 0.55 },
  { name: "coop_front_near", subject: "all_front", requires: [], weight: 1.35 },
  { name: "coop_front_behind", subject: "all_front", requires: [], weight: 0.55 },
  // Vocals
  { name: "coop_v_closeup", subject: "vocal", requires: ["vocals"], needsSinging: true, weight: 1.4 },
  { name: "coop_v_near", subject: "vocal", requires: ["vocals"], needsSinging: true, weight: 1.2 },
  { name: "coop_v_behind", subject: "vocal", requires: ["vocals"], needsSinging: true, weight: 0.3 },
  // Guitar
  { name: "coop_g_near", subject: "guitar", requires: ["guitar"], weight: 1.4 },
  { name: "coop_g_closeup_hand", subject: "guitar", requires: ["guitar"], weight: 0.85 },
  { name: "coop_g_closeup_head", subject: "guitar", requires: ["guitar"], weight: 0.4 },
  { name: "coop_g_behind", subject: "guitar", requires: ["guitar"], weight: 0.35 },
  // Bass
  { name: "coop_b_near", subject: "bass", requires: ["bass"], weight: 1.3 },
  { name: "coop_b_closeup_hand", subject: "bass", requires: ["bass"], weight: 0.55 },
  { name: "coop_b_closeup_head", subject: "bass", requires: ["bass"], weight: 0.5 },
  { name: "coop_b_behind", subject: "bass", requires: ["bass"], weight: 0.25 },
  // Drums
  { name: "coop_d_near", subject: "drums", requires: ["drums"], weight: 1.6 },
  { name: "coop_d_closeup_hand", subject: "drums", requires: ["drums"], weight: 0.75 },
  { name: "coop_d_closeup_head", subject: "drums", requires: ["drums"], weight: 0.3 },
  { name: "coop_d_behind", subject: "drums", requires: ["drums"], weight: 0.45 },
  // Keys
  { name: "coop_k_near", subject: "keys", requires: ["keys"], weight: 1.4 },
  { name: "coop_k_closeup_hand", subject: "keys", requires: ["keys"], weight: 0.7 },
  { name: "coop_k_closeup_head", subject: "keys", requires: ["keys"], weight: 0.35 },
  { name: "coop_k_behind", subject: "keys", requires: ["keys"], weight: 0.25 },
  // Vocal + instrument duos
  { name: "coop_gv_near", subject: "duo_with_v", requires: ["guitar", "vocals"], needsSinging: true, weight: 1.2 },
  { name: "coop_gv_behind", subject: "duo_with_v", requires: ["guitar", "vocals"], needsSinging: true, weight: 0.25 },
  { name: "coop_bv_near", subject: "duo_with_v", requires: ["bass", "vocals"], needsSinging: true, weight: 1.0 },
  { name: "coop_bv_behind", subject: "duo_with_v", requires: ["bass", "vocals"], needsSinging: true, weight: 0.2 },
  { name: "coop_kv_near", subject: "duo_with_v", requires: ["keys", "vocals"], needsSinging: true, weight: 0.8 },
  // Instrumental duos
  { name: "coop_bg_near", subject: "duo_inst", requires: ["bass", "guitar"], weight: 1.3 },
  { name: "coop_bg_behind", subject: "duo_inst", requires: ["bass", "guitar"], weight: 0.35 },
  { name: "coop_gk_near", subject: "duo_inst", requires: ["guitar", "keys"], weight: 0.9 },
  { name: "coop_bk_near", subject: "duo_inst", requires: ["bass", "keys"], weight: 0.8 },
];

export const VENUE_DIRECTED_SHOTS = [
  // Full band & crowd
  { name: "directed_all", subject: "dir_all", requires: [], kind: "band", weight: 0.8 },
  { name: "directed_all_cam", subject: "dir_all", requires: [], kind: "band", weight: 1.2 },
  { name: "directed_all_lt", subject: "dir_all", requires: [], kind: "band", weight: 1.0 },
  { name: "directed_all_yeah", subject: "dir_all", requires: [], kind: "climax", weight: 0.6 },
  { name: "directed_crowd", subject: "dir_crowd", requires: [], kind: "crowd", weight: 1.2 },
  // Guitar
  { name: "directed_guitar_cls", subject: "dir_guitar", requires: ["guitar"], kind: "guitar", weight: 1.5 },
  { name: "directed_guitar_cam_pt", subject: "dir_guitar", requires: ["guitar"], kind: "guitar", weight: 1.1 },
  { name: "directed_guitar", subject: "dir_guitar", requires: ["guitar"], kind: "guitar", weight: 0.8 },
  // Vocals
  { name: "directed_vocals_cam_pt", subject: "dir_vocal", requires: ["vocals"], needsSinging: true, kind: "vocal", weight: 1.4 },
  { name: "directed_vocals_cls", subject: "dir_vocal", requires: ["vocals"], needsSinging: true, kind: "vocal", weight: 1.3 },
  { name: "directed_vocals", subject: "dir_vocal", requires: ["vocals"], needsSinging: true, kind: "vocal", weight: 0.9 },
  // Drums
  { name: "directed_drums_lt", subject: "dir_drums", requires: ["drums"], kind: "drums", weight: 1.2 },
  { name: "directed_drums_kd", subject: "dir_drums", requires: ["drums"], kind: "drums", weight: 1.0 },
  { name: "directed_drums", subject: "dir_drums", requires: ["drums"], kind: "drums", weight: 0.7 },
  // Bass
  { name: "directed_bass_cls", subject: "dir_bass", requires: ["bass"], kind: "bass", weight: 1.2 },
  { name: "directed_bass_cam", subject: "dir_bass", requires: ["bass"], kind: "bass", weight: 1.0 },
  { name: "directed_bass", subject: "dir_bass", requires: ["bass"], kind: "bass", weight: 0.7 },
  // Keys
  { name: "directed_keys_cam", subject: "dir_keys", requires: ["keys"], kind: "keys", weight: 1.2 },
  { name: "directed_keys", subject: "dir_keys", requires: ["keys"], kind: "keys", weight: 0.8 },
  // Vocalist + instrument duos (singer must be actively singing)
  { name: "directed_duo_bass", subject: "dir_vocal", requires: ["vocals", "bass"], needsSinging: true, kind: "vocal_duo", weight: 1.1 },
  { name: "directed_duo_guitar", subject: "dir_vocal", requires: ["vocals", "guitar"], needsSinging: true, kind: "vocal_duo", weight: 1.0 },
  { name: "directed_duo_drums", subject: "dir_vocal", requires: ["vocals", "drums"], needsSinging: true, kind: "vocal_duo", weight: 0.6 },
  { name: "directed_duo_kv", subject: "dir_vocal", requires: ["vocals", "keys"], needsSinging: true, kind: "vocal_duo", weight: 0.7 },
  // Instrumental duos
  { name: "directed_duo_gb", subject: "dir_duo", requires: ["guitar", "bass"], kind: "inst_duo", weight: 1.2 },
  { name: "directed_duo_kg", subject: "dir_duo", requires: ["keys", "guitar"], kind: "inst_duo", weight: 0.8 },
  { name: "directed_duo_kb", subject: "dir_duo", requires: ["keys", "bass"], kind: "inst_duo", weight: 0.7 },
];

export const VENUE_LIGHTING_PRESETS = new Set([
  "intro", "verse", "chorus", "manual_warm", "manual_cool", "loop_warm", "loop_cool",
  "silhouettes", "silhouettes_spot", "blackout_fast", "blackout_slow", "blackout_spot",
  "flare_fast", "flare_slow", "dischord", "searchlights", "sweep", "stomp",
  "frenzy", "strobe_fast", "strobe_slow", "harmony", "bre",
]);

export const VENUE_POSTPROC_EFFECTS = new Set([
  "ProFilm_a.pp", "ProFilm_b.pp", "ProFilm_mirror_a.pp", "ProFilm_psychedelic_blue_red.pp",
  "film_contrast.pp", "film_contrast_blue.pp", "film_contrast_red.pp", "film_contrast_green.pp",
  "film_16mm.pp", "film_b+w.pp", "film_blue_filter.pp", "film_sepia_ink.pp", "film_silvertone.pp",
  "contrast_a.pp", "clean_trails.pp", "flicker_trails.pp", "space_woosh.pp", "bloom.pp",
  "bright.pp", "desat_blue.pp", "desat_posterize_trails.pp", "photocopy.pp", "photo_negative.pp",
  "posterize.pp", "horror_movie_special.pp", "shitty_tv.pp",
  "video_a.pp", "video_bw.pp", "video_security.pp", "video_trails.pp",
]);

const KEYFRAMED_LIGHTS = new Set([
  "manual_warm", "manual_cool", "verse", "chorus",
  "dischord", "stomp", "silhouettes_spot", "blackout_spot",
]);

// Flashing presets are short hits, not section looks: longest hold in beats
// before the lights settle into a steadier preset. Halved on slow songs.
const BURST_LIGHT_BEATS = {
  strobe_fast: 4,
  strobe_slow: 4,
  frenzy: 8,
  stomp: 8,
};

const SPOTLIGHT_KEY = {
  bass: 37,
  drums: 38,
  guitar: 39,
  vocals: 40,
  keys: 41,
};

const SINGALONG_KEY = {
  guitar: 85,
  drums: 86,
  bass: 87,
};

const PPQ = 480;

// 32-bit FNV-1a + Mulberry32 deterministic PRNG.
function createRng(seed) {
  let state = (seed >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSongSeed({ parts, sections, tempos, tsList, endTick, musicStart, musicEnd, partData }) {
  let h = 2166136261;
  const mix = (n) => {
    h ^= (n >>> 0) & 0xff; h = Math.imul(h, 16777619);
    h ^= ((n >>> 8) & 0xff); h = Math.imul(h, 16777619);
    h ^= ((n >>> 16) & 0xff); h = Math.imul(h, 16777619);
    h ^= ((n >>> 24) & 0xff); h = Math.imul(h, 16777619);
  };
  const mixStr = (s) => {
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i) & 0xff;
      h = Math.imul(h, 16777619);
    }
  };
  const mask = (parts.guitar ? 1 : 0) | (parts.bass ? 2 : 0) | (parts.drums ? 4 : 0)
    | (parts.keys ? 8 : 0) | (parts.vocals ? 16 : 0);
  mix(mask);
  mix(Math.round(endTick || 0));
  mix(Math.round(musicStart || 0));
  mix(Math.round(musicEnd || 0));
  for (const tempo of (tempos || []).slice(0, 8)) {
    mix(Math.round(tempo.tick || 0));
    mix(Math.round((tempo.bpm || 120) * 100));
  }
  for (const sig of (tsList || []).slice(0, 8)) {
    mix(Math.round(sig.tick || 0));
    mix((sig.numerator || 4) * 16 + (sig.exponent ?? 2));
  }
  for (const sec of (sections || []).slice(0, 32)) {
    mix(Math.round(sec.tick || 0));
    mixStr(String(sec.text || ""));
  }
  if (partData) {
    mix(partData.guitar?.notes?.length || 0);
    mix(partData.bass?.notes?.length || 0);
    mix(partData.drums?.notes?.length || 0);
    mix(partData.drums?.crashes?.length || 0);
    mix(partData.keys?.notes?.length || 0);
    mix(partData.vocals?.notes?.length || 0);
    mix(partData.vocals?.phrases?.length || 0);
  }
  return h >>> 0;
}

function buildTempoHelpers(temposInput, ppq = PPQ) {
  const tempos = (Array.isArray(temposInput) && temposInput.length ? temposInput : [{ tick: 0, bpm: 120 }])
    .map((t) => ({
      tick: Math.max(0, Math.round(Number(t.tick) || 0)),
      bpm: Math.max(40, Math.min(300, Number(t.bpm) || 120)),
    }))
    .sort((a, b) => a.tick - b.tick);
  if (tempos[0].tick > 0) tempos.unshift({ tick: 0, bpm: tempos[0].bpm });
  const segments = [];
  let accMs = 0;
  for (let i = 0; i < tempos.length; i += 1) {
    if (i > 0) {
      const prev = tempos[i - 1];
      accMs += ((tempos[i].tick - prev.tick) / ppq) * (60000 / prev.bpm);
    }
    segments.push({ tick: tempos[i].tick, ms: accMs, bpm: tempos[i].bpm });
  }
  const segIndexAtTick = (tick) => {
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segments[mid].tick <= tick) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const tickToMs = (tick) => {
    const t = Math.max(0, Number(tick) || 0);
    const seg = segments[segIndexAtTick(t)];
    return seg.ms + ((t - seg.tick) / ppq) * (60000 / seg.bpm);
  };
  const bpmAt = (tick) => segments[segIndexAtTick(Math.max(0, Number(tick) || 0))].bpm;
  return { tempos, segments, tickToMs, bpmAt };
}

function buildMeasureGrid(tsInput, tempoHelpers, endTick, ppq = PPQ) {
  const tsList = (Array.isArray(tsInput) && tsInput.length ? tsInput : [{ tick: 0, numerator: 4, exponent: 2 }])
    .map((s) => ({
      tick: Math.max(0, Math.round(Number(s.tick) || 0)),
      numerator: Math.max(1, Math.round(Number(s.numerator) || 4)),
      exponent: Number.isFinite(Number(s.exponent)) ? Math.max(0, Math.min(6, Math.round(Number(s.exponent)))) : 2,
    }))
    .sort((a, b) => a.tick - b.tick);
  if (tsList[0].tick > 0) tsList.unshift({ tick: 0, numerator: 4, exponent: 2 });

  const measures = [];
  let tick = 0;
  let tsIdx = 0;
  let guard = 0;
  const limit = Math.max(ppq, Math.round(endTick || ppq));
  while (tick < limit && guard < 100000) {
    guard += 1;
    while (tsIdx + 1 < tsList.length && tsList[tsIdx + 1].tick <= tick) tsIdx += 1;
    const sig = tsList[tsIdx];
    const beatTicks = Math.max(1, Math.round((ppq * 4) / (2 ** sig.exponent)));
    let nextTick = tick + beatTicks * sig.numerator;
    if (tsIdx + 1 < tsList.length && tsList[tsIdx + 1].tick > tick && tsList[tsIdx + 1].tick < nextTick) {
      nextTick = tsList[tsIdx + 1].tick;
    }
    const clampedEnd = Math.min(limit, nextTick);
    if (clampedEnd <= tick) break;
    const beats = [];
    for (let b = 0; b < sig.numerator; b += 1) {
      const bt = tick + b * beatTicks;
      if (bt >= clampedEnd) break;
      beats.push(bt);
    }
    const startMs = tempoHelpers.tickToMs(tick);
    const endMs = tempoHelpers.tickToMs(clampedEnd);
    measures.push({
      index: measures.length,
      startTick: tick,
      endTick: clampedEnd,
      beatTicks,
      numerator: sig.numerator,
      exponent: sig.exponent,
      beats,
      startMs,
      endMs,
      bpm: tempoHelpers.bpmAt(tick),
    });
    tick = nextTick;
  }
  return measures;
}

export function classifySectionType(rawName) {
  let s = String(rawName || "").toLowerCase().trim();
  if (s.startsWith("[") && s.endsWith("]")) {
    s = s.slice(1, -1).trim();
  }
  if (s.startsWith("prc_")) s = s.slice(4);
  else if (s.startsWith("section ")) s = s.slice(8);
  s = s.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (s.includes("solo")) {
    if (s.includes("drum") || s.includes("perc")) return "drum_solo";
    if (s.includes("key") || s.includes("piano") || s.includes("organ") || s.includes("synth")) return "keys_solo";
    if (s.includes("bass")) return "bass_solo";
    return "gtr_solo";
  }
  if (s.includes("intro")) return "intro";
  if (s.includes("outro") || s.includes("fade") || s.includes("ending") || s.includes("coda") || s.includes("big_rock")) return "outro";
  if (s.includes("prechorus") || s.includes("pre_chorus") || s.includes("build") || s.includes("pre_verse")) return "prechorus";
  if (s.includes("chorus") || s.includes("hook") || s.includes("refrain")) return "chorus";
  if (s.includes("breakdown") || s === "break" || s.startsWith("break_") || s.includes("quiet") || s.includes("soft")) return "breakdown";
  if (s.includes("bridge") || s.includes("interlude") || s.includes("jam") || s.includes("trippy") || s.includes("post_")) return "bridge";
  if (s.includes("verse") || s.includes("spoken") || s.includes("rap")) return "verse";
  if (s.includes("riff") || s.includes("theme") || s.includes("vamp")) return "riff";
  return "other";
}

function lowerBound(arr, value) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function countInRange(sortedTicks, start, end) {
  if (!sortedTicks || !sortedTicks.length || end <= start) return 0;
  return lowerBound(sortedTicks, end) - lowerBound(sortedTicks, start);
}

function hasNearTick(sortedTicks, tick, tol = 90) {
  if (!sortedTicks || !sortedTicks.length) return false;
  const idx = lowerBound(sortedTicks, tick - tol);
  return idx < sortedTicks.length && sortedTicks[idx] <= tick + tol;
}

function inRanges(ranges, tick, padBefore = 0, padAfter = 0) {
  if (!ranges || !ranges.length) return false;
  for (let i = 0; i < ranges.length; i += 1) {
    const [a, b] = ranges[i];
    if (tick >= a - padBefore && tick <= b + padAfter) return true;
  }
  return false;
}

function overlapsRange(ranges, start, end) {
  if (!ranges || !ranges.length) return false;
  for (let i = 0; i < ranges.length; i += 1) {
    const [a, b] = ranges[i];
    if (a < end && b > start) return true;
  }
  return false;
}

function rangeCoverage(ranges, start, end) {
  if (!ranges || !ranges.length || end <= start) return 0;
  let total = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const a = Math.max(start, ranges[i][0]);
    const b = Math.min(end, ranges[i][1]);
    if (b > a) total += b - a;
  }
  return total / (end - start);
}

function normalizeRanges(list) {
  if (!Array.isArray(list) || !list.length) return [];
  return list
    .map((item) => {
      if (!Array.isArray(item) || item.length < 2) return null;
      const start = Math.max(0, Math.round(Number(item[0]) || 0));
      const len = Math.max(0, Math.round(Number(item[1]) || 0));
      return len > 0 ? [start, start + len] : null;
    })
    .filter(Boolean)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

function normalizeTicks(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const nums = list.map((v) => Math.max(0, Math.round(Number(v) || 0))).sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < nums.length; i += 1) {
    if (!out.length || nums[i] !== out[out.length - 1]) out.push(nums[i]);
  }
  return out;
}

function normalizePartData(raw, parts) {
  const safe = raw || {};
  const five = (key) => {
    const src = safe[key] || {};
    return {
      present: Boolean(parts[key]),
      notes: normalizeTicks(src.notes),
      solos: normalizeRanges(src.solos),
      star: normalizeRanges(src.star),
    };
  };
  const dSrc = safe.drums || {};
  const drums = {
    present: Boolean(parts.drums),
    notes: normalizeTicks(dSrc.notes),
    kicks: normalizeTicks(dSrc.kicks),
    snares: normalizeTicks(dSrc.snares),
    crashes: normalizeTicks(dSrc.crashes),
    cymbals: normalizeTicks(dSrc.cymbals),
    toms: normalizeTicks(dSrc.toms),
    fills: normalizeRanges(dSrc.fills),
    solos: normalizeRanges(dSrc.solos),
    star: normalizeRanges(dSrc.star),
  };
  const vSrc = safe.vocals || {};
  const vocNotes = Array.isArray(vSrc.notes)
    ? vSrc.notes
      .map((n) => (Array.isArray(n)
        ? [Math.max(0, Math.round(Number(n[0]) || 0)), Math.max(1, Math.round(Number(n[1]) || 1))]
        : n && Number.isFinite(Number(n.tick))
          ? [Math.max(0, Math.round(Number(n.tick))), Math.max(1, Math.round(Number(n.length) || 1))]
          : null))
      .filter(Boolean)
      .sort((a, b) => a[0] - b[0])
    : [];
  const vocNoteRanges = vocNotes.map(([s, l]) => [s, s + l]);
  const vocHeldRanges = vocNotes.filter(([, l]) => l >= PPQ * 3).map(([s, l]) => [s, s + l]);
  const vocNoteTicks = normalizeTicks(vocNotes.map(([s]) => s));
  const vocPhrases = normalizeRanges(vSrc.phrases);
  const harmonyPhrases = normalizeRanges(vSrc.harmonyPhrases);
  const vocals = {
    present: Boolean(parts.vocals),
    notes: vocNoteTicks,
    noteRanges: vocNoteRanges,
    heldRanges: vocHeldRanges,
    phrases: vocPhrases.length ? vocPhrases : vocNoteRanges,
    star: normalizeRanges(vSrc.star),
    hasHarmonies: Boolean(vSrc.hasHarmonies),
    harmonyPhrases,
  };
  return {
    guitar: five("guitar"),
    bass: five("bass"),
    keys: five("keys"),
    drums,
    vocals,
  };
}

const SECTION_ENERGY_PRIOR = {
  intro: 0.28,
  verse: 0.42,
  prechorus: 0.62,
  chorus: 0.86,
  bridge: 0.58,
  gtr_solo: 0.88,
  drum_solo: 0.88,
  keys_solo: 0.82,
  bass_solo: 0.72,
  breakdown: 0.24,
  riff: 0.68,
  outro: 0.52,
  other: 0.5,
};

function buildSections(rawSections, data, endTick) {
  const cleaned = (Array.isArray(rawSections) ? rawSections : [])
    .filter((s) => s && Number.isFinite(Number(s.tick)) && Number(s.tick) >= 0 && Number(s.tick) < endTick)
    .map((s) => ({
      tick: Math.max(0, Math.round(Number(s.tick))),
      text: String(s.text || ""),
      type: classifySectionType(s.text),
    }))
    .sort((a, b) => a.tick - b.tick);

  const deduped = [];
  for (const s of cleaned) {
    if (deduped.length && deduped[deduped.length - 1].tick === s.tick) deduped[deduped.length - 1] = s;
    else deduped.push(s);
  }
  if (!deduped.length || deduped[0].tick > 0) {
    deduped.unshift({ tick: 0, text: "[prc_intro]", type: "intro", synthetic: true });
  }
  for (let i = 0; i < deduped.length; i += 1) {
    const start = deduped[i].tick;
    const end = i + 1 < deduped.length ? deduped[i + 1].tick : endTick;
    deduped[i].endTick = end;
    // Promote unlabeled/generic sections heavily covered by an instrument solo.
    if (deduped[i].type === "other" || deduped[i].type === "bridge" || deduped[i].type === "riff") {
      if (rangeCoverage(data.guitar.solos, start, end) >= 0.5) deduped[i].type = "gtr_solo";
      else if (rangeCoverage(data.drums.solos, start, end) >= 0.5) deduped[i].type = "drum_solo";
      else if (rangeCoverage(data.keys.solos, start, end) >= 0.5) deduped[i].type = "keys_solo";
      else if (rangeCoverage(data.bass.solos, start, end) >= 0.5) deduped[i].type = "bass_solo";
    }
  }
  return deduped;
}

function sectionAt(sections, tick) {
  let lo = 0;
  let hi = sections.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (sections[mid].tick <= tick) lo = mid;
    else hi = mid - 1;
  }
  return sections[lo];
}

function analyzeMeasures(measures, sections, data, parts) {
  const presentKeys = ["guitar", "bass", "drums", "keys", "vocals"].filter((k) => parts[k]);
  const totalPresent = Math.max(1, presentKeys.length);
  const rawEnergies = [];

  for (const m of measures) {
    const durSec = Math.max(0.25, (m.endMs - m.startMs) / 1000);
    const sec = sectionAt(sections, m.startTick);
    const counts = {
      guitar: countInRange(data.guitar.notes, m.startTick, m.endTick),
      bass: countInRange(data.bass.notes, m.startTick, m.endTick),
      drums: countInRange(data.drums.notes, m.startTick, m.endTick),
      keys: countInRange(data.keys.notes, m.startTick, m.endTick),
      vocals: countInRange(data.vocals.notes, m.startTick, m.endTick),
    };
    const activeParts = presentKeys.filter((k) => counts[k] > 0
      || (k === "vocals" && overlapsRange(data.vocals.noteRanges, m.startTick, m.endTick)));
    const crashes = countInRange(data.drums.crashes, m.startTick, m.endTick);
    const toms = countInRange(data.drums.toms, m.startTick, m.endTick);
    const hasOd = overlapsRange(data.guitar.star, m.startTick, m.endTick)
      || overlapsRange(data.drums.star, m.startTick, m.endTick)
      || overlapsRange(data.bass.star, m.startTick, m.endTick)
      || overlapsRange(data.keys.star, m.startTick, m.endTick)
      || overlapsRange(data.vocals.star, m.startTick, m.endTick);

    let densitySum = 0;
    for (const k of presentKeys) {
      const nps = counts[k] / durSec;
      const cap = k === "drums" ? 8 : k === "vocals" ? 4 : 6;
      densitySum += Math.min(1, nps / cap);
    }
    const rawDensity = densitySum / totalPresent;
    const coverageScore = activeParts.length / totalPresent;
    const rawEnergy = rawDensity * 0.55 + coverageScore * 0.30 + Math.min(0.15, crashes * 0.08) + (hasOd ? 0.08 : 0);

    m.sectionType = sec.type;
    m.counts = counts;
    m.activeParts = activeParts;
    m.crashes = crashes;
    m.toms = toms;
    m.hasOd = hasOd;
    m.rawEnergy = rawEnergy;
    if (activeParts.length > 0) rawEnergies.push(rawEnergy);
  }

  rawEnergies.sort((a, b) => a - b);
  const p15 = rawEnergies.length ? rawEnergies[Math.floor(rawEnergies.length * 0.15)] : 0;
  const p90 = rawEnergies.length ? rawEnergies[Math.min(rawEnergies.length - 1, Math.floor(rawEnergies.length * 0.90))] : 1;
  const span = Math.max(0.15, p90 - p15);

  for (const m of measures) {
    const norm = m.activeParts.length === 0 ? 0.08 : Math.max(0, Math.min(1, (m.rawEnergy - p15) / span));
    const prior = SECTION_ENERGY_PRIOR[m.sectionType] ?? 0.5;
    m.energy = Math.max(0, Math.min(1, norm * 0.65 + prior * 0.35));
  }

  // Compute average energy per section for lighting/postproc choices.
  for (const sec of sections) {
    let sum = 0;
    let count = 0;
    let crashCount = 0;
    for (const m of measures) {
      if (m.startTick >= sec.tick && m.startTick < sec.endTick) {
        sum += m.energy;
        count += 1;
        crashCount += m.crashes;
      }
    }
    sec.energy = count ? sum / count : (SECTION_ENERGY_PRIOR[sec.type] ?? 0.5);
    sec.measureCount = count;
    sec.crashCount = crashCount;
  }
}

function collectAnchors(measures, sections, data, tempoHelpers, endTick) {
  const byTick = new Map();
  const add = (tick, kind, weight, part = null) => {
    const t = Math.max(0, Math.round(tick));
    if (t <= 0 || t >= endTick) return;
    const existing = byTick.get(t);
    if (!existing || weight > existing.weight) {
      byTick.set(t, { tick: t, ms: tempoHelpers.tickToMs(t), kind, weight, part });
    }
  };

  // Downbeats & mid-measure strong beats
  for (const m of measures) {
    if (m.startTick > 0) add(m.startTick, "downbeat", 4.0);
    if (m.numerator >= 4 && m.numerator % 2 === 0 && m.beats.length > m.numerator / 2) {
      add(m.beats[m.numerator / 2], "strong_beat", 2.6);
    } else if (m.numerator === 3 && m.bpm < 92 && m.beats.length >= 2) {
      add(m.beats[1], "strong_beat", 2.0);
    }
  }

  // Overdrive starts
  const allOd = [
    ...data.guitar.star, ...data.bass.star, ...data.drums.star,
    ...data.keys.star, ...data.vocals.star,
  ];
  for (const [start] of allOd) add(start, "od_start", 6.2);

  // Vocal phrase entrances (after >= 2 beats rest) and exits (followed by >= 4 beats rest)
  const vPhrases = data.vocals.phrases;
  for (let i = 0; i < vPhrases.length; i += 1) {
    const [start, end] = vPhrases[i];
    const prevEnd = i > 0 ? vPhrases[i - 1][1] : -PPQ * 4;
    if (start - prevEnd >= PPQ * 2) add(start, "voc_enter", 7.2, "vocals");
    const nextStart = i + 1 < vPhrases.length ? vPhrases[i + 1][0] : endTick;
    if (nextStart - end >= PPQ * 4) add(end, "voc_exit", 6.0, "vocals");
  }
  for (const [start] of data.vocals.heldRanges) add(start, "voc_held", 6.6, "vocals");

  // Drum crashes & crashes after fills / tom runs
  for (const tick of data.drums.crashes) {
    const afterFill = data.drums.fills.some(([, end]) => tick >= end - 120 && tick <= end + PPQ * 2);
    const afterToms = countInRange(data.drums.toms, tick - PPQ * 2, tick - 30) >= 2;
    if (afterFill || afterToms) {
      add(tick, "fill_to_crash", 9.1, "drums");
    } else {
      add(tick, "drum_crash", 7.6, "drums");
    }
  }
  for (const [start] of data.drums.fills) add(start, "drum_fill_start", 6.4, "drums");

  // Solos
  const soloSets = [
    ["guitar", data.guitar.solos],
    ["drums", data.drums.solos],
    ["keys", data.keys.solos],
    ["bass", data.bass.solos],
  ];
  for (const [part, list] of soloSets) {
    for (const [start, end] of list) {
      add(start, "solo_start", 9.6, part);
      add(end, "solo_end", 7.4, part);
    }
  }

  // Section starts (highest priority)
  for (const sec of sections) {
    if (sec.tick > 0 && !sec.synthetic) add(sec.tick, "section_start", 10.0);
  }

  return [...byTick.values()].sort((a, b) => a.tick - b.tick);
}

function targetCutMs(sectionType, energy, bpm) {
  // Base wall-clock cadence matching official RB3 medians (~1.6–2.6 s),
  // slower in intros/verses, faster in choruses/solos/high-energy peaks.
  let base;
  switch (sectionType) {
    case "intro": base = 2550 - energy * 450; break;
    case "verse": base = 2450 - energy * 450; break;
    case "prechorus": base = 2150 - energy * 400; break;
    case "chorus": base = 2050 - energy * 450; break;
    case "gtr_solo":
    case "drum_solo":
    case "keys_solo":
    case "bass_solo": base = 2000 - energy * 400; break;
    case "bridge": base = 2150 - energy * 400; break;
    case "breakdown": base = 2350 - energy * 550; break;
    case "outro": base = 2200 - energy * 380; break;
    default: base = 2200 - energy * 400; break;
  }
  // Tempo scaling: slightly more breathing room in slow ballads, slightly brisker at fast tempos.
  if (bpm < 92) base *= 1.15;
  else if (bpm > 148) base *= 0.92;
  return Math.max(1350, Math.min(3100, base));
}

function pickWeighted(candidates, rng) {
  if (!candidates.length) return null;
  let total = 0;
  for (const item of candidates) total += Math.max(0, item.score);
  if (total <= 0) return candidates[0];
  let r = rng() * total;
  for (const item of candidates) {
    r -= Math.max(0, item.score);
    if (r <= 0) return item;
  }
  return candidates[candidates.length - 1];
}

function activePartsInWindow(data, parts, startTick, endTick) {
  const active = {};
  for (const k of ["guitar", "bass", "drums", "keys"]) {
    active[k] = Boolean(parts[k]) && countInRange(data[k].notes, startTick, endTick) > 0;
  }
  active.vocals = Boolean(parts.vocals) && (
    overlapsRange(data.vocals.phrases, startTick, endTick)
    || overlapsRange(data.vocals.noteRanges, startTick, endTick)
  );
  return active;
}

function activeSoloAt(data, tick) {
  if (inRanges(data.guitar.solos, tick, 120, 0)) return "guitar";
  if (inRanges(data.drums.solos, tick, 120, 0)) return "drums";
  if (inRanges(data.keys.solos, tick, 120, 0)) return "keys";
  if (inRanges(data.bass.solos, tick, 120, 0)) return "bass";
  return null;
}

function chooseCameraShot({
  tick,
  ms,
  anchorKind,
  anchorPart,
  section,
  energy,
  active,
  soloPart,
  isDrumFill,
  isHeldVocal,
  parts,
  eligibleCoop,
  eligibleDirected,
  lastShot,
  lastSubject,
  recentShots,
  lastDirectedMs,
  musicStart,
  musicEndMs,
  rng,
}) {
  const isSinging = active.vocals;
  const activeList = ["guitar", "bass", "drums", "keys", "vocals"].filter((k) => active[k]);
  const exposedPart = activeList.length === 1 ? activeList[0] : null;

  // 1. Check if a directed cut is warranted here.
  const msSinceDir = ms - lastDirectedMs;
  const nearEnd = musicEndMs - ms <= 10000 && musicEndMs - ms >= 2500;
  const canDirect = eligibleDirected.length > 0 && tick >= musicStart && (musicEndMs - ms) >= 2400;

  let wantDirKind = null;
  let dirChance = 0;
  if (canDirect) {
    if (anchorKind === "solo_start" && anchorPart && msSinceDir >= 6500) {
      wantDirKind = anchorPart === "guitar" ? "guitar"
        : anchorPart === "drums" ? "drums"
          : anchorPart === "keys" ? "keys" : "bass";
      dirChance = 0.85;
    } else if (nearEnd && section.type === "outro" && msSinceDir >= 8000) {
      wantDirKind = "crowd";
      dirChance = 0.7;
    } else if (msSinceDir >= 10000) {
      if (soloPart === "guitar") {
        wantDirKind = "guitar";
        dirChance = 0.42;
      } else if (soloPart === "drums" || anchorKind === "fill_to_crash") {
        wantDirKind = anchorKind === "fill_to_crash" && energy > 0.72 && rng() < 0.4 ? "band" : "drums";
        dirChance = 0.36;
      } else if (soloPart === "keys") {
        wantDirKind = "keys";
        dirChance = 0.4;
      } else if (soloPart === "bass") {
        wantDirKind = "bass";
        dirChance = 0.4;
      } else if (isHeldVocal && isSinging) {
        wantDirKind = "vocal";
        dirChance = 0.45;
      } else if (anchorKind === "section_start" && section.type === "chorus") {
        wantDirKind = isSinging ? (rng() < 0.55 ? "vocal_or_duo" : "band") : "band";
        dirChance = 0.42;
      } else if (anchorKind === "od_start" || (anchorKind === "drum_crash" && energy > 0.7)) {
        wantDirKind = isSinging && rng() < 0.4 ? "vocal_duo" : (rng() < 0.65 ? "band" : "inst_duo");
        dirChance = 0.32;
      } else if (msSinceDir >= 16500 && energy >= 0.45) {
        wantDirKind = isSinging ? "vocal_or_duo" : (parts.guitar && parts.bass ? "inst_duo" : "band");
        dirChance = 0.3;
      }
    }
  }

  if (wantDirKind && rng() < dirChance) {
    const dirPool = eligibleDirected.filter((s) => {
      if (s.name === lastShot) return false;
      if (s.needsSinging && !isSinging) return false;
      if (wantDirKind === "vocal_or_duo") return s.kind === "vocal" || s.kind === "vocal_duo";
      if (wantDirKind === "crowd") return s.kind === "crowd" || s.kind === "climax" || s.kind === "band";
      return s.kind === wantDirKind;
    });
    if (dirPool.length) {
      const scored = dirPool.map((s) => {
        let score = s.weight;
        if (recentShots.includes(s.name)) score *= 0.35;
        return { shot: s, score };
      });
      const picked = pickWeighted(scored, rng);
      if (picked) return { ...picked.shot, directed: true };
    }
  }

  // 2. Build subject weights for coop_* shots based on musical context.
  const weights = {
    all_front: 0.22,
    vocal: 0,
    duo_with_v: 0,
    drums: 0.20,
    guitar: 0.18,
    bass: 0.08,
    keys: 0.08,
    duo_inst: 0.07,
  };

  if (exposedPart) {
    weights.all_front = 0.28;
    weights.vocal = exposedPart === "vocals" ? 0.72 : 0;
    weights.guitar = exposedPart === "guitar" ? 0.72 : 0;
    weights.drums = exposedPart === "drums" ? 0.72 : 0;
    weights.bass = exposedPart === "bass" ? 0.72 : 0;
    weights.keys = exposedPart === "keys" ? 0.72 : 0;
    weights.duo_with_v = 0;
    weights.duo_inst = 0;
  } else if (soloPart === "guitar") {
    weights.guitar = 0.50;
    weights.drums = 0.20;
    weights.all_front = 0.14;
    weights.duo_inst = 0.08;
    weights.bass = 0.04;
    weights.keys = 0.04;
  } else if (soloPart === "drums" || isDrumFill) {
    weights.drums = 0.52;
    weights.all_front = 0.22;
    weights.guitar = 0.12;
    weights.bass = 0.06;
    weights.keys = 0.04;
    weights.vocal = isSinging ? 0.08 : 0;
  } else if (soloPart === "keys") {
    weights.keys = 0.50;
    weights.all_front = 0.22;
    weights.drums = 0.15;
    weights.guitar = 0.08;
    weights.bass = 0.05;
  } else if (soloPart === "bass") {
    weights.bass = 0.50;
    weights.all_front = 0.22;
    weights.drums = 0.15;
    weights.guitar = 0.08;
    weights.keys = 0.05;
  } else if (isSinging) {
    if (section.type === "verse" || section.type === "breakdown") {
      weights.vocal = 0.34;
      weights.duo_with_v = 0.15;
      weights.all_front = 0.20;
      weights.drums = 0.14;
      weights.guitar = 0.09;
      weights.bass = 0.04;
      weights.keys = 0.04;
      weights.duo_inst = 0.03;
    } else if (section.type === "chorus") {
      weights.all_front = 0.25;
      weights.vocal = 0.24;
      weights.duo_with_v = 0.13;
      weights.drums = 0.18;
      weights.guitar = 0.09;
      weights.bass = 0.05;
      weights.keys = 0.04;
      weights.duo_inst = 0.04;
    } else {
      weights.vocal = 0.28;
      weights.duo_with_v = 0.13;
      weights.all_front = 0.22;
      weights.drums = 0.16;
      weights.guitar = 0.10;
      weights.bass = 0.05;
      weights.keys = 0.04;
      weights.duo_inst = 0.04;
    }
  } else {
    // Instrumental / vocals resting: never solo vocal.
    weights.vocal = 0;
    weights.duo_with_v = 0;
    weights.drums = section.type === "intro" ? 0.28 : 0.27;
    weights.all_front = section.type === "outro" ? 0.34 : 0.24;
    weights.guitar = 0.24;
    weights.duo_inst = 0.09;
    weights.bass = 0.09;
    weights.keys = 0.07;
  }

  // Anchor-specific boosts
  if (anchorKind === "voc_enter" && isSinging) {
    weights.vocal *= 2.1;
    weights.duo_with_v *= 1.4;
  } else if (anchorKind === "voc_held" && isSinging) {
    weights.vocal *= 1.9;
  } else if (anchorKind === "fill_to_crash" || anchorKind === "drum_crash") {
    weights.all_front *= 1.45;
    weights.drums *= 1.35;
  } else if (anchorKind === "section_start" && (section.type === "chorus" || section.type === "outro")) {
    weights.all_front *= 1.5;
  }

  // Down-weight inactive instruments (when other instruments are playing)
  if (activeList.length > 0) {
    if (!active.guitar) weights.guitar *= 0.2;
    if (!active.bass) weights.bass *= 0.25;
    if (!active.drums) weights.drums *= 0.2;
    if (!active.keys) weights.keys *= 0.15;
  }

  // Score every eligible coop_* shot
  const scored = [];
  for (const s of eligibleCoop) {
    if (s.needsSinging && !isSinging) continue;
    const subjW = weights[s.subject] || 0;
    if (subjW <= 0) continue;
    let score = subjW * s.weight;
    // Specific framing preferences
    if (isHeldVocal && s.name === "coop_v_closeup") score *= 1.8;
    if (soloPart === "guitar" && s.name === "coop_g_closeup_hand") score *= 1.6;
    if (isDrumFill && s.name === "coop_d_closeup_hand") score *= 1.7;
    if (section.type === "breakdown" && s.name.includes("closeup")) score *= 1.35;
    if (section.type === "chorus" && (s.name === "coop_all_far" || s.name === "coop_front_near")) score *= 1.25;

    // Anti-repetition
    if (s.name === lastShot) score *= 0.01;
    else if (s.subject === lastSubject) score *= soloPart ? 0.35 : 0.15;
    const recentIdx = recentShots.lastIndexOf(s.name);
    if (recentIdx >= 0) score *= 0.45;

    scored.push({ shot: s, score });
  }

  if (!scored.length) {
    const fallback = eligibleCoop.find((s) => s.name !== lastShot && !s.needsSinging)
      || eligibleCoop[0]
      || VENUE_COOP_SHOTS[0];
    return { ...fallback, directed: false };
  }
  const picked = pickWeighted(scored, rng);
  return { ...picked.shot, directed: false };
}

function buildCameraTimeline({
  measures,
  sections,
  anchors,
  data,
  parts,
  tempoHelpers,
  musicStart,
  musicEnd,
  endTick,
  rng,
}) {
  const hasReq = (shot) => shot.requires.every((p) => Boolean(parts[p]));
  const eligibleCoop = VENUE_COOP_SHOTS.filter(hasReq);
  const eligibleDirected = VENUE_DIRECTED_SHOTS.filter(hasReq);

  const cameraMap = new Map();
  cameraMap.set(0, "[coop_all_far]");

  const startCutTick = Math.max(PPQ, Math.min(musicStart || PPQ, endTick - PPQ));
  const musicEndMs = tempoHelpers.tickToMs(Math.min(musicEnd || endTick, endTick));
  const endMs = tempoHelpers.tickToMs(endTick);

  let lastCutTick = 0;
  let lastCutMs = 0;
  let lastShot = "coop_all_far";
  let lastSubject = "all_front";
  let lastWasDirected = false;
  let lastDirectedMs = -30000;
  const recentShots = ["coop_all_far"];

  // Index into anchors for fast scanning
  let anchorIdx = 0;
  while (anchorIdx < anchors.length && anchors[anchorIdx].tick < startCutTick) anchorIdx += 1;

  // Walk forward from startCutTick to at least 2 beats before musicEnd so the closing shot breathes.
  const stopTick = Math.max(startCutTick, Math.min(endTick - PPQ * 2, (musicEnd || endTick) - PPQ * 2));
  let guard = 0;
  while (lastCutTick < stopTick && guard < 10000) {
    guard += 1;
    const curSec = sectionAt(sections, Math.max(lastCutTick, startCutTick));
    const curBpm = tempoHelpers.bpmAt(lastCutTick);
    // Estimate local energy at lastCutTick
    let curEnergy = curSec.energy;
    for (let i = 0; i < measures.length; i += 1) {
      if (measures[i].startTick <= lastCutTick && lastCutTick < measures[i].endTick) {
        curEnergy = measures[i].energy;
        break;
      }
    }

    const baseTargetMs = targetCutMs(curSec.type, curEnergy, curBpm);
    const minWaitMs = lastWasDirected ? Math.max(2800, baseTargetMs * 1.15) : Math.max(1050, baseTargetMs * 0.62);
    const hardMinMs = lastWasDirected ? 2600 : 750;
    const maxWaitMs = lastWasDirected ? Math.max(4400, baseTargetMs * 1.8) : baseTargetMs * 1.48;

    const minTick = Math.max(startCutTick, lastCutTick + PPQ);
    const idealMs = lastCutMs + baseTargetMs;
    const earliestMs = lastCutMs + hardMinMs;
    const windowStartMs = lastCutMs + minWaitMs;
    const windowEndMs = lastCutMs + maxWaitMs;

    // Advance anchorIdx to >= minTick
    while (anchorIdx < anchors.length && anchors[anchorIdx].tick < minTick) anchorIdx += 1;

    let bestAnchor = null;
    let bestScore = -Infinity;
    for (let i = anchorIdx; i < anchors.length; i += 1) {
      const a = anchors[i];
      if (a.tick >= stopTick) break;
      if (a.ms < earliestMs) continue;
      if (a.ms > windowEndMs) break;
      // Allow major musical events (section_start, solo_start, fill_to_crash) slightly earlier than minWaitMs
      const isMajor = a.kind === "section_start" || a.kind === "solo_start" || a.kind === "fill_to_crash";
      if (a.ms < windowStartMs && !isMajor) continue;
      const distPenalty = Math.abs(a.ms - idealMs) / Math.max(500, baseTargetMs);
      const score = a.weight - distPenalty * 3.2;
      if (score > bestScore) {
        bestScore = score;
        bestAnchor = a;
      }
    }

    // If no anchor inside window, pick the next anchor after minTick (or stop).
    if (!bestAnchor) {
      if (anchorIdx < anchors.length && anchors[anchorIdx].tick < stopTick) {
        bestAnchor = anchors[anchorIdx];
      } else {
        break;
      }
    }

    const cutTick = bestAnchor.tick;
    const cutMs = bestAnchor.ms;
    if (cutTick <= lastCutTick || cutTick >= endTick) break;

    const cutSec = sectionAt(sections, cutTick);
    const cutBpm = tempoHelpers.bpmAt(cutTick);
    let cutEnergy = cutSec.energy;
    for (let i = 0; i < measures.length; i += 1) {
      if (measures[i].startTick <= cutTick && cutTick < measures[i].endTick) {
        cutEnergy = measures[i].energy;
        break;
      }
    }
    const lookAheadTicks = Math.max(PPQ * 2, Math.round((cutBpm / 60) * PPQ * 1.8));
    const active = activePartsInWindow(data, parts, cutTick - 60, cutTick + lookAheadTicks);
    const soloPart = activeSoloAt(data, cutTick);
    const isDrumFill = inRanges(data.drums.fills, cutTick, 120, 240)
      || bestAnchor.kind === "drum_fill_start"
      || countInRange(data.drums.toms, cutTick, cutTick + PPQ * 2) >= 3;
    const isHeldVocal = inRanges(data.vocals.heldRanges, cutTick, 120, 0)
      || bestAnchor.kind === "voc_held";

    const picked = chooseCameraShot({
      tick: cutTick,
      ms: cutMs,
      anchorKind: bestAnchor.kind,
      anchorPart: bestAnchor.part,
      section: cutSec,
      energy: cutEnergy,
      active,
      soloPart,
      isDrumFill,
      isHeldVocal,
      parts,
      eligibleCoop,
      eligibleDirected,
      lastShot,
      lastSubject,
      recentShots,
      lastDirectedMs,
      musicStart: startCutTick,
      musicEndMs,
      rng,
    });

    cameraMap.set(cutTick, `[${picked.name}]`);
    lastCutTick = cutTick;
    lastCutMs = cutMs;
    lastShot = picked.name;
    lastSubject = picked.subject;
    lastWasDirected = Boolean(picked.directed);
    if (picked.directed) lastDirectedMs = cutMs;
    recentShots.push(picked.name);
    if (recentShots.length > 5) recentShots.shift();
  }

  // Closing wide establishing shot at/near musicEnd (matching official RB3 bookends).
  const closeTick = Math.max(0, Math.min(endTick - PPQ, Math.round(musicEnd || (endTick - PPQ))));
  if (closeTick >= lastCutTick + PPQ * 2 && closeTick < endTick && endMs - lastCutMs > 1200) {
    const closeShot = lastShot === "coop_all_far" ? "coop_all_behind" : "coop_all_far";
    cameraMap.set(closeTick, `[${closeShot}]`);
  }

  return cameraMap;
}

function buildLightingAndEffects({
  measures,
  sections,
  data,
  tempoHelpers,
  musicStart,
  musicEnd,
  endTick,
  rng,
}) {
  const lightingMap = new Map();
  const keyframeMap = new Map();
  const postprocMap = new Map();
  const fogMap = new Map();
  const bonusfxTicks = [];

  // Song-level cohesive palette (warm vs cool bias + 2–4 tasteful .pp accents)
  const warmBias = rng() < 0.55;
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  const versePool = warmBias
    ? ["manual_warm", "verse", "loop_warm", "sweep"]
    : ["manual_cool", "verse", "loop_cool", "sweep"];
  const prechorusPool = ["sweep", "dischord", "verse", "strobe_slow"];
  const chorusHighPool = ["chorus", "dischord", "stomp", "strobe_fast", "searchlights"];
  const chorusMidPool = ["chorus", "searchlights", "manual_warm", "dischord"];
  const bridgePool = ["dischord", "sweep", "silhouettes_spot", "harmony", "manual_cool"];
  const soloPool = ["dischord", "frenzy", "searchlights", "strobe_fast"];
  const breakdownPool = ["silhouettes_spot", "silhouettes", "blackout_spot", "blackout_fast"];
  const outroPool = ["manual_warm", "sweep", "searchlights", "silhouettes"];

  // These are held for whole sections, so only looks that stay comfortable to
  // watch belong here: no trails, inverted, night-vision or psychedelic effects.
  const ppChorus = rng() < 0.65
    ? pick(["film_contrast_blue.pp", "film_contrast_red.pp", "film_contrast.pp", "bloom.pp"])
    : "ProFilm_a.pp";
  const ppSolo = pick(["film_contrast_red.pp", "film_contrast_blue.pp", "film_contrast.pp", "bloom.pp"]);
  const ppBreakdown = pick(["desat_blue.pp", "film_silvertone.pp", "film_16mm.pp"]);

  // Tick 0 base events (always present, checked in RB3 and the tests).
  lightingMap.set(0, "intro");
  postprocMap.set(0, "ProFilm_a.pp");

  let lastBaseLight = "intro";
  let lastPp = "ProFilm_a.pp";
  let lastPpTick = 0;
  let fogOn = false;
  const setFog = (tick, wantOn) => {
    if (tick <= 0 || tick >= endTick || wantOn === fogOn) return;
    fogMap.set(tick, wantOn ? "[FogOn]" : "[FogOff]");
    fogOn = wantOn;
  };
  const setPp = (tick, pp, force = false) => {
    if (tick < 0 || tick >= endTick || !VENUE_POSTPROC_EFFECTS.has(pp)) return;
    if (pp === lastPp) return;
    if (!force && tick - lastPpTick < PPQ * 12) return;
    postprocMap.set(tick, pp);
    lastPp = pp;
    lastPpTick = tick;
  };

  const pickDistinct = (pool, avoid) => {
    const filtered = pool.filter((p) => p !== avoid);
    return pick(filtered.length ? filtered : pool);
  };

  // 1. Base lighting, post-processing, and fog per section
  let chorusIndex = 0;
  for (let i = 0; i < sections.length; i += 1) {
    const sec = sections[i];
    const t = sec.tick;
    if (t >= endTick) continue;

    let preset = null;
    if (t === 0) {
      // Keep [lighting (intro)] at tick 0; if musicStart is later and intro is long, transition into intro mood there.
      if (musicStart > PPQ * 2 && musicStart < Math.min(sec.endTick - PPQ * 4, endTick)) {
        const introMood = sec.energy > 0.6 ? "searchlights" : (warmBias ? "manual_warm" : "silhouettes_spot");
        lightingMap.set(musicStart, introMood);
        lastBaseLight = introMood;
      }
      continue;
    }

    switch (sec.type) {
      case "intro":
        preset = sec.energy > 0.62 ? pickDistinct(["searchlights", "sweep", "manual_warm"], lastBaseLight)
          : pickDistinct(["manual_warm", "silhouettes_spot", "loop_warm", "blackout_spot"], lastBaseLight);
        setPp(t, "ProFilm_a.pp", true);
        if (sec.energy < 0.4) setFog(t, true);
        break;
      case "verse":
        preset = pickDistinct(versePool, lastBaseLight);
        setPp(t, "ProFilm_a.pp", true);
        setFog(t, false);
        break;
      case "prechorus":
        preset = pickDistinct(prechorusPool, lastBaseLight);
        setPp(t, "ProFilm_a.pp");
        break;
      case "chorus":
        chorusIndex += 1;
        preset = pickDistinct(sec.energy >= 0.68 ? chorusHighPool : chorusMidPool, lastBaseLight);
        setPp(t, chorusIndex >= 1 ? ppChorus : "ProFilm_a.pp", true);
        setFog(t, false);
        break;
      case "gtr_solo":
      case "drum_solo":
      case "keys_solo":
      case "bass_solo":
        preset = pickDistinct(soloPool, lastBaseLight);
        setPp(t, ppSolo, true);
        setFog(t, false);
        break;
      case "bridge":
        preset = pickDistinct(bridgePool, lastBaseLight);
        setPp(t, sec.energy < 0.45 ? ppBreakdown : "ProFilm_a.pp");
        if (sec.energy < 0.45) setFog(t, true);
        break;
      case "breakdown":
        preset = pickDistinct(breakdownPool, lastBaseLight);
        setPp(t, ppBreakdown, true);
        setFog(t, true);
        break;
      case "riff":
        preset = pickDistinct(sec.energy >= 0.65 ? chorusHighPool : chorusMidPool, lastBaseLight);
        setPp(t, "ProFilm_a.pp");
        break;
      case "outro":
        preset = pickDistinct(outroPool, lastBaseLight);
        setPp(t, "ProFilm_a.pp", true);
        break;
      default:
        preset = pickDistinct(sec.energy >= 0.65 ? chorusMidPool : versePool, lastBaseLight);
        setPp(t, "ProFilm_a.pp");
        break;
    }

    if (preset && VENUE_LIGHTING_PRESETS.has(preset)) {
      lightingMap.set(t, preset);
      lastBaseLight = preset;
    }

    // Mid-section lighting lift on long sections (>= 12 measures)
    if (sec.measureCount >= 12) {
      const midTick = Math.round((sec.tick + sec.endTick) / 2);
      // Snap to nearest measure start
      const midM = measures.find((m) => m.startTick >= midTick && m.startTick < sec.endTick - PPQ * 8);
      if (midM && !lightingMap.has(midM.startTick)) {
        const liftPool = sec.type === "verse" ? versePool
          : sec.type === "chorus" ? chorusHighPool
            : sec.type === "bridge" ? bridgePool : chorusMidPool;
        const lifted = pickDistinct(liftPool, lastBaseLight);
        lightingMap.set(midM.startTick, lifted);
        lastBaseLight = lifted;
      }
    }
  }

  // Solo phrases that don't coincide with a named solo section still get solo lighting & postproc.
  const hasNearPp = (tick, dist) => {
    for (const k of postprocMap.keys()) {
      if (Math.abs(k - tick) < dist) return true;
    }
    return false;
  };
  const allSolos = [
    ...data.guitar.solos, ...data.drums.solos, ...data.keys.solos, ...data.bass.solos,
  ].sort((a, b) => a[0] - b[0]);
  // The look in effect at `tick` (the sections pass above left the song's last one).
  const activeAt = (map, tick, fallback) => {
    let value = fallback;
    let best = -1;
    for (const [k, v] of map) if (k <= tick && k > best) { best = k; value = v; }
    return value;
  };
  for (const [start, end] of allSolos) {
    if (start > 0 && start < endTick - PPQ * 4 && !lightingMap.has(start)) {
      lastBaseLight = activeAt(lightingMap, start, "intro");
      lastPp = activeAt(postprocMap, start, "ProFilm_a.pp");
      const sp = pickDistinct(soloPool, lastBaseLight);
      lightingMap.set(start, sp);
      lastBaseLight = sp;
      if (!hasNearPp(start, PPQ * 8)) setPp(start, ppSolo, true);
    }
    if (end > start + PPQ * 4 && end < endTick - PPQ * 2 && !hasNearPp(end, PPQ * 8)) {
      lastPp = activeAt(postprocMap, end, "ProFilm_a.pp");
      const endSec = sectionAt(sections, end);
      setPp(end, endSec.type === "chorus" ? ppChorus : "ProFilm_a.pp", true);
    }
  }

  // Closing blackout at musicEnd
  const closingTick = Math.min(endTick - PPQ, Math.round(musicEnd || 0));
  if (closingTick > PPQ * 4 && closingTick < endTick && !lightingMap.has(closingTick)) {
    lightingMap.set(closingTick, "blackout_fast");
    setFog(closingTick, false);
  }

  // Cut flashing presets short and settle into a steadier one for the rest.
  const heldLights = [...lightingMap.entries()].sort((a, b) => a[0] - b[0]);
  for (let i = 0; i < heldLights.length; i += 1) {
    const [start, preset] = heldLights[i];
    const beats = BURST_LIGHT_BEATS[preset];
    if (!beats) continue;
    const settle = start + PPQ * (tempoHelpers.bpmAt(start) < 100 ? beats / 2 : beats);
    const [nextTick, nextPreset] = heldLights[i + 1] || [endTick, null];
    if (settle >= nextTick) continue;
    lightingMap.set(settle, pickDistinct(["chorus", "searchlights", "sweep", "dischord"], nextPreset));
  }

  // Record which ticks are true base transitions (not crash flash restores)
  const baseLightTicks = new Set(lightingMap.keys());

  // 2. Crash flashes (flare_fast for 1 beat on major drum crashes in energetic sections)
  //    + BonusFX on the biggest chorus/overdrive crashes.
  const baseEntries = [...lightingMap.entries()].sort((a, b) => a[0] - b[0]);
  const baseLightAt = (tick) => {
    let active = "intro";
    let nextTick = endTick;
    for (let i = 0; i < baseEntries.length; i += 1) {
      if (baseEntries[i][0] <= tick) {
        active = baseEntries[i][1];
        nextTick = i + 1 < baseEntries.length ? baseEntries[i + 1][0] : endTick;
      } else {
        break;
      }
    }
    return { active, nextTick };
  };

  let lastFlareTick = -PPQ * 16;
  let lastBonusTick = -PPQ * 64;
  let bonusCount = 0;

  for (const crashTick of data.drums.crashes) {
    if (crashTick < Math.max(PPQ * 2, musicStart || 0) || crashTick >= endTick - PPQ * 2) continue;
    const sec = sectionAt(sections, crashTick);
    const energeticSec = sec.type === "chorus" || sec.type === "gtr_solo" || sec.type === "drum_solo"
      || sec.type === "keys_solo" || sec.type === "bridge" || sec.type === "riff"
      || (sec.type === "outro" && sec.energy >= 0.62);

    // BonusFX: chorus downbeat crash (or overdrive+crash), max 3–4 per song, >= 16 bars apart
    const isNearSectionStart = Math.abs(crashTick - sec.tick) <= PPQ;
    const isNearOd = hasNearTick(
      [...data.guitar.star, ...data.drums.star, ...data.bass.star, ...data.vocals.star].map(([s]) => s).sort((a, b) => a - b),
      crashTick,
      PPQ,
    );
    const afterFill = data.drums.fills.some(([, end]) => crashTick >= end - 120 && crashTick <= end + PPQ * 2)
      || countInRange(data.drums.toms, crashTick - PPQ * 2, crashTick - 30) >= 2;

    if (bonusCount < 4 && crashTick - lastBonusTick >= PPQ * 64 && sec.energy >= 0.62) {
      if ((sec.type === "chorus" && (isNearSectionStart || afterFill)) || (isNearOd && energeticSec)) {
        bonusfxTicks.push(crashTick);
        lastBonusTick = crashTick;
        bonusCount += 1;
      }
    }

    if (!energeticSec) continue;
    if (crashTick - lastFlareTick < PPQ * 8) continue;
    if (lightingMap.has(crashTick)) continue;
    const { active, nextTick } = baseLightAt(crashTick);
    if (active === "flare_fast" || active === "blackout_fast" || active === "blackout_slow" || active === "strobe_fast") continue;
    const bpm = tempoHelpers.bpmAt(crashTick);
    const flashLen = bpm > 155 ? PPQ * 2 : PPQ;
    const restoreTick = crashTick + flashLen;
    if (restoreTick >= nextTick - PPQ || restoreTick >= endTick) continue;
    // Only flash on strong crashes (after fill, downbeat, or high energy)
    const m = measures.find((item) => item.startTick <= crashTick && crashTick < item.endTick);
    const onDownbeat = m && Math.abs(crashTick - m.startTick) <= 60;
    if (!afterFill && !onDownbeat && sec.energy < 0.72) continue;

    lightingMap.set(crashTick, "flare_fast");
    if (!lightingMap.has(restoreTick)) lightingMap.set(restoreTick, active);
    lastFlareTick = crashTick;
  }

  // Fallback BonusFX for drumless high-energy songs (e.g. guitar+vocals): chorus 2+ start
  if (bonusCount === 0 && !data.drums.present) {
    let cSeen = 0;
    for (const sec of sections) {
      if (sec.type !== "chorus" || sec.tick <= 0 || sec.tick >= endTick - PPQ * 4) continue;
      cSeen += 1;
      if (cSeen >= 2 && bonusCount < 2 && sec.tick - lastBonusTick >= PPQ * 64 && sec.energy >= 0.65) {
        bonusfxTicks.push(sec.tick);
        lastBonusTick = sec.tick;
        bonusCount += 1;
      }
    }
  }

  // 3. Lighting keyframes ([first] / [next]) strictly inside keyframed lighting segments!
  const finalLights = [...lightingMap.entries()].sort((a, b) => a[0] - b[0]);
  for (let i = 0; i < finalLights.length; i += 1) {
    const [segStart, preset] = finalLights[i];
    if (!KEYFRAMED_LIGHTS.has(preset)) continue;
    const segEnd = i + 1 < finalLights.length ? finalLights[i + 1][0] : endTick;
    if (segEnd <= segStart) continue;

    if (baseLightTicks.has(segStart)) keyframeMap.set(segStart, "[first]");
    else keyframeMap.set(segStart, "[next]");

    const bpm = tempoHelpers.bpmAt(segStart);
    let step;
    if (preset === "stomp") {
      step = bpm <= 140 ? Math.round(PPQ / 2) : PPQ;
    } else if (preset === "chorus" || preset === "dischord") {
      step = bpm > 160 ? PPQ * 2 : PPQ;
    } else {
      // manual_warm, manual_cool, verse, silhouettes_spot, blackout_spot
      step = bpm > 165 ? PPQ * 4 : PPQ * 2;
    }
    step = Math.max(240, step);

    for (let t = segStart + step; t < segEnd - 60 && t < endTick; t += step) {
      if (!keyframeMap.has(t)) keyframeMap.set(t, "[next]");
    }
  }

  return { lightingMap, keyframeMap, postprocMap, fogMap, bonusfxTicks };
}

function buildSpotlightsAndSingalong({ measures, data, parts, endTick }) {
  const notes = [];
  const maxEnd = Math.max(1, endTick - 15);
  const addRange = (start, end, key) => {
    const s = Math.max(0, Math.round(start));
    const e = Math.min(maxEnd, Math.round(end));
    if (e - s < 60) return;
    notes.push({ tick: s, length: e - s, key });
  };

  // Spotlights during explicit solos (only for present parts)
  for (const part of ["guitar", "drums", "keys", "bass"]) {
    if (!parts[part]) continue;
    const key = SPOTLIGHT_KEY[part];
    for (const [start, end] of data[part].solos) addRange(start, end, key);
  }

  // Spotlights during exposed single-instrument runs >= 2 measures (e.g. guitar intro, vocal a cappella)
  let runPart = null;
  let runStart = 0;
  let runEnd = 0;
  let runMeasures = 0;
  const flushRun = () => {
    if (runPart && runMeasures >= 2 && parts[runPart] && SPOTLIGHT_KEY[runPart]) {
      const key = SPOTLIGHT_KEY[runPart];
      // Avoid overlapping an explicit solo spotlight on the same key
      const overlaps = notes.some((n) => n.key === key && n.tick < runEnd && n.tick + n.length > runStart);
      if (!overlaps) addRange(runStart, runEnd, key);
    }
    runPart = null;
    runMeasures = 0;
  };
  for (const m of measures) {
    const solo = m.activeParts.length === 1 ? m.activeParts[0] : null;
    if (solo && solo === runPart) {
      runEnd = m.endTick;
      runMeasures += 1;
    } else {
      flushRun();
      if (solo) {
        runPart = solo;
        runStart = m.startTick;
        runEnd = m.endTick;
        runMeasures = 1;
      }
    }
  }
  flushRun();

  // Singalong notes during vocal harmony phrases (only for present backup instruments)
  if (parts.vocals && data.vocals.hasHarmonies && data.vocals.harmonyPhrases.length) {
    for (const [start, end] of data.vocals.harmonyPhrases) {
      if (end - start < PPQ) continue;
      if (parts.guitar) addRange(start, end, SINGALONG_KEY.guitar);
      if (parts.bass) addRange(start, end, SINGALONG_KEY.bass);
    }
  }

  // Dedupe & merge overlapping intervals per MIDI key
  const byKey = new Map();
  for (const n of notes) {
    if (!byKey.has(n.key)) byKey.set(n.key, []);
    byKey.get(n.key).push([n.tick, n.tick + n.length]);
  }
  const mergedNotes = [];
  for (const [key, list] of byKey) {
    list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out = [];
    for (const [s, e] of list) {
      const prev = out[out.length - 1];
      if (prev && s <= prev[1] + 60) {
        if (e > prev[1]) prev[1] = e;
      } else {
        out.push([s, e]);
      }
    }
    for (const [s, e] of out) {
      if (e > s && e <= maxEnd) mergedNotes.push({ tick: s, length: e - s, key });
    }
  }
  mergedNotes.sort((a, b) => a.tick - b.tick || a.key - b.key);
  return mergedNotes;
}

/**
 * Generates Rock Band 3 VENUE track events (text events and spotlight/singalong notes).
 *
 * @param {object} input
 * @param {object} input.parts - { guitar, bass, drums, keys, vocals } booleans
 * @param {Array}  input.sections - [{ tick, text }] from EVENTS track
 * @param {number} input.musicStart - [music_start] tick
 * @param {number} input.musicEnd - [music_end] tick
 * @param {number} input.endTick - [end] tick (all generated events strictly < endTick)
 * @param {Array}  input.tsList - [{ tick, numerator, exponent }]
 * @param {Array}  input.tempos - [{ tick, bpm }]
 * @param {object} input.partData - compiled notes/solos/fills/crashes/phrases per part
 * @returns {{ texts: Array<{tick:number, text:string}>, notes: Array<{tick:number, length:number, key:number}> }}
 */
export function generateRbVenue(input = {}) {
  const parts = {
    guitar: Boolean(input.parts?.guitar),
    bass: Boolean(input.parts?.bass),
    drums: Boolean(input.parts?.drums),
    keys: Boolean(input.parts?.keys),
    vocals: Boolean(input.parts?.vocals),
  };
  const endTick = Math.max(PPQ, Math.round(Number(input.endTick) || PPQ * 4));
  const musicStart = Math.max(0, Math.min(endTick - 1, Math.round(Number(input.musicStart) || 0)));
  const musicEnd = Math.max(musicStart, Math.min(endTick - 1, Math.round(Number(input.musicEnd) || (endTick - PPQ))));

  const tempoHelpers = buildTempoHelpers(input.tempos, PPQ);
  const measures = buildMeasureGrid(input.tsList, tempoHelpers, endTick, PPQ);
  const data = normalizePartData(input.partData, parts);
  const sections = buildSections(input.sections, data, endTick);
  analyzeMeasures(measures, sections, data, parts);

  const seed = hashSongSeed({
    parts,
    sections,
    tempos: tempoHelpers.tempos,
    tsList: input.tsList,
    endTick,
    musicStart,
    musicEnd,
    partData: data,
  });
  const rng = createRng(seed);

  const anchors = collectAnchors(measures, sections, data, tempoHelpers, endTick);
  const cameraMap = buildCameraTimeline({
    measures,
    sections,
    anchors,
    data,
    parts,
    tempoHelpers,
    musicStart,
    musicEnd,
    endTick,
    rng,
  });

  const {
    lightingMap,
    keyframeMap,
    postprocMap,
    fogMap,
    bonusfxTicks,
  } = buildLightingAndEffects({
    measures,
    sections,
    data,
    tempoHelpers,
    musicStart,
    musicEnd,
    endTick,
    rng,
  });

  const notes = buildSpotlightsAndSingalong({ measures, data, parts, endTick });

  // Combine all text events in clean deterministic order per tick:
  // postproc (0) -> lighting (1) -> keyframe (2) -> camera (3) -> fog (4) -> bonusfx (5)
  const combined = [];
  const push = (tick, text, order) => {
    const t = Math.max(0, Math.round(tick));
    if (t >= endTick) return;
    combined.push({ tick: t, text, order });
  };
  for (const [tick, pp] of postprocMap) push(tick, `[${pp}]`, 0);
  for (const [tick, light] of lightingMap) push(tick, `[lighting (${light})]`, 1);
  for (const [tick, kf] of keyframeMap) push(tick, kf, 2);
  for (const [tick, cam] of cameraMap) push(tick, cam, 3);
  for (const [tick, fog] of fogMap) push(tick, fog, 4);
  for (const tick of bonusfxTicks) push(tick, "[bonusfx]", 5);

  combined.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const seen = new Set();
  const texts = [];
  for (const item of combined) {
    const k = `${item.tick}|${item.text}`;
    if (seen.has(k)) continue;
    seen.add(k);
    texts.push({ tick: item.tick, text: item.text });
  }

  return { texts, notes };
}
