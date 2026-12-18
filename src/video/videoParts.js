// The parts a song's final chart can show in the video sheet: each part's
// available difficulties, its track for each, the chart offset and the
// per-project remembered sheet settings.
import { FINAL_SLOT_ORDER } from "../services/finalChart.js";
import { computeBeatGrid } from "../highway/beatGrid.js";
import { versionLeadInMs } from "../../shared/projectFile.js";

export const VIDEO_PART_ORDER = ["guitar", "drums", "bass", "vocals"];
export const VIDEO_DIFFICULTIES = ["easy", "medium", "hard", "expert"];

function tracksFromSlots(slots, takes, part, lyricTrack) {
  const tracks = {};
  const takeIds = {};
  const leadIns = {};
  for (const difficulty of FINAL_SLOT_ORDER) {
    const takeId = slots?.[difficulty];
    if (!takeId) continue;
    const take = takes?.find((item) => item.id === takeId);
    const track = take?.track || (part === "vocals" ? lyricTrack : null);
    if (track) {
      tracks[difficulty] = track;
      takeIds[difficulty] = takeId;
      leadIns[difficulty] = (Number(take?.meta?.leadInSilenceMs || versionLeadInMs(take)) || 0) / 1000;
    }
  }
  return { tracks, takeIds, leadIns };
}

// `parts` is the useParts() result from the generate page (drums, bass and
// vocals); the guitar's final slots come from the project.
export function buildVideoSongParts(project, parts) {
  const list = [];
  const guitarTracks = {};
  const guitarTakeIds = {};
  const guitarLeadIns = {};
  for (const difficulty of FINAL_SLOT_ORDER) {
    const version = project?.finalSlotVersions?.[difficulty];
    if (version?.track) {
      guitarTracks[difficulty] = version.track;
      guitarTakeIds[difficulty] = version.id || "";
      guitarLeadIns[difficulty] = (Number(version?.meta?.leadInSilenceMs || versionLeadInMs(version)) || 0) / 1000;
    }
  }
  if (Object.keys(guitarTracks).length) {
    list.push({ id: "guitar", tracks: guitarTracks, takeIds: guitarTakeIds, leadIns: guitarLeadIns });
  }
  for (const id of ["drums", "bass", "vocals"]) {
    const source = parts?.[id];
    if (!source) continue;
    const { tracks, takeIds, leadIns } = tracksFromSlots(source.slots, source.takes, id, parts?.lyricTrack);
    if (Object.keys(tracks).length) list.push({ id, tracks, takeIds, leadIns });
  }
  // Keep a stable band order (guitar, drums, bass, vocals).
  list.sort((a, b) => VIDEO_PART_ORDER.indexOf(a.id) - VIDEO_PART_ORDER.indexOf(b.id));
  return list;
}

export function highestAvailableDifficulty(tracks) {
  return VIDEO_DIFFICULTIES.slice().reverse().find((difficulty) => Boolean(tracks?.[difficulty])) || "expert";
}

export function defaultVideoPartChoices(partList) {
  const choices = {};
  for (const part of partList) {
    choices[part.id] = { show: true, difficulty: highestAvailableDifficulty(part.tracks) };
  }
  return choices;
}

export function primaryChartOffset(partList) {
  for (const part of partList) {
    for (const difficulty of ["expert", "hard", "medium", "easy"]) {
      const track = part.tracks?.[difficulty];
      if (track) return Number(track.song?.offset) || 0;
    }
  }
  return 0;
}

// The beat grid in seconds (transport time), for range snapping.
export function buildBeatTimes(track, duration) {
  if (!track?.tempoMap) return [0, duration];
  const grid = computeBeatGrid(track.tempoMap, track.song?.resolution || 192, duration + 1);
  const times = grid.times.filter((time) => time >= 0 && time <= duration + 0.001);
  if (!times.length || times[0] > 0.001) times.unshift(0);
  if (duration > 0 && duration - times[times.length - 1] > 0.001) times.push(duration);
  return times;
}

// Bar boundaries in seconds for the song map's density bars.
export function buildBarTimes(track, duration) {
  if (!track?.tempoMap || !duration) return [0, duration];
  const resolution = track.song?.resolution || 192;
  const signatures = track.tempoMap.timeSignatures?.length
    ? track.tempoMap.timeSignatures
    : [{ tick: 0, numerator: 4, denominator: 4 }];
  const bars = [];
  let tick = 0;
  let index = 0;
  let guard = 0;
  while (guard < 20000) {
    guard += 1;
    const seconds = track.tempoMap.tickToSeconds(tick);
    if (seconds > duration + 0.001) break;
    bars.push(Math.max(0, seconds));
    while (index + 1 < signatures.length && signatures[index + 1].tick <= tick) index += 1;
    const ts = signatures[index];
    const beatTicks = (resolution * 4) / (ts.denominator || 4);
    const barTicks = Math.max(1, Math.round(beatTicks * (ts.numerator || 4)));
    const next = tick + barTicks;
    const change = signatures[index + 1];
    tick = change && change.tick > tick && change.tick < next ? change.tick : next;
  }
  if (!bars.length) bars.push(0);
  if (bars[bars.length - 1] < duration - 0.001) bars.push(duration);
  return bars;
}

const SETTINGS_PREFIX = "autochart.videoExport.";

export function normalizeVideoSheetSettings(settings) {
  const saved = settings && typeof settings === "object" ? settings : {};
  return {
    ...saved,
    quality: ["discord", "balanced", "high"].includes(saved.quality) ? saved.quality : "balanced",
    format: saved.format === "h264" ? "h264" : "av1",
  };
}

export function loadVideoSheetSettings(songId) {
  if (!songId) return null;
  try {
    const raw = localStorage.getItem(SETTINGS_PREFIX + songId);
    return raw ? normalizeVideoSheetSettings(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function saveVideoSheetSettings(songId, settings) {
  if (!songId) return;
  try {
    localStorage.setItem(SETTINGS_PREFIX + songId, JSON.stringify(normalizeVideoSheetSettings(settings)));
  } catch {
    // Remembering is a convenience.
  }
}
