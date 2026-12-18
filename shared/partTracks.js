// Drums and bass in an exported notes.chart. Each part keeps its own takes and
// final slots (record.parts[part], see src/pages/generate/parts.jsx); an
// export writes the take in each slot as that difficulty's track
// ([ExpertDrums], [HardDoubleBass], ...). A take charted on another beat map
// or lead-in is moved onto the exported chart's by time, so it plays where it
// played in the app. Shared by the desktop export (CommonJS dynamic import) and
// the browser export. Kept dependency-free apart from projectFile.js.

import { versionLeadInMs } from "./projectFile.js";
import { convertFiveLaneToProDrums, isFiveLaneDrumChart } from "./fiveLaneDrums.js";

// What varies by part, in one place (the UI's wording for each part is in
// src/pages/generate/parts.jsx).
//   suffix: the part's track in a .chart ("ExpertDrums"); vocals have none
//   tracksKey: where parseChart puts the part's tracks
//   notePattern: a note line of the part's track, group 1 the tick
//   kind: how the highway, play mode and live board draw it
//   editor: which Edit tab it gets (the guitar editor, the drums roll, the
//     vocals lyrics editor, or a still roll)
//   ownTakes: has its own model, takes and final slots (record.parts[id])
//   allSlots: one take serves every difficulty
//   exported: its slots go into an exported notes.chart as tracks
//   guitarKeys / stageEdit: the guitar editor's undo keys, and notes edited on the highway
export const PART_INFO = Object.freeze({
  guitar: { suffix: "Single", tracksKey: null, notePattern: /^\s*(\d+)\s*=\s*N\s+([0-4]|7)\s+\d+/, kind: "guitar", editor: "guitar", guitarKeys: true, stageEdit: true },
  drums: { suffix: "Drums", tracksKey: "drumTracks", notePattern: /^\s*(\d+)\s*=\s*N\s+([0-4]|32)\s+\d+/, kind: "drums", editor: "drums", ownTakes: true, exported: true, guitarKeys: false, stageEdit: false },
  bass: { suffix: "DoubleBass", tracksKey: "bassTracks", notePattern: /^\s*(\d+)\s*=\s*N\s+([0-4]|7)\s+\d+/, kind: "guitar", editor: "roll", ownTakes: true, exported: true, guitarKeys: true, stageEdit: true },
  vocals: { suffix: null, tracksKey: null, notePattern: null, kind: "vocals", editor: "vocals", ownTakes: true, allSlots: true, guitarKeys: true, stageEdit: false },
});
export const PART_IDS = Object.freeze(Object.keys(PART_INFO));
export const EXPORTED_PARTS = Object.freeze(PART_IDS.filter((id) => PART_INFO[id].exported));
const DIFFICULTIES = ["easy", "medium", "hard", "expert"];
const FINAL_VERSION_ID = "final_chart";
const IMPORTED_VOCALS_ID = "vocals_imported";

export function partSectionName(part, difficulty) {
  return `${difficulty[0].toUpperCase() + difficulty.slice(1)}${PART_INFO[part].suffix}`;
}

// The id the app gives an imported chart's track for a part and difficulty.
export function importedPartTakeId(part, difficulty) {
  return `${part}_imported_${difficulty}`;
}

// ---------- sections ----------

// The `.chart` track name for each difficulty, per part.
export const TRACK_BY_DIFFICULTY = { expert: "ExpertSingle", hard: "HardSingle", medium: "MediumSingle", easy: "EasySingle" };
export const DRUM_TRACK_BY_DIFFICULTY = { expert: "ExpertDrums", hard: "HardDrums", medium: "MediumDrums", easy: "EasyDrums" };
export const BASS_TRACK_BY_DIFFICULTY = { expert: "ExpertDoubleBass", hard: "HardDoubleBass", medium: "MediumDoubleBass", easy: "EasyDoubleBass" };

export function sectionNameForDifficulty(difficulty = "expert") {
  return TRACK_BY_DIFFICULTY[difficulty] || TRACK_BY_DIFFICULTY.expert;
}

// Locates a `[Section] { ... }` block and reports its line range.
export function findSection(lines, name) {
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== `[${name}]`) continue;
    let open = i + 1;
    while (open < lines.length && lines[open].trim() !== "{") open++;
    if (open >= lines.length) return null;
    let close = open + 1;
    while (close < lines.length && lines[close].trim() !== "}") close++;
    if (close >= lines.length) return null;
    return { header: i, open, bodyStart: open + 1, bodyEnd: close, close };
  }
  return null;
}

function sectionBody(text, name) {
  const lines = String(text || "").split(/\r?\n/);
  const section = findSection(lines, name);
  return section ? lines.slice(section.open + 1, section.close) : null;
}

function hasNotes(body) {
  return Boolean(body?.some((line) => /^\s*\d+\s*=\s*N\s+\d+/.test(line)));
}

function removeSections(text, names) {
  let lines = text.split(/\r?\n/);
  for (const name of names) {
    for (let section = findSection(lines, name); section; section = findSection(lines, name)) {
      lines = lines.slice(0, section.header).concat(lines.slice(section.close + 1));
    }
  }
  return lines.join("\n");
}

// ---------- timing ----------

