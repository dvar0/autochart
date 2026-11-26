// The drum Edit tab's data: one drum difficulty of a `.chart` as an editable
// doc (hits, star power, fills, rolls, swells, solos), the ops the editor runs
// on it, and the way back to `.chart` text.
//
// Everything here is pure: no React, no DOM. A doc is plain data and every op
// returns a new doc (the same one when nothing changed), so the editor can
// keep them as undo history.
//
// `.chart` drum values: `N` 0 kick, 1-4 red/yellow/blue/green (5, a 5-lane
// chart's orange, folds into green), 32 the 2x kick, 66/67/68 a cymbal flag on
// the yellow/blue/green hit at that tick, 34-37 an accent on that pad's hit
// and 40-43 a ghost note. `S 2` is star power, `S 64` a drum fill, `S 65` a
// roll, `S 66` a swell (a roll over two lanes), `E solo` / `E soloend` a solo.
//
// Writing touches only the lines the edit changed. Lines the doc doesn't model
// (text events, an orange, a kick lane) stay where they were, and a chart that
// wasn't edited comes back byte for byte.

import { cleanStarPower } from "../../../shared/chartWriter.js";
import { DRUM_TRACK_BY_DIFFICULTY, parseChart } from "./parseChart.js";
import { buildPlayableDrumTrack, buildTempoMap } from "./tempoMap.js";

const PAD_LANES = [0, 1, 2, 3];
// The ranges of a doc: the first four are `S` phrases, each over a length;
// solos are two markers over a span.
const RANGE_KINDS = ["starPower", "fills", "rolls", "swells", "solos"];
const PHRASE_KINDS = { 2: "starPower", 64: "fills", 65: "rolls", 66: "swells" };
const PHRASE_CODES = { starPower: 2, fills: 64, rolls: 65, swells: 66 };
const RANGE_PREFIX = { starPower: "sp", fills: "f", rolls: "r", swells: "w", solos: "s" };
// The `N` value an accent and a ghost note start from: the red pad's, the
// yellow, blue and green ones follow.
const ACCENT_BASE = 34;
const GHOST_BASE = 40;

// Where a lane sorts within a tick: kick, then red to green.
export function laneOrder(lane) {
  return lane === "kick" ? 0 : lane + 1;
}

function isLane(lane) {
  return lane === "kick" || PAD_LANES.includes(lane);
}

function slotKey(tick, lane) {
  return `${tick}:${lane}`;
}

// ---------- .chart text ----------

// Lines and the line breaks after them, so what we don't touch keeps its
// breaks (`\n` or `\r\n`).
function splitText(text) {
  const parts = text.split(/(\r\n|\n)/);
  const lines = [];
  const seps = [];
  for (let i = 0; i < parts.length; i += 2) {
    lines.push(parts[i]);
    seps.push(parts[i + 1] ?? "");
  }
  return { lines, seps };
}

// Finds `[name]` the way parseChart does (the last one wins) and says where
// its body lines are.
function locateSection(lines, name) {
  let found = null;
  let header = -1;
  let open = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (header === -1) {
      if (/^\[(.+)\]$/.test(line)) header = line === `[${name}]` ? i : -2;
      continue;
    }
    if (line === "{" && open === -1) open = i;
    else if (line === "}") {
      if (header >= 0) found = { header, bodyStart: (open === -1 ? header : open) + 1, bodyEnd: i };
      header = -1;
      open = -1;
    }
  }
  return found;
}

const LINE_PATTERN = /^\s*(\d+)\s*=\s*(\S+)\s*(.*?)\s*$/;

// Order of a line within its tick: hits (kick, red to green, each pad before
// its flag), then their accents and ghost notes, then star power, fills,
// rolls and swells, then solo markers, then the rest.
const ORDER_DYNAMIC = 10;
const ORDER_PHRASE = 20;
const ORDER_SOLO = 30;
const ORDER_OTHER = 40;

function hitOrder(lane, flag = false) {
  return lane === "kick" ? 0 : 2 + lane * 2 + (flag ? 1 : 0);
}

function soloKind(rest) {
  const value = rest.replace(/^"(.*)"$/, "$1").trim().toLowerCase();
  if (value === "solo") return "start";
  if (value === "soloend" || value === "solo_end") return "end";
  return null;
}

