// Drums and bass in an exported notes.chart. Each part keeps its own takes and
// final slots (record.parts[part], see src/pages/generate/parts.jsx); an
// export writes the take in each slot as that difficulty's track
// ([ExpertDrums], [HardDoubleBass], ...). A take charted on another beat map
// or lead-in is moved onto the exported chart's by time, so it plays where it
// played in the app. Shared by the desktop export (CommonJS dynamic import) and
// the browser export. Kept dependency-free apart from projectFile.js.

import { versionLeadInMs } from "./projectFile.js";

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
      lines = [...lines.slice(0, section.header), ...lines.slice(section.close + 1)];
    }
  }
  return lines.join("\n");
}

// ---------- timing ----------

// A chart's resolution and tempos, enough to turn ticks into ms and back.
function chartTiming(text) {
  let section = "";
  let resolution = 192;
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
    } else if (section === "SyncTrack") {
      const match = line.match(/^\s*(\d+)\s*=\s*B\s+(\d+)/);
      if (match && Number(match[2]) > 0) tempos.push({ tick: Number(match[1]), value: Number(match[2]) });
    }
  }
  tempos.sort((a, b) => a.tick - b.tick);
  // Readers play 120 BPM until a chart's first tempo.
  if (!tempos.length || tempos[0].tick > 0) tempos.unshift({ tick: 0, value: 120000 });
  const segments = [];
  let ms = 0;
  for (let i = 0; i < tempos.length; i++) {
    if (i > 0) ms += msPerTicks(tempos[i].tick - tempos[i - 1].tick, tempos[i - 1].value, resolution);
    segments.push({ ...tempos[i], ms });
  }
  const key = `${resolution}|${tempos.map((tempo) => `${tempo.tick}:${tempo.value}`).join(",")}`;
  return { resolution, segments, key };
}

function msPerTicks(ticks, value, resolution) {
  return (ticks * 60000000) / (value * resolution);
}

function tickToMs(timing, tick) {
  const { segments, resolution } = timing;
  let segment = segments[0];
  for (const next of segments) {
    if (next.tick > tick) break;
    segment = next;
  }
  return segment.ms + msPerTicks(tick - segment.tick, segment.value, resolution);
}

function msToTick(timing, ms) {
  const { segments, resolution } = timing;
  let segment = segments[0];
  for (const next of segments) {
    if (next.ms > ms) break;
    segment = next;
  }
  return segment.tick + ((ms - segment.ms) * segment.value * resolution) / 60000000;
}

// A track's lines moved from one chart's timing onto another's. `shiftMs`
// moves them later (the exported chart's lead-in minus the take's). Events
// that would land before the chart starts are left out.
function retimeBody(body, from, to, shiftMs) {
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
      value = `${lengthed[1]}${Math.max(0, end - next)}${lengthed[3]}`;
    }
    out.push(`${indent}${next}${eq}${type}${value}`);
  }
  return out;
}

// ---------- takes ----------

// The imported chart a part's imported takes come from (as parts.jsx picks it).
function importedSource(record) {
  const versions = Array.isArray(record?.versions) ? record.versions : [];
  const version = versions.find((v) => v && v.id !== FINAL_VERSION_ID && v.source === "imported-chart" && v.chart?.text);
  if (version) return { text: version.chart.text, leadInMs: versionLeadInMs(version) };
  if (record?.source === "imported-chart" && record.chart?.text) return { text: record.chart.text, leadInMs: 0 };
  return null;
}

// Whether a part's take is a model's, following hand edits back to the take
// they came from: an edit of an imported (human) track isn't.
function takeOrigin(take, takes, seen = new Set()) {
  if (!take || seen.has(take.id)) return { generated: false, generator: "" };
  seen.add(take.id);
  const generator = take.meta?.generatorId || take.provenance?.generatorId || "";
  if (take.meta?.edited) {
    const fromId = take.meta.editedFromId || "";
    if (/_imported_/.test(fromId)) return { generated: false, generator: "" };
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
      ? DIFFICULTIES.filter((difficulty) => sectionBody(imported.text, partSectionName(part, difficulty)))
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

// What a slot's take puts in the chart: its text, the difficulty it was
// made for, its lead-in and where it came from.
function slotSource(record, part, id, imported) {
  const prefix = `${part}_imported_`;
  if (id.startsWith(prefix)) {
    if (!imported) return null;
    return { text: imported.text, difficulty: id.slice(prefix.length), leadInMs: imported.leadInMs, generated: false, generator: "" };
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

// The track a take fills a slot with: its own track for the slot's
// difficulty, else the one it was made for, else its hardest.
function slotBody(source, part, difficulty) {
  const order = [difficulty, source.difficulty, "expert", "hard", "medium", "easy"];
  for (const name of [...new Set(order)]) {
    if (!DIFFICULTIES.includes(name)) continue;
    const body = sectionBody(source.text, partSectionName(part, name));
    if (hasNotes(body)) return body;
  }
  return null;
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
 */
export function withPartTracks(chartText, record, leadInMs = 0) {
  let text = String(chartText || "");
  const target = chartTiming(text);
  const imported = importedSource(record);
  const parts = {};
  for (const part of EXPORTED_PARTS) {
    text = removeSections(text, DIFFICULTIES.map((difficulty) => partSectionName(part, difficulty)));
    const slots = partSlots(record, part, imported);
    const info = { difficulties: [], generatedDifficulties: [], generators: [], orange: false };
    const sections = [];
    for (const difficulty of [...DIFFICULTIES].reverse()) {
      const id = slots[difficulty];
      const source = id ? slotSource(record, part, id, imported) : null;
      const body = source && slotBody(source, part, difficulty);
      if (!body) continue;
      const moved = retimeBody(body, chartTiming(source.text), target, leadInMs - source.leadInMs);
      if (!hasNotes(moved)) continue;
      sections.push(`[${partSectionName(part, difficulty)}]`, "{", ...moved, "}");
      info.difficulties.unshift(difficulty);
      if (source.generated) {
        info.generatedDifficulties.unshift(difficulty);
        if (source.generator && !info.generators.includes(source.generator)) info.generators.push(source.generator);
      }
      if (part === "drums" && moved.some((line) => /^\s*\d+\s*=\s*N\s+5\s/.test(line))) info.orange = true;
    }
    if (sections.length) text = `${text.replace(/\s*$/, "")}\n${sections.join("\n")}\n`;
    parts[part] = info;
  }
  return { chartText: text, parts };
}
