// Beat-diffusion charts are written one beat at a time in two lanes: the
// notes, and a structure lane (section label, solo, star power). This file
// turns them back into one chart event stream, and holds the other pure
// helpers the decoder needs. Port of the reference join_stream, has_notes,
// note_content, lane_star_phrases and merge_lanes (beat lane format), and of
// bar_start_beats and decode_star_power.

import {
  BOS_TOKEN,
  EOS_TOKEN,
  BEAT_TOKEN,
  POS_BASE,
  NOTE_BASE,
  OPEN_TOKEN,
  INTENSITY_BASE,
  TICKS_PER_BEAT,
  MOD_HOPO_TOKEN,
  MOD_TAP_TOKEN,
  SUS_BASE,
  SUSTAIN_BUCKET_TICKS,
  KIND_HOPO_TOKEN,
  SUS_NEXT_BASE,
  SUS_NEXT_GAPS,
  SUS_ABS_BASE,
  SUS_ABS_TICKS,
  V2_VOCAB_SIZE,
  isNoteLevelToken,
} from "./chartEventStream.mjs";

export const SOLO_START_TOKEN = 152;
export const SOLO_END_TOKEN = 153;
export const SECTION_BASE = 156;
export const STAR_START_TOKEN = 172;
export const STAR_END_TOKEN = 173;
export const LANE_SECTION_NONE = 174;
export const LANE_SECTION_BASE = 175;
export const LANE_SECTION_START = 186;
// one past the last section marker token (the manifest's STRUCTURE_VOCAB_SIZE)
const SECTION_MARKER_END = SECTION_BASE + (LANE_SECTION_START - LANE_SECTION_BASE);
export const LANE_SOLO_IN = 187;
export const LANE_SOLO_START = 188;
export const LANE_STAR_IN = 189;
export const LANE_STAR_SKIPS = 8;
export const LANE_STAR_START = 190;
export const LANE_STAR_END_SKIP = 197;

// The model manifest's vocab must agree with the constants above.
export const LANE_VOCAB_KEYS = {
  SOLO_START_TOKEN, SOLO_END_TOKEN, SECTION_BASE, STAR_START_TOKEN, STAR_END_TOKEN,
  LANE_SECTION_NONE, LANE_SECTION_BASE, LANE_SECTION_START, LANE_SOLO_IN, LANE_SOLO_START,
  LANE_STAR_IN, LANE_STAR_SKIPS, LANE_STAR_START, LANE_STAR_END_SKIP,
};