// A chart's resolution and tempos, enough to turn ticks into ms and back, and
// its Offset (`offsetMs`): readers play a note at its tempo-map time plus the
// Offset, so a note's time in the audio is tickToMs + offsetMs.
export function chartTiming(text) {
  let section = "";
  let resolution = 192;
  let offsetMs = 0;
  const tempos = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const header = line.trim().match(/^\[(.+)\]$/);
    if (header) {
      section = header[1];
      continue;
    }
    if (section === "Song") {
      const match = line.match(/^\s*Resolution\s*=\s*"?(\d+)"?\s*$/i);
      if (match && Number(match[1]) > 0) resolution = Number(match[1]);
      const offset = line.match(/^\s*Offset\s*=\s*"?(-?[\d.]+)"?\s*$/i);
      if (offset && Number.isFinite(Number(offset[1]))) offsetMs = Number(offset[1]) * 1000;
    } else if (section === "SyncTrack") {
      const match = line.match(/^\s*(\d+)\s*=\s*B\s+(\d+)/);
      if (match && Number(match[2]) > 0) tempos.push({ tick: Number(match[1]), value: Number(match[2]) });
    }
  }
  return tempoTiming(resolution, tempos, offsetMs);
}

// The same from a resolution and tempos [{ tick, value }] (value is BPM x 1000,
// as a .chart's B), and an offset in ms.
export function tempoTiming(resolution, tempos, offsetMs = 0) {
  tempos = [...tempos].sort((a, b) => a.tick - b.tick);
  // Readers play 120 BPM until a chart's first tempo.
  if (!tempos.length || tempos[0].tick > 0) tempos.unshift({ tick: 0, value: 120000 });
  const segments = [];
  let ms = 0;
  for (let i = 0; i < tempos.length; i++) {
    if (i > 0) ms += msPerTicks(tempos[i].tick - tempos[i - 1].tick, tempos[i - 1].value, resolution);
    segments.push({ ...tempos[i], ms });
  }
  const key = `${resolution}|${tempos.map((tempo) => `${tempo.tick}:${tempo.value}`).join(",")}`;
  return { resolution, segments, key, offsetMs };
}

function msPerTicks(ticks, value, resolution) {
  return (ticks * 60000000) / (value * resolution);
}

export function tickToMs(timing, tick) {
  const { segments, resolution } = timing;
  let segment = segments[0];
  for (const next of segments) {
    if (next.tick > tick) break;
    segment = next;
  }
  return segment.ms + msPerTicks(tick - segment.tick, segment.value, resolution);
}

export function msToTick(timing, ms) {
  const { segments, resolution } = timing;
  let segment = segments[0];
  for (const next of segments) {
    if (next.ms > ms) break;
    segment = next;
  }
  return segment.tick + ((ms - segment.ms) * segment.value * resolution) / 60000000;
}

// A track's lines moved from one chart's timing onto another's. `shiftMs`
// moves them later (the exported chart's lead-in minus the take's); each
// chart's Offset moves the notes in the audio, so the difference is shifted
// too. Events that would land before the chart starts are left out.
function retimeBody(body, from, to, shiftMs) {
  shiftMs += from.offsetMs - to.offsetMs;
  if (from.key === to.key && !shiftMs) return body;
  const at = (tick) => msToTick(to, tickToMs(from, tick) + shiftMs);
  const out = [];
  for (const line of body) {
    const event = line.match(/^(\s*)(\d+)(\s*=\s*)([A-Za-z]+)(.*)$/);
    if (!event) {
      out.push(line);
      continue;
    }
    const [, indent, tickText, eq, type, rest] = event;
    const tick = Number(tickText);
    const exact = at(tick);
    if (exact < -0.5) continue;
    const next = Math.max(0, Math.round(exact));
    let value = rest;
    // `N lane length` and `S kind length`: the length moves with its end.
    const lengthed = (type === "N" || type === "S") && rest.match(/^(\s+\d+\s+)(\d+)(.*)$/);
    if (lengthed && Number(lengthed[2]) > 0) {
      const end = Math.round(at(tick + Number(lengthed[2])));
      // A phrase keeps at least a tick; a note's sustain may shrink to none.
      value = `${lengthed[1]}${Math.max(type === "S" ? 1 : 0, end - next)}${lengthed[3]}`;
    }
    out.push(`${indent}${next}${eq}${type}${value}`);
  }
  return out;
}

// ---------- star power and solos ----------

// A part's final chart uses one take's star power and solos for every
// difficulty (a notes.mid keeps them once for the whole part, so the
// .chart can't hold different ones): the take in its Expert slot, else the
// hardest filled slot's. For drums that covers fills, rolls and swells too.
const SOLO_EVENT = /^\s*\d+\s*=\s*E\s+"?(?:solo|soloend|solo_end)"?\s*$/i;
const PHRASE_EVENT = /^\s*\d+\s*=\s*S\s+(\d+)\b/;
const SHARED_PHRASES = { guitar: [2], bass: [2], drums: [2, 64, 65, 66] };

function isSharedLine(line, part) {
  const phrase = line.match(PHRASE_EVENT);
  if (phrase) return (SHARED_PHRASES[part] || SHARED_PHRASES.guitar).includes(Number(phrase[1]));
  return SOLO_EVENT.test(line);
}

const lineTick = (line) => Number(line.match(/^\s*(\d+)\s*=/)?.[1] ?? NaN);

/**
 * The difficulty whose take gives a part's final chart its star power and
 * solos: Expert's, else the hardest filled one. A guitar final chart's
 * sections come from the same take. "" when no slot is filled.
 *
 * @param {Record<string, string>} slotIds difficulty -> take id ("" when empty)
 * @returns {string}
 */
