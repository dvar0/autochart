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

/**
 * Works out which channels belong to which instrument and the stereo gains
 * for each Vorbis channel from a song's songs.dta tracks, pans, vols and
 * crowd_channels. With an already stereo, neutral 2-channel song the caller
 * can pass the Ogg stream through untouched (passthrough: true).
 */
export function rbAudioMixPlan(dtaSong, channelCount) {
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
    channelCount: channels,
    passthrough,
    stems,
    crowdChannels,
    gainsL,
    gainsR,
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

// Room for future .con export: buildMoggHeader(oggLength) belongs here.