// Python's round(): halves go to the even neighbor.
export function roundHalfEven(x) {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

export function joinStream(prefix, beats) {
  const out = [BOS_TOKEN, ...prefix];
  for (const beat of beats) {
    out.push(BEAT_TOKEN);
    for (const token of beat) out.push(token);
  }
  out.push(EOS_TOKEN);
  return out;
}

export function hasNotes(beat) {
  return beat.some(isNoteLevelToken);
}

// One beat's notes for the live score: [position (48ths of the beat), fret
// bitmap (0 = open), sustain (48ths), flags (1 HOPO, 2 tap)] per note event.
// Chart format v2: KIND_HOPO marks a HOPO; a hold to the next note ends at
// the beat's next onset (or the next beat line when none is in this beat)
// minus its gap, a preview only: the chart resolves it against the song.
export function beatNotes(beat) {
  const out = [];
  const toNext = [];
  let pos = null;
  let flags = 0;
  for (const t of beat) {
    if (POS_BASE <= t && t < NOTE_BASE) pos = t - POS_BASE;
    else if (t === MOD_HOPO_TOKEN || t === KIND_HOPO_TOKEN) flags |= 1;
    else if (t === MOD_TAP_TOKEN) flags |= 2;
    else if (NOTE_BASE <= t && t <= OPEN_TOKEN) {
      if (pos == null) continue;
      out.push([pos, t === OPEN_TOKEN ? 0 : t - NOTE_BASE + 1, 0, flags]);
      pos = null;
      flags = 0;
    } else if (out.length && !out[out.length - 1][2] && !toNext[out.length - 1]) {
      const last = out[out.length - 1];
      if (SUS_BASE <= t && t < INTENSITY_BASE) last[2] = SUSTAIN_BUCKET_TICKS[t - SUS_BASE];
      else if (SUS_ABS_BASE <= t && t < V2_VOCAB_SIZE) last[2] = SUS_ABS_TICKS[t - SUS_ABS_BASE];
      else if (SUS_NEXT_BASE <= t && t < SUS_ABS_BASE) toNext[out.length - 1] = SUS_NEXT_GAPS[t - SUS_NEXT_BASE];
    }
  }
  toNext.forEach((gap, i) => {
    if (!gap) return;
    const next = out.find((n) => n[0] > out[i][0]);
    const length = (next ? next[0] : TICKS_PER_BEAT) - out[i][0] - gap;
    out[i][2] = length > 0 ? length : 0;
  });
  return out;
}

// One beat's structure lane for the live score: [section label (index into
// the model's section types, -1 for none), 1 if a section starts here, 1 if
// in a solo, 1 if in star power].
export function laneMarks(lane) {
  const label = lane.length && LANE_SECTION_BASE <= lane[0] && lane[0] < LANE_SECTION_START ? lane[0] - LANE_SECTION_BASE : -1;
  const solo = lane.includes(LANE_SOLO_IN) || lane.includes(LANE_SOLO_START);
  const star = lane.includes(LANE_STAR_IN) || firstIn(lane, LANE_STAR_START, LANE_STAR_START + LANE_STAR_SKIPS) != null;
  return [label, lane.includes(LANE_SECTION_START) ? 1 : 0, solo ? 1 : 0, star ? 1 : 0];
}

// A bar's note content (markers left out) as a key for exact-repeat
// matching, and whether it holds any note.
// isNote: which tokens are notes (the drum model's differ).
export function noteContent(beats, start, end, isNote = isNoteLevelToken) {
  const parts = [];
  let notes = false;
  for (let b = start; b < end; b += 1) {
    const kept = beats[b].filter(isNote);
    if (!notes && kept.length) notes = true;
    parts.push(kept.join(","));
  }
  return { key: parts.join("|"), hasNotes: notes };
}

const TS_LINE = /^\s*(\d+)\s*=\s*TS\s+(\d+)(?:\s+(\d+))?\s*$/;

// Bar-line beats in [0, nBeats) from the chart's TS lines. A beat is a
// quarter note (resolution ticks); TS n d has n beats of 1/2**d (d defaults to
// 2), so a bar is n * 4 / 2**d quarter beats; a bar line between beats rounds
// to the nearest one. No TS line means 4/4.
export function barStartBeats(syncLines, resolution, nBeats) {
  const res = Math.max(1, Math.trunc(resolution));
  const signatures = [];
  for (const line of syncLines || []) {
    const match = TS_LINE.exec(String(line));
    if (!match) continue;
    const numerator = Math.max(1, Number(match[2]));
    const denominatorExp = match[3] ? Number(match[3]) : 2;
    signatures.push([Number(match[1]), (numerator * 4.0) / 2 ** denominatorExp]);
  }
  signatures.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (!signatures.length || signatures[0][0] > 0) signatures.unshift([0, 4.0]);
  const starts = [];
  signatures.forEach(([tick, barBeats], index) => {
    const begin = tick / res;
    const end = index + 1 < signatures.length ? signatures[index + 1][0] / res : nBeats;
    let position = begin;
    while (position < end - 1e-6 && position < nBeats) {
      const beat = roundHalfEven(position);
      if (beat >= 0 && beat < nBeats && (!starts.length || beat > starts[starts.length - 1])) starts.push(beat);
      position += Math.max(barBeats, 0.5);
    }
  });
  return starts.length ? starts : [0];
}

// [start, end) beat spans of the bars.
export function barSpans(barStarts, nBeats) {
  const set = new Set([0]);
  for (const s of barStarts || []) if (s >= 0 && s < nBeats) set.add(s);
  const starts = [...set].sort((a, b) => a - b);
  return starts.map((s, i) => [s, i + 1 < starts.length ? starts[i + 1] : nBeats]);
}

function eventStarts(tokens) {
  const out = [];
  tokens.forEach((t, i) => {
    if (POS_BASE <= t && t < NOTE_BASE) out.push(i);
  });
  return out;
}

function firstIn(lane, lo, hi) {
  for (const t of lane) if (lo <= t && t < hi) return t;
  return null;
}

// Star power phrases in the structure lanes as [first beat, notes skipped in
// it, last beat, notes left out at the end of it].
export function laneStarPhrases(lanes) {
  const phrases = [];
  let open = null;
  lanes.forEach((lane, b) => {
    const start = firstIn(lane, LANE_STAR_START, LANE_STAR_START + LANE_STAR_SKIPS);
    const startK = start == null ? null : start - LANE_STAR_START;
    const end = firstIn(lane, LANE_STAR_END_SKIP + 1, LANE_STAR_END_SKIP + LANE_STAR_SKIPS);
    const endJ = end == null ? null : end - LANE_STAR_END_SKIP;
    const inside = lane.includes(LANE_STAR_IN) || startK != null;
    let closedHere = false;
    if (open) {
      if (endJ != null) {
        phrases.push([...open, b, endJ]);
        open = null;
        closedHere = true;
      } else if (!inside || startK != null) {
        phrases.push([...open, b - 1, 0]);
        open = null;
      }
    }
    if (startK != null) open = [b, startK];
    else if (inside && !open && !closedHere) open = [b, 0];
    if (open && open[0] === b && endJ != null && !closedHere) {
      phrases.push([...open, b, endJ]);
      open = null;
    }
  });
  if (open) phrases.push([...open, lanes.length - 1, 0]);
  return phrases;
}

const laterThan = (a, b) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);