export function phraseSourceDifficulty(slotIds) {
  return [...DIFFICULTIES].reverse().find((difficulty) => slotIds?.[difficulty]) || "";
}

/**
 * For a take open in an editor: the difficulty whose take gives its part's
 * final chart the star power and solos, when that isn't this take. "" when
 * this take is the source, or isn't in the final chart at all.
 *
 * @param {Record<string, string>} slotIds difficulty -> take id ("" when empty)
 * @param {string} takeId
 * @returns {string}
 */
export function otherPhraseSource(slotIds, takeId) {
  const source = phraseSourceDifficulty(slotIds);
  if (!source || !takeId || slotIds[source] === takeId) return "";
  return DIFFICULTIES.some((difficulty) => slotIds[difficulty] === takeId) ? source : "";
}

/**
 * A track's lines with its star power and solos (and a drums track's fills,
 * rolls and swells) taken out, and `source`'s put in (those lines of another
 * track, already on this one's timing).
 *
 * @param {string[]} body a track's lines
 * @param {string[]} source the track giving the phrases
 * @param {"guitar"|"drums"|"bass"} part
 * @returns {string[]}
 */
export function withPhrasesOf(body, source, part) {
  const kept = body.filter((line) => !isSharedLine(line, part));
  const added = source.filter((line) => isSharedLine(line, part)).map((line, i) => ({ line, i }))
    .sort((a, b) => lineTick(a.line) - lineTick(b.line) || a.i - b.i).map(({ line }) => line);
  const out = [];
  let next = 0;
  for (const line of kept) {
    const tick = lineTick(line);
    while (next < added.length && tick > lineTick(added[next])) out.push(added[next++]);
    out.push(line);
  }
  while (next < added.length) out.push(added[next++]);
  return out;
}

/**
 * A take's chart as its part's final chart plays it: its track with the
 * phrases (withPhrasesOf) of `source`'s track, moved onto its timing as the
 * export moves them. The take's text as it was when either track is missing.
 *
 * @param {{ text: string, difficulty: string, leadInMs: number }} take
 * @param {{ text: string, difficulty: string, leadInMs: number }} source
 * @param {"guitar"|"drums"|"bass"} part
 * @returns {string}
 */
export function chartWithPhrasesOf(take, source, part) {
  const lines = String(take.text || "").split(/\r?\n/);
  const section = findSection(lines, partSectionName(part, take.difficulty));
  const from = sectionBody(source.text, partSectionName(part, source.difficulty));
  if (!section || !hasNotes(from)) return take.text;
  const moved = retimeBody(from, chartTiming(source.text), chartTiming(take.text), take.leadInMs - source.leadInMs);
  const body = withPhrasesOf(lines.slice(section.bodyStart, section.bodyEnd), moved, part);
  return lines.slice(0, section.bodyStart).concat(body, lines.slice(section.bodyEnd)).join("\n");
}

// ---------- takes ----------

// The imported chart a part's imported takes come from (as parts.jsx picks it).
export function importedSource(record) {
  const versions = Array.isArray(record?.versions) ? record.versions : [];
  const version = versions.find((v) => v && v.id !== FINAL_VERSION_ID && v.source === "imported-chart" && v.chart?.text);
  if (version) return { text: version.chart.text, leadInMs: versionLeadInMs(version) };
  if (record?.source === "imported-chart" && record.chart?.text) return { text: record.chart.text, leadInMs: 0 };
  return null;
}

// Whether a part's take is a model's, following hand edits back to the take
// they came from: an edit of an imported (human) track isn't.
export function takeOrigin(take, takes, seen = new Set()) {
  if (!take || seen.has(take.id)) return { generated: false, generator: "" };
  seen.add(take.id);
  const generator = take.meta?.generatorId || take.provenance?.generatorId || "";
  if (take.meta?.edited) {
    const fromId = take.meta.editedFromId || "";
    if (fromId === "vocals_imported" || /_imported_/.test(fromId)) return { generated: false, generator: "" };
    const from = takes.find((item) => item.id === fromId);
    if (from) return takeOrigin(from, takes, seen);
    return { generated: Boolean(generator), generator };
  }
  return { generated: take.source === "generated", generator };
}

// A part's final slots as the app shows them: saved ones, else each track the
// imported chart has; a slot whose take is gone is empty.
function partSlots(record, part, imported) {
  const saved = record?.parts?.[part] || null;
  const takes = Array.isArray(saved?.takes) ? saved.takes : [];
  const removed = new Set(Array.isArray(saved?.removed) ? saved.removed : []);
  const importedIds = new Set(
    imported
      // A difficulty whose section holds no notes (charting templates keep
      // them) isn't there.
      ? DIFFICULTIES.filter((difficulty) => hasNotes(sectionBody(imported.text, partSectionName(part, difficulty))))
        .map((difficulty) => importedPartTakeId(part, difficulty))
        .filter((id) => !removed.has(id))
      : []
  );
  const fallback = Object.fromEntries(DIFFICULTIES.map((difficulty) => {
    const id = importedPartTakeId(part, difficulty);
    return [difficulty, importedIds.has(id) ? id : ""];
  }));
  const slots = { ...fallback, ...(saved?.slots && typeof saved.slots === "object" ? saved.slots : {}) };
  return Object.fromEntries(DIFFICULTIES.map((difficulty) => {
    const id = String(slots[difficulty] || "");
    return [difficulty, id && (importedIds.has(id) || takes.some((take) => take.id === id)) ? id : ""];
  }));
}

