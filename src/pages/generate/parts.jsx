import { useEffect, useMemo, useRef, useState } from "react";
import { msg } from "../../i18n/index.js";
import { partHasInpaint } from "../../data/generationSettings.js";
import { parseChart } from "../../lib/chart/parseChart.js";
import { buildPlayablePartTrack } from "../../lib/chart/tempoMap.js";
import { buildVocalTrack, readChartVocals, vocalNoteCount, VOCALS_FORMAT } from "../../lib/chart/vocals.js";
import { emptyFinalSlots, FINAL_SLOT_ORDER, getVersionDifficulty } from "../../services/finalChart.js";
import { newVersionId } from "../../services/songSchema.js";
import { nextEditName } from "./edit/chartEditor.js";
import { STEM_ICONS } from "./LiveScore.jsx";
import { useLyricSets } from "./vocals/LyricSets.jsx";

// The parts of a song a person can chart. Each part has its own takes and its
// own final slots; the song (audio, stems, beat map, export) is shared.
// Vocals have no Inpaint; their Edit tab is the lyrics editor.
export const PARTS = [
  { id: "guitar", label: msg("Guitar"), ready: true },
  { id: "drums", label: msg("Drums"), ready: true },
  { id: "bass", label: msg("Bass"), ready: true },
  { id: "vocals", label: msg("Vocals"), ready: true },
];

// A part's mark, the same drawing the live board uses for its stem.
export function PartIcon({ part, className = "" }) {
  const icon = STEM_ICONS[part];
  if (!icon) return null;
  return (
    <svg className={"part-icon " + className} viewBox="-1 -1 26 26" aria-hidden="true">
      <path d={icon.fill} fill="currentColor" fillRule="evenodd" />
      {icon.line && <path d={icon.line} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />}
      {icon.thin && <path d={icon.thin} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />}
    </svg>
  );
}

// Drums and bass are charted apart from guitar, each with its own model,
// takes and final slots, saved in the song (project.songParts[part]).
// Each part's track in a .chart file ("ExpertDrums", "ExpertDoubleBass").
const TRACK_SUFFIX = { drums: "Drums", bass: "DoubleBass" };
const TRACKS_KEY = { drums: "drumTracks", bass: "bassTracks" };

// A part's takes: each difficulty an imported chart has for it (Easy first,
// so the deck, newest first, leads with Expert), already in its final slot,
// so a song from Clone Hero opens with its drums and bass ready to look at;
// then the takes the part's model made, saved in the song's part.
function partTakeName(chart, part, difficulty) {
  const key = `${difficulty[0].toUpperCase()}${difficulty.slice(1)}${TRACK_SUFFIX[part]}Name`;
  return String(chart.song?.raw?.[key] || "").trim();
}