// Note beats + structure lanes -> marker beats. Stream order in a beat:
// SOLO_END, SECTION, SOLO_START, then the notes, with STAR_START before a
// phrase's first note and STAR_END after its last. A lane label change starts
// a section; a star power phrase with no note is dropped.
export function mergeLanes(notes, lanes) {
  const heads = notes.map(() => []);
  const soloOcc = lanes.map((lane) => lane.includes(LANE_SOLO_IN) || lane.includes(LANE_SOLO_START));
  let prevLabel = LANE_SECTION_NONE;
  let prevSolo = false;
  lanes.forEach((lane, b) => {
    const solo = b < soloOcc.length ? soloOcc[b] : false;
    const soloStart = solo && (b === 0 || !soloOcc[b - 1]);
    if (prevSolo && (!solo || soloStart)) heads[b].push(SOLO_END_TOKEN);
    const label = lane.length && LANE_SECTION_NONE <= lane[0] && lane[0] < LANE_SECTION_START ? lane[0] : LANE_SECTION_NONE;
    if (label !== LANE_SECTION_NONE && (lane.includes(LANE_SECTION_START) || label !== prevLabel)) {
      heads[b].push(SECTION_BASE + label - LANE_SECTION_BASE);
    }
    prevLabel = label;
    if (soloStart) heads[b].push(SOLO_START_TOKEN);
    prevSolo = solo;
  });
  const inserts = new Map(); // beat -> [token index, marker][]
  const addInsert = (beat, entry) => {
    if (!inserts.has(beat)) inserts.set(beat, []);
    inserts.get(beat).push(entry);
  };
  let previousLast = [-1, -1];
  for (const [firstBeat, skip, lastBeat, leave] of laneStarPhrases(lanes)) {
    const events = [];
    for (let b = firstBeat; b <= lastBeat; b += 1) {
      const starts = eventStarts(notes[b]);
      let idx = starts.map((_, i) => i);
      if (b === lastBeat && leave) idx = idx.slice(0, Math.max(idx.length - leave, 0));
      if (b === firstBeat) idx = idx.slice(skip);
      for (const i of idx) if (laterThan([b, i], previousLast)) events.push([b, i]);
    }
    if (!events.length) continue;
    const [b0, i0] = events[0];
    const [b1, i1] = events[events.length - 1];
    previousLast = events[events.length - 1];
    const starts0 = eventStarts(notes[b0]);
    const starts1 = eventStarts(notes[b1]);
    addInsert(b0, [starts0[i0], STAR_START_TOKEN]);
    addInsert(b1, [i1 + 1 < starts1.length ? starts1[i1 + 1] : notes[b1].length, STAR_END_TOKEN]);
  }
  return notes.map((beat, b) => {
    const out = beat.slice();
    // back to front; at one index STAR_END (closing the earlier phrase) goes before STAR_START
    const list = (inserts.get(b) || []).slice().sort((x, y) => {
      if (x[0] !== y[0]) return y[0] - x[0];
      return Number(y[1] === STAR_START_TOKEN) - Number(x[1] === STAR_START_TOKEN);
    });
    for (const [index, marker] of list) out.splice(index, 0, marker);
    return heads[b].concat(out);
  });
}