/**
 * A drums or bass part's final slots as the app shows them: the saved ones
 * whose take is still there, else every difficulty the imported chart has
 * notes for (its imported take ids).
 *
 * @param {object} record the song record
 * @param {"drums"|"bass"} part
 * @returns {Record<string, string>}
 */
export function partSlotIds(record, part) {
  return partSlots(record, part, importedSource(record));
}

// What a slot's take puts in the chart: its text, the difficulty it was
// made for, its lead-in and where it came from.
function slotSource(record, part, id, imported) {
  const prefix = `${part}_imported_`;
  if (id.startsWith(prefix)) {
    if (!imported) return null;
    return { text: imported.text, difficulty: id.slice(prefix.length), leadInMs: imported.leadInMs, generated: false, generator: "", own: true };
  }
  const takes = Array.isArray(record?.parts?.[part]?.takes) ? record.parts[part].takes : [];
  const take = takes.find((item) => item.id === id);
  if (!take?.chart?.text) return null;
  return {
    text: take.chart.text,
    difficulty: take.settings?.difficulty || "expert",
    leadInMs: versionLeadInMs(take),
    ...takeOrigin(take, takes),
  };
}

// The track a take fills a slot with: the one it was made for (an edit of
// an imported track keeps the whole chart, edited at that difficulty), else
// its own track for the slot's difficulty, else its hardest. An imported
// track is only its own difficulty.
function slotBody(source, part, difficulty) {
  const order = source.own ? [source.difficulty] : [source.difficulty, difficulty, "expert", "hard", "medium", "easy"];
  for (const name of [...new Set(order)]) {
    if (!DIFFICULTIES.includes(name)) continue;
    const body = sectionBody(source.text, partSectionName(part, name));
    if (hasNotes(body)) return body;
  }
  return null;
}

// Whether a vocals chart (a take's, or the imported one) has a note to sing.
export function hasVocalNotes(vocals) {
  return Boolean(vocals?.lines?.some((line) => Array.isArray(line?.notes) && line.notes.length > 0));
}

// An imported notes.chart's own lyrics (the vocals tab shows them as the
// imported take when the song came with no notes.mid vocals).
const CHART_LYRIC = /^[ \t]*\d+[ \t]*=[ \t]*E[ \t]+"?lyric[ \t]/im;

// Which final slots the vocals fill, the way slottedVocals (vocalsExport.js)
// picks them: the saved slots, else the imported take in every slot; a slot
// counts when its take is there and has a note. `chartLyrics` counts an
// imported notes.chart's lyrics as the imported take.
function vocalsSlotsFilled(record, chartLyrics = false) {
  const vocals = record?.parts?.vocals;
  const takes = Array.isArray(vocals?.takes) ? vocals.takes : [];
  const removed = (Array.isArray(vocals?.removed) ? vocals.removed : []).includes(IMPORTED_VOCALS_ID);
  const imported = !removed && (vocals?.imported?.lines
    ? hasVocalNotes(vocals.imported)
    : chartLyrics && CHART_LYRIC.test(importedSource(record)?.text || ""));
  const slots = vocals?.slots && typeof vocals.slots === "object" ? vocals.slots : null;
  return Object.fromEntries(DIFFICULTIES.map((difficulty) => {
    const id = slots ? slots[difficulty] : IMPORTED_VOCALS_ID;
    return [difficulty, Boolean(id) && (id === IMPORTED_VOCALS_ID ? imported : takes.some((take) => take.id === id && hasVocalNotes(take.vocals)))];
  }));
}

/**
 * The vocals take an export writes: the first filled slot's, hardest first
 * (one vocals part serves every difficulty). `take` is null for the imported
 * vocals; `difficulties` are the slots that take fills.
 *
 * @param {object} record the song record
 * @returns {{ id: string, take: object | null, difficulties: string[] } | null}
 */
export function exportedVocalsTake(record) {
  const vocals = record?.parts?.vocals;
  if (!vocals) return null;
  const filled = vocalsSlotsFilled(record);
  const slots = vocals.slots && typeof vocals.slots === "object" ? vocals.slots : null;
  const idAt = (difficulty) => (slots ? String(slots[difficulty] || "") : IMPORTED_VOCALS_ID);
  const difficulty = [...DIFFICULTIES].reverse().find((item) => filled[item]);
  if (!difficulty) return null;
  const id = idAt(difficulty);
  const takes = Array.isArray(vocals.takes) ? vocals.takes : [];
  return {
    id,
    take: id === IMPORTED_VOCALS_ID ? null : takes.find((take) => take.id === id) || null,
    difficulties: DIFFICULTIES.filter((item) => filled[item] && idAt(item) === id),
  };
}

// What the export's vocals add to its AI marks, as withPartTracks reports
// drums and bass.
function vocalsInfo(record) {
  const info = { difficulties: [], generatedDifficulties: [], generators: [], orange: false };
  const slotted = exportedVocalsTake(record);
  if (!slotted) return info;
  info.difficulties = slotted.difficulties;
  if (!slotted.take) return info;
  const takes = Array.isArray(record.parts.vocals.takes) ? record.parts.vocals.takes : [];
  const origin = takeOrigin(slotted.take, takes);
  if (origin.generated) {
    info.generatedDifficulties = slotted.difficulties;
    if (origin.generator) info.generators.push(origin.generator);
  }
  return info;
}

