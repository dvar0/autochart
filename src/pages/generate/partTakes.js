// The takes a part shows. The deck, the part a song opens on, and the final
// slots all read this list, so a removed import or a generated take is the
// same take everywhere.

import { chartWithPhrasesOf, hasVocalNotes, PART_INFO, phraseSourceDifficulty } from "../../../shared/partTracks.js";
import { versionLeadInMs } from "../../../shared/projectFile.js";
import { isGuitarTake, withImportedGuitarTakes } from "../../../shared/finalSlots.js";
import { parseChart } from "../../lib/chart/parseChart.js";
import { buildPlayablePartTrack } from "../../lib/chart/tempoMap.js";
import { buildVocalTrack, readChartVocals, vocalNoteCount, VOCALS_FORMAT } from "../../lib/chart/vocals.js";
import { FINAL_SLOT_ORDER, getVersionDifficulty } from "../../services/finalChart.js";

// A part's takes: each difficulty an imported chart has for it (Easy first,
// so the deck, newest first, leads with Expert), already in its final slot,
// so a song from Clone Hero opens with its drums and bass ready to look at;
// then the takes the part's model made, saved in the song's part.
function partTakeName(chart, part, difficulty) {
  const key = `${difficulty[0].toUpperCase()}${difficulty.slice(1)}${PART_INFO[part].suffix}Name`;
  return String(chart.song?.raw?.[key] || "").trim();
}

export function importedPartTakes(text, part, durationSec, importedName = "Imported Clone Hero", options = {}) {
  if (!text.includes(`${PART_INFO[part].suffix}]`)) return [];
  let chart;
  try {
    chart = parseChart(text, options);
  } catch {
    return [];
  }
  const tracks = chart[PART_INFO[part].tracksKey] || {};
  const charted = FINAL_SLOT_ORDER.filter((difficulty) => tracks[difficulty]);
  return charted
    .map((difficulty, index) => {
      const track = buildPlayablePartTrack(chart, part, difficulty);
      const last = track.notes[track.notes.length - 1];
      return {
        id: `${part}_imported_${difficulty}`,
        part,
        // Lettered as the deck shows them, the hardest first.
        badge: String.fromCharCode(65 + charted.length - 1 - index),
        // A chart can name each part in [Song] (e.g. ExpertDrumsName = "..."),
        // so two charts packed in one file read apart in the deck.
        name: partTakeName(chart, part, difficulty) || importedName,
        source: "imported-chart",
        status: "charted",
        difficulty,
        createdAt: index,
        noteCount: track.notes.length,
        settings: { difficulty },
        meta: {
          durationSec: Math.max(durationSec || 0, last?.time || 0),
          noteCount: track.notes.length,
          ...(options.fiveLaneDrums === true ? { fiveLaneDrums: true } : {}),
        },
        track,
        // The chart the part came from (the export reads its track from it:
        // shared/partTracks.js).
        chart: { text },
      };
    });
}

// The song's vocals as a take: the ones its notes.mid brought (saved with the
// song at import), else the lyrics in its notes.chart. One vocals chart
// serves every difficulty, so it fills all four slots.
export function importedVocalTakes(saved, chartText, importedName = "Imported Clone Hero") {
  const source = saved?.format === VOCALS_FORMAT ? saved : readChartVocals(chartText);
  if (!source) return [];
  let track = null;
  try {
    track = buildVocalTrack(source);
  } catch {
    track = null;
  }
  if (!track) return [];
  const count = vocalNoteCount(track);
  return [{
    id: "vocals_imported",
    part: "vocals",
    badge: "A",
    name: importedName,
    source: "imported-chart",
    status: "charted",
    difficulty: "expert",
    allSlots: true,
    createdAt: 0,
    noteCount: count,
    settings: { difficulty: "expert" },
    meta: { durationSec: track.duration, noteCount: count },
    track,
    // The saved form, for the editor.
    vocals: source,
  }];
}