// Structure markers a beat's tokens can hold: everything mergeLanes writes
// into the stream (solo ends and starts, section labels, star power edges).
function isStructureMarker(token) {
  return (SOLO_START_TOKEN <= token && token <= SOLO_END_TOKEN)
    || (SECTION_BASE <= token && token < SECTION_MARKER_END)
    || token === STAR_START_TOKEN
    || token === STAR_END_TOKEN;
}

// A full chart event stream (BOS, prefix, BEAT-separated beats, EOS) back into
// its parts: the prefix without BOS, the per-beat note tokens and the
// per-beat structure lane, following the training lane split. The inverse of
// joinStream(prefix, mergeLanes(notes, lanes)) for streams mergeLanes wrote:
// the markers sit where mergeLanes puts them, so joining the split back
// together reproduces such a stream token for token. `lost` counts what the
// lane can't hold exactly: a star phrase starting or ending more than
// LANE_STAR_SKIPS notes into its beat, several phrases starting inside one
// beat, or two phrases ending inside one beat (the one case the round trip
// can't reproduce; see the note in the loop).
export function splitBeatStream(tokens) {
  const stream = Array.from(tokens, Number);
  const beatsAt = [];
  for (let i = 0; i < stream.length; i += 1) if (stream[i] === BEAT_TOKEN) beatsAt.push(i);
  if (!beatsAt.length) throw new Error("splitBeatStream: the stream has no beats");
  let end = stream.indexOf(EOS_TOKEN);
  if (end < 0) end = stream.length;
  const prefix = stream.slice(0, beatsAt[0]).filter((t) => t !== BOS_TOKEN);
  const bounds = [...beatsAt, end];
  const notes = [];
  const lanes = [];
  const lost = { starSkipClipped: 0, starMultiPhraseBeat: 0, starMultiEndBeat: 0 };
  let section = null;
  let solo = false;
  let star = false;
  for (let i = 0; i < beatsAt.length; i += 1) {
    const beat = stream.slice(bounds[i] + 1, bounds[i + 1]);
    const flags = [];
    if (beat.includes(SOLO_END_TOKEN)) solo = false;
    let label = null;
    for (const t of beat) {
      if (SECTION_BASE <= t && t < SECTION_MARKER_END) label = t - SECTION_BASE;
    }
    if (label != null) {
      section = label;
      flags.push(LANE_SECTION_START);
    }
    const soloStart = beat.includes(SOLO_START_TOKEN);
    if (soloStart) solo = true;
    if (solo) flags.push(LANE_SOLO_IN);
    if (soloStart) flags.push(LANE_SOLO_START);
    // star power: how many of the beat's note events sit before a START and
    // after an END; several phrases inside one beat can't be held (the last wins)
    let events = 0;
    for (const t of beat) if (POS_BASE <= t && t < NOTE_BASE) events += 1;
    if (beat.filter((t) => t === STAR_START_TOKEN).length > 1) lost.starMultiPhraseBeat += 1;
    // two phrases ending in one beat can't be held (the lane has one end-skip
    // value per beat; the last end wins), so the round trip loses that beat's
    // markers. Streams the model writes very rarely hold two ends in a beat.
    if (beat.filter((t) => t === STAR_END_TOKEN).length > 1) lost.starMultiEndBeat += 1;
    let seen = 0;
    let startK = null;
    let endJ = null;
    let inside = star;
    for (const t of beat) {
      if (POS_BASE <= t && t < NOTE_BASE) seen += 1;
      else if (t === STAR_START_TOKEN) {
        startK = seen;
        inside = true;
        star = true;
      } else if (t === STAR_END_TOKEN) {
        endJ = events - seen;
        star = false;
      }
    }
    if (inside) flags.push(LANE_STAR_IN);
    if (endJ != null && endJ > 0) {
      if (endJ >= LANE_STAR_SKIPS) lost.starSkipClipped += 1;
      flags.push(LANE_STAR_END_SKIP + Math.min(endJ, LANE_STAR_SKIPS - 1));
    }
    if (startK != null) {
      if (startK >= LANE_STAR_SKIPS) lost.starSkipClipped += 1;
      flags.push(LANE_STAR_START + Math.min(startK, LANE_STAR_SKIPS - 1));
    }
    lanes.push([section == null ? LANE_SECTION_NONE : LANE_SECTION_BASE + section, ...flags]);
    notes.push(beat.filter((t) => !isStructureMarker(t)));
  }
  return { prefix, notes, lanes, lost };
}

