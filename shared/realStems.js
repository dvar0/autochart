// Real stem metadata helpers shared by import and export: canonical stem
// keys, origin/partition checks, a streaming per-stem level meter, the
// silent-stem decision, and the stored RB stem-map JSON builder/validator.
// Pure JavaScript, no Node APIs and no dependencies.

import {
  FFMPEG_VORBIS_CHANNEL_MAP,
  rbResolveChannelSettings,
  rbStemMixPlans,
} from "./rbMogg.js";

export const REAL_STEM_KEYS = ["guitar", "bass", "drums", "vocals", "keys", "rhythm", "backing", "other"];
export const REAL_STEM_INSTRUMENT_KEYS = ["guitar", "bass", "drums", "vocals", "keys", "rhythm"];
export const REAL_STEM_ORIGINS = ["rb-mogg", "folder-import", "user"];
// A stem is treated as silent when its mixed stereo peak is below this
// linear amplitude (-80 dBFS). Silent stems are dropped on import/export.
export const STEM_SILENCE_PEAK = 1e-4;
export const STEM_MAP_VERSION = 1;

const KEY_ALIASES = {
  drum: "drums",
  drums: "drums",
  piano: "keys",
  keys: "keys",
  keyboards: "keys",
  song: "backing",
  backing: "backing",
  rhythm: "rhythm",
  rhythm_guitar: "rhythm",
  other: "other",
  vocals: "vocals",
  vocal: "vocals",
  bass: "bass",
  guitar: "guitar",
};

/** Whether a key is one of the canonical stored stem keys. */
export function isRealStemKey(key) {
  return REAL_STEM_KEYS.includes(key);
}

/** Maps an RB tracks group or CH/YARG folder family name to a canonical key. */
export function canonicalStemKey(name) {
  const key = String(name ?? "").trim().toLowerCase();
  if (REAL_STEM_KEYS.includes(key)) return key;
  return KEY_ALIASES[key] || null;
}

export function rbGroupToStemKey(group) {
  return canonicalStemKey(group);
}

export function folderFamilyToStemKey(family) {
  return canonicalStemKey(family);
}

/**
 * Whether a stored stems map is a complete partition of assets.audio:
 * at least one valid stem and every stem imported from rb-mogg or a
 * multitrack folder.
 */
export function isCompleteStemPartition(stems) {
  if (!stems || typeof stems !== "object" || Array.isArray(stems)) return false;
  const entries = Object.entries(stems);
  if (!entries.length) return false;
  return entries.every(([key, stem]) =>
    isRealStemKey(key) &&
    stem && typeof stem === "object" &&
    (stem.origin === "rb-mogg" || stem.origin === "folder-import")
  );
}

function levelEntries(levels) {
  if (Array.isArray(levels)) {
    return levels
      .filter((entry) => entry && typeof entry === "object" && entry.id !== undefined)
      .map((entry) => ({
        id: String(entry.id),
        peak: Number(entry.peak),
        rmsDb: Number(entry.rmsDb),
      }));
  }
  if (levels && typeof levels === "object") {
    const source = levels.stems && typeof levels.stems === "object" && !Array.isArray(levels.stems)
      ? levels.stems
      : levels;
    return Object.entries(source)
      .filter(([, entry]) => entry && typeof entry === "object")
      .map(([id, entry]) => ({
        id,
        peak: Number(entry.peak),
        rmsDb: Number(entry.rmsDb),
      }));
  }
  return [];
}

/**
 * Streaming level meter for decoded multichannel frames. Accepts the result
 * of rbStemMixPlans (or a stemPlans array). `add(chunk)` takes interleaved
 * Float32 samples in FFmpeg's decoded order when ffmpegOrder is true.
 * `result()` returns one { id, peak, peakDb, rms, rmsDb, frames } per stem,
 * with levels of the stem's panned/volume-scaled stereo output (never clamped).
 */
