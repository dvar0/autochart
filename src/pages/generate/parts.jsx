import { useEffect, useMemo, useRef, useState } from "react";
import { msg } from "../../i18n/index.js";
import { parseChart } from "../../lib/chart/parseChart.js";
import { buildPlayableDrumTrack } from "../../lib/chart/tempoMap.js";
import { emptyFinalSlots, FINAL_SLOT_ORDER, getVersionDifficulty } from "../../services/finalChart.js";
import { STEM_ICONS } from "./LiveScore.jsx";

// The parts of a song a person can chart. Each part has its own takes and its
// own final slots; the song (audio, stems, beat map, export) is shared.
// Bass and vocals are planned; their pills sit there switched off.
export const PARTS = [
  { id: "guitar", label: msg("Guitar"), ready: true },
  { id: "drums", label: msg("Drums"), ready: true },
  { id: "bass", label: msg("Bass"), ready: false },
  { id: "vocals", label: msg("Vocals"), ready: false },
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

// Drum takes: each drum difficulty an imported chart has (Easy first, so the
// deck, newest first, leads with Expert), already in its final slot, so a song
// from Clone Hero opens with its drums ready to look at; then the takes the
// drum model made, saved in the song's drum part.
function drumPartName(chart, difficulty) {
  const key = `${difficulty[0].toUpperCase()}${difficulty.slice(1)}DrumsName`;
  return String(chart.song?.raw?.[key] || "").trim();
}

function importedDrumTakes(project) {
  const source = (project.candidateVersions || []).find((version) => version.source === "imported-chart" && version.chart?.text);
  const text = source?.chart?.text || "";
  if (!text.includes("Drums]")) return [];
  let chart;
  try {
    chart = parseChart(text);
  } catch {
    return [];
  }
  const charted = FINAL_SLOT_ORDER.filter((difficulty) => chart.drumTracks?.[difficulty]);
  return charted
    .map((difficulty, index) => {
      const track = buildPlayableDrumTrack(chart, difficulty);
      const last = track.notes[track.notes.length - 1];
      return {
        id: `drums_imported_${difficulty}`,
        part: "drums",
        // Lettered as the deck shows them, the hardest first.
        badge: String.fromCharCode(65 + charted.length - 1 - index),
        // A chart can name each drum part in [Song] (e.g. ExpertDrumsName = "..."),
        // so two charts packed in one file read apart in the deck.
        name: drumPartName(chart, difficulty) || "Imported Clone Hero",
        source: "imported-chart",
        status: "charted",
        difficulty,
        createdAt: index,
        noteCount: track.notes.length,
        settings: { difficulty },
        meta: { durationSec: Math.max(source.meta?.durationSec || 0, last?.time || 0), noteCount: track.notes.length },
        track,
        // The chart the drums came from; exporting drums isn't built yet.
        chart: { text },
      };
    });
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

// A drum take the model made, playable: its chart parsed for its difficulty.
function generatedDrumTake(version, badge) {
  const difficulty = getVersionDifficulty(version);
  let track = null;
  try {
    track = buildPlayableDrumTrack(parseChart(version.chart?.text || ""), difficulty);
  } catch {
    track = null;
  }
  const last = track?.notes[track.notes.length - 1];
  return {
    ...version,
    part: "drums",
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

// The part being worked on, and the drum takes. What the drum part holds is
// saved in the song (project.songParts.drums): the model's takes, the final
// slots, and the imported takes removed or renamed.
export default function useParts(project) {
  const [part, setPartState] = useState("guitar");
  const songKey = project.songId || "";
  const saved = project.songParts?.drums || null;
  const [drumSelectedId, setDrumSelectedId] = useState("");
  // What the Edit tab had open when the part changed, for the message on a
  // part that has no take for that difficulty.
  const [editDifficulty, setEditDifficulty] = useState("expert");
  const importedChartText = (project.candidateVersions || []).find((version) => version.source === "imported-chart" && version.chart?.text)?.chart?.text || "";
  // Parsing a chart takes a moment, so it runs only when the chart changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const importedDrums = useMemo(() => importedDrumTakes(project), [importedChartText]);
  const savedTakes = saved?.takes;
  const generatedDrums = useMemo(() => (Array.isArray(savedTakes) ? savedTakes : []), [savedTakes]);
  const removedKey = (saved?.removed || []).join(",");
  const importedMeta = saved?.meta;
  const drumTakes = useMemo(() => {
    const removed = new Set(removedKey ? removedKey.split(",") : []);
    const imported = importedDrums
      .filter((take) => !removed.has(take.id))
      .map((take) => (importedMeta?.[take.id] ? { ...take, meta: patchMeta(take.meta, importedMeta[take.id]) } : take));
    // The model's takes are lettered after the imported ones.
    return [
      ...imported,
      ...generatedDrums.map((version, index) => generatedDrumTake(version, String.fromCharCode(65 + importedDrums.length + index))),
    ];
  }, [importedDrums, generatedDrums, removedKey, importedMeta]);

  // Until the song saves its drum slots, the imported difficulties fill them.
  const importedSlots = useMemo(() => {
    const slots = emptyFinalSlots();
    for (const take of importedDrums) slots[take.difficulty] = take.id;
    return slots;
  }, [importedDrums]);
  const drumSlots = useMemo(() => {
    const ids = new Set(drumTakes.map((take) => take.id));
    const slots = { ...emptyFinalSlots(), ...(saved?.slots || importedSlots) };
    return Object.fromEntries(Object.entries(slots).map(([key, id]) => [key, ids.has(id) ? id : ""]));
  }, [saved?.slots, importedSlots, drumTakes]);

  // Each song opens on guitar. A new song getting its id from its first take
  // stays on the part it's on.
  const lastSongKey = useRef(songKey);
  useEffect(() => {
    const previous = lastSongKey.current;
    lastSongKey.current = songKey;
    if (previous && previous !== songKey) setPartState("guitar");
  }, [songKey]);
  // A picked take that's gone (another song, or removed) gives way to the
  // newest one.
  useEffect(() => {
    if (!drumTakes.some((take) => take.id === drumSelectedId)) setDrumSelectedId(drumTakes[drumTakes.length - 1]?.id || "");
  }, [drumTakes, drumSelectedId]);

  // A take the drum model just made is the one on stage.
  const justMade = project.justGeneratedId;
  useEffect(() => {
    if (justMade && drumTakes.some((take) => take.id === justMade)) setDrumSelectedId(justMade);
  }, [justMade, drumTakes]);

  // The project resolves compared takes; drum ones come from here.
  const setPartTakes = project.setPartTakes;
  useEffect(() => {
    setPartTakes?.(drumTakes);
  }, [drumTakes, setPartTakes]);
  // Stems follow the part's model (the Separation tab, the stage's stems).
  const setStemPart = project.setStemPart;
  useEffect(() => {
    setStemPart?.(part);
  }, [part, setStemPart]);

  const slotsByPart = useMemo(
    () => ({ guitar: project.cleanedFinalSlots || emptyFinalSlots(), drums: drumSlots }),
    [project.cleanedFinalSlots, drumSlots]
  );

  const saveDrums = (patch) => project.saveSongPart?.("drums", {
    takes: generatedDrums,
    slots: drumSlots,
    removed: removedKey ? removedKey.split(",") : [],
    meta: importedMeta || {},
    ...patch,
  });

  // Switching parts keeps the tab. On Inpaint or Edit it also keeps the
  // difficulty: Expert guitar opens Expert drums, and back.
  const setPart = (id) => {
    if (id === part) return;
    const editing = project.workTab !== "generate";
    if (editing) {
      const current = part === "guitar"
        ? project.selectedSingleVersion
        : drumTakes.find((take) => take.id === drumSelectedId);
      const difficulty = current ? takeDifficulty(current, slotsByPart[part]) : editDifficulty;
      setEditDifficulty(difficulty);
      // Back on guitar the editor still holds the take it had.
      if (id === "drums") setDrumSelectedId(takeFor(drumTakes, drumSlots, difficulty)?.id || "");
    }
    setPartState(id);
  };

  return {
    part,
    setPart,
    isGuitar: part === "guitar",
    slotsByPart,
    editDifficulty,
    drums: {
      takes: drumTakes,
      selectedId: drumSelectedId,
      select: setDrumSelectedId,
      // A take fills one slot; picking another moves it.
      setSlot: (difficulty, id) => {
        const next = Object.fromEntries(Object.entries(drumSlots).map(([key, value]) => [key, value === id ? "" : value]));
        saveDrums({ slots: { ...next, [difficulty]: id } });
      },
      updateMeta: (patchById) => {
        const meta = { ...(importedMeta || {}) };
        const takes = generatedDrums.map((take) => (patchById[take.id] ? { ...take, meta: patchMeta(take.meta, patchById[take.id]) } : take));
        for (const [id, patch] of Object.entries(patchById)) {
          if (importedDrums.some((take) => take.id === id)) meta[id] = { ...(meta[id] || {}), ...patch };
        }
        saveDrums({ takes, meta });
      },
      remove: (list) => {
        const ids = new Set([].concat(list).map((take) => take.id));
        const removed = new Set(removedKey ? removedKey.split(",") : []);
        for (const take of importedDrums) if (ids.has(take.id)) removed.add(take.id);
        saveDrums({
          takes: generatedDrums.filter((take) => !ids.has(take.id)),
          removed: [...removed],
          slots: Object.fromEntries(Object.entries(drumSlots).map(([key, id]) => [key, ids.has(id) ? "" : id])),
        });
      },
    },
  };
}
