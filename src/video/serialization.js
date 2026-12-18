// Plain-data copies of the chart tracks and compositor scene, so the live
// preview and the export worker run the exact same compositor over the same
// input. Functions (tempo maps) are rebuilt on the receiving side.

function plainTempoMap(tempoMap) {
  if (!tempoMap) return { segments: [], timeSignatures: [] };
  return {
    segments: (tempoMap.segments || []).map((segment) => ({
      tick: Number(segment.tick) || 0,
      time: Number(segment.time) || 0,
      bpm: Number(segment.bpm) || 120,
      secondsPerTick: Number(segment.secondsPerTick) || (60 / ((Number(segment.bpm) || 120) * 192)),
    })),
    timeSignatures: (tempoMap.timeSignatures || []).map((ts) => ({
      tick: Number(ts.tick) || 0,
      numerator: Number(ts.numerator) || 4,
      denominator: Number(ts.denominator) || 4,
    })),
  };
}

// The same lookup contract buildTempoMap returns, from its plain data.
export function reviveTempoMap(data) {
  const segments = data?.segments?.length
    ? data.segments
    : [{ tick: 0, time: 0, bpm: 120, secondsPerTick: 60 / (120 * 192) }];
  const timeSignatures = data?.timeSignatures || [];
  function tickToSeconds(tick) {
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segments[mid].tick <= tick) lo = mid;
      else hi = mid - 1;
    }
    const seg = segments[lo];
    return seg.time + (tick - seg.tick) * seg.secondsPerTick;
  }
  function secondsToTick(seconds) {
    const t = Number.isFinite(seconds) ? seconds : 0;
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segments[mid].time <= t) lo = mid;
      else hi = mid - 1;
    }
    const seg = segments[lo];
    if (!seg.secondsPerTick) return seg.tick;
    return seg.tick + (t - seg.time) / seg.secondsPerTick;
  }
  return { segments, timeSignatures, tickToSeconds, secondsToTick };
}

function plainNote(note) {
  const out = {};
  for (const [key, value] of Object.entries(note || {})) {
    if (typeof value === "function" || value === undefined) continue;
    if (Array.isArray(value)) out[key] = value.map((item) => (item && typeof item === "object" ? { ...item } : item));
    else if (value && typeof value === "object") out[key] = { ...value };
    else out[key] = value;
  }
  if (Array.isArray(note?.frets)) out.frets = [...note.frets];
  if (Array.isArray(note?.cymbals)) out.cymbals = [...note.cymbals];
  return out;
}

export function serializeTrack(track) {
  if (!track) return null;
  if (track.instrument === "vocals") {
    // VocalsRenderer reads the built vocal lines (with slide notes pointing
    // back at the note before them; structured clone keeps the graph).
    return {
      instrument: "vocals",
      song: { offset: Number(track.song?.offset) || 0, resolution: Number(track.song?.resolution) || 192 },
      duration: Number(track.duration) || 0,
      notes: Array.isArray(track.notes) ? track.notes.map(plainNote) : [],
      vocals: track.vocals || null,
      tempoMap: plainTempoMap(track.tempoMap),
    };
  }
  return {
    instrument: track.instrument === "drums" ? "drums" : "guitar",
    song: { offset: Number(track.song?.offset) || 0, resolution: Number(track.song?.resolution) || 192 },
    duration: Number(track.duration) || 0,
    visualDuration: Number(track.visualDuration) || 0,
    notes: (track.notes || []).map(plainNote),
    starPower: (track.starPower || []).map((phrase) => ({ ...phrase })),
    solos: (track.solos || []).map((solo) => ({ ...solo })),
    fills: (track.fills || []).map((fill) => ({ ...fill })),
    rolls: (track.rolls || []).map((roll) => ({ ...roll, lanes: roll.lanes ? [...roll.lanes] : roll.lanes })),
    tempoMap: plainTempoMap(track.tempoMap),
  };
}

function reviveTrack(serialized) {
  if (!serialized) return null;
  return {
    ...serialized,
    tempoMap: reviveTempoMap(serialized.tempoMap),
  };
}

export function serializeScene(scene) {
  return {
    version: 1,
    chartOffset: Number(scene.chartOffset) || 0,
    videoOffset: Number(scene.videoOffset) || 0,
    range: { start: Number(scene.range?.start) || 0, end: Number(scene.range?.end) || 0 },
    songInfo: scene.songInfo
      ? {
          show: Boolean(scene.songInfo.show),
          title: String(scene.songInfo.title || ""),
          artist: String(scene.songInfo.artist || ""),
          waveform: Array.from(scene.songInfo.waveform || [], (value) => Number(value) || 0),
        }
      : null,
    bgVideoOn: Boolean(scene.bgVideoOn),
    lanes: (scene.lanes || []).filter((lane) => lane?.track).map((lane) => ({
      key: String(lane.key || lane.id || ""),
      id: lane.id,
      kind: lane.kind || "highway",
      track: serializeTrack(lane.track),
    })),
  };
}

export function reviveScene(scene) {
  return {
    ...scene,
    range: { start: Number(scene?.range?.start) || 0, end: Number(scene?.range?.end) || 0 },
    lanes: (scene?.lanes || []).map((lane) => ({ ...lane, track: reviveTrack(lane.track) })),
  };
}

// Layout geometry shared by the compositor and by tests: all values are in a
// 1600 x 900 design frame (16:9).
export const VIDEO_FRAME = Object.freeze({ width: 1600, height: 900 });
export const VIDEO_LAYOUT = Object.freeze({
  vocalHeight: 276,
  creditLeft: 44,
  creditTop: 282,
  coverSize: 73,
  coverRadius: 10,
  creditGap: 20,
  titleSize: 23,
  artistSize: 18,
  creditTitleTop: 5,
  creditArtistGap: 4,
  waveformGap: 9,
  waveformHeight: 14,
  waveformBarWidth: 3.5,
  waveformBarGap: 2,
  waveformBars: 40,
  creditRight: 48,
  highwaysTop: 388,
  slotWidths: Object.freeze({ 1: 0.66, 2: 0.56, 3: 0.44 }),
});

// Where the highways start. With song info on they sit under the credit band;
// with it off they grow up into the space it freed — right under the vocals
// lane, or the top of the frame when the song has no vocals.
export function videoHighwaysTop({ hasVocals = false, songInfo = true } = {}) {
  if (songInfo) return VIDEO_LAYOUT.highwaysTop;
  return hasVocals ? VIDEO_LAYOUT.vocalHeight : 0;
}

export function highwaySlots(count, width = VIDEO_FRAME.width) {
  const n = Math.max(0, Math.min(3, count | 0));
  if (!n) return [];
  const fraction = VIDEO_LAYOUT.slotWidths[n] || VIDEO_LAYOUT.slotWidths[3];
  const slotWidth = width * fraction;
  const slots = [];
  for (let i = 0; i < n; i += 1) {
    const center = (width * (i + 0.5)) / n;
    slots.push({ x: center - slotWidth / 2, width: slotWidth });
  }
  return slots;
}
