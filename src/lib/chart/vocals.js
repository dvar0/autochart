// Vocals from an imported song: Rock Band style pitched vocals from a
// notes.mid (PART VOCALS, and HARM2/HARM3 harmonies when there), or the
// unpitched lyrics a notes.chart keeps in its [Events].
//
// A song keeps the vocals in a small tick form (readMidiVocals,
// readChartVocals), saved with the song as project.songParts.vocals.imported;
// buildVocalTrack turns that into seconds for the stage.

import { parseMidi, pairNotes, midiSync } from "./midiFile.js";
import { parseChart } from "./parseChart.js";
import { buildTempoMap } from "./tempoMap.js";
import { computeBeatGrid } from "../../highway/beatGrid.js";
import { getLyricFlags, LyricSymbolFlags, stripForLyrics } from "../play/yarg/chart/tracks/lyrics/lyricSymbols.js";
import { stripRichTextTags } from "../play/yarg/utility/richTextUtils.js";

export const VOCALS_FORMAT = 1;

// Pitched notes span C2 to C6 (MIDI 36-84); 96 and 97 are percussion
// (97 hidden), 105/106 phrases, 116 star power.
const PITCH_MIN = 36;
const PITCH_MAX = 84;
const PERCUSSION = 96;
const PHRASE_KEYS = new Set([105, 106]);
const STAR_KEY = 116;

// [tick, length] ranges, overlaps merged.
function mergeRanges(ranges) {
  const sorted = ranges.filter(([, length]) => length > 0).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [tick, length] of sorted) {
    const last = out[out.length - 1];
    if (last && tick < last[0] + last[1]) last[1] = Math.max(last[1], tick + length - last[0]);
    else out.push([tick, length]);
  }
  return out;
}

function midiLine(track) {
  const pairs = pairNotes(track.events);
  const lyrics = new Map();
  for (const event of track.events) {
    if (event.kind !== "text" || (event.type !== 5 && event.type !== 1)) continue;
    const text = event.text.trim();
    // [idle], [play] and the like are animation cues, not words.
    if (!text || text.startsWith("[")) continue;
    lyrics.set(event.tick, text);
  }
  const lyricAt = (tick) => {
    if (lyrics.has(tick)) return lyrics.get(tick);
    for (let d = 1; d <= 2; d += 1) {
      if (lyrics.has(tick - d)) return lyrics.get(tick - d);
      if (lyrics.has(tick + d)) return lyrics.get(tick + d);
    }
    return "";
  };
  const notes = [];
  const percussion = [];
  const phrases = [];
  const star = [];
  for (const pair of pairs) {
    if (pair.key >= PITCH_MIN && pair.key <= PITCH_MAX) notes.push([pair.tick, pair.length, pair.key, lyricAt(pair.tick)]);
    else if (pair.key === PERCUSSION) percussion.push(pair.tick);
    else if (PHRASE_KEYS.has(pair.key)) phrases.push([pair.tick, pair.length]);
    else if (pair.key === STAR_KEY) star.push([pair.tick, pair.length]);
  }
  return { notes, percussion, phrases: mergeRanges(phrases), star: mergeRanges(star) };
}

// The vocals in a notes.mid, or null when it has none. `offset` is the song's
// delay in seconds (song.ini `delay`), the same as a .chart's Offset.
export function readMidiVocals(bytes, { offset = 0 } = {}) {
  const midi = parseMidi(bytes);
  const byName = new Map(midi.tracks.map((track) => [track.name.trim().toUpperCase(), track]));
  const leadTrack = byName.get("PART VOCALS") || byName.get("HARM1") || byName.get("PART HARM1");
  if (!leadTrack) return null;
  const lead = midiLine(leadTrack);
  if (!lead.notes.length) return null;
  const lines = [{ id: "lead", ...lead }];
  for (const [id, names] of [["harm2", ["HARM2", "PART HARM2"]], ["harm3", ["HARM3", "PART HARM3"]]]) {
    const track = names.map((name) => byName.get(name)).find(Boolean);
    if (!track) continue;
    const line = midiLine(track);
    if (line.notes.length) lines.push({ id, ...line });
  }
  return {
    format: VOCALS_FORMAT,
    source: "notes.mid",
    resolution: midi.division,
    offset: Number(offset) || 0,
    sync: midiSync(midi),
    lines,
  };
}