/**
 * Which final slots each part (drums, bass, vocals) fills, as the export
 * reads them: { drums: { easy: true, ... }, ... }. A slot counts when its take
 * is in hand; imported tracks fill slots too, and imported vocals (a
 * notes.mid's, or a notes.chart's lyrics) fill every slot until the song
 * saves its own.
 *
 * @param {object} record the song record (versions, parts, chart)
 * @returns {Record<string, Record<string, boolean>>}
 */
export function partFinalSlots(record) {
  // A Library listing carries these instead of the parts (shared/librarySummary.js).
  if (record?.partSummary) {
    return Object.fromEntries(Object.entries(record.partSummary.finalSlots)
      .map(([part, filled]) => [part, Object.fromEntries(DIFFICULTIES.map((difficulty) => [difficulty, filled.includes(difficulty)]))]));
  }
  const imported = importedSource(record);
  const result = {};
  for (const part of EXPORTED_PARTS) {
    const slots = partSlots(record, part, imported);
    result[part] = Object.fromEntries(DIFFICULTIES.map((difficulty) => [difficulty, Boolean(slots[difficulty] && slotSource(record, part, slots[difficulty], imported))]));
  }
  result.vocals = vocalsSlotsFilled(record, true);
  return result;
}

/**
 * How many drums, bass and vocals takes a song has, as their tabs list them:
 * its model's takes and the imported chart's tracks the user didn't remove.
 *
 * @param {object} record the song record (versions, parts, chart)
 * @returns {number}
 */
export function partTakeCount(record) {
  if (record?.partSummary) return record.partSummary.takeCount;
  const imported = importedSource(record);
  let count = 0;
  for (const part of PART_IDS) {
    if (!PART_INFO[part].ownTakes) continue;
    const saved = record?.parts?.[part];
    const removed = new Set(Array.isArray(saved?.removed) ? saved.removed : []);
    count += Array.isArray(saved?.takes) ? saved.takes.length : 0;
    if (part === "vocals") {
      const has = saved?.imported?.lines ? hasVocalNotes(saved.imported) : CHART_LYRIC.test(imported?.text || "");
      if (has && !removed.has(IMPORTED_VOCALS_ID)) count += 1;
    } else if (imported) {
      count += DIFFICULTIES.filter((difficulty) => !removed.has(importedPartTakeId(part, difficulty)) &&
        hasNotes(sectionBody(imported.text, partSectionName(part, difficulty)))).length;
    }
  }
  return count;
}

/**
 * Whether a song whose guitar difficulties hold nothing can still export: a
 * drums, bass or vocals take sits in its final slots. With no chart to land
 * them on, the final chart is built on one of those takes (partBaseTake).
 * Gates the export paths and the final-chart build the same way.
 *
 * @param {object} record the song record (versions, parts, chart)
 * @returns {boolean}
 */
export function exportsWithoutGuitar(record) {
  if (!record) return false;
  if (record.partSummary) return record.partSummary.exportsWithoutGuitar;
  const imported = importedSource(record);
  for (const part of EXPORTED_PARTS) {
    const slots = partSlots(record, part, imported);
    if (DIFFICULTIES.some((difficulty) => slots[difficulty] && slotSource(record, part, slots[difficulty], imported))) return true;
  }
  // A notes.chart's lyrics need the chart they came in, so they don't count here.
  return Object.values(vocalsSlotsFilled(record)).some(Boolean);
}

// ---------- a final chart with no guitar ----------

const PART_TRACK_HEADER = /^[ \t]*\[((?:Easy|Medium|Hard|Expert)(?:Single|Drums|DoubleBass|Vocals))\][ \t]*$/gm;
const SECTION_EVENT = /^\s*\d+\s*=\s*E\s+"?\s*section\s/i;

/**
 * A chart's [Song], [SyncTrack] and [Events] alone: every part's tracks and
 * the vocals' phrase and lyric events taken out, so a part take can be the
 * base the final chart's tracks go on without counting as a track itself.
 *
 * @param {string} text a .chart
 * @returns {string}
 */