export function createStemLevelMeter(plans, { channelCount = null, ffmpegOrder = true } = {}) {
  const isPlanArray = Array.isArray(plans);
  const stemPlans = isPlanArray
    ? plans
    : plans && Array.isArray(plans.stemPlans) ? plans.stemPlans : [];
  const ownerMap = !isPlanArray && plans && plans.channelOwner ? Int8Array.from(plans.channelOwner) : null;
  let channels = Number.isInteger(channelCount) && channelCount > 0 ? channelCount : 0;
  if (!channels && ownerMap) channels = ownerMap.length;
  if (!channels) {
    let maxChannel = -1;
    for (const plan of stemPlans) {
      for (const ch of plan.channels || []) {
        if (Number.isInteger(ch) && ch > maxChannel) maxChannel = ch;
      }
    }
    channels = maxChannel + 1;
  }
  const ownerByChannel = ownerMap
    ? ownerMap
    : new Int8Array(channels).fill(-1);
  if (!ownerMap) {
    stemPlans.forEach((plan, index) => {
      for (const ch of plan.channels || []) {
        if (ch >= 0 && ch < channels) ownerByChannel[ch] = index;
      }
    });
  }
  const map = ffmpegOrder ? FFMPEG_VORBIS_CHANNEL_MAP[channels] || null : null;
  const channelInputs = [];
  if (channels > 0) {
    for (let i = 0; i < channels; i += 1) {
      const vorbisCh = map && i < map.length ? map[i] : i;
      const owner = vorbisCh < ownerByChannel.length ? ownerByChannel[vorbisCh] : -1;
      if (owner < 0 || owner >= stemPlans.length) continue;
      const plan = stemPlans[owner];
      channelInputs.push({
        input: i,
        owner,
        gainL: plan.gainsL ? plan.gainsL[vorbisCh] || 0 : 1,
        gainR: plan.gainsR ? plan.gainsR[vorbisCh] || 0 : 1,
      });
    }
  }

  const stemCount = stemPlans.length;
  const peaks = new Float64Array(stemCount);
  const sumSquares = new Float64Array(stemCount);
  const scratchL = new Float64Array(stemCount);
  const scratchR = new Float64Array(stemCount);
  let framesProcessed = 0;
  let carry = new Float32Array(0);

  function add(chunk) {
    if (!chunk || !chunk.length || channels <= 0) return;
    const input = chunk instanceof Float32Array ? chunk : Float32Array.from(chunk);
    let samples;
    if (carry.length) {
      samples = new Float32Array(carry.length + input.length);
      samples.set(carry);
      samples.set(input, carry.length);
    } else {
      samples = input;
    }
    const totalFrames = Math.floor(samples.length / channels);
    if (totalFrames <= 0) {
      carry = samples;
      return;
    }
    for (let frame = 0; frame < totalFrames; frame += 1) {
      scratchL.fill(0);
      scratchR.fill(0);
      const base = frame * channels;
      for (const info of channelInputs) {
        const sample = samples[base + info.input];
        scratchL[info.owner] += sample * info.gainL;
        scratchR[info.owner] += sample * info.gainR;
      }
      for (let owner = 0; owner < stemCount; owner += 1) {
        const left = scratchL[owner];
        const right = scratchR[owner];
        const absLeft = Math.abs(left);
        const absRight = Math.abs(right);
        if (absLeft > peaks[owner]) peaks[owner] = absLeft;
        if (absRight > peaks[owner]) peaks[owner] = absRight;
        sumSquares[owner] += left * left + right * right;
      }
    }
    framesProcessed += totalFrames;
    const used = totalFrames * channels;
    carry = used < samples.length ? samples.slice(used) : new Float32Array(0);
  }

  function result() {
    return stemPlans.map((plan, owner) => {
      const peak = peaks[owner];
      const samples = framesProcessed * 2;
      const rms = samples > 0 ? Math.sqrt(sumSquares[owner] / samples) : 0;
      return {
        id: plan.id,
        peak,
        peakDb: peak > 0 ? 20 * Math.log10(peak) : -Infinity,
        rms,
        rmsDb: rms > 0 ? 20 * Math.log10(rms) : -Infinity,
        frames: framesProcessed,
      };
    });
  }

  return { add, result };
}

/**
 * Picks which stems to keep from level meter results. A stem is silent when
 * its peak is below STEM_SILENCE_PEAK (1e-4 / -80 dBFS). If no instrument
 * stem (guitar, bass, drums, vocals, keys, rhythm) remains, no stems are kept at all;
 * backing is only kept alongside at least one kept instrument stem.
 * Returns the kept stem ids in their input order.
 */
export function keepRealStems(levels, { silencePeak = STEM_SILENCE_PEAK } = {}) {
  const entries = levelEntries(levels);
  const audible = entries.filter((entry) =>
    REAL_STEM_KEYS.includes(entry.id) &&
    Number.isFinite(entry.peak) &&
    entry.peak >= silencePeak
  );
  const hasInstrument = audible.some((entry) => REAL_STEM_INSTRUMENT_KEYS.includes(entry.id));
  if (!hasInstrument) return [];
  return audible
    .filter((entry) => entry.id !== "backing" || hasInstrument)
    .map((entry) => entry.id);
}

/**
 * Builds the small stored RB stem-map JSON for the kept stems:
 * { version: 1, channelCount, gain?, stems: { [id]: { channels, pans, vols } } }.
 * Each kept stem lists only its Vorbis channels and the pan/volume values
 * for those channels; crowd channels are never in a stem. `options.gain`
 * (0..1) is stored when the import scaled an over-1.0 mix down.
 */