// Reads a difficulty's body lines: which lines make which hit or range, and
// which are something else.
function scanBody(body) {
  const info = new Array(body.length);
  const hitMap = new Map();
  const cymbals = [];
  const dynamics = [];
  const spans = { starPower: [], fills: [], rolls: [], swells: [] };
  const soloMarkers = [];
  const hitTicks = new Set();

  const slot = (tick, lane) => {
    const key = slotKey(tick, lane);
    let hit = hitMap.get(key);
    if (!hit) {
      hit = { tick, lane, cymbal: false, double: false, dynamic: null, lines: [] };
      hitMap.set(key, hit);
      hitTicks.add(tick);
    }
    return hit;
  };

  body.forEach((line, index) => {
    const m = line.match(LINE_PATTERN);
    if (!m) {
      info[index] = { tick: null, order: 0, role: "other" };
      return;
    }
    const tick = Number(m[1]);
    const type = m[2];
    const rest = m[3];
    const parts = rest.split(/\s+/);
    let role = "other";
    let order = ORDER_OTHER;
    if (type === "N") {
      const value = Number(parts[0]);
      if (value === 0 || value === 32) {
        const hit = slot(tick, "kick");
        if (value === 32) hit.double = true;
        hit.lines.push(index);
        role = "hit";
        order = 0;
      } else if (value >= 1 && value <= 5) {
        const lane = Math.min(value, 4) - 1;
        slot(tick, lane).lines.push(index);
        role = "hit";
        order = hitOrder(lane);
      } else if (value >= 66 && value <= 68) {
        cymbals.push({ tick, lane: value - 65, index });
        role = "flag";
        order = hitOrder(value - 65, true);
      } else if ((value >= ACCENT_BASE && value < ACCENT_BASE + 4) || (value >= GHOST_BASE && value < GHOST_BASE + 4)) {
        const ghost = value >= GHOST_BASE;
        dynamics.push({ tick, lane: value - (ghost ? GHOST_BASE : ACCENT_BASE), dynamic: ghost ? "ghost" : "accent", index });
        role = "dynamic";
        order = ORDER_DYNAMIC;
      }
    } else if (type === "S") {
      const kind = PHRASE_KINDS[parts[0]];
      if (kind) {
        spans[kind].push({ tick, length: Number(parts[1]) || 0, index });
        role = "span";
        order = ORDER_PHRASE;
      }
    } else if (type === "E") {
      const kind = soloKind(rest);
      if (kind) {
        soloMarkers.push({ tick, kind, index });
        role = "solo";
        order = ORDER_SOLO;
      }
    }
    info[index] = { tick, order, role };
  });

  // A cymbal flag marks the pad hit it sits on; one with no pad there marks
  // nothing.
  for (const flag of cymbals) {
    const hit = hitMap.get(slotKey(flag.tick, flag.lane));
    if (hit) {
      hit.cymbal = true;
      hit.lines.push(flag.index);
      info[flag.index].role = "hit";
    } else {
      info[flag.index].role = "stray-flag";
      info[flag.index].slot = slotKey(flag.tick, flag.lane);
    }
  }

  // An accent or a ghost note the same way, the last of several deciding.
  for (const mark of dynamics) {
    const hit = hitMap.get(slotKey(mark.tick, mark.lane));
    if (hit) {
      hit.dynamic = mark.dynamic;
      hit.lines.push(mark.index);
      info[mark.index].role = "hit";
    } else {
      info[mark.index].role = "stray-flag";
      info[mark.index].slot = slotKey(mark.tick, mark.lane);
    }
  }

  // Solo markers pair up the way parseChart pairs them.
  const solos = [];
  const strayMarkers = [];
  const ordered = [...soloMarkers].sort((a, b) => a.tick - b.tick || (a.kind === b.kind ? a.index - b.index : a.kind === "end" ? -1 : 1));
  let open = null;
  for (const marker of ordered) {
    if (marker.kind === "start") {
      if (open) {
        solos.push({ tick: open.tick, endTick: marker.tick, lines: [open.index, marker.index] });
      }
      open = marker;
    } else if (open) {
      solos.push({ tick: open.tick, endTick: marker.tick, lines: [open.index, marker.index] });
      open = null;
    } else {
      strayMarkers.push(marker.index);
    }
  }
  if (open) strayMarkers.push(open.index);
  return { info, hitMap, hitTicks, spans, solos, strayMarkers };
}