// The lyrics a .chart keeps in [Events] ("phrase_start", "lyric word",
// "phrase_end"): words with no pitch or length. Null when it has none.
export function readChartVocals(text) {
  if (!text || !/lyric\s/i.test(text)) return null;
  let chart;
  try {
    chart = parseChart(text);
  } catch {
    return null;
  }
  const notes = [];
  const phrases = [];
  let open = null;
  const close = (tick) => {
    if (open != null && tick > open) phrases.push([open, tick - open]);
    open = null;
  };
  for (const event of chart.events || []) {
    const raw = String(event.text || "").trim();
    const lower = raw.toLowerCase();
    if (lower === "phrase_start") {
      close(event.tick);
      open = event.tick;
    } else if (lower === "phrase_end") {
      close(event.tick);
    } else {
      const match = raw.match(/^lyric\s+(.+)$/i);
      if (match && match[1].trim()) notes.push([event.tick, 0, -1, match[1].trim()]);
    }
  }
  if (!notes.length) return null;
  const last = notes[notes.length - 1][0];
  close(Math.max(last + chart.song.resolution, open ?? 0));
  return {
    format: VOCALS_FORMAT,
    source: "notes.chart",
    resolution: chart.song.resolution,
    offset: Number(chart.song.offset) || 0,
    sync: chart.sync,
    lines: [{ id: "lead", notes, percussion: [], phrases: mergeRanges(phrases), star: [] }],
  };
}

// A syllable as plain words: every rich text tag removed (<i>, </b>, <color=...>),
// then the lyric symbols. The app draws plain text; saved takes and exports keep the tags.
export const plainLyric = (raw) => stripForLyrics(stripRichTextTags(String(raw ?? "")));

// A syllable's text and what its symbols say (see lyricSymbols.js).
function syllable(raw) {
  const flags = getLyricFlags(raw);
  const text = plainLyric(raw).replace(/\s+/g, " ").trim();
  // "+" alone carries the syllable before it on to a new pitch.
  const slide = Boolean(flags & LyricSymbolFlags.PitchSlide) && !text;
  return {
    text: slide ? "" : text,
    slide,
    joinNext: Boolean(flags & (LyricSymbolFlags.JoinWithNext | LyricSymbolFlags.HyphenateWithNext)),
    hyphen: Boolean(flags & LyricSymbolFlags.HyphenateWithNext),
    talky: Boolean(flags & LyricSymbolFlags.NonPitched),
    hidden: Boolean(flags & LyricSymbolFlags.HarmonyHidden),
  };
}

