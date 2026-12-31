// The vocals take in a song's final slots, as an export writes it: in the
// writing the song asked for (romaji, kana or the original), moved onto the
// exported chart's beat map by time, as drums and bass are (a take can be
// charted on its own beat map or lead-in). A song whose vocals are sung ships
// a notes.mid with them as a part to play (shared/chartMidi.js); otherwise its
// notes.chart gets the words as lyric events inside phrase markers. Shared by
// the desktop and browser exports.

import { cleanStarPower, sortTrackLines } from "./chartWriter.js";
import { VOCALS_TRACK, base64ToBytes, chartToMidi, retimeMidiTrack } from "./chartMidi.js";
import { applyLyricScript, isJapaneseText } from "./jaLyrics.js";
import { chartTiming, exportedVocalsTake, importedSource, msToTick, tempoTiming, tickToMs } from "./partTracks.js";
import { versionLeadInMs } from "./projectFile.js";

const DIFFICULTIES = ["expert", "hard", "medium", "easy"];
// Without phrase markers a gap this long (ms) starts a new phrase, as the
// stage draws them (src/lib/chart/vocals.js).
const PHRASE_GAP_MS = 2000;

// The imported song's vocals as a take (src/pages/generate/parts.jsx).
const IMPORTED_ID = "vocals_imported";

// The slotted take's vocals and the lead-in they were charted with, as the
// vocals tab picks them (partTracks.js exportedVocalsTake).
function slottedVocals(record) {
  const slotted = exportedVocalsTake(record);
  if (!slotted) return null;
  if (!slotted.take) return { vocals: record.parts.vocals.imported, leadInMs: importedSource(record)?.leadInMs || 0 };
  return { vocals: slotted.take.vocals, leadInMs: versionLeadInMs(slotted.take) };
}

function scripted(record, vocals) {
  const part = record.parts.vocals;
  const sets = Array.isArray(part.lyricSets) ? part.lyricSets : [];
  const picked = sets.find((set) => set.id === part.lyricsPick) || null;
  const source = picked?.original || picked?.text || "";
  const language = part.lyricsLang || (isJapaneseText(source) ? "ja" : "");
  const script = language === "ja" ? part.lyricsScript || "romaji" : "romaji";
  return applyLyricScript(vocals, script, language === "ja" ? picked?.readings || null : null);
}

function vocalsTiming(vocals) {
  const resolution = Number(vocals.resolution) || 192;
  const tempos = (vocals.sync?.bpms || [])
    .filter((item) => Number(item.bpm) > 0)
    .map((item) => ({ tick: Number(item.tick) || 0, value: Math.round(Number(item.bpm) * 1000) }));
  // The stage plays a tempo map that starts late at its first tempo.
  if (tempos.length && tempos[0].tick > 0) tempos.unshift({ tick: 0, value: tempos[0].value });
  return tempoTiming(resolution, tempos, (Number(vocals.offset) || 0) * 1000);
}

// [tick, length] ranges covering a line's notes: its own phrases when they
// cover every sung note, else ones cut where the singing stops for a while.
function linePhrases(line, timing) {
  const notes = line.notes;
  const own = (line.phrases || []).filter(([, length]) => length > 0);
  const inside = (tick) => own.some(([start, length]) => tick >= start && tick < start + length);
  if (own.length && notes.every((note) => inside(note[0]))) return own;
  const ranges = [];
  let start = null;
  let end = 0;
  for (const [tick, length] of notes) {
    if (start != null && tickToMs(timing, tick) - tickToMs(timing, end) > PHRASE_GAP_MS) {
      ranges.push([start, end - start]);
      start = null;
    }
    if (start == null) start = tick;
    end = Math.max(end, tick + Math.max(length, 1));
  }
  if (start != null) ranges.push([start, end - start]);
  return ranges;
}

/**
 * The slotted vocals in the exported chart's ticks, or null when the song has
 * none. Each line is { id, notes: [[tick, length, pitch, lyric]], phrases,
 * star: [[tick, length]], percussion: [tick] }; phrases always cover the notes.
 *
 * @param {object} record the song record
 * @param {string} chartText the chart the vocals go with
 * @param {number} leadInMs the lead-in `chartText` was charted with
 */