export function bareChart(text) {
  const names = [...new Set([...String(text || "").matchAll(PART_TRACK_HEADER)].map((match) => match[1]))];
  const lines = removeSections(String(text || ""), names).split(/\r?\n/);
  const events = findSection(lines, "Events");
  if (!events) return lines.join("\n");
  const body = lines.slice(events.bodyStart, events.bodyEnd).filter((line) => !/^\s*\d+\s*=\s*E\s+"?(?:lyric\s|phrase_start|phrase_end)/i.test(line));
  return [...lines.slice(0, events.bodyStart), ...body, ...lines.slice(events.bodyEnd)].join("\n");
}

// A vocals take's tempo map as a chart with no tracks: its resolution,
// Offset and [SyncTrack]. The stage plays a tempo map that starts late at its
// first tempo, so that tempo starts at tick 0 here.
function vocalsChart(vocals) {
  const sync = vocals.sync || {};
  const tempos = (sync.bpms || []).filter((item) => Number(item.bpm) > 0);
  const lines = [
    ...(sync.timeSignatures || []).map((ts) => {
      const exponent = Math.log2(Number(ts.denominator) || 4);
      return { tick: Number(ts.tick) || 0, order: 0, text: `TS ${Number(ts.numerator) || 4}${exponent !== 2 ? ` ${exponent}` : ""}` };
    }),
    ...tempos.map((item, i) => ({ tick: i === 0 ? 0 : Number(item.tick) || 0, order: 1, text: `B ${Math.round(Number(item.bpm) * 1000)}` })),
  ].sort((a, b) => a.tick - b.tick || a.order - b.order);
  return [
    "[Song]", "{", `  Offset = ${Number(vocals.offset) || 0}`, `  Resolution = ${Number(vocals.resolution) || 192}`, "}",
    "[SyncTrack]", "{", ...lines.map((line) => `  ${line.tick} = ${line.text}`), "}",
    "[Events]", "{", "}", "",
  ].join("\n");
}

/**
 * The take a final chart with no guitar and no imported chart is built on:
 * the drums take in a final slot, else the bass one, else the vocals one
 * (hardest slot first). Its chart comes back bare (bareChart); a vocals take
 * without chart text gets one from its own tempo map.
 *
 * @param {object} record the song record (parts)
 * @returns {{ id: string, chart: { text: string }, meta: object, settings: object } | null}
 */
export function partBaseTake(record) {
  for (const part of ["drums", "bass", "vocals"]) {
    const saved = record?.parts?.[part];
    const takes = Array.isArray(saved?.takes) ? saved.takes : [];
    const slots = saved?.slots && typeof saved.slots === "object" ? saved.slots : {};
    for (const difficulty of [...DIFFICULTIES].reverse()) {
      const take = takes.find((item) => item.id && item.id === slots[difficulty]);
      if (!take) continue;
      const text = take.chart?.text ? bareChart(take.chart.text) : part === "vocals" && take.vocals?.lines ? vocalsChart(take.vocals) : "";
      if (text) return { id: take.id, chart: { text }, meta: take.meta || {}, settings: take.settings || {} };
    }
  }
  return null;
}

/**
 * Whether a chart's [Events] name any sections.
 *
 * @param {string} text a .chart
 */
export function hasChartSections(text) {
  const lines = String(text || "").split(/\r?\n/);
  const events = findSection(lines, "Events");
  return Boolean(events && lines.slice(events.bodyStart, events.bodyEnd).some((line) => SECTION_EVENT.test(line)));
}

const SECTION_LINE = /^\s*(\d+)\s*=\s*E\s+"?\s*section\s+(.*?)\s*"?\s*$/i;
const cleanSectionName = (name) => String(name || "").replace(/["\r\n]/g, "").trim();

/**
 * A chart's sections as the song's own: each one's time in seconds of the
 * song's audio (no lead-in), in order.
 *
 * @param {string} text a .chart
 * @param {number} leadInMs the lead-in `text` was charted with
 * @returns {{ timeSec: number, name: string }[]}
 */
export function chartSectionList(text, leadInMs = 0) {
  const lines = String(text || "").split(/\r?\n/);
  const events = findSection(lines, "Events");
  if (!events) return [];
  const timing = chartTiming(text);
  return lines.slice(events.bodyStart, events.bodyEnd)
    .map((line) => line.match(SECTION_LINE))
    .filter(Boolean)
    .map((match) => ({ timeSec: (tickToMs(timing, Number(match[1])) + timing.offsetMs - leadInMs) / 1000, name: cleanSectionName(match[2]) }))
    .filter((section) => section.name)
    .sort((a, b) => a.timeSec - b.timeSec);
}

/**
 * The song's sections, in seconds of its audio: the guitar final chart's
 * source take's (the Expert slot's take, else the hardest filled slot's);
 * when it names none, the imported chart's; then the song's own
 * (record.sections, from a sections-only run). The final chart's [Events]
 * follow the same order (createFinalChartVersion). A guitar take keeps the
 * sections its own run wrote; this is what every other part shows.
 *
 * @param {object} song
 * @param {Record<string, object|null>} [song.slotVersions] guitar difficulty -> its final slot's take
 * @param {object[]} [song.versions] the song's takes (the imported chart among them)
 * @param {{ list: { timeSec: number, name: string }[] } | null} [song.sections] record.sections
 * @returns {{ list: { timeSec: number, name: string }[], from: "guitar"|"imported"|"song"|"" }}
 */
export function songSectionList({ slotVersions = {}, versions = [], sections = null } = {}) {
  const guitar = [...DIFFICULTIES].reverse().map((difficulty) => slotVersions?.[difficulty]).find((version) => version?.chart?.text);
  const imported = (versions || []).find((version) => version?.source === "imported-chart" && version.chart?.text);
  for (const [from, version] of [["guitar", guitar], ["imported", imported]]) {
    const list = version ? chartSectionList(version.chart.text, versionLeadInMs(version)) : [];
    if (list.length) return { list, from };
  }
  const list = (Array.isArray(sections?.list) ? sections.list : [])
    .map((section) => ({ timeSec: Number(section.timeSec), name: cleanSectionName(section.name) }))
    .filter((section) => Number.isFinite(section.timeSec) && section.name)
    .sort((a, b) => a.timeSec - b.timeSec);
  return { list, from: list.length ? "song" : "" };
}

/**
 * Sections (seconds of the song's audio) as ticks on a chart's beat map. One
 * that falls before the chart starts (a longer lead-in on the chart it came
 * from) moves to its first tick when it's the last one before it, so the
 * part that follows keeps its section.
 *
 * @param {{ timeSec: number, name: string }[]} list
 * @param {string} text a .chart
 * @param {number} leadInMs the lead-in `text` was charted with
 * @returns {{ tick: number, name: string }[]}
 */
export function sectionTicksOn(list, text, leadInMs = 0) {
  const timing = chartTiming(text);
  const all = (Array.isArray(list) ? list : [])
    .map((section) => ({ tick: Math.round(msToTick(timing, Number(section.timeSec) * 1000 + leadInMs - timing.offsetMs)), name: cleanSectionName(section.name) }))
    .filter((section) => Number.isFinite(section.tick) && section.name)
    .sort((a, b) => a.tick - b.tick);
  const firstKept = all.findIndex((section) => section.tick >= 0);
  const before = firstKept < 0 ? all.length : firstKept;
  const out = all.slice(before);
  if (before && (!out.length || out[0].tick > 0)) out.unshift({ ...all[before - 1], tick: 0 });
  return out;
}

/**
 * The song's own sections (see songSectionList) written into a chart's [Events]
 * on its beat map. A chart that names sections already keeps its own.
 *
 * @param {string} text a .chart
 * @param {{ list: { timeSec: number, name: string }[] } | null} sections
 * @param {number} leadInMs the lead-in `text` was charted with
 * @returns {string}
 */
export function withSongSections(text, sections, leadInMs = 0) {
  if (hasChartSections(text)) return text;
  const added = sectionTicksOn(sections?.list, text, leadInMs).map((section) => `  ${section.tick} = E "section ${section.name}"`);
  if (!added.length) return text;
  let lines = String(text).split(/\r?\n/);
  if (!findSection(lines, "Events")) {
    const sync = findSection(lines, "SyncTrack");
    const at = sync ? sync.close + 1 : lines.length;
    lines = [...lines.slice(0, at), "[Events]", "{", "}", ...lines.slice(at)];
  }
  const events = findSection(lines, "Events");
  const tickOf = (line) => Number(line.match(/^\s*(\d+)\s*=/)?.[1] ?? Infinity);
  // Sections go before a tick's other events; the rest keep their order.
  const body = [...added, ...lines.slice(events.bodyStart, events.bodyEnd)]
    .map((line, i) => ({ line, i }))
    .sort((a, b) => tickOf(a.line) - tickOf(b.line) || a.i - b.i)
    .map(({ line }) => line);
  return [...lines.slice(0, events.bodyStart), ...body, ...lines.slice(events.bodyEnd)].join("\n");
}

// Section headers of a chart, in order.
function sectionNames(text) {
  return [...String(text || "").matchAll(/^[ \t]*\[([^\]\r\n]+)\][ \t]*$/gm)].map((match) => match[1]);
}

// The tracks the final chart's guitar slots and parts write, and the ones
// every chart has; any other track a chart holds (co-op, rhythm, keys, Guitar
// Hero Live...) is the song's, kept as it came.
const SLOTTED_TRACK = /^(?:Easy|Medium|Hard|Expert)(?:Single|Drums|DoubleBass)$/;
const SONG_SECTIONS = new Set(["Song", "SyncTrack", "Events"]);

// [Song] lines as key -> line.
function songLines(lines) {
  const song = findSection(lines, "Song");
  const out = new Map();
  if (!song) return out;
  for (const line of lines.slice(song.bodyStart, song.bodyEnd)) {
    const key = line.match(/^\s*(\w+)\s*=/)?.[1];
    if (key) out.set(key.toLowerCase(), line);
  }
  return out;
}

/**
 * A final chart built on a take carrying what the song's imported chart
 * holds that no take replaces: its other tracks (co-op, rhythm, keys, Guitar
 * Hero Live and any other), its [Events] (the take's sections win when it
 * names any; lyrics, phrases, crowd and the rest come along) and its [Song]
 * details, each moved onto the take's beat map by time. Guitar, drums and
 * bass tracks are left to the final slots.
 *
 * @param {string} text the final chart's base (a take)
 * @param {string} importedText the song's imported chart
 * @param {number} leadInMs the lead-in `text` was charted with
 * @param {number} importedLeadInMs the lead-in `importedText` was charted with
 * @returns {string}
 */
export function withImportedChart(text, importedText, leadInMs = 0, importedLeadInMs = 0) {
  if (!importedText) return text;
  const from = chartTiming(importedText);
  const to = chartTiming(text);
  const shiftMs = leadInMs - importedLeadInMs;
  const importedLines = String(importedText).split(/\r?\n/);
  let lines = String(text).split(/\r?\n/);
  // [Song]: the imported chart's details; the take's resolution and offset,
  // and what only the take says.
  const song = findSection(lines, "Song");
  const own = songLines(lines);
  const theirs = songLines(importedLines);
  if (song && theirs.size) {
    const kept = [...theirs].filter(([key]) => key !== "resolution" && key !== "offset").map(([, line]) => line);
    const added = [...own].filter(([key]) => key === "resolution" || key === "offset" || !theirs.has(key)).map(([, line]) => line);
    lines = lines.slice(0, song.bodyStart).concat(kept, added, lines.slice(song.bodyEnd));
  }
  // [Events]: the imported chart's, with the take's sections in place of its
  // own when the take names any.
  const importedEvents = findSection(importedLines, "Events");
  if (importedEvents) {
    const moved = retimeBody(importedLines.slice(importedEvents.bodyStart, importedEvents.bodyEnd), from, to, shiftMs);
    let events = findSection(lines, "Events");
    if (!events) {
      const sync = findSection(lines, "SyncTrack");
      const at = sync ? sync.close + 1 : lines.length;
      lines = lines.slice(0, at).concat(["[Events]", "{", "}"], lines.slice(at));
      events = findSection(lines, "Events");
    }
    const ownEvents = lines.slice(events.bodyStart, events.bodyEnd).filter((line) => SECTION_EVENT.test(line));
    const tickOf = (line) => Number(line.match(/^\s*(\d+)\s*=/)?.[1] ?? Infinity);
    const body = ownEvents.concat(ownEvents.length ? moved.filter((line) => !SECTION_EVENT.test(line)) : moved)
      .map((line, i) => ({ line, i }))
      .sort((a, b) => tickOf(a.line) - tickOf(b.line) || a.i - b.i)
      .map(({ line }) => line);
    lines = lines.slice(0, events.bodyStart).concat(body, lines.slice(events.bodyEnd));
  }
  // The other tracks, after the take's.
  const present = new Set(sectionNames(lines.join("\n")));
  const tracks = [];
  for (const name of new Set(sectionNames(importedText))) {
    if (SONG_SECTIONS.has(name) || SLOTTED_TRACK.test(name) || present.has(name)) continue;
    const body = sectionBody(importedText, name);
    if (!body) continue;
    tracks.push(`[${name}]\n{\n${retimeBody(body, from, to, shiftMs).join("\n")}\n}`);
  }
  const out = lines.join("\n");
  return tracks.length ? `${out.replace(/\s*$/, "")}\n${tracks.join("\n")}\n` : out;
}

/**
 * The exported chart with each part's final takes as its tracks. Tracks of
 * a part already in the chart (an imported chart's) give way to the part's
 * slots, so a removed or replaced imported track doesn't ship.
 *
 * @param {string} chartText the final chart (guitar), before the export's lead-in delay
 * @param {object} record the song record (versions, parts)
 * @param {number} leadInMs the lead-in `chartText` was charted with
 * @returns {{ chartText: string, parts: Record<string, { difficulties: string[], generatedDifficulties: string[], generators: string[], orange: boolean }> }}
 *   (vocals included: the slots its exported take fills)
 */
export function withPartTracks(chartText, record, leadInMs = 0) {
  let text = String(chartText || "");
  const target = chartTiming(text);
  const imported = importedSource(record);
  const metaFiveLane = record?.meta?.fiveLaneDrums === true;
  const parts = {};
  for (const part of EXPORTED_PARTS) {
    text = removeSections(text, DIFFICULTIES.map((difficulty) => partSectionName(part, difficulty)));
    const slots = partSlots(record, part, imported);
    const info = { difficulties: [], generatedDifficulties: [], generators: [], orange: false, fiveLane: false };
    // Each filled slot's track, on the exported chart's timing, hardest first.
    const tracks = [];
    for (const difficulty of [...DIFFICULTIES].reverse()) {
      const id = slots[difficulty];
      const source = id ? slotSource(record, part, id, imported) : null;
      const body = source && slotBody(source, part, difficulty);
      if (!body) continue;
      const moved = retimeBody(body, chartTiming(source.text), target, leadInMs - source.leadInMs);
      if (hasNotes(moved)) tracks.push({ difficulty, id, source, moved });
    }
    // Five-lane drum takes: keep a wholly five-lane part native for Clone
    // Hero / YARG, but convert every track when even one slot is 4-lane Pro
    // so a single exported song never mixes both conventions.
    if (part === "drums" && tracks.length) {
      const fiveFlags = tracks.map((track) => {
        const synthetic = `[${partSectionName("drums", track.difficulty)}]\n{\n${track.moved.join("\n")}\n}`;
        if (isFiveLaneDrumChart(synthetic)) return true;
        return metaFiveLane && /^drums_imported_/.test(String(track.id || "")) && !track.source.generated;
      });
      const anyFive = fiveFlags.some(Boolean);
      const allFive = fiveFlags.every(Boolean);
      if (anyFive && !allFive) {
        const combined = tracks
          .map((track) => `[${partSectionName("drums", track.difficulty)}]\n{\n${track.moved.join("\n")}\n}`)
          .join("\n");
        const converted = convertFiveLaneToProDrums(combined, { fiveLaneDrums: metaFiveLane ? true : null });
        for (const track of tracks) {
          const body = sectionBody(converted, partSectionName("drums", track.difficulty));
          if (body) track.moved = body;
        }
      } else if (allFive) {
        info.fiveLane = true;
      }
    }
    // One take's star power and solos serve every difficulty.
    const sourceDifficulty = phraseSourceDifficulty(Object.fromEntries(tracks.map((track) => [track.difficulty, track.id])));
    const phrasesFrom = tracks.find((track) => track.difficulty === sourceDifficulty);
    const sections = [];
    for (const { difficulty, source, moved: own } of tracks) {
      const moved = phrasesFrom && phrasesFrom.difficulty !== difficulty ? withPhrasesOf(own, phrasesFrom.moved, part) : own;
      // Tracks can be very long: joined as text, never spread into a call.
      sections.push(`[${partSectionName(part, difficulty)}]\n{\n${moved.join("\n")}\n}`);
      info.difficulties.unshift(difficulty);
      if (source.generated) {
        info.generatedDifficulties.unshift(difficulty);
        if (source.generator && !info.generators.includes(source.generator)) info.generators.push(source.generator);
      }
      if (part === "drums" && moved.some((line) => /^\s*\d+\s*=\s*N\s+5\s/.test(line))) info.orange = true;
    }
    if (part === "drums" && info.fiveLane) info.orange = true;
    if (sections.length) text = `${text.replace(/\s*$/, "")}\n${sections.join("\n")}\n`;
    parts[part] = info;
  }
  // Vocals aren't a .chart track (vocalsExport.js writes them), but the
  // export marks them as it does drums and bass.
  parts.vocals = vocalsInfo(record);
  return { chartText: text, parts };
}