// Star power phrases as [first note, last note] grid ticks (48 per beat) from
// a stream. A phrase needs a note between STAR_START and STAR_END; an
// unclosed or empty one is dropped, a second START while one is open ignored.
export function decodeStarPower(tokens) {
  let beat = -1;
  let pos = null;
  let lastNote = null;
  let open = false;
  let first = null;
  const phrases = [];
  for (const raw of tokens) {
    const token = Number(raw) | 0;
    if (token === EOS_TOKEN) break;
    if (token === BEAT_TOKEN) {
      beat += 1;
    } else if (POS_BASE <= token && token < NOTE_BASE) {
      pos = token - POS_BASE;
    } else if (NOTE_BASE <= token && token <= OPEN_TOKEN && pos != null) {
      lastNote = Math.max(beat, 0) * TICKS_PER_BEAT + pos;
      if (open && first == null) first = lastNote;
      pos = null;
    } else if (token === STAR_START_TOKEN && !open) {
      open = true;
      first = null;
    } else if (token === STAR_END_TOKEN && open) {
      if (first != null && lastNote != null && lastNote >= first) phrases.push([first, lastNote]);
      open = false;
      first = null;
    }
  }
  return phrases;
}

// .chart lines for decodeStarPower's phrases: `S 2 <length>` covering the
// first and last note, after the notes at its tick (order 1.5: between the
// notes and a solo end).
export function starPowerChartLines(phrases, resolution = 192) {
  return phrases.map(([first, last]) => {
    const start = roundHalfEven((first * resolution) / TICKS_PER_BEAT);
    const end = roundHalfEven((last * resolution) / TICKS_PER_BEAT);
    return { tick: start, order: 1.5, text: `S 2 ${end - start + 1}` };
  });
}