export function exportedVocals(record, chartText, leadInMs = 0, options = {}) {
  const slotted = slottedVocals(record);
  if (!slotted) return null;
  const vocals = scripted(record, slotted.vocals);
  const rawLines = Array.isArray(slotted.vocals?.lines) ? slotted.vocals.lines : [];
  const from = vocalsTiming(vocals);
  const to = chartTiming(chartText);
  // Where a note sounds in the audio: its time, the take's offset and lead-in;
  // the chart's offset comes off again when it is placed on the chart.
  const shiftMs = leadInMs - slotted.leadInMs + from.offsetMs - to.offsetMs;
  const at = (tick) => msToTick(to, tickToMs(from, tick) + shiftMs);
  // Anything that would land before the chart starts is left out.
  const span = ([tick, length]) => {
    const start = at(tick);
    if (start < -0.5) return null;
    const first = Math.max(0, Math.round(start));
    return [first, length > 0 ? Math.max(1, Math.round(at(tick + length)) - first) : 0];
  };
  const lines = [];
  for (let lineIndex = 0; lineIndex < (vocals.lines || []).length; lineIndex += 1) {
    const line = vocals.lines[lineIndex];
    const rawLine = rawLines.find((item) => item?.id === line.id) || rawLines[lineIndex];
    const rawNotes = [...(rawLine?.notes || [])].sort((a, b) => a[0] - b[0]);
    const notes = [];
    const displayNotes = [...(line.notes || [])].sort((a, b) => a[0] - b[0]);
    for (let noteIndex = 0; noteIndex < displayNotes.length; noteIndex += 1) {
      const note = displayNotes[noteIndex];
      const moved = span(note);
      if (!moved) continue;
      const out = [moved[0], moved[1], note[2], String(note[3] ?? "")];
      if (options.keepLipsyncRomaji) out.push(String(rawNotes[noteIndex]?.[3] ?? note[3] ?? ""));
      notes.push(out);
    }
    if (!notes.length) continue;
    const ranges = (list) => (list || []).map(span).filter((range) => range && range[1] > 0);
    const moved = { id: line.id, notes, phrases: ranges(line.phrases), star: ranges(line.star) };
    moved.phrases = linePhrases(moved, to);
    moved.percussion = (line.percussion || []).map((tick) => span([tick, 0])).filter(Boolean).map(([tick]) => tick);
    lines.push(moved);
  }
  return lines.length ? { resolution: to.resolution, lines } : null;
}

// Whether the vocals have a sung (pitched) note: then only a notes.mid can
// carry them as a part to play.
export function hasPitchedVocals(vocals) {
  return Boolean(vocals?.lines?.some((line) => line.notes.some((note) => note[2] != null && note[2] >= 0)));
}

function eventTick(line) {
  const match = String(line).match(/^\s*(\d+)\s*=/);
  return match ? Number(match[1]) : 0;
}

const LYRIC_EVENT = /^\s*\d+\s*=\s*E\s+"?(?:lyric\s|phrase_start|phrase_end)/i;

// The lead's words as [Events] lyrics, each phrase between phrase_start and
// phrase_end (the games show lyrics only inside phrases). A slide ("+") has
// no word of its own. Lyrics the chart already had give way.
function spliceLyrics(chartText, line) {
  const events = [];
  for (const [tick, length] of line.phrases) {
    events.push({ tick, order: 1, text: "phrase_start" });
    events.push({ tick: tick + length, order: 0, text: "phrase_end" });
  }
  for (const note of line.notes) {
    const lyric = note[3].trim();
    if (lyric && lyric !== "+") events.push({ tick: note[0], order: 2, text: `lyric ${lyric.replace(/"/g, "'")}` });
  }
  const eol = chartText.includes("\r\n") ? "\r\n" : "\n";
  const lines = chartText.split(/\r?\n/);
  const start = lines.findIndex((item) => item.trim() === "[Events]");
  let body = [];
  let from = -1;
  let count = 0;
  if (start < 0) {
    from = lines.findIndex((item) => /^\[[^\]]+\]$/.test(item.trim()) && !["[Song]", "[SyncTrack]"].includes(item.trim()));
    if (from < 0) from = lines.length;
    lines.splice(from, 0, "[Events]", "{", "}");
    from += 2;
  } else {
    let open = start + 1;
    while (open < lines.length && lines[open].trim() !== "{") open += 1;
    let close = open + 1;
    while (close < lines.length && lines[close].trim() !== "}") close += 1;
    from = open + 1;
    count = close - from;
    body = lines.slice(from, close).filter((item) => item.trim() && !LYRIC_EVENT.test(item));
  }
  const kept = body.map((text, index) => ({ tick: eventTick(text), order: 3, index, line: text }));
  const fresh = events.map((event, index) => ({ ...event, index, line: `  ${event.tick} = E "${event.text}"` }));
  const merged = [...kept, ...fresh].sort((a, b) => a.tick - b.tick || a.order - b.order || a.index - b.index);
  // A long [Events] is joined as text, never spread into a call.
  return lines.slice(0, from).concat(merged.map((item) => item.line), lines.slice(from + count)).join(eol);
}

