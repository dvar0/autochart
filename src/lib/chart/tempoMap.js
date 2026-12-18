// Converts chart ticks to absolute seconds using the SyncTrack tempo map.
//
// In a `.chart`, note positions are stored in ticks. `Resolution` ticks make
// one quarter note. Tempo (`B` events) can change mid-song, so a fixed
// ticks->seconds ratio is wrong; we precompute the elapsed time at each tempo
// change and interpolate within each segment.

// Builds a tempo map from parsed sync data + resolution. Returns an object
// with a `tickToSeconds(tick)` method and the precomputed segments.
//
// Each segment records the tempo region starting at `tick`/`time` (seconds)
// with `secondsPerTick` for that region.
export function buildTempoMap(sync, resolution) {
  const bpms =
    sync.bpms && sync.bpms.length ? sync.bpms : [{ tick: 0, bpm: 120 }];

  // Ensure a tempo event exists at tick 0 so the first segment is well-defined.
  const events = bpms[0].tick === 0 ? bpms : [{ tick: 0, bpm: bpms[0].bpm }, ...bpms];

  const segments = [];
  let elapsed = 0; // seconds at the start of the current segment
  for (let i = 0; i < events.length; i++) {
    const { tick, bpm } = events[i];
    // seconds per tick = (60 / bpm) seconds-per-beat / resolution ticks-per-beat
    const secondsPerTick = 60 / (bpm * resolution);
    if (i > 0) {
      const prev = segments[i - 1];
      elapsed += (tick - prev.tick) * prev.secondsPerTick;
    }
    segments.push({ tick, time: elapsed, bpm, secondsPerTick });
  }

  function tickToSeconds(tick) {
    // Binary search for the last segment whose tick is <= the queried tick.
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

  // Inverse of tickToSeconds: maps absolute seconds back to a chart tick.
  // Used by the editor for click-to-place and seek-to-tick conversions.
  function secondsToTick(seconds) {
    const t = Number.isFinite(seconds) ? seconds : 0;
    // Binary search for the last segment whose start time is <= the queried time.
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

  const timeSignatures = sync.timeSignatures || [];
  return { segments, timeSignatures, tickToSeconds, secondsToTick };
}

// Annotates every note (and its sustain tail) with absolute seconds.
// Returns a new array; does not mutate the input.
export function resolveNoteTimes(notes, tempoMap) {
  return notes.map((note) => {
    const time = tempoMap.tickToSeconds(note.tick);
    const endTime =
      note.sustain > 0
        ? tempoMap.tickToSeconds(note.tick + note.sustain)
        : time;
    return { ...note, time, endTime };
  });
}

// Convenience: parse + resolve in one step for a given difficulty.
// Returns notes with absolute `time`/`endTime` plus the tempo map and song meta.
// A chart with no guitar part at all (its drums or bass brought the song in)
// plays as an empty guitar track, so the stage keeps the song's tempo map and
// sections and Generate can make a guitar chart for it.
export function buildPlayableTrack(chart, difficulty = "expert") {
  const tempoMap = buildTempoMap(chart.sync, chart.song.resolution);
  const track = Object.keys(chart.tracks).length
    ? chart.tracks[difficulty] || null
    : { notes: [], starPower: [], solos: [] };
  if (!track) {
    const available = Object.keys(chart.tracks);
    throw new Error(
      `Difficulty "${difficulty}" not in chart (have: ${available.join(", ") || "none"})`
    );
  }
  return { ...playIdentity(chart, "guitar", difficulty), ...fretTrack(chart, track, tempoMap) };
}

// The same for a bass difficulty: five frets like guitar, drawn on the guitar highway.
export function buildPlayableBassTrack(chart, difficulty = "expert") {
  const tempoMap = buildTempoMap(chart.sync, chart.song.resolution);
  const track = chart.bassTracks?.[difficulty];
  if (!track) {
    const available = Object.keys(chart.bassTracks || {});
    throw new Error(`No ${difficulty} bass in chart (have: ${available.join(", ") || "none"})`);
  }
  return { instrument: "bass", ...playIdentity(chart, "bass", difficulty), ...fretTrack(chart, track, tempoMap) };
}

// A part's playable track: "guitar", "bass" or "drums".
export function buildPlayablePartTrack(chart, part = "guitar", difficulty = "expert") {
  if (part === "drums") return buildPlayableDrumTrack(chart, difficulty);
  if (part === "bass") return buildPlayableBassTrack(chart, difficulty);
  return buildPlayableTrack(chart, difficulty);
}

// What play mode needs to judge this track: the chart's own text, the part and the difficulty.
function playIdentity(chart, part, difficulty) {
  return { chartText: chart.sourceText || "", part, difficulty };
}

function fretTrack(chart, track, tempoMap) {
  return {
    song: chart.song,
    tempoMap,
    notes: resolveNoteTimes(track.notes, tempoMap),
    starPower: track.starPower,
    events: chart.events,
    solos: (track.solos || []).map((solo) => ({
      ...solo,
      start: tempoMap.tickToSeconds(solo.startTick),
      end: tempoMap.tickToSeconds(solo.endTick),
    })),
  };
}

// The lanes a roll or a swell runs over: its outer lanes, the outermost pads
// hit from its first tick to its last (a lane phrase holds its end tick).
// null when it holds no hit, so there is nothing to show it under.
function rollLanes(notes, roll) {
  const end = roll.tick + roll.length;
  let lo = 0;
  let hi = notes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (notes[mid].tick < roll.tick) lo = mid + 1;
    else hi = mid;
  }
  let from = Infinity;
  let to = -Infinity;
  for (let i = lo; i < notes.length && notes[i].tick <= end; i++) {
    for (const lane of notes[i].frets) {
      if (lane < from) from = lane;
      if (lane > to) to = lane;
    }
  }
  return to < 0 ? null : [from, to];
}

// The same for a drum difficulty: notes carry pads (`frets`, lanes 0-3 red to
// green), `cymbals`, `kick` and `dynamics` (a lane's "ghost" or "accent"),
// and the track says it's drums so the highway draws four lanes and a kick
// bar. `fills` and `rolls` are in seconds; a roll or swell also names the
// lanes it runs over.
export function buildPlayableDrumTrack(chart, difficulty = "expert") {
  const tempoMap = buildTempoMap(chart.sync, chart.song.resolution);
  const track = chart.drumTracks?.[difficulty];
  if (!track) {
    const available = Object.keys(chart.drumTracks || {});
    throw new Error(`No ${difficulty} drums in chart (have: ${available.join(", ") || "none"})`);
  }
  return {
    instrument: "drums",
    ...playIdentity(chart, "drums", difficulty),
    fiveLaneDrums: Boolean(chart.fiveLaneDrums),
    iniText: chart.fiveLaneDrums ? "[song]\n{\n  five_lane_drums = True\n}\n" : null,
    song: chart.song,
    tempoMap,
    notes: resolveNoteTimes(track.notes, tempoMap),
    starPower: track.starPower,
    fills: (track.fills || []).map((fill) => ({
      start: tempoMap.tickToSeconds(fill.tick),
      end: tempoMap.tickToSeconds(fill.tick + fill.length),
    })),
    rolls: (track.rolls || []).map((roll) => ({
      start: tempoMap.tickToSeconds(roll.tick),
      end: tempoMap.tickToSeconds(roll.tick + roll.length),
      kind: roll.kind,
      lanes: rollLanes(track.notes, roll),
    })),
    events: chart.events,
    solos: (track.solos || []).map((solo) => ({
      ...solo,
      start: tempoMap.tickToSeconds(solo.startTick),
      end: tempoMap.tickToSeconds(solo.endTick),
    })),
  };
}