// A take a part's model made, playable: its chart parsed for its difficulty.
// A vocals take carries its vocals in the saved tick form instead of a chart.
export function generatedPartTake(version, part, badge) {
  const difficulty = getVersionDifficulty(version);
  if (part === "vocals") {
    let track = null;
    try {
      track = version.vocals?.format === VOCALS_FORMAT ? buildVocalTrack(version.vocals) : null;
    } catch {
      track = null;
    }
    const count = track ? vocalNoteCount(track) : version.meta?.noteCount ?? 0;
    return {
      ...version,
      part,
      badge,
      difficulty,
      noteCount: count,
      meta: { ...version.meta, noteCount: count, durationSec: Math.max(version.meta?.durationSec || 0, track?.duration || 0) },
      track,
    };
  }
  let track = null;
  try {
    track = buildPlayablePartTrack(parseChart(version.chart?.text || "", {
      fiveLaneDrums: version.meta?.fiveLaneDrums === true ? true : null,
    }), part, difficulty);
  } catch {
    track = null;
  }
  const last = track?.notes[track.notes.length - 1];
  return {
    ...version,
    part,
    badge,
    difficulty,
    noteCount: track?.notes.length ?? version.meta?.noteCount ?? 0,
    meta: { ...version.meta, durationSec: Math.max(version.meta?.durationSec || 0, last?.time || 0) },
    track,
  };
}

export function patchMeta(meta = {}, patch = {}) {
  const next = { ...meta };
  for (const [key, value] of Object.entries(patch)) {
    if (value == null) delete next[key];
    else next[key] = value;
  }
  return next;
}

// The takes the deck shows: imported ones the user hasn't removed, then the
// model's. Letters follow the imported list, so removing one doesn't rename
// the rest.
export function listedPartTakes(imported, saved, part) {
  const removed = new Set(Array.isArray(saved?.removed) ? saved.removed : []);
  const meta = saved?.meta;
  const generated = Array.isArray(saved?.takes) ? saved.takes : [];
  const shown = (imported || [])
    .filter((take) => !removed.has(take.id))
    .map((take) => (meta?.[take.id] ? { ...take, meta: patchMeta(take.meta, meta[take.id]) } : take));
  return [
    ...shown,
    ...generated.map((version, index) => generatedPartTake(version, part, String.fromCharCode(65 + (imported || []).length + index))),
  ];
}

// A part's final slots after its takes `removed` (a Set of ids) are deleted.
// `takes`: the part's takes before that. As on guitar (slotsAfterRemoval in
// services/finalChart.js), each slot a removed take held goes to the newest
// edit made from it, else the take it was edited from, else a take the model
// made, an edit or an imported take, in that order. A drums or bass take fills
// only its own difficulty, once. A vocals take fills every slot: one with sung
// notes first, else the imported lyrics.
export function partSlotsAfterRemoval(slots, removed, takes, part) {
  const everySlot = PART_INFO[part].allSlots === true;
  const left = takes.filter((take) => !removed.has(take.id));
  const next = Object.fromEntries(Object.entries(slots).map(([slot, id]) => [slot, removed.has(id) ? "" : id]));
  const isEdit = (take) => take.meta?.edited === true;
  const others = [
    ...left.filter((take) => take.source === "generated" && !isEdit(take)),
    ...left.filter((take) => take.source === "generated" && isEdit(take)),
    ...left.filter((take) => take.source !== "generated"),
  ];
  for (const slot of FINAL_SLOT_ORDER) {
    const gone = removed.has(slots[slot]) ? takes.find((take) => take.id === slots[slot]) : null;
    if (!gone) continue;
    const edits = left
      .filter((take) => take.parentId === gone.id || take.meta?.editedFromId === gone.id)
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    const parentId = gone.meta?.editedFromId || gone.parentId;
    const parent = left.filter((take) => take.id === parentId);
    const candidates = [...edits, ...parent, ...others];
    const pick = everySlot
      ? candidates.find((take) => hasVocalNotes(take.vocals)) || candidates.find((take) => take.source === "imported-chart")
      : candidates.find((take) => getVersionDifficulty(take) === slot && !Object.values(next).includes(take.id));
    next[slot] = pick?.id || "";
  }
  return next;
}

