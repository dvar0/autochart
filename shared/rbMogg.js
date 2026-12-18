// Harmonix MOGG container header, Rock Band channel mix planner and stereo
// mixer.
// Sources:
//   https://milo.ipg.pw/index.php/MOGG_File_Format
//   https://rock-band-customs.gitlab.io/authoring-moggs.html
//   https://xiph.org/vorbis/doc/Vorbis_I_spec.html#x1-810004.3.9
//   https://ffmpeg.org/ (libavcodec/vorbisdec.c, libavcodec/vorbis_data.c)
// Pure JavaScript, no Node APIs and no dependencies. Encrypted MOGGs are
// detected and never decrypted.

export const MOGG_UNENCRYPTED = 0x0a;

function u32le(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function isOggS(bytes, offset) {
  return bytes.length >= offset + 4 &&
    bytes[offset] === 0x4f && bytes[offset + 1] === 0x67 &&
    bytes[offset + 2] === 0x67 && bytes[offset + 3] === 0x53;
}

// Reads channels and sample rate out of a Vorbis identification packet in
// the first Ogg page at `offset`. Returns { channels: null, sampleRate: null }
// when the bytes don't hold one.
function sniffVorbisId(bytes, offset) {
  const none = { channels: null, sampleRate: null };
  if (!isOggS(bytes, offset) || bytes.length < offset + 28) return none;
  const pageSegments = bytes[offset + 26];
  const packet = offset + 27 + pageSegments;
  if (packet + 16 > bytes.length) return none;
  if (bytes[packet] !== 0x01) return none;
  const signature = "vorbis";
  for (let i = 0; i < 6; i += 1) {
    if (bytes[packet + 1 + i] !== signature.charCodeAt(i)) return none;
  }
  const channels = bytes[packet + 11] || null;
  const sampleRate = u32le(bytes, packet + 12) || null;
  return { channels, sampleRate };
}

/**
 * Parses the first bytes of a .mogg (or a raw Ogg Vorbis stream).
 * Returns { kind, version, encrypted, oggOffset, sampleRate, channels }.
 */
export function parseMoggHeader(bytes) {
  if (!bytes || bytes.length < 4) throw new Error("MOGG header is too short.");
  if (isOggS(bytes, 0)) {
    return {
      kind: "raw-ogg",
      version: MOGG_UNENCRYPTED,
      encrypted: false,
      oggOffset: 0,
      ...sniffVorbisId(bytes, 0),
    };
  }
  if (bytes.length < 8) throw new Error("MOGG header is too short.");
  const version = u32le(bytes, 0);
  const oggOffset = u32le(bytes, 4);
  if (version !== MOGG_UNENCRYPTED) {
    return { kind: "mogg", version, encrypted: true, oggOffset, sampleRate: null, channels: null };
  }
  const sniffed = oggOffset <= bytes.length
    ? sniffVorbisId(bytes, oggOffset)
    : { channels: null, sampleRate: null };
  return {
    kind: "mogg",
    version,
    encrypted: false,
    oggOffset,
    ...sniffed,
  };
}

// FFmpeg's vorbis decoder reorders output channels for 3, 5, 6, 7 and 8
// channels using ff_vorbis_channel_layout_offsets. The entry at output
// channel i is the Vorbis bitstream channel index held there. Verified
// against FFmpeg for 3/5/6/7/8 channels (compared with libvorbisfile, which
// returns Vorbis bitstream channel order). 1, 2, 4 and >8 are identity.
export const FFMPEG_VORBIS_CHANNEL_MAP = [
  [],
  [0],
  [0, 1],
  [0, 2, 1],
  [0, 1, 2, 3],
  [0, 2, 1, 3, 4],
  [0, 2, 1, 5, 3, 4],
  [0, 2, 1, 6, 5, 3, 4],
  [0, 2, 1, 7, 5, 6, 3, 4],
];

function bitstreamChannel(channelCount, outputChannel) {
  const map = FFMPEG_VORBIS_CHANNEL_MAP[channelCount];
  return map && outputChannel < map.length ? map[outputChannel] : outputChannel;
}

// Equal-power stereo pan law, centre at -3 dB.
// verify against real files: compare a centred mono stem against in-game
// playback to confirm -3 dB equal-power vs -6 dB linear pan.
function panGains(pan) {
  if (pan <= -1) return [1, 0];
  if (pan >= 1) return [0, 1];
  const t = (pan + 1) * 0.5;
  return [Math.cos(t * Math.PI * 0.5), Math.sin(t * Math.PI * 0.5)];
}

function validChannels(list, channelCount) {
  if (list === undefined || list === null) return [];
  const items = Array.isArray(list) ? list : [list];
  const out = [];
  for (const item of items) {
    const channel = Number(item);
    if (Number.isInteger(channel) && channel >= 0 && channel < channelCount && !out.includes(channel)) out.push(channel);
  }
  return out;
}

function resolveMixChannels(dtaSong, channelCount) {
  const channels = Math.max(0, Math.floor(Number(channelCount) || 0));
  const tracks = dtaSong && typeof dtaSong === "object" ? dtaSong.tracks || {} : {};
  const crowdChannels = validChannels(dtaSong && dtaSong.crowdChannels, channels);
  const stems = {
    drums: validChannels(tracks.drum, channels),
    bass: validChannels(tracks.bass, channels),
    guitar: validChannels(tracks.guitar, channels),
    vocals: validChannels(tracks.vocals, channels),
    keys: validChannels(tracks.keys, channels),
    backing: [],
    crowd: crowdChannels.slice(),
  };
  const assigned = new Set([
    ...stems.drums, ...stems.bass, ...stems.guitar, ...stems.vocals, ...stems.keys, ...crowdChannels,
  ]);
  for (let ch = 0; ch < channels; ch += 1) {
    if (!assigned.has(ch)) stems.backing.push(ch);
  }

  const dtaPans = dtaSong && Array.isArray(dtaSong.pans) ? dtaSong.pans : [];
  const dtaVols = dtaSong && Array.isArray(dtaSong.vols) ? dtaSong.vols : [];
  const crowdSet = new Set(crowdChannels);
  const gainsL = new Float32Array(channels);
  const gainsR = new Float32Array(channels);
  const resolvedPans = new Array(channels).fill(0);
  const resolvedVols = new Array(channels).fill(0);

  for (let ch = 0; ch < channels; ch += 1) {
    let pan = Number(dtaPans[ch]);
    if (!Number.isFinite(pan)) pan = channels === 2 ? (ch === 0 ? -1 : 1) : 0;
    pan = Math.max(-1, Math.min(1, pan));
    let vol = Number(dtaVols[ch]);
    if (!Number.isFinite(vol)) vol = 0;
    vol = Math.max(-96, Math.min(24, vol));
    resolvedPans[ch] = pan;
    resolvedVols[ch] = vol;
    if (crowdSet.has(ch)) continue;
    const amp = 10 ** (vol / 20);
    const [left, right] = panGains(pan);
    gainsL[ch] = amp * left;
    gainsR[ch] = amp * right;
  }

  const passthrough = channels === 2 &&
    crowdChannels.length === 0 &&
    Math.abs(resolvedPans[0] + 1) < 0.01 &&
    Math.abs(resolvedPans[1] - 1) < 0.01 &&
    Math.abs(resolvedVols[0]) < 0.1 &&
    Math.abs(resolvedVols[1]) < 0.1;

  return {
    channels, stems, crowdChannels, gainsL, gainsR, resolvedPans, resolvedVols, passthrough,
  };
}

/**
 * Works out which channels belong to which instrument and the stereo gains
 * for each Vorbis channel from a song's songs.dta tracks, pans, vols and
 * crowd_channels. With an already stereo, neutral 2-channel song the caller
 * can pass the Ogg stream through untouched (passthrough: true).
 */
export function rbAudioMixPlan(dtaSong, channelCount) {
  const resolved = resolveMixChannels(dtaSong, channelCount);
  return {
    channelCount: resolved.channels,
    passthrough: resolved.passthrough,
    stems: resolved.stems,
    crowdChannels: resolved.crowdChannels,
    gainsL: resolved.gainsL,
    gainsR: resolved.gainsR,
  };
}

/** Resolved per-channel pan [-1, 1] and volume [dB] values for a song. */
export function rbResolveChannelSettings(dtaSong, channelCount) {
  const resolved = resolveMixChannels(dtaSong, channelCount);
  return {
    channelCount: resolved.channels,
    pans: resolved.resolvedPans.slice(),
    vols: resolved.resolvedVols.slice(),
    crowdChannels: resolved.crowdChannels.slice(),
  };
}

/**
 * Mixes interleaved multichannel float samples into interleaved stereo.
 * With ffmpegOrder true the input channels are in FFmpeg's decoded order
 * and are mapped back to Vorbis bitstream channel indices before gains are
 * applied. Returns the number of frames written.
 */
export function mixMoggFrames(interleavedIn, channelCount, plan, outStereo, { ffmpegOrder = false } = {}) {
  const channels = Math.floor(Number(channelCount) || 0);
  if (channels <= 0) return 0;
  const frames = Math.min(
    Math.floor(interleavedIn.length / channels),
    Math.floor(outStereo.length / 2),
  );
  const gainsL = plan.gainsL;
  const gainsR = plan.gainsR;
  const map = ffmpegOrder ? FFMPEG_VORBIS_CHANNEL_MAP[channels] || null : null;
  let inAt = 0;
  let outAt = 0;
  for (let frame = 0; frame < frames; frame += 1) {
    let left = 0;
    let right = 0;
    for (let i = 0; i < channels; i += 1) {
      const vorbisCh = map && i < map.length ? map[i] : i;
      const sample = interleavedIn[inAt + i];
      const gainL = gainsL[vorbisCh] || 0;
      const gainR = gainsR[vorbisCh] || 0;
      left += sample * gainL;
      right += sample * gainR;
    }
    outStereo[outAt] = left;
    outStereo[outAt + 1] = right;
    inAt += channels;
    outAt += 2;
  }
  return frames;
}

/**
 * Planar version for a WebAudio AudioBuffer (whose channels are in FFmpeg's
 * decoded order when ffmpegOrder is true). Returns { left, right, sampleRate }.
 */
export function mixMoggAudioBuffer(audioBuffer, plan, { ffmpegOrder = false } = {}) {
  const channels = audioBuffer.numberOfChannels;
  const frames = audioBuffer.length;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  const map = ffmpegOrder ? FFMPEG_VORBIS_CHANNEL_MAP[channels] || null : null;
  const inputs = [];
  for (let i = 0; i < channels; i += 1) {
    const vorbisCh = map && i < map.length ? map[i] : i;
    inputs.push({
      data: audioBuffer.getChannelData(i),
      left: plan.gainsL[vorbisCh] || 0,
      right: plan.gainsR[vorbisCh] || 0,
    });
  }
  for (let frame = 0; frame < frames; frame += 1) {
    let l = 0;
    let r = 0;
    for (const input of inputs) {
      const sample = input.data[frame];
      l += sample * input.left;
      r += sample * input.right;
    }
    left[frame] = l;
    right[frame] = r;
  }
  return { left, right, sampleRate: audioBuffer.sampleRate };
}

const STEM_GROUP_ORDER = ["drums", "bass", "guitar", "vocals", "keys", "backing"];

/**
 * Builds both the full-mix plan and per-stem plans from one songs.dta song.
 * Channels listed in more than one tracks group go to the first group in
 * priority order (drums, bass, guitar, vocals, keys, backing); crowd
 * channels never belong to a stem. Returns { passthrough, mixPlan,
 * stemPlans, channelOwner }. stemPlans is empty when there is no named
 * instrument track (all non-crowd channels are backing).
 */
export function rbStemMixPlans(dtaSong, channelCount) {
  const resolved = resolveMixChannels(dtaSong, channelCount);
  const channels = resolved.channels;
  const mixPlan = rbAudioMixPlan(dtaSong, channels);
  const crowdSet = new Set(resolved.crowdChannels);
  const taken = new Set();
  const groupChannels = {};
  for (const id of STEM_GROUP_ORDER) {
    const list = [];
    for (const ch of resolved.stems[id] || []) {
      if (crowdSet.has(ch) || taken.has(ch)) continue;
      taken.add(ch);
      list.push(ch);
    }
    groupChannels[id] = list;
  }
  const hasNamedInstrument = STEM_GROUP_ORDER.some((id) => id !== "backing" && groupChannels[id].length > 0);
  const stemPlans = [];
  const channelOwner = new Int8Array(channels).fill(-1);
  if (hasNamedInstrument) {
    for (const id of STEM_GROUP_ORDER) {
      const groupChannelsForId = groupChannels[id];
      if (!groupChannelsForId.length) continue;
      const gainsL = new Float32Array(channels);
      const gainsR = new Float32Array(channels);
      let isMonoCentered = true;
      for (const ch of groupChannelsForId) {
        gainsL[ch] = resolved.gainsL[ch];
        gainsR[ch] = resolved.gainsR[ch];
        if (Math.abs(resolved.resolvedPans[ch]) >= 0.01) isMonoCentered = false;
      }
      const owner = stemPlans.length;
      for (const ch of groupChannelsForId) channelOwner[ch] = owner;
      stemPlans.push({
        id,
        channels: groupChannelsForId.slice(),
        gainsL,
        gainsR,
        isMonoCentered,
      });
    }
  }
  return {
    passthrough: mixPlan.passthrough,
    mixPlan,
    stemPlans,
    channelOwner,
  };
}

/**
 * Single-pass mix of decoded multichannel frames into the full mix and every
 * stem at once. stemPlans gainsL/gainsR are indexed by Vorbis channel.
 * outStems is an array of interleaved stereo Float32Arrays parallel to
 * multiPlan.stemPlans. Never clamps; values above 1.0 are preserved.
 */
export function mixMoggFramesMulti(
  interleavedIn,
  channelCount,
  multiPlan,
  outMix,
  outStems,
  { ffmpegOrder = true } = {},
) {
  const channels = Math.floor(Number(channelCount) || 0);
  if (channels <= 0) return 0;
  const stemPlans = multiPlan && Array.isArray(multiPlan.stemPlans) ? multiPlan.stemPlans : [];
  const owners = multiPlan && multiPlan.channelOwner ? multiPlan.channelOwner : null;
  const mixGainsL = multiPlan && multiPlan.mixPlan ? multiPlan.mixPlan.gainsL : [];
  const mixGainsR = multiPlan && multiPlan.mixPlan ? multiPlan.mixPlan.gainsR : [];
  const stemsOut = Array.isArray(outStems) ? outStems : [];
  const mixOut = outMix || new Float32Array(0);
  const frames = Math.min(
    Math.floor(interleavedIn.length / channels),
    Math.floor(mixOut.length / 2),
  );
  const map = ffmpegOrder ? FFMPEG_VORBIS_CHANNEL_MAP[channels] || null : null;
  const frameStemL = new Float32Array(stemPlans.length);
  const frameStemR = new Float32Array(stemPlans.length);
  let inAt = 0;
  let outAt = 0;

  for (let frame = 0; frame < frames; frame += 1) {
    let mixL = 0;
    let mixR = 0;
    frameStemL.fill(0);
    frameStemR.fill(0);
    for (let i = 0; i < channels; i += 1) {
      const vorbisCh = map && i < map.length ? map[i] : i;
      const sample = interleavedIn[inAt + i];
      const gainL = mixGainsL[vorbisCh] || 0;
      const gainR = mixGainsR[vorbisCh] || 0;
      mixL += sample * gainL;
      mixR += sample * gainR;
      const owner = owners ? owners[vorbisCh] : -1;
      if (owner >= 0 && owner < stemPlans.length) {
        const plan = stemPlans[owner];
        const stemGainL = plan.gainsL ? plan.gainsL[vorbisCh] || 0 : gainL;
        const stemGainR = plan.gainsR ? plan.gainsR[vorbisCh] || 0 : gainR;
        frameStemL[owner] += sample * stemGainL;
        frameStemR[owner] += sample * stemGainR;
      }
    }
    mixOut[outAt] = mixL;
    mixOut[outAt + 1] = mixR;
    for (let owner = 0; owner < stemPlans.length; owner += 1) {
      const buffer = stemsOut[owner];
      if (buffer && outAt + 1 < buffer.length) {
        buffer[outAt] = frameStemL[owner];
        buffer[outAt + 1] = frameStemR[owner];
      }
    }
    inAt += channels;
    outAt += 2;
  }
  return frames;
}

/**
 * Planar browser version of mixMoggFramesMulti. Returns
 * { mix: { left, right, sampleRate }, stems: { [id]: { left, right,
 * sampleRate, isMonoCentered } } }. Never clamps.
 */
export function mixMoggAudioBufferMulti(audioBuffer, multiPlan, { ffmpegOrder = true } = {}) {
  const channels = audioBuffer.numberOfChannels;
  const frames = audioBuffer.length;
  const sampleRate = audioBuffer.sampleRate;
  const stemPlans = multiPlan && Array.isArray(multiPlan.stemPlans) ? multiPlan.stemPlans : [];
  const owners = multiPlan && multiPlan.channelOwner ? multiPlan.channelOwner : null;
  const mixPlan = multiPlan && multiPlan.mixPlan ? multiPlan.mixPlan : {};
  const map = ffmpegOrder ? FFMPEG_VORBIS_CHANNEL_MAP[channels] || null : null;

  const mixLeft = new Float32Array(frames);
  const mixRight = new Float32Array(frames);
  const stems = {};
  const stemBuffers = stemPlans.map((plan) => {
    const entry = {
      left: new Float32Array(frames),
      right: new Float32Array(frames),
      sampleRate,
      isMonoCentered: Boolean(plan.isMonoCentered),
    };
    stems[plan.id] = entry;
    return entry;
  });

  const inputs = [];
  for (let i = 0; i < channels; i += 1) {
    const vorbisCh = map && i < map.length ? map[i] : i;
    const owner = owners ? owners[vorbisCh] : -1;
    const plan = owner >= 0 && owner < stemPlans.length ? stemPlans[owner] : null;
    const stemBuffersForOwner = plan ? stemBuffers[owner] : null;
    inputs.push({
      data: audioBuffer.getChannelData(i),
      mixGainL: mixPlan.gainsL ? mixPlan.gainsL[vorbisCh] || 0 : 0,
      mixGainR: mixPlan.gainsR ? mixPlan.gainsR[vorbisCh] || 0 : 0,
      stemLeft: stemBuffersForOwner ? stemBuffersForOwner.left : null,
      stemRight: stemBuffersForOwner ? stemBuffersForOwner.right : null,
      stemGainL: plan && plan.gainsL ? plan.gainsL[vorbisCh] || 0 : 0,
      stemGainR: plan && plan.gainsR ? plan.gainsR[vorbisCh] || 0 : 0,
    });
  }

  for (let frame = 0; frame < frames; frame += 1) {
    let l = 0;
    let r = 0;
    for (const input of inputs) {
      const sample = input.data[frame];
      l += sample * input.mixGainL;
      r += sample * input.mixGainR;
      if (input.stemLeft) {
        input.stemLeft[frame] += sample * input.stemGainL;
        input.stemRight[frame] += sample * input.stemGainR;
      }
    }
    mixLeft[frame] = l;
    mixRight[frame] = r;
  }

  return {
    mix: { left: mixLeft, right: mixRight, sampleRate },
    stems,
  };
}

/**
 * Rebuilds a multi-mix plan from a stored RB stem map (for export). Keeps
 * every mapped stem except `backing`/`other` by default, applying the stored
 * over-1.0 gain so exported stems match the mix. `mixPlan` sums just these
 * exported stems; the caller derives song.ogg as full mix minus that sum.
 */
export function rbStemMapMixPlan(stemMap, { gain = null, exclude = ["backing", "other"] } = {}) {
  const channelCount = Math.max(0, Math.floor(Number(stemMap?.channelCount) || 0));
  const storedGain = gain === null ? Number(stemMap?.gain) : gain;
  const factor = Number.isFinite(storedGain) && storedGain > 0 ? storedGain : 1;
  const stemPlans = [];
  const channelOwner = new Int8Array(channelCount).fill(-1);
  const mixGainsL = new Float32Array(channelCount);
  const mixGainsR = new Float32Array(channelCount);
  for (const [id, entry] of Object.entries(stemMap?.stems || {})) {
    if (exclude.includes(id) || !entry || !Array.isArray(entry.channels)) continue;
    const channels = [];
    const gainsL = new Float32Array(channelCount);
    const gainsR = new Float32Array(channelCount);
    let isMonoCentered = true;
    for (let i = 0; i < entry.channels.length; i += 1) {
      const ch = Number(entry.channels[i]);
      if (!Number.isInteger(ch) || ch < 0 || ch >= channelCount) continue;
      const rawPan = Number(entry.pans?.[i]);
      const pan = Math.max(-1, Math.min(1, Number.isFinite(rawPan) ? rawPan : 0));
      const rawVol = Number(entry.vols?.[i]);
      const vol = Math.max(-96, Math.min(24, Number.isFinite(rawVol) ? rawVol : 0));
      const amp = 10 ** (vol / 20) * factor;
      const [left, right] = panGains(pan);
      gainsL[ch] = amp * left;
      gainsR[ch] = amp * right;
      mixGainsL[ch] = gainsL[ch];
      mixGainsR[ch] = gainsR[ch];
      channels.push(ch);
      if (Math.abs(pan) >= 0.01) isMonoCentered = false;
    }
    if (!channels.length) continue;
    const owner = stemPlans.length;
    for (const ch of channels) channelOwner[ch] = owner;
    stemPlans.push({ id, channels, gainsL, gainsR, isMonoCentered });
  }
  return {
    passthrough: false,
    mixPlan: {
      channelCount,
      passthrough: false,
      stems: {},
      crowdChannels: [],
      gainsL: mixGainsL,
      gainsR: mixGainsR,
    },
    stemPlans,
    channelOwner,
  };
}

// Room for future .con export: buildMoggHeader(oggLength) belongs here.