export function buildStemMap(dtaSong, channelCount, keptStemIds, { gain } = {}) {
  const multiPlan = rbStemMixPlans(dtaSong, channelCount);
  const settings = rbResolveChannelSettings(dtaSong, channelCount);
  const kept = new Set(Array.isArray(keptStemIds) ? keptStemIds : []);
  const crowdSet = new Set(settings.crowdChannels);
  const stems = {};
  for (const plan of multiPlan.stemPlans) {
    if (!kept.has(plan.id)) continue;
    const channels = plan.channels.filter((ch) => !crowdSet.has(ch));
    if (!channels.length) continue;
    stems[plan.id] = {
      channels,
      pans: channels.map((ch) => settings.pans[ch]),
      vols: channels.map((ch) => settings.vols[ch]),
    };
  }
  const map = { version: STEM_MAP_VERSION, channelCount: settings.channelCount, stems };
  if (gain !== undefined) {
    const value = Number(gain);
    if (!Number.isFinite(value) || value <= 0 || value > 1) {
      throw new RangeError("Stem map gain must be greater than 0 and at most 1.");
    }
    map.gain = value;
  }
  return map;
}

/**
 * Validates a stored RB stem map (object or JSON string) and returns a clean
 * copy. Throws a plain error on malformed maps, out-of-range channels,
 * overlapping stems, or a channel that is in crowdChannels (passed in
 * options or present on the map).
 */
export function validateStemMap(input, { crowdChannels = null } = {}) {
  let map = input;
  if (typeof map === "string") {
    try {
      map = JSON.parse(map);
    } catch {
      throw new Error("Stem map is not valid JSON.");
    }
  }
  if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error("Stem map must be an object.");
  if (map.version !== STEM_MAP_VERSION) throw new Error(`Unsupported stem map version ${map.version}.`);
  const channelCount = Number(map.channelCount);
  if (!Number.isInteger(channelCount) || channelCount <= 0 || channelCount > 256) {
    throw new Error("Stem map channelCount is invalid.");
  }
  let gain;
  if (map.gain !== undefined) {
    gain = Number(map.gain);
    if (!Number.isFinite(gain) || gain <= 0 || gain > 1) {
      throw new Error("Stem map gain is invalid.");
    }
  }
  const crowdList = Array.isArray(crowdChannels)
    ? crowdChannels
    : Array.isArray(map.crowdChannels) ? map.crowdChannels : [];
  const crowdSet = new Set(crowdList.map(Number));
  if (!map.stems || typeof map.stems !== "object" || Array.isArray(map.stems)) {
    throw new Error("Stem map stems must be an object.");
  }
  const seenChannels = new Set();
  const stems = {};
  for (const [id, entry] of Object.entries(map.stems)) {
    if (!REAL_STEM_KEYS.includes(id)) throw new Error(`Unknown stem key ${id} in stem map.`);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Stem map entry ${id} is invalid.`);
    }
    const channels = entry.channels;
    const pans = entry.pans;
    const vols = entry.vols;
    if (!Array.isArray(channels) || channels.length === 0) {
      throw new Error(`Stem map entry ${id} needs at least one channel.`);
    }
    if (!Array.isArray(pans) || pans.length !== channels.length) {
      throw new Error(`Stem map entry ${id} needs one pan per channel.`);
    }
    if (!Array.isArray(vols) || vols.length !== channels.length) {
      throw new Error(`Stem map entry ${id} needs one volume per channel.`);
    }
    const cleanChannels = [];
    const cleanPans = [];
    const cleanVols = [];
    for (let i = 0; i < channels.length; i += 1) {
      const ch = channels[i];
      if (!Number.isInteger(ch) || ch < 0 || ch >= channelCount) {
        throw new Error(`Stem map entry ${id} has an out-of-range channel.`);
      }
      if (seenChannels.has(ch)) throw new Error(`Stem map channel ${ch} is used by more than one stem.`);
      if (crowdSet.has(ch)) throw new Error(`Stem map channel ${ch} is a crowd channel.`);
      seenChannels.add(ch);
      const pan = Number(pans[i]);
      if (!Number.isFinite(pan) || pan < -1 || pan > 1) {
        throw new Error(`Stem map entry ${id} has an invalid pan.`);
      }
      const vol = Number(vols[i]);
      if (!Number.isFinite(vol) || vol < -96 || vol > 24) {
        throw new Error(`Stem map entry ${id} has an invalid volume.`);
      }
      cleanChannels.push(ch);
      cleanPans.push(pan);
      cleanVols.push(vol);
    }
    stems[id] = { channels: cleanChannels, pans: cleanPans, vols: cleanVols };
  }
  return { version: STEM_MAP_VERSION, channelCount, ...(gain !== undefined ? { gain } : {}), stems };
}