// The tracks a part's takes in its final slots show: each with the star
// power and solos (and a drums take's fills, rolls and swells) the final
// chart gives it, those of the Expert slot's take, else the hardest filled
// slot's (shared/partTracks.js). That take, and takes outside the final
// chart, keep their own, so they aren't in the map. `leadInOf(take)`: the
// lead-in a take's chart was made with.
export function finalPhraseTracks(takes, slots, part, leadInOf = versionLeadInMs) {
  const tracks = new Map();
  if (part === "vocals") return tracks;
  const sourceId = slots?.[phraseSourceDifficulty(slots)] || "";
  const source = sourceId ? takes.find((take) => take.id === sourceId) : null;
  if (!source?.chart?.text) return tracks;
  const slotted = new Set(Object.values(slots).filter(Boolean));
  // A part's takes carry their difficulty; a guitar take only in its settings.
  const difficultyOf = (take) => take.difficulty || getVersionDifficulty(take);
  const from = { text: source.chart.text, difficulty: difficultyOf(source), leadInMs: leadInOf(source) };
  for (const take of takes) {
    if (take.id === sourceId || !slotted.has(take.id) || !take.chart?.text) continue;
    const difficulty = difficultyOf(take);
    const text = chartWithPhrasesOf({ text: take.chart.text, difficulty, leadInMs: leadInOf(take) }, from, part);
    if (text === take.chart.text) continue;
    try {
      const fiveLaneDrums = take.meta?.fiveLaneDrums === true || source.meta?.fiveLaneDrums === true ? true : null;
      tracks.set(take.id, buildPlayablePartTrack(parseChart(text, { fiveLaneDrums }), part, difficulty));
    } catch {
      // The take keeps its own track.
    }
  }
  return tracks;
}

// A drums or bass part's takes with those tracks. `importedLeadInMs`: the
// imported chart's lead-in.
export function withFinalPhrases(takes, slots, part, importedLeadInMs = 0) {
  const tracks = finalPhraseTracks(takes, slots, part, (take) => (take.source === "imported-chart" ? importedLeadInMs : versionLeadInMs(take)));
  return tracks.size ? takes.map((take) => (tracks.has(take.id) ? { ...take, track: tracks.get(take.id) } : take)) : takes;
}

// One part's visible takes, imported and generated, the list the deck shows.
export function partTakesFor(part, chartText, saved, durationSec = 0, options = {}) {
  const imported = part === "vocals"
    ? importedVocalTakes(saved?.imported, chartText)
    : importedPartTakes(chartText || "", part, durationSec, undefined, options);
  return listedPartTakes(imported, saved, part);
}

// The part a song opens on: guitar when a guitar take is on the deck, else
// the first other part that has a take the user can see.
export function openingPartFor(versions = [], parts = null) {
  const list = Array.isArray(versions) ? versions : [];
  if (withImportedGuitarTakes(list).some((version) => isGuitarTake(version))) return "guitar";
  const imported = list.find((version) => version?.source === "imported-chart" && version.chart?.text);
  const chartText = imported?.chart?.text || "";
  const durationSec = Number(imported?.meta?.durationSec) || 0;
  const options = { fiveLaneDrums: imported?.meta?.fiveLaneDrums === true ? true : null };
  for (const part of ["drums", "bass", "vocals"]) {
    if (partTakesFor(part, chartText, parts?.[part], durationSec, options).length) return part;
  }
  return "guitar";
}

// The take on a part's Edit tab and the difficulty it's edited at: the take
// picked in the deck, at the slot it fills (else the difficulty it was made
// for), or `fallbackDifficulty` when there is none.
export function pickPartTake(part, fallbackDifficulty) {
  const take = part.takes.find((item) => item.id === part.selectedId) || null;
  const difficulty = take
    ? FINAL_SLOT_ORDER.find((name) => part.slots[name] === take.id) || getVersionDifficulty(take)
    : fallbackDifficulty;
  return { take, difficulty };
}