function buildLine(line, tempoMap, resolution, phraseSource) {
  const seconds = (tick) => tempoMap.tickToSeconds(tick);
  const sorted = [...line.notes].sort((a, b) => a[0] - b[0]);
  const notes = sorted.map(([tick, length, pitch, lyric], index) => {
    const time = seconds(tick);
    let end = length > 0 ? seconds(tick + length) : null;
    if (end == null) {
      // A .chart lyric has no length: it lasts until the next word, at most
      // about a beat.
      const next = sorted[index + 1];
      const until = next ? seconds(next[0]) : time + 0.6;
      end = Math.max(time + 0.08, Math.min(until - 0.04, time + Math.max(0.25, seconds(tick + resolution) - time)));
    }
    const parts = syllable(lyric || "");
    return {
      tick,
      time,
      end,
      endTime: end,
      // A talky word keeps its pitch for where it's drawn; it isn't sung.
      pitch: pitch >= 0 ? pitch : null,
      star: line.star.some(([start, length]) => tick >= start && tick < start + length),
      ...parts,
    };
  });
  // A slide carries on from the note before it: it shares its syllable.
  for (let i = 1; i < notes.length; i += 1) {
    if (notes[i].slide) notes[i].from = notes[i - 1];
  }

  // Phrases: the line's own, else the lead's (harmony 3 often has none). No
  // markers at all: a gap of two seconds starts a new phrase.
  let ranges = line.phrases.length ? line.phrases : phraseSource;
  if (!ranges.length && notes.length) {
    ranges = [];
    let start = sorted[0][0];
    for (let i = 1; i <= sorted.length; i += 1) {
      const gap = i < sorted.length ? notes[i].time - notes[i - 1].end : Infinity;
      if (gap > 2) {
        const last = sorted[i - 1];
        ranges.push([start, Math.max(1, last[0] + Math.max(last[1], resolution / 2) - start)]);
        if (i < sorted.length) start = sorted[i][0];
      }
    }
  }
  const phrases = [];
  let cursor = 0;
  for (const [tick, length] of ranges) {
    while (cursor < sorted.length && sorted[cursor][0] < tick) cursor += 1;
    const first = cursor;
    while (cursor < sorted.length && sorted[cursor][0] < tick + length) cursor += 1;
    if (cursor === first) continue;
    const phraseNotes = notes.slice(first, cursor);
    phrases.push({
      start: seconds(tick),
      end: Math.max(seconds(tick + length), phraseNotes[phraseNotes.length - 1].end),
      notes: phraseNotes,
      star: phraseNotes.some((note) => note.star),
      syllables: phraseSyllables(phraseNotes),
    });
  }
  return {
    notes,
    phrases,
    percussion: [...line.percussion].sort((a, b) => a - b).map((tick) => ({ time: seconds(tick) })),
  };
}

// The words of a phrase as sung: each syllable with the time it starts and
// ends (a slide stretches the syllable before it), and whether a space
// follows.
function phraseSyllables(notes) {
  const out = [];
  for (const note of notes) {
    if (note.slide || note.hidden) {
      const last = out[out.length - 1];
      if (last && note.slide) last.end = Math.max(last.end, note.end);
      continue;
    }
    if (!note.text) continue;
    out.push({ text: note.text, time: note.time, end: note.end, joinNext: note.joinNext });
  }
  return out;
}

// The stage's vocals track, in seconds. Harmony lines that just repeat the
// lead are kept apart from it, so all three can be drawn.
export function buildVocalTrack(raw) {
  if (!raw?.lines?.length || !raw.resolution) return null;
  const resolution = raw.resolution;
  const tempoMap = buildTempoMap(raw.sync || {}, resolution);
  const leadRaw = raw.lines.find((line) => line.id === "lead") || raw.lines[0];
  const lines = raw.lines.map((line) => ({ id: line.id, ...buildLine(line, tempoMap, resolution, leadRaw.phrases) }));
  const lead = lines.find((line) => line.id === leadRaw.id) || lines[0];
  const pitched = lines.some((line) => line.notes.some((note) => note.pitch != null));
  let duration = 0;
  for (const line of lines) {
    const last = line.notes[line.notes.length - 1];
    if (last) duration = Math.max(duration, last.end);
  }
  const grid = computeBeatGrid(tempoMap, resolution, duration);
  return {
    instrument: "vocals",
    song: { offset: Number(raw.offset) || 0, resolution },
    tempoMap,
    duration,
    // The lead's notes, for the timeline's density strip and the take card.
    notes: lead.notes,
    vocals: {
      source: raw.source,
      pitched,
      lines,
      lead,
      beats: grid,
    },
  };
}

// How many sung notes a vocals track has (slides count with their syllable).
export function vocalNoteCount(track) {
  return (track?.vocals?.lead?.notes || []).filter((note) => !note.slide).length;
}