function importedPartTakes(text, part, durationSec) {
  if (!text.includes(`${TRACK_SUFFIX[part]}]`)) return [];
  let chart;
  try {
    chart = parseChart(text);
  } catch {
    return [];
  }
  const tracks = chart[TRACKS_KEY[part]] || {};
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
        name: partTakeName(chart, part, difficulty) || "Imported Clone Hero",
        source: "imported-chart",
        status: "charted",
        difficulty,
        createdAt: index,
        noteCount: track.notes.length,
        settings: { difficulty },
        meta: { durationSec: Math.max(durationSec || 0, last?.time || 0), noteCount: track.notes.length },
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
function importedVocalTakes(saved, chartText) {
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
    name: "Imported Clone Hero",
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

// The slot a take fills, else the difficulty it was made for.
function takeDifficulty(take, slots) {
  return FINAL_SLOT_ORDER.find((difficulty) => slots?.[difficulty] === take?.id) || getVersionDifficulty(take);
}

// A part's take for a difficulty: the one in its final slot, else the newest
// made for it.
function takeFor(takes, slots, difficulty) {
  if (slots?.[difficulty]) return takes.find((take) => take.id === slots[difficulty]) || null;
  return [...takes].reverse().find((take) => getVersionDifficulty(take) === difficulty) || null;
}

// A take a part's model made, playable: its chart parsed for its difficulty.
// A vocals take carries its vocals in the saved tick form instead of a chart.
function generatedPartTake(version, part, badge) {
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
    track = buildPlayablePartTrack(parseChart(version.chart?.text || ""), part, difficulty);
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

function patchMeta(meta = {}, patch = {}) {
  const next = { ...meta };
  for (const [key, value] of Object.entries(patch)) {
    if (value == null) delete next[key];
    else next[key] = value;
  }
  return next;
}

// One part's takes and slots. What the part holds is saved in the song
// (project.songParts[part]): the model's takes, the final slots, and the
// imported takes removed or renamed.
// `imported`: the takes the imported song has for the part.
function usePartTakes(project, part, imported) {
  const saved = project.songParts?.[part] || null;
  const [selectedId, setSelectedId] = useState("");
  const savedTakes = saved?.takes;
  const generated = useMemo(() => (Array.isArray(savedTakes) ? savedTakes : []), [savedTakes]);
  const removedKey = (saved?.removed || []).join(",");
  const importedMeta = saved?.meta;
  const takes = useMemo(() => {
    const removed = new Set(removedKey ? removedKey.split(",") : []);
    const shown = imported
      .filter((take) => !removed.has(take.id))
      .map((take) => (importedMeta?.[take.id] ? { ...take, meta: patchMeta(take.meta, importedMeta[take.id]) } : take));
    // The model's takes are lettered after the imported ones.
    return [
      ...shown,
      ...generated.map((version, index) => generatedPartTake(version, part, String.fromCharCode(65 + imported.length + index))),
    ];
  }, [imported, generated, removedKey, importedMeta, part]);

  // Until the song saves the part's slots, the imported difficulties fill them.
  const importedSlots = useMemo(() => {
    const slots = emptyFinalSlots();
    for (const take of imported) {
      for (const difficulty of take.allSlots ? FINAL_SLOT_ORDER : [take.difficulty]) slots[difficulty] = take.id;
    }
    return slots;
  }, [imported]);
  const slots = useMemo(() => {
    const ids = new Set(takes.map((take) => take.id));
    const next = { ...emptyFinalSlots(), ...(saved?.slots || importedSlots) };
    return Object.fromEntries(Object.entries(next).map(([key, id]) => [key, ids.has(id) ? id : ""]));
  }, [saved?.slots, importedSlots, takes]);

  // A picked take that's gone (another song, or removed) gives way to the
  // newest one.
  useEffect(() => {
    if (!takes.some((take) => take.id === selectedId)) setSelectedId(takes[takes.length - 1]?.id || "");
  }, [takes, selectedId]);

  // A take the part's model just made is the one on stage.
  const justMade = project.justGeneratedId;
  useEffect(() => {
    if (justMade && takes.some((take) => take.id === justMade)) setSelectedId(justMade);
  }, [justMade, takes]);

  const save = (patch) => project.saveSongPart?.(part, {
    // What else the part keeps (the vocals an import brought) stays.
    ...(saved || {}),
    takes: generated,
    slots,
    removed: removedKey ? removedKey.split(",") : [],
    meta: importedMeta || {},
    ...patch,
  });

  return {
    id: part,
    takes,
    slots,
    selectedId,
    select: setSelectedId,
    // A take fills one slot; picking another moves it.
    setSlot: (difficulty, id) => {
      const next = Object.fromEntries(Object.entries(slots).map(([key, value]) => [key, value === id ? "" : value]));
      save({ slots: { ...next, [difficulty]: id } });
    },
    updateMeta: (patchById) => {
      const meta = { ...(importedMeta || {}) };
      const nextTakes = generated.map((take) => (patchById[take.id] ? { ...take, meta: patchMeta(take.meta, patchById[take.id]) } : take));
      for (const [id, patch] of Object.entries(patchById)) {
        if (imported.some((take) => take.id === id)) meta[id] = { ...(meta[id] || {}), ...patch };
      }
      save({ takes: nextTakes, meta });
    },
    // A hand edit of a vocals take. The first one makes "<name> Edit 1" (the
    // take it came from stays as it was, as on guitar) and moves the final
    // slots the source held onto it; later ones change that copy. Returns
    // the edited take's id.
    // `extra`: more of the part to save with it (the song's lyrics).
    saveVocals: (take, vocals, extra = null) => {
      const noteCount = vocals.lines?.[0]?.notes?.filter((note) => note[3] !== "+").length || 0;
      const now = Date.now();
      const own = generated.find((item) => item.id === take.id);
      if (own?.meta?.edited) {
        save({
          takes: generated.map((item) => (item.id === take.id
            ? { ...item, updatedAt: now, meta: { ...item.meta, noteCount }, vocals }
            : item)),
          ...(extra || {}),
        });
        return take.id;
      }
      const id = newVersionId("edit");
      const copy = {
        id,
        name: nextEditName({ name: take.meta?.customName || take.name }, takes.map((item) => item.name)),
        source: "generated",
        status: "charted",
        part,
        parentId: take.id,
        createdAt: now,
        updatedAt: now,
        settings: { ...(take.settings || {}), model: "Edited" },
        meta: { ...(own?.meta || {}), durationSec: take.meta?.durationSec || 0, noteCount, edited: true, editedFromId: take.id, customName: undefined },
        vocals,
      };
      delete copy.meta.customName;
      save({
        takes: [...generated, copy],
        slots: Object.fromEntries(Object.entries(slots).map(([key, value]) => [key, value === take.id ? id : value])),
        ...(extra || {}),
      });
      setSelectedId(id);
      return id;
    },
    // A hand edit of a drum take, given as the take's new `.chart` text (an
    // imported take's copy holds the whole imported chart). Copies and slots
    // as saveVocals does: the first edit makes "<name> Edit 1" and moves the
    // final slots the source held onto it; later ones change that copy.
    // Returns the edited take's id.
    saveDrums: (take, chartText) => {
      const difficulty = getVersionDifficulty(take);
      let noteCount = 0;
      try {
        noteCount = buildPlayablePartTrack(parseChart(chartText), part, difficulty).notes.length;
      } catch {
        noteCount = 0;
      }
      const now = Date.now();
      const own = generated.find((item) => item.id === take.id);
      if (own?.meta?.edited) {
        save({
          takes: generated.map((item) => (item.id === take.id
            ? { ...item, updatedAt: now, meta: { ...item.meta, noteCount }, chart: { ...item.chart, text: chartText } }
            : item)),
        });
        return take.id;
      }
      const id = newVersionId("edit");
      const copy = {
        id,
        name: nextEditName({ name: take.meta?.customName || take.name }, takes.map((item) => item.name)),
        source: "generated",
        status: "charted",
        part,
        parentId: take.id,
        createdAt: now,
        updatedAt: now,
        settings: { ...(take.settings || {}), difficulty, model: "Edited" },
        meta: { ...(own?.meta || {}), durationSec: take.meta?.durationSec || 0, noteCount, edited: true, editedFromId: take.id },
        chart: { text: chartText },
      };
      delete copy.meta.customName;
      save({
        takes: [...generated, copy],
        slots: Object.fromEntries(Object.entries(slots).map(([key, value]) => [key, value === take.id ? id : value])),
      });
      setSelectedId(id);
      return id;
    },
    remove: (list) => {
      const ids = new Set([].concat(list).map((take) => take.id));
      const removed = new Set(removedKey ? removedKey.split(",") : []);
      for (const take of imported) if (ids.has(take.id)) removed.add(take.id);
      save({
        takes: generated.filter((take) => !ids.has(take.id)),
        removed: [...removed],
        slots: Object.fromEntries(Object.entries(slots).map(([key, id]) => [key, ids.has(id) ? "" : id])),
      });
    },
  };
}

// The part being worked on, and the other parts' takes (drums, bass).
export default function useParts(project) {
  const [part, setPartState] = useState("guitar");
  const songKey = project.songId || "";
  // What the Edit tab had open when the part changed, for the message on a
  // part that has no take for that difficulty.
  const [editDifficulty, setEditDifficulty] = useState("expert");
  const importedSource = (project.candidateVersions || []).find((version) => version.source === "imported-chart" && version.chart?.text);
  const importedChartText = importedSource?.chart?.text || "";
  const importedDuration = importedSource?.meta?.durationSec || 0;
  // Parsing a chart takes a moment, so it runs only when the chart changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const importedDrums = useMemo(() => importedPartTakes(importedChartText, "drums", importedDuration), [importedChartText]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const importedBass = useMemo(() => importedPartTakes(importedChartText, "bass", importedDuration), [importedChartText]);
  const savedVocals = project.songParts?.vocals?.imported || null;
  const importedVocals = useMemo(() => importedVocalTakes(savedVocals, importedChartText), [savedVocals, importedChartText]);
  const drums = usePartTakes(project, "drums", importedDrums);
  const bass = usePartTakes(project, "bass", importedBass);
  const vocals = usePartTakes(project, "vocals", importedVocals);
  const byPart = { drums, bass, vocals };
  const other = byPart[part] || null;
  // The song's saved lyrics for the vocals model (Generate on vocals).
  const lyrics = useLyricSets(project, part, vocals);

  // Each song opens on guitar. A new song getting its id from its first take
  // stays on the part it's on.
  const lastSongKey = useRef(songKey);
  useEffect(() => {
    const previous = lastSongKey.current;
    lastSongKey.current = songKey;
    if (previous && previous !== songKey) setPartState("guitar");
  }, [songKey]);

  // The project resolves compared takes; the other parts' come from here.
  const setPartTakes = project.setPartTakes;
  const drumTakes = drums.takes;
  const bassTakes = bass.takes;
  const vocalTakes = vocals.takes;
  useEffect(() => {
    setPartTakes?.([...drumTakes, ...bassTakes, ...vocalTakes]);
  }, [drumTakes, bassTakes, vocalTakes, setPartTakes]);
  // Stems follow the part's model (the Separation tab, the stage's stems).
  const setStemPart = project.setStemPart;
  useEffect(() => {
    setStemPart?.(part);
  }, [part, setStemPart]);

  const drumSlots = drums.slots;
  const bassSlots = bass.slots;
  const vocalSlots = vocals.slots;
  // The vocals picked for the final chart (the hardest slot that has a
  // take): their words show over every part's highway.
  const lyricTrack = useMemo(() => {
    for (const difficulty of [...FINAL_SLOT_ORDER].reverse()) {
      const take = vocalSlots[difficulty] && vocalTakes.find((item) => item.id === vocalSlots[difficulty]);
      if (take?.track) return take.track;
    }
    return null;
  }, [vocalSlots, vocalTakes]);

  const slotsByPart = useMemo(
    () => ({ guitar: project.cleanedFinalSlots || emptyFinalSlots(), drums: drumSlots, bass: bassSlots, vocals: vocalSlots }),
    [project.cleanedFinalSlots, drumSlots, bassSlots, vocalSlots]
  );

  // A part whose model can't redo bars has no Inpaint: there that tab goes
  // to Edit.
  const workTab = project.workTab;
  const openWorkTab = project.openWorkTab;
  const inpaints = partHasInpaint(part, project.partGenerators?.[part]);
  useEffect(() => {
    if (!inpaints && workTab === "regen") void openWorkTab?.("edit");
  }, [inpaints, workTab, openWorkTab]);

  // Switching parts keeps the tab. On Inpaint or Edit it also keeps the
  // difficulty: Expert guitar opens Expert drums, and back.
  const setPart = (id) => {
    if (id === part) return;
    const editing = project.workTab !== "generate";
    // A song with no guitar take has no guitar editor to go back to.
    if (editing && id === "guitar" && !project.hasEditorSession) void project.openWorkTab?.("generate");
    if (editing) {
      const current = part === "guitar"
        ? project.selectedSingleVersion
        : other?.takes.find((take) => take.id === other.selectedId);
      const difficulty = current ? takeDifficulty(current, slotsByPart[part]) : editDifficulty;
      setEditDifficulty(difficulty);
      // Back on guitar the editor still holds the take it had.
      const next = byPart[id];
      if (next) next.select(takeFor(next.takes, next.slots, difficulty)?.id || "");
    }
    setPartState(id);
  };

  return {
    part,
    setPart,
    isGuitar: part === "guitar",
    slotsByPart,
    editDifficulty,
    // The part on stage when it isn't guitar.
    other,
    drums,
    bass,
    vocals,
    // The imported song's chart, for what a part's own take doesn't carry
    // (its sections).
    importedChartText,
    lyricTrack,
    lyrics,
  };
}