// ---------- reading ----------

// The last tick of any song content in the text (sync data aside), for the
// length of the song when the drums end early.
function lastContentTick(lines) {
  let section = null;
  let last = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (section === null) {
      const header = line.match(/^\[(.+)\]$/);
      if (header) section = header[1];
      continue;
    }
    if (line === "}") {
      section = null;
      continue;
    }
    if (section === "Song" || section === "SyncTrack") continue;
    const m = line.match(/^(\d+)\s*=/);
    if (m) last = Math.max(last, Number(m[1]));
  }
  return last;
}

function sectionsFromEvents(events) {
  return (events || [])
    .map((event) => {
      const m = String(event.text || "").match(/^section\s+(.+)$/i);
      return m ? { tick: event.tick, name: m[1].trim() } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.tick - b.tick);
}

/**
 * Reads one drum difficulty of a `.chart` into an editable doc, or null when
 * the chart has no notes for it.
 */
export function readDrumDoc(chartText, difficulty = "expert") {
  const text = String(chartText || "");
  const name = DRUM_TRACK_BY_DIFFICULTY[difficulty] || DRUM_TRACK_BY_DIFFICULTY.expert;
  const { lines } = splitText(text);
  const section = locateSection(lines, name);
  if (!section) return null;
  const scan = scanBody(lines.slice(section.bodyStart, section.bodyEnd));
  if (!scan.hitMap.size) return null;

  const chart = parseChart(text);
  const resolution = chart.song.resolution || 192;
  let counter = 0;
  const hits = sortHits([...scan.hitMap.values()]).map((hit) => ({
    id: `h${counter++}`,
    tick: hit.tick,
    lane: hit.lane,
    cymbal: hit.cymbal,
    double: hit.double,
    dynamic: hit.dynamic,
  }));
  // The `S` phrases of each kind, in tick order.
  const ranges = (kind) => scan.spans[kind]
    .sort((a, b) => a.tick - b.tick || a.index - b.index)
    .map((span) => ({ id: `${RANGE_PREFIX[kind]}${counter++}`, tick: span.tick, length: span.length }));
  const starPower = ranges("starPower");
  const fills = ranges("fills");
  const rolls = ranges("rolls");
  const swells = ranges("swells");
  const solos = scan.solos
    .sort((a, b) => a.tick - b.tick)
    .map((solo) => ({ id: `s${counter++}`, tick: solo.tick, endTick: solo.endTick }));

  let endTick = lastContentTick(lines);
  for (const hit of hits) endTick = Math.max(endTick, hit.tick);
  for (const range of [...starPower, ...fills, ...rolls, ...swells]) endTick = Math.max(endTick, range.tick + range.length);
  for (const solo of solos) endTick = Math.max(endTick, solo.endTick);

  return {
    difficulty,
    resolution,
    tempoMap: buildTempoMap(chart.sync, resolution),
    sections: sectionsFromEvents(chart.events),
    endTick,
    hits,
    starPower,
    fills,
    rolls,
    swells,
    solos,
    // The next number for an id, so new items never reuse one.
    nextId: counter,
  };
}

// ---------- writing ----------

function hitLines(hit) {
  if (hit.lane === "kick") return [{ order: 0, rest: `N ${hit.double ? 32 : 0} 0` }];
  const lines = [{ order: hitOrder(hit.lane), rest: `N ${hit.lane + 1} 0` }];
  if (hit.cymbal && hit.lane > 0) lines.push({ order: hitOrder(hit.lane, true), rest: `N ${65 + hit.lane} 0` });
  if (hit.dynamic) lines.push({ order: ORDER_DYNAMIC, rest: `N ${(hit.dynamic === "ghost" ? GHOST_BASE : ACCENT_BASE) + hit.lane} 0` });
  return lines;
}

function takeMatch(map, key) {
  const list = map.get(key);
  return list && list.length ? list.shift() : null;
}

function addToMap(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Returns the chart text with only that difficulty's drum section rewritten
 * from the doc. A doc read from the same text and left alone gives the text
 * back unchanged.
 */
export function writeDrumDoc(chartText, difficulty, doc) {
  const text = String(chartText || "");
  const name = DRUM_TRACK_BY_DIFFICULTY[difficulty] || DRUM_TRACK_BY_DIFFICULTY.expert;
  const { lines, seps } = splitText(text);
  const section = locateSection(lines, name);
  const bodyStart = section ? section.bodyStart : lines.length;
  const bodyEnd = section ? section.bodyEnd : lines.length;
  const body = lines.slice(bodyStart, bodyEnd);
  const bodySeps = seps.slice(bodyStart, bodyEnd);
  const scan = scanBody(body);

  const eol = bodySeps.find(Boolean) || seps.find(Boolean) || "\n";
  let indent = "  ";
  for (const line of body) {
    const m = line.match(/^(\s+)\S/);
    if (m) {
      indent = m[1];
      break;
    }
  }

  const keep = new Array(body.length).fill(false);
  const added = [];
  const add = (tick, order, rest) => added.push({ tick, order, text: `${indent}${tick} = ${rest}${eol}` });

  // Hits: an unchanged one keeps its own lines (sustain, orange and all).
  const docTicks = new Set();
  const docSlots = new Set();
  for (const hit of doc.hits) {
    const key = slotKey(hit.tick, hit.lane);
    if (docSlots.has(key)) continue;
    docSlots.add(key);
    docTicks.add(hit.tick);
    const cymbal = hit.lane !== "kick" && hit.lane > 0 && !!hit.cymbal;
    const double = hit.lane === "kick" && !!hit.double;
    const dynamic = hit.lane === "kick" ? null : hit.dynamic ?? null;
    const original = scan.hitMap.get(key);
    if (original && original.cymbal === cymbal && original.double === double && original.dynamic === dynamic) {
      for (const index of original.lines) keep[index] = true;
    } else {
      for (const line of hitLines({ ...hit, cymbal, double, dynamic })) add(hit.tick, line.order, line.rest);
    }
  }

  // Star power, fills, rolls and swells.
  for (const [kind, code] of Object.entries(PHRASE_CODES)) {
    const originals = new Map();
    for (const span of scan.spans[kind]) addToMap(originals, `${span.tick}:${span.length}`, span);
    for (const range of doc[kind] || []) {
      const original = takeMatch(originals, `${range.tick}:${range.length}`);
      if (original) keep[original.index] = true;
      else if (range.length > 0) add(range.tick, ORDER_PHRASE, `S ${code} ${range.length}`);
    }
  }

  // Solos. Markers that pair with nothing stay only while the solos do.
  const originalSolos = new Map();
  for (const solo of scan.solos) addToMap(originalSolos, `${solo.tick}:${solo.endTick}`, solo);
  let soloChanged = false;
  for (const solo of doc.solos || []) {
    const original = takeMatch(originalSolos, `${solo.tick}:${solo.endTick}`);
    if (original) {
      for (const index of original.lines) keep[index] = true;
    } else {
      soloChanged = true;
      if (solo.endTick > solo.tick) {
        add(solo.tick, ORDER_SOLO, "E solo");
        add(solo.endTick, ORDER_SOLO, "E soloend");
      }
    }
  }
  for (const list of originalSolos.values()) if (list.length) soloChanged = true;
  if (!soloChanged) for (const index of scan.strayMarkers) keep[index] = true;

  // Everything else stays, unless the hits at its tick are all gone. A cymbal
  // flag, an accent or a ghost note with no pad under it goes once its place
  // has a hit.
  body.forEach((line, index) => {
    const entry = scan.info[index];
    if (entry.role !== "other" && entry.role !== "stray-flag") return;
    if (entry.tick != null && scan.hitTicks.has(entry.tick) && !docTicks.has(entry.tick)) return;
    if (entry.role === "stray-flag" && docSlots.has(entry.slot)) return;
    keep[index] = true;
  });

  // Lines that kept their place, then the new ones merged in by tick. A line
  // with no tick of its own sits with the line before it.
  added.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const out = [];
  let next = 0;
  let tick = -1;
  let order = 0;
  for (let index = 0; index < body.length; index++) {
    const entry = scan.info[index];
    if (entry.tick != null) {
      tick = entry.tick;
      order = entry.order;
    }
    if (!keep[index]) continue;
    while (next < added.length && (added[next].tick < tick || (added[next].tick === tick && added[next].order < order))) {
      out.push(added[next++].text);
    }
    out.push(body[index] + bodySeps[index]);
  }
  while (next < added.length) out.push(added[next++].text);

  if (!section) {
    if (!out.length) return text;
    const lead = text && !/\n$/.test(text) ? eol : "";
    return cleanStarPower(`${text}${lead}[${name}]${eol}{${eol}${out.join("")}}${eol}`);
  }
  const before = [];
  for (let i = 0; i < bodyStart; i++) before.push(lines[i], seps[i]);
  const after = [];
  for (let i = bodyEnd; i < lines.length; i++) after.push(lines[i], seps[i]);
  return cleanStarPower(before.join("") + out.join("") + after.join(""));
}

/**
 * The doc as a playable drum track (what the stage and play mode take): the
 * doc written into the text, parsed, and built as an imported chart is.
 * `track.chartText` is the written text.
 */
export function drumTrackFromDoc(chartText, difficulty, doc) {
  const text = writeDrumDoc(chartText, difficulty, doc);
  const chart = parseChart(text);
  if (!chart.drumTracks[difficulty]) chart.drumTracks[difficulty] = { notes: [], starPower: [], fills: [], rolls: [], solos: [] };
  return buildPlayableDrumTrack(chart, difficulty);
}

// ---------- ops ----------

function cleanTick(tick) {
  const value = Math.round(Number(tick));
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function idSet(ids) {
  return ids instanceof Set ? ids : new Set(ids || []);
}

function sortHits(hits) {
  return hits.sort((a, b) => a.tick - b.tick || laneOrder(a.lane) - laneOrder(b.lane));
}

function withHits(doc, hits) {
  const last = hits.length ? hits[hits.length - 1].tick : 0;
  return { ...doc, hits: sortHits(hits), endTick: Math.max(doc.endTick || 0, last) };
}

export function hitCount(doc) {
  return doc.hits.length;
}

// How many notes the take shows: each tick with a hit counts once, a chord
// of pads and a kick as one.
export function noteCount(doc) {
  let count = 0;
  let last = -1;
  for (const hit of doc.hits) {
    if (hit.tick !== last) count += 1;
    last = hit.tick;
  }
  return count;
}

export function hitAt(doc, tick, lane) {
  return doc.hits.find((hit) => hit.tick === tick && hit.lane === lane) || null;
}

/**
 * Adds a hit. Where the lane already has one, the hit stays and takes the new
 * cymbal flag. A cymbal only counts on yellow, blue and green.
 */
export function addHit(doc, tick, lane, { cymbal = false } = {}) {
  if (!isLane(lane)) return doc;
  const at = cleanTick(tick);
  const flag = lane !== "kick" && lane > 0 && !!cymbal;
  const existing = hitAt(doc, at, lane);
  if (existing) {
    if (existing.cymbal === flag) return doc;
    return withHits(doc, doc.hits.map((hit) => (hit === existing ? { ...hit, cymbal: flag } : hit)));
  }
  const hit = { id: `h${doc.nextId ?? doc.hits.length}`, tick: at, lane, cymbal: flag, double: false, dynamic: null };
  return { ...withHits(doc, [...doc.hits, hit]), nextId: (doc.nextId ?? doc.hits.length) + 1 };
}

export function removeHits(doc, ids) {
  const picked = idSet(ids);
  const hits = doc.hits.filter((hit) => !picked.has(hit.id));
  return hits.length === doc.hits.length ? doc : { ...doc, hits };
}

// Puts the picked hits where `place` says. A moved hit replaces whatever is
// already at its new place; when two picked hits land on one place, the one
// that moved less stays.
function relocate(doc, picked, place) {
  const winners = new Map();
  for (const hit of doc.hits) {
    if (!picked.has(hit.id)) continue;
    const next = place(hit);
    const key = slotKey(next.tick, next.lane);
    const rival = winners.get(key);
    if (!rival || Math.abs(next.tick - hit.tick) < Math.abs(rival.next.tick - rival.hit.tick)) winners.set(key, { hit, next });
  }
  if (!winners.size) return doc;
  let changed = false;
  const hits = [];
  for (const hit of doc.hits) {
    if (picked.has(hit.id)) continue;
    if (winners.has(slotKey(hit.tick, hit.lane))) changed = true;
    else hits.push(hit);
  }
  let moved = 0;
  for (const { hit, next } of winners.values()) {
    moved += 1;
    if (next.tick !== hit.tick || next.lane !== hit.lane || next.cymbal !== hit.cymbal) changed = true;
    hits.push({ ...hit, ...next });
  }
  // A picked hit that lost its place to another is gone.
  let pickedCount = 0;
  for (const hit of doc.hits) if (picked.has(hit.id)) pickedCount += 1;
  if (moved < pickedCount) changed = true;
  return changed ? withHits(doc, hits) : doc;
}

/**
 * Moves hits by ticks and lanes. Pads move across red to green and a kick
 * stays a kick. The move is clamped as a group, so the hits keep their shape
 * against the start of the song and the edge lanes. A cymbal moved onto red
 * becomes a tom.
 */
export function moveHits(doc, ids, dTick, dLane = 0) {
  const picked = idSet(ids);
  const chosen = doc.hits.filter((hit) => picked.has(hit.id));
  if (!chosen.length) return doc;
  let shift = Math.round(Number(dTick)) || 0;
  let across = Math.round(Number(dLane)) || 0;
  shift = Math.max(shift, -Math.min(...chosen.map((hit) => hit.tick)));
  const pads = chosen.filter((hit) => hit.lane !== "kick").map((hit) => hit.lane);
  across = pads.length ? Math.min(Math.max(across, -Math.min(...pads)), 3 - Math.max(...pads)) : 0;
  if (!shift && !across) return doc;
  return relocate(doc, new Set(chosen.map((hit) => hit.id)), (hit) => {
    const lane = hit.lane === "kick" ? "kick" : hit.lane + across;
    return { tick: hit.tick + shift, lane, cymbal: lane !== "kick" && lane > 0 && hit.cymbal };
  });
}

// Sets a hit's mark for the picked hits `eligible` picks. `on` is true, false
// or "toggle", which turns it on for them all if any is off, else off. The
// mark is `onValue` when on and `offValue` when off.
function setFlag(doc, ids, on, field, eligible, onValue = true, offValue = false) {
  const picked = idSet(ids);
  const chosen = doc.hits.filter((hit) => picked.has(hit.id) && eligible(hit));
  if (!chosen.length) return doc;
  const mark = (hit) => hit[field] ?? offValue;
  const value = (on === "toggle" ? chosen.some((hit) => mark(hit) !== onValue) : !!on) ? onValue : offValue;
  if (chosen.every((hit) => mark(hit) === value)) return doc;
  const set = new Set(chosen.map((hit) => hit.id));
  return { ...doc, hits: doc.hits.map((hit) => (set.has(hit.id) ? { ...hit, [field]: value } : hit)) };
}

// Cymbals: yellow, blue and green hits only. "toggle" turns them all on if
// any is off, else all off.
export function setCymbal(doc, ids, on) {
  return setFlag(doc, ids, on, "cymbal", (hit) => hit.lane !== "kick" && hit.lane > 0);
}

// The 2x kick: kicks only, toggling the same way.
export function setDouble(doc, ids, on) {
  return setFlag(doc, ids, on, "double", (hit) => hit.lane === "kick");
}

// Ghost notes and accents: pads only, a kick has neither. `dynamic` is
// "ghost" or "accent"; `on` false makes the hits normal again, and "toggle"
// turns them all to `dynamic` if any isn't, else all normal. A hit is one or
// the other, so setting one replaces the other.
export function setDynamic(doc, ids, dynamic, on = true) {
  if (dynamic !== "ghost" && dynamic !== "accent") return doc;
  return setFlag(doc, ids, on, "dynamic", (hit) => hit.lane !== "kick", dynamic, null);
}

function spanOf(kind, range) {
  return [range.tick, kind === "solos" ? range.endTick : range.tick + range.length];
}

function makeRange(kind, id, start, end) {
  return kind === "solos" ? { id, tick: start, endTick: end } : { id, tick: start, length: end - start };
}

/**
 * Star power, fills, rolls, swells or solos over a span. If existing ranges
 * of that kind already cover the whole span, it's taken out of them (a range
 * it cuts in two becomes two); otherwise the span becomes a range, joined
 * with any it touches.
 */
export function toggleRange(doc, kind, startTick, endTick) {
  if (!RANGE_KINDS.includes(kind)) return doc;
  const a = cleanTick(Math.min(startTick, endTick));
  const b = cleanTick(Math.max(startTick, endTick));
  if (a === b) return doc;
  const list = doc[kind] || [];
  let counter = doc.nextId ?? 0;
  const prefix = RANGE_PREFIX[kind];
  const fresh = () => `${prefix}${counter++}`;

  // Is the span inside the union of the existing ranges?
  const spans = list.map((range) => spanOf(kind, range)).sort((x, y) => x[0] - y[0]);
  let covered = false;
  let [from, to] = spans[0] || [0, -1];
  for (let i = 1; i <= spans.length; i++) {
    if (i < spans.length && spans[i][0] <= to) {
      to = Math.max(to, spans[i][1]);
      continue;
    }
    if (from <= a && b <= to) covered = true;
    if (i < spans.length) [from, to] = spans[i];
  }

  let next = [];
  if (covered) {
    for (const range of list) {
      const [start, end] = spanOf(kind, range);
      if (end <= a || start >= b) {
        next.push(range);
        continue;
      }
      if (start < a) next.push(makeRange(kind, range.id, start, a));
      if (end > b) next.push(makeRange(kind, start < a ? fresh() : range.id, b, end));
    }
  } else {
    let start = a;
    let end = b;
    let id = null;
    let rest = list;
    for (let grew = true; grew;) {
      grew = false;
      const left = [];
      for (const range of rest) {
        const [s, e] = spanOf(kind, range);
        if (s <= end && e >= start) {
          start = Math.min(start, s);
          end = Math.max(end, e);
          id = id || range.id;
          grew = true;
        } else left.push(range);
      }
      rest = left;
    }
    next = [...rest, makeRange(kind, id || fresh(), start, end)];
  }
  next.sort((x, y) => x.tick - y.tick);
  return { ...doc, [kind]: next, nextId: counter, endTick: Math.max(doc.endTick || 0, ...next.map((range) => spanOf(kind, range)[1])) };
}

/**
 * Snaps the picked hits to the nearest multiple of `step` ticks (halves round
 * up). Like a move, a hit that lands on another replaces it.
 */
export function quantize(doc, ids, step) {
  const size = Math.round(Number(step));
  if (!(size > 0)) return doc;
  return relocate(doc, idSet(ids), (hit) => ({
    tick: Math.max(0, Math.round(hit.tick / size) * size),
    lane: hit.lane,
    cymbal: hit.cymbal,
  }));
}

/**
 * Pastes copies of hits (each `{tick, lane, cymbal, double, dynamic}`) with
 * fresh ids; a copy replaces whatever is at its place. Gives the new doc and
 * the copies' ids.
 */
export function pasteHits(doc, copies) {
  let nextId = doc.nextId ?? doc.hits.length;
  const made = new Map();
  for (const copy of copies) {
    if (!isLane(copy.lane)) continue;
    const tick = cleanTick(copy.tick);
    const pad = copy.lane !== "kick";
    made.set(slotKey(tick, copy.lane), {
      id: `h${nextId++}`,
      tick,
      lane: copy.lane,
      cymbal: pad && copy.lane > 0 && !!copy.cymbal,
      double: !pad && !!copy.double,
      dynamic: pad ? copy.dynamic || null : null,
    });
  }
  if (!made.size) return { doc, ids: [] };
  const kept = doc.hits.filter((hit) => !made.has(slotKey(hit.tick, hit.lane)));
  const hits = [...made.values()];
  return { doc: { ...withHits(doc, [...kept, ...hits]), nextId }, ids: hits.map((hit) => hit.id) };
}