// Whether the song's own (imported) vocals are still in its final slots: they
// are until the vocals part is saved with them removed or out of every slot.
function importedVocalsSlotted(record) {
  const part = record?.parts?.vocals;
  if (!part) return true;
  if (Array.isArray(part.removed) && part.removed.includes(IMPORTED_ID)) return false;
  if (!part.slots || typeof part.slots !== "object") return true;
  return DIFFICULTIES.some((difficulty) => part.slots[difficulty] === IMPORTED_ID);
}

// The chart without its lyric and phrase events.
function stripLyrics(chartText) {
  const lines = chartText.split(/\r?\n/);
  const start = lines.findIndex((item) => item.trim() === "[Events]");
  if (start < 0) return chartText;
  const eol = chartText.includes("\r\n") ? "\r\n" : "\n";
  let close = start + 1;
  while (close < lines.length && lines[close].trim() !== "}") close += 1;
  return lines.filter((item, index) => index <= start || index >= close || !LYRIC_EVENT.test(item)).join(eol);
}

/**
 * The notes.mid tracks a song came with that the app doesn't open (Pro
 * Guitar, Elite Drums, VENUE and the like, saved with the song as
 * record.otherTracks), moved onto the exported chart's tempo map by time;
 * on an unchanged tempo map they're the same bytes.
 *
 * @param {object} record the song record
 * @param {string} chartText the chart they go with
 * @param {number} leadInMs the lead-in `chartText` was charted with
 * @param {boolean} [withVocals] the export writes vocals of its own, which
 *   take the place of kept vocals tracks
 * @returns {{ tracks: { name: string, body: Uint8Array }[], beat: boolean }}
 */
export function keptMidiTracks(record, chartText, leadInMs = 0, withVocals = false) {
  const kept = record?.otherTracks;
  const list = Array.isArray(kept?.tracks)
    ? kept.tracks.filter((track) => track?.data && !(withVocals && VOCALS_TRACK.test(String(track.name || ""))))
    : [];
  if (!list.length) return { tracks: [], beat: Boolean(kept?.beat) };
  const from = tempoTiming(Number(kept.resolution) || 192, Array.isArray(kept.tempos) ? kept.tempos : [], Number(kept.offsetMs) || 0);
  const to = chartTiming(chartText);
  const shiftMs = leadInMs - (Number(kept.leadInMs) || 0) + from.offsetMs - to.offsetMs;
  const same = from.key === to.key && !shiftMs;
  const at = (tick) => msToTick(to, tickToMs(from, tick) + shiftMs);
  return {
    tracks: list.map((track) => {
      const body = base64ToBytes(track.data);
      return { name: String(track.name || ""), body: same ? body : retimeMidiTrack(body, at) };
    }),
    beat: Boolean(kept.beat),
  };
}

/**
 * The chart file an export writes: notes.mid when the slotted vocals are sung
 * or the song came with notes.mid tracks the app keeps (keptMidiTracks), else
 * notes.chart with the vocals' words, if any, in its [Events] (UTF-8 text).
 *
 * @param {string} chartText the exported chart, lead-in and all
 * @param {object} record the song record
 * @param {number} leadInMs the lead-in `chartText` was charted with
 * @param {{ midi?: boolean }} [options] midi: false keeps a notes.chart (the export check compares both)
 * @returns {{ name: string, data: string | Uint8Array, ini: object, sungVocals: boolean }}
 *   `ini` goes in buildSongIni's resources; sungVocals: the notes.mid carries
 *   the vocals as a part to play (the export's vocals.ogg stem, stemSplit.js)
 */
export function exportNotesFile(chartText, record, leadInMs = 0, { midi = true } = {}) {
  let text = cleanStarPower(sortTrackLines(chartText), { dropEmpty: true });
  // YARG doesn't read these two in quotes, as some charting tools write them.
  text = text.replace(/^([ \t]*(?:Resolution|Offset)[ \t]*=[ \t]*)"[ \t]*([+-]?(?:\d+\.?\d*|\.\d+))[ \t]*"[ \t]*$/gim, "$1$2");
  const vocals = text ? exportedVocals(record, text, leadInMs) : null;
  // The lyrics an imported chart came with go when its take leaves the slots.
  if (text && !vocals && !importedVocalsSlotted(record)) text = stripLyrics(text);
  const kept = text ? keptMidiTracks(record, text, leadInMs, Boolean(vocals)) : { tracks: [], beat: false };
  const sungVocals = Boolean(vocals && hasPitchedVocals(vocals));
  if (midi && (sungVocals || kept.tracks.length)) {
    const { bytes, ini } = chartToMidi(text, { vocals, tracks: kept.tracks, beat: kept.beat });
    return { name: "notes.mid", data: bytes, ini, sungVocals };
  }
  const lead = vocals && (vocals.lines.find((line) => line.id === "lead") || vocals.lines[0]);
  return { name: "notes.chart", data: lead ? spliceLyrics(text, lead) : text, ini: {}, sungVocals: false };
}
